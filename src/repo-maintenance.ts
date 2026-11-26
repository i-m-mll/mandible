import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { Db } from "./db.js";
import { getDaemonLogger } from "./daemon-log.js";
import { listProjects } from "./ledger/project-registry.js";
import { canonicalRepoKeyForPath } from "./repo-identity.js";

/**
 * Background Git maintenance for the repositories Mandible writes to.
 * Mandible writes with plumbing, so `gc --auto` never runs and the
 * commit-graph and loose objects go stale. None of these tasks deletes an
 * unreachable object, so trash snapshots and other `refs/mandible/*` custody
 * stay intact; `gc` and `prune` are deliberately absent.
 *
 * A running pass is never stopped: a SIGTERM during `pack-objects` leaves a
 * `tmp_pack_*` that only gc or prune deletes, and the next pass starts over.
 * These tasks share no lock with merge, worktree or ref operations, so a pass
 * may overlap them; holding a repository only keeps a new pass from starting.
 */
export const MAINTENANCE_TASKS = ["commit-graph", "loose-objects", "incremental-repack"] as const;
export const MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;
const STALE_LOCK_MS = 24 * 60 * 60 * 1000;
export const MAINTENANCE_OVERDUE_MS = 30 * 60 * 1000;

interface Run {
  done: Promise<void>;
  startedAt: number;
  overdue: boolean;
}

/** Per repository, keyed by the realpath of its Git common dir. */
interface RepoState {
  holds: number;
  run: Run | null;
  checkedAt: number;
  maintainedRefs: string | null;
}

const repos = new Map<string, RepoState>();
let scanning = false;
let stopped = false;

function stateFor(key: string): RepoState {
  let state = repos.get(key);
  if (!state) {
    state = { holds: 0, run: null, checkedAt: Number.NEGATIVE_INFINITY, maintainedRefs: null };
    repos.set(key, state);
  }
  return state;
}

/**
 * Whether a pass that is not overdue is running. An overdue pass is logged
 * once and no longer blocks other repositories, so one hung pass cannot stop
 * maintenance everywhere; it still blocks its own repository.
 */
function anyOnSchedule(now: number): boolean {
  let onSchedule = false;
  for (const [key, state] of repos) {
    const run = state.run;
    if (!run || run.overdue) continue;
    if (now - run.startedAt < MAINTENANCE_OVERDUE_MS) {
      onSchedule = true;
      continue;
    }
    run.overdue = true;
    getDaemonLogger()("warn", "repo_maintenance_overdue", {
      subsystem: "repo-maintenance", repo: key, elapsed_ms: now - run.startedAt,
    });
  }
  return onSchedule;
}

/** Run `operation` while no new maintenance pass starts in the repository at `repoPath`. */
export async function withRepoMaintenancePaused<T>(repoPath: string, operation: () => Promise<T>): Promise<T> {
  const key = await canonicalRepoKeyForPath(repoPath);
  return key ? withRepoKeyMaintenancePaused(key, operation) : operation();
}

/** {@link withRepoMaintenancePaused} for a caller that already holds the canonical repo key. */
export async function withRepoKeyMaintenancePaused<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const state = stateFor(key);
  state.holds++;
  try {
    return await operation();
  } finally {
    state.holds--;
  }
}

function refsFingerprint(root: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["for-each-ref", "--format=%(objectname) %(refname)"], {
      cwd: root, encoding: "buffer", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    }, (error, stdout) => {
      resolve(error ? null : createHash("sha256").update(stdout).digest("hex"));
    });
  });
}

/**
 * Clear a maintenance lock no live pass plausibly holds. Git skips
 * maintenance silently, with exit 0, while `objects/maintenance.lock` exists,
 * and a pass killed with SIGKILL leaves it behind; issue e9ffa09 found a
 * repository whose months-old lock had kept it unmaintained. The lock's mtime
 * is its creation time, so the threshold must exceed any real pass, including
 * one the user started. Returns whether the repository is free to maintain.
 */
function clearStaleLock(key: string, now: number): boolean {
  const lock = path.join(key, "objects", "maintenance.lock");
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(lock).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  if (now - mtimeMs < STALE_LOCK_MS) return false;
  fs.rmSync(lock, { force: true });
  getDaemonLogger()("warn", "repo_maintenance_stale_lock_removed", {
    subsystem: "repo-maintenance", repo: key, lock_age_ms: now - mtimeMs,
  });
  return true;
}

function start(state: RepoState, key: string, root: string, refs: string): void {
  const startedAt = Date.now();
  const child = spawn("nice", ["-n", "10", "git", "maintenance", "run", "--quiet", ...MAINTENANCE_TASKS.map((task) => `--task=${task}`)], {
    cwd: root, detached: true, stdio: ["ignore", "ignore", "pipe"],
  });
  child.unref();
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4096); });
  const run: Run = { startedAt, overdue: false, done: Promise.resolve() };
  run.done = new Promise<void>((resolve) => {
    const finish = (code: number | null, signal: NodeJS.Signals | null, spawnError?: Error) => {
      if (state.run !== run) return;
      state.run = null;
      const completed = code === 0;
      if (completed) state.maintainedRefs = refs;
      getDaemonLogger()(completed ? "info" : "warn", completed ? "repo_maintenance_completed" : "repo_maintenance_failed", {
        subsystem: "repo-maintenance", repo: key, duration_ms: Date.now() - startedAt,
        ...(completed ? {} : { code, signal, error: spawnError?.message ?? stderr.trim() }),
      });
      resolve();
    };
    child.once("error", (error) => finish(null, null, error));
    child.once("close", (code, signal) => finish(code, signal));
  });
  state.run = run;
}

/**
 * Start maintenance in one registered checkout that is due: no pass has run
 * there within {@link MAINTENANCE_INTERVAL_MS}, its refs changed since the
 * last completed pass, and no trash or merge holds it. At most one pass runs
 * at a time across all repositories, as a detached child process.
 */
export async function startDueRepoMaintenance(db: Db, now = Date.now()): Promise<void> {
  if (stopped || scanning || anyOnSchedule(Date.now())) return;
  scanning = true;
  try {
    for (const project of listProjects(db)) {
      for (const checkout of project.checkouts) {
        if (!fs.existsSync(checkout.root)) continue;
        const key = await canonicalRepoKeyForPath(checkout.root);
        if (!key) continue;
        const state = stateFor(key);
        if (state.run || state.holds > 0 || now - state.checkedAt < MAINTENANCE_INTERVAL_MS) continue;
        state.checkedAt = now;
        const refs = await refsFingerprint(checkout.root);
        if (stopped) return;
        if (!refs || refs === state.maintainedRefs) continue;
        if (state.holds > 0) {
          state.checkedAt = Number.NEGATIVE_INFINITY;
          continue;
        }
        if (!clearStaleLock(key, Date.now())) continue;
        start(state, key, checkout.root, refs);
        return;
      }
    }
  } catch (error) {
    getDaemonLogger()("warn", "repo_maintenance_scan_failed", {
      subsystem: "repo-maintenance", error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    scanning = false;
  }
}

/** Start no further passes; one already running finishes on its own. Used at daemon shutdown. */
export function stopRepoMaintenance(): void {
  stopped = true;
}

/** Test hook: the pass running in the repository with this key, if any. */
export function runningRepoMaintenance(key: string): Promise<void> | null {
  return repos.get(key)?.run?.done ?? null;
}

/** Test hook: wait for every running pass, then forget every repository's schedule and start again. */
export async function resetRepoMaintenance(): Promise<void> {
  await Promise.all([...repos.values()].map((state) => state.run?.done));
  repos.clear();
  stopped = false;
}
