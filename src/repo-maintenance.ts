import { execFile, spawn, type ChildProcess } from "node:child_process";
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
 */
export const MAINTENANCE_TASKS = ["commit-graph", "loose-objects", "incremental-repack"] as const;
export const MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;
const RUN_TIMEOUT_MS = 30 * 60 * 1000;

type RunEnd = "completed" | "failed" | "preempted";

interface Run {
  child: ChildProcess;
  preempted: boolean;
  ended: Promise<void>;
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

function stateFor(key: string): RepoState {
  let state = repos.get(key);
  if (!state) {
    state = { holds: 0, run: null, checkedAt: Number.NEGATIVE_INFINITY, maintainedRefs: null };
    repos.set(key, state);
  }
  return state;
}

function anyRunning(): boolean {
  for (const state of repos.values()) if (state.run) return true;
  return false;
}

async function stopRun(state: RepoState): Promise<void> {
  const run = state.run;
  if (!run) return;
  run.preempted = true;
  try {
    process.kill(-run.child.pid!, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  await run.ended;
}

/**
 * Run `operation` with no maintenance in the repository at `repoPath`: a
 * running pass is stopped first, and none starts until the operation ends.
 * A stopped pass is safe to interrupt and runs again on a later idle tick.
 */
export async function withRepoMaintenancePaused<T>(repoPath: string, operation: () => Promise<T>): Promise<T> {
  const key = await canonicalRepoKeyForPath(repoPath);
  return key ? withRepoKeyMaintenancePaused(key, operation) : operation();
}

/** {@link withRepoMaintenancePaused} for a caller that already holds the canonical repo key. */
export async function withRepoKeyMaintenancePaused<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const state = stateFor(key);
  state.holds++;
  try {
    await stopRun(state);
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
 * Clear a maintenance lock no live pass can hold. Git skips maintenance
 * silently, with exit 0, while `objects/maintenance.lock` exists, and a pass
 * killed with SIGKILL leaves it behind; issue e9ffa09 found a repository
 * whose months-old lock had kept it unmaintained. Mandible bounds its own passes by
 * RUN_TIMEOUT_MS, so a lock older than twice that is stale. Returns whether
 * the repository is free to maintain.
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
  if (now - mtimeMs < 2 * RUN_TIMEOUT_MS) return false;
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
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4096); });
  const timeout = setTimeout(() => {
    try { process.kill(-child.pid!, "SIGTERM"); } catch { /* already gone */ }
  }, RUN_TIMEOUT_MS);
  timeout.unref();
  const run: Run = { child, preempted: false, ended: Promise.resolve() };
  run.ended = new Promise<void>((resolve) => {
    const finish = (code: number | null, signal: NodeJS.Signals | null, spawnError?: Error) => {
      clearTimeout(timeout);
      state.run = null;
      const end: RunEnd = run.preempted ? "preempted" : code === 0 ? "completed" : "failed";
      if (end === "completed") state.maintainedRefs = refs;
      if (end === "preempted") state.checkedAt = Number.NEGATIVE_INFINITY;
      getDaemonLogger()(end === "failed" ? "warn" : "info", `repo_maintenance_${end}`, {
        subsystem: "repo-maintenance", repo: key, duration_ms: Date.now() - startedAt,
        ...(end === "failed" ? { code, signal, error: spawnError?.message ?? stderr.trim() } : {}),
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
  if (scanning || anyRunning()) return;
  scanning = true;
  try {
    for (const project of listProjects(db)) {
      for (const checkout of project.checkouts) {
        if (!fs.existsSync(checkout.root)) continue;
        const key = await canonicalRepoKeyForPath(checkout.root);
        if (!key) continue;
        const state = stateFor(key);
        if (state.holds > 0 || now - state.checkedAt < MAINTENANCE_INTERVAL_MS) continue;
        state.checkedAt = now;
        const refs = await refsFingerprint(checkout.root);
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

/** Stop every running pass; used at daemon shutdown and in tests. */
export async function stopRepoMaintenance(): Promise<void> {
  await Promise.all([...repos.values()].map(stopRun));
}

/** Test hook: the pass running in the repository with this key, if any. */
export function runningRepoMaintenance(key: string): Promise<void> | null {
  return repos.get(key)?.run?.ended ?? null;
}

/** Test hook: forget every repository's schedule. */
export function resetRepoMaintenance(): void {
  repos.clear();
}
