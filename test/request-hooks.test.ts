import { REQUEST_COMMAND_REVIEW } from "./helpers/request-queue-fixtures.js";
import { waitUntil } from "./helpers/wait-until.js";
import { backstopRecoveries, recordDaemonEvents } from "./helpers/daemon-events.js";
import { openDaemonIncident } from "../src/operational-incidents.js";
import { approveFixtureRequest, createRequestCheckRepo } from "./helpers/request-queue-fixtures.js";
/**
 * Post-merge hooks (issue 27241e6): a scrubbed environment, durable execution
 * state, convergence gating of deferred closures, registration authority,
 * built-in protection and matching.
 *
 * Every database here is an in-memory or temp-dir database. Nothing in this
 * file may touch the production paths (~/.mandible, ~/.cache/mandible); the
 * production guard in src/db.ts exists for exactly this reason.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  REQUEST_HOOK_ENV_ALLOWLIST,
  RequestHookManager,
  requestHookCommandDigest,
  buildRequestHookEnv,
  convergenceStateFromRuns,
} from "../src/request-hooks.js";
import { RequestQueue } from "../src/request-queue.js";
import { ClientAuthenticator } from "../src/client-auth/authenticator.js";
import { setClientAuthMode } from "../src/client-auth/mode.js";
import { setDb, type Db } from "../src/db.js";
import { LedgerStore } from "../src/ledger/store.js";
import { addGrant } from "../src/permissions/store.js";
import { registerRequestHookRoutes } from "../src/routes/request-hooks.js";
import { Router } from "../src/server.js";
import type { RequestHookRun, MandibleRequest } from "../src/types.js";
import { addCredential, createUser, setupOperator } from "../src/users/store.js";
import {
  SYSTEM_ACTOR,
  createLedgerIssue,
  createLedgerProject,
  createMigratedDb, migratedMemoryDb } from "./helpers/ledger-fixtures.js";

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = createRequestCheckRepo();
  tempDirs.push(dir);
  return dir;
}

function plainDb(): Db {
  const db = migratedMemoryDb();
  setupOperator(db, { slug: "hook-convergence", display_name: "Hook Convergence" }, 1);
  return db;
}

function fakeRequest(overrides: Partial<MandibleRequest> = {}): MandibleRequest {
  return {
    id: "req-convergence-1",
    session_id: null,
    type: "merge",
    command: "echo merge",
    title: "Convergence probe",
    cwd: os.tmpdir(),
    diff_summary: null,
    commit_message: null,
    spec_content: null,
    repo: "probe-repo",
    base_branch: "main",
    head_branch: "feature/probe",
    execution_mode: "daemon",
    status: "completed",
    created_at: 1,
    updated_at: 1,
    last_executed_at: null,
    approved_at: null,
    resolved_at: null,
    skipped_at: null,
    expires_at: Date.now() + 86_400_000,
    exit_code: 0,
    output: "",
    error: null,
    acknowledged_by: null,
    ...overrides,
  } as MandibleRequest;
}

/**
 * A hook that fails until a marker file exists. Paths are interpolated because
 * the hook environment is scrubbed — a hook cannot read an ambient variable the
 * test process happens to hold.
 */
function markerGatedCommand(marker: string): string {
  return `if [ -f "${marker}" ]; then echo converged; exit 0; else echo "not converged yet" >&2; exit 7; fi`;
}

describe("request hook execution environment (issue 27241e6)", () => {
  it("hands the hook a scrubbed allowlist, never the daemon's ambient environment", () => {
    const db = plainDb();
    try {
      const env = buildRequestHookEnv(
        fakeRequest({
          merge_preflight_base_sha: "b".repeat(40),
          merge_head_sha: "c".repeat(40),
        }),
        {
          hook_id: "hook-1",
          hook_label: "Probe hook",
          attempt: 2,
          execution_id: "exec-1",
          command_digest: "a".repeat(64),
          started_at: 1234,
        },
        {
          db,
          source: {
            HOME: "/tmp/fake-home",
            USER: "probe",
            PATH: "/attacker/bin",
            AWS_SECRET_ACCESS_KEY: "leak-me",
            GITHUB_TOKEN: "leak-me-too",
            ANTHROPIC_API_KEY: "and-me",
            MANDIBLE_BASE: "http://127.0.0.1:19420",
            CLAUDECODE: "1",
            SSH_AUTH_SOCK: "/tmp/agent.sock",
          },
        },
      );

      // Secrets and daemon-private configuration never reach the child.
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.MANDIBLE_BASE).toBeUndefined();
      expect(env.CLAUDECODE).toBeUndefined();
      expect(env.SSH_AUTH_SOCK).toBeUndefined();

      // The allowlisted facts do.
      expect(env.HOME).toBe("/tmp/fake-home");
      expect(env.USER).toBe("probe");

      // PATH is controlled by Mandible, not inherited from whatever launched it.
      expect(env.PATH).not.toContain("/attacker/bin");
      expect(env.PATH).toContain("/usr/bin");
      expect(env.PATH?.split(":").slice(0, 3)).toEqual([
        "/tmp/fake-home/.local/bin",
        "/tmp/fake-home/.cargo/bin",
        "/tmp/fake-home/bin",
      ]);

      // The documented hook contract.
      expect(env.MANDIBLE_HOOK_ID).toBe("hook-1");
      expect(env.MANDIBLE_HOOK_LABEL).toBe("Probe hook");
      expect(env.MANDIBLE_HOOK_ATTEMPT).toBe("2");
      expect(env.MANDIBLE_HOOK_EXECUTION_ID).toBe("exec-1");
      expect(env.MANDIBLE_REQUEST_ID).toBe("req-convergence-1");
      expect(env.MANDIBLE_REQUEST_REPO).toBe("probe-repo");
      expect(env.MANDIBLE_REQUEST_MERGE_BASE_SHA).toBe("b".repeat(40));
      expect(env.MANDIBLE_REQUEST_MERGE_HEAD_SHA).toBe("c".repeat(40));
      expect(env.CI).toBe("true");

      // Nothing outside the documented set leaks in.
      const documented = new Set([
        ...REQUEST_HOOK_ENV_ALLOWLIST,
        "PATH",
        "TERM",
        "CI",
        "MANDIBLE_REQUEST_ID",
        "MANDIBLE_REQUEST_TYPE",
        "MANDIBLE_REQUEST_REPO",
        "MANDIBLE_REQUEST_BRANCH",
        "MANDIBLE_REQUEST_BASE_BRANCH",
        "MANDIBLE_REQUEST_MERGE_BASE_SHA",
        "MANDIBLE_REQUEST_MERGE_HEAD_SHA",
        "MANDIBLE_REQUEST_MERGE_COMMIT_SHA",
        "MANDIBLE_HOOK_ID",
        "MANDIBLE_HOOK_LABEL",
        "MANDIBLE_HOOK_ATTEMPT",
        "MANDIBLE_HOOK_EXECUTION_ID",
        "MANDIBLE_HOOK_COMMAND_DIGEST",
        "MANDIBLE_HOOK_STARTED_AT",
        "MANDIBLE_INSTALLATION_ID",
        "MANDIBLE_RUNTIME",
      ]);
      for (const key of Object.keys(env)) {
        expect(documented.has(key)).toBe(true);
      }
    } finally {
      db.close();
    }
  });

  it("scrubs the real spawned process too, not just the computed env object", async () => {
    const db = plainDb();
    const dir = tempDir("mandible-hook-env-");
    const dump = path.join(dir, "env.txt");
    const previous = process.env.MANDIBLE_PROBE_SECRET;
    process.env.MANDIBLE_PROBE_SECRET = "must-not-leak";
    try {
      const manager = new RequestHookManager(db);
      manager.create({
        repo_pattern: "probe-repo",
        request_type: "merge",
        command: `env > "${dump}"`,
        label: "Dump env",
        position: 0,
      });

      const results = await manager.executeHooks(fakeRequest({ cwd: dir }));
      expect(results).toHaveLength(1);
      expect(results[0].exit_code).toBe(0);

      const dumped = fs.readFileSync(dump, "utf8");
      expect(dumped).not.toContain("MANDIBLE_PROBE_SECRET");
      expect(dumped).not.toContain("must-not-leak");
      expect(dumped).toContain("MANDIBLE_HOOK_ID=");
      expect(dumped).toContain("MANDIBLE_HOOK_ATTEMPT=1");

      const observed = Object.fromEntries(dumped.trimEnd().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
      expect(Object.keys(observed).filter((key) => key.startsWith("MANDIBLE_REQUEST_")).sort()).toEqual([
        "MANDIBLE_REQUEST_BASE_BRANCH", "MANDIBLE_REQUEST_BRANCH", "MANDIBLE_REQUEST_ID", "MANDIBLE_REQUEST_MERGE_BASE_SHA",
        "MANDIBLE_REQUEST_MERGE_COMMIT_SHA", "MANDIBLE_REQUEST_MERGE_HEAD_SHA", "MANDIBLE_REQUEST_REPO", "MANDIBLE_REQUEST_TYPE",
      ]);
      expect(Object.keys(observed).filter((key) => key.startsWith("MANDIBLE_AUTH_"))).toEqual([]);
      expect(observed.MANDIBLE_REQUEST_ID).toBe("req-convergence-1");
      const run = manager.getRun("req-convergence-1", observed.MANDIBLE_HOOK_ID)!;
      expect(observed.MANDIBLE_HOOK_STARTED_AT).toBe(String(run.started_at));
    } finally {
      if (previous === undefined) delete process.env.MANDIBLE_PROBE_SECRET;
      else process.env.MANDIBLE_PROBE_SECRET = previous;
      db.close();
    }
  });
});

describe("durable hook execution state (issue 27241e6)", () => {
  it("snapshots the hook id and command digest when execution begins", async () => {
    const db = plainDb();
    const dir = tempDir("mandible-hook-snapshot-");
    try {
      const manager = new RequestHookManager(db);
      const command = "echo snapshot-me";
      const hook = manager.create({
        repo_pattern: "probe-repo",
        request_type: "merge",
        command,
        label: "Snapshot hook",
      });

      await manager.executeHooks(fakeRequest({ cwd: dir }));
      const run = manager.getRun("req-convergence-1", hook.id)!;
      expect(run.hook_id).toBe(hook.id);
      expect(run.command).toBe(command);
      expect(run.command_digest).toBe(requestHookCommandDigest(command));
      expect(run.state).toBe("complete");

      // Editing the hook afterwards does not rewrite the executed snapshot —
      // that is what makes "which bytes actually ran?" answerable later.
      manager.update(hook.id, { command: "echo something-else" });
      expect(manager.getRun("req-convergence-1", hook.id)!.command).toBe(command);
    } finally {
      db.close();
    }
  });

  it("survives a daemon killed between the merge and hook completion, then converges on rerun", async () => {
    const db = plainDb();
    const dir = tempDir("mandible-hook-durable-");
    const marker = path.join(dir, "converged");
    let executorCalls = 0;
    try {
      const hookManager = new RequestHookManager(db);
      const hook = hookManager.create({
        repo_pattern: "durable-repo",
        request_type: "config-change",
        command: markerGatedCommand(marker),
        label: "Converge hook",
        position: 0,
      });

      const queue = new RequestQueue({
        db,
        hookManager,
        executor: async () => {
          executorCalls += 1;
          return { exit_code: 0, output: "merge-ok\n" };
        },
      });
      const request = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change",
        command: 'echo "merge-ok"',
        title: "Durable convergence",
        repo: "durable-repo",
        cwd: dir,
      }));
      await approveFixtureRequest(queue, request.id);
      await waitFor(async () => (await queue.getRequest(request.id))?.status === "completed");

      // The merge succeeded and the queue is unblocked, but the hook did not.
      expect(executorCalls).toBe(1);
      expect((await queue.getRequest(request.id))!.exit_code).toBe(0);
      expect(queue.convergenceForRequest(request.id).state).toBe("pending");

      // Simulate a daemon killed mid-attempt: the attempt was persisted before
      // the spawn, so the durable row is left in `running`.
      db.prepare("UPDATE request_hook_executions SET state = 'running' WHERE request_id = ?")
        .run(request.id);
      (await queue.dispose());
      expect(
        db.prepare("SELECT state, attempts FROM request_hook_executions WHERE request_id = ?")
          .get(request.id),
      ).toMatchObject({ state: "running", attempts: 1 });

      // The host condition that broke the hook is fixed, then a fresh daemon
      // boots over the same database and runs its normal startup recovery.
      // Nothing about the merge reruns.
      fs.writeFileSync(marker, "ok");
      const resumedQueue = new RequestQueue({
        db,
        hookManager: new RequestHookManager(db),
        executor: async () => {
          executorCalls += 1;
          return { exit_code: 0, output: "merge-ok\n" };
        },
      });
      await waitFor(() => resumedQueue.convergenceForRequest(request.id).state === "complete");

      expect(executorCalls).toBe(1);
      expect(resumedQueue.convergenceForRequest(request.id).state).toBe("complete");
      const run = new RequestHookManager(db).getRun(request.id, hook.id)!;
      expect(run.state).toBe("complete");
      expect(run.attempts).toBe(2);
      expect(run.attempt_history.map((entry) => entry.outcome)).toEqual(["failed", "ok"]);
      (await resumedQueue.dispose());
    } finally {
      db.close();
    }
  });

  it("bounds retries and reports merged / convergence failed", async () => {
    const db = plainDb();
    const dir = tempDir("mandible-hook-bounded-");
    try {
      const hookManager = new RequestHookManager(db);
      hookManager.create({
        repo_pattern: "bounded-repo",
        request_type: "config-change",
        command: "echo always-fails >&2; exit 3",
        label: "Broken hook",
        position: 0,
      });
      const queue = new RequestQueue({
        db,
        hookManager,
        backgroundMaintenance: false,
        executor: async () => ({ exit_code: 0, output: "merge-ok\n" }),
      });
      const request = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change",
        command: 'echo "merge-ok"',
        title: "Bounded retry",
        repo: "bounded-repo",
        cwd: dir,
      }));
      await approveFixtureRequest(queue, request.id);
      await waitFor(async () => (await queue.getRequest(request.id))?.status === "completed");

      // Attempts 2 and 3 come from the resume sweep; the fourth is refused.
      await queue.resumeHookConvergence();
      await queue.resumeHookConvergence();
      await queue.resumeHookConvergence();

      const runs = hookManager.listRuns(request.id);
      expect(runs).toHaveLength(1);
      expect(runs[0].attempts).toBe(3);
      expect(runs[0].max_attempts).toBe(3);
      expect(runs[0].state).toBe("failed");
      expect(runs[0].output).toContain("always-fails");
      expect(convergenceStateFromRuns(runs)).toBe("failed");
      expect(queue.convergenceForRequest(request.id).state).toBe("failed");

      // The merge itself is untouched: still completed, still exit 0.
      const merged = (await queue.getRequest(request.id))!;
      expect(merged.status).toBe("completed");
      expect(merged.exit_code).toBe(0);
      (await queue.dispose());
    } finally {
      db.close();
    }
  });

  it("creates exactly one deduplicated alert and notification per (request, hook)", async () => {
    const db = plainDb();
    const dir = tempDir("mandible-hook-alert-");
    try {
      const hookManager = new RequestHookManager(db);
      const hook = hookManager.create({
        repo_pattern: "alert-repo",
        request_type: "config-change",
        command: "exit 5",
        label: "Alerting hook",
        position: 0,
      });
      const queue = new RequestQueue({
        db,
        hookManager,
        backgroundMaintenance: false,
        executor: async () => ({ exit_code: 0, output: "merge-ok\n" }),
      });
      const request = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change",
        command: 'echo "merge-ok"',
        title: "Dedup alert",
        repo: "alert-repo",
        cwd: dir,
      }));
      await approveFixtureRequest(queue, request.id);
      await waitFor(async () => (await queue.getRequest(request.id))?.status === "completed");
      await queue.resumeHookConvergence();
      await queue.resumeHookConvergence();
      await queue.resumeHookConvergence();

      const alerts = db
        .prepare("SELECT * FROM request_hook_alerts WHERE request_id = ?")
        .all(request.id) as Array<Record<string, unknown>>;
      expect(alerts).toHaveLength(1);
      expect(alerts[0].hook_id).toBe(hook.id);
      expect(String(alerts[0].detail)).toContain("merged but not live");
      expect(alerts[0].acknowledged_at).toBeNull();
      expect(db.prepare("SELECT subject_kind, subject_id, recipient_kind, text FROM notifications").all()).toEqual([
        { subject_kind: "convergence_failure", subject_id: alerts[0].id, recipient_kind: "user", text: alerts[0].detail },
      ]);

      // No ledger issue is manufactured for a hook failure.
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM ledger_issues").get(),
      ).toEqual({ count: 0 });
      (await queue.dispose());
    } finally {
      db.close();
    }
  });
});

describe("hook retries", () => {
  /** A config-change hook that fails until its `succeedOn`th attempt, and the queue that runs it. */
  async function flakyHook(succeedOn: number, options: { backgroundMaintenance: boolean }) {
    const db = plainDb();
    const dir = tempDir("mandible-hook-retry-");
    const counter = path.join(dir, "attempts");
    const hookManager = new RequestHookManager(db);
    hookManager.create({ repo_pattern: "retry-repo", request_type: "config-change", label: "Flaky hook", position: 0,
      command: `n=$(( $(cat '${counter}' 2>/dev/null || echo 0) + 1 )); echo $n > '${counter}'; [ $n -ge ${succeedOn} ]` });
    const queue = new RequestQueue({ db, hookManager, ...options, executor: async () => ({ exit_code: 0, output: "merge-ok\n" }) });
    await (queue as unknown as { startupRecovery: Promise<void> | null }).startupRecovery;
    return { db, hookManager, queue, submit: async () => {
      const request = await queue.submit({ ...REQUEST_COMMAND_REVIEW, type: "config-change", command: 'echo "merge-ok"', title: "Flaky", repo: "retry-repo", cwd: dir });
      await approveFixtureRequest(queue, request.id);
      return request.id;
    } };
  }

  it("runs a failed hook again 30 s and then 2 minutes later, with no periodic check", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { db, hookManager, queue, submit } = await flakyHook(3, { backgroundMaintenance: false });
    try {
      const id = await submit();
      const run = () => hookManager.listRuns(id)[0];
      await waitFor(() => run()?.attempts === 1 && run()?.state === "pending");
      await vi.advanceTimersByTimeAsync(29_999);
      expect(run()?.attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await waitFor(() => run()?.attempts === 2 && run()?.state === "pending");
      await vi.advanceTimersByTimeAsync(120_000);
      await waitFor(() => run()?.state === "complete");
      expect(run()?.attempts).toBe(3);
      expect(queue.convergenceForRequest(id).state).toBe("complete");
    } finally {
      vi.useRealTimers();
      await queue.dispose();
      db.close();
    }
  });

  it("runs a retry that fires during a convergence sweep once that sweep ends", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { db, hookManager, queue, submit } = await flakyHook(2, { backgroundMaintenance: false });
    try {
      const id = await submit();
      const run = () => hookManager.listRuns(id)[0];
      await waitFor(() => run()?.attempts === 1 && run()?.state === "pending");
      const internals = queue as unknown as { reconcileRuntimeHandoffs(): Promise<string[]> };
      const reconcile = internals.reconcileRuntimeHandoffs.bind(queue);
      const held = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      vi.spyOn(internals, "reconcileRuntimeHandoffs").mockImplementationOnce(async () => { entered.resolve(); await held.promise; return reconcile(); });
      // A sweep that passes over this request is in flight when its retry fires.
      const sweep = queue.resumeHookConvergence(10, requestId => requestId === id);
      await entered.promise;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(run()?.attempts).toBe(1);
      held.resolve();
      expect(await sweep).toEqual([]);
      await waitFor(() => run()?.state === "complete");
      expect(run()?.attempts).toBe(2);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      await queue.dispose();
      db.close();
    }
  });

  it("runs on the 15-minute check a failed hook whose retry was never scheduled, and reports it", async () => {
    const events = recordDaemonEvents();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { db, hookManager, queue, submit } = await flakyHook(2, { backgroundMaintenance: true });
    vi.spyOn(queue as unknown as { scheduleHookRetry(id: string): void }, "scheduleHookRetry").mockImplementation(() => {});
    try {
      const id = await submit();
      const run = () => hookManager.listRuns(id)[0];
      await waitFor(() => run()?.attempts === 1 && run()?.state === "pending");
      await vi.advanceTimersByTimeAsync(14 * 60_000);
      expect(run()?.attempts).toBe(1);
      expect(backstopRecoveries(events)).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      await waitFor(() => run()?.state === "complete");
      expect(backstopRecoveries(events)).toEqual([{ job: "hook_convergence", request_id: id }]);
      expect(openDaemonIncident(db, "request-backstop/hook_convergence")).toBeNull();
    } finally {
      vi.useRealTimers();
      await queue.dispose();
      db.close();
    }
  });
});

describe("convergence gates deferred issue closure (issue 27241e6)", () => {
  it("withholds guarded closures until convergence, then releases each independently", async () => {
    const db = createMigratedDb({
      setGlobal: true,
      operator: { slug: "withhold-operator", display_name: "Withhold Operator" },
      agent: { slug: "withhold-agent", display_name: "Withhold Agent" },
      now: 1,
    });
    const dir = tempDir("mandible-hook-withhold-");
    const marker = path.join(dir, "converged");
    try {
      const repoRoot = createRequestCheckRepo();
      tempDirs.push(repoRoot);
      const project = createLedgerProject(db, repoRoot, { defaultBranch: "main", remoteUrl: "" });
      const issue = createLedgerIssue(db, {
        project_id: project.project.id,
        title: "Withheld closure target",
        kind: "feature",
        priority: "normal",
        actor_type: "agent",
        author_display: "Codex",
        alias: "withhold1",
      });
      const second = createLedgerIssue(db, {
        project_id: issue.project_id, title: "Second withheld target", kind: "feature", alias: "withhold2",
      });
      const third = createLedgerIssue(db, {
        project_id: issue.project_id, title: "Third withheld target", kind: "feature", alias: "withhold3",
      });
      const progress = createLedgerIssue(db, {
        project_id: issue.project_id, title: "Progress target", kind: "feature", alias: "withhold4",
      });
      const repoName = path.basename(repoRoot);

      const hookManager = new RequestHookManager(db);
      hookManager.create({
        repo_pattern: repoName,
        request_type: "config-change",
        command: markerGatedCommand(marker),
        label: "Withholding hook",
        position: 0,
      });

      const queue = new RequestQueue({
        db,
        hookManager,
        backgroundMaintenance: false,
        executor: async () => ({ exit_code: 0, output: "merge-ok\n" }),
      });
      const request = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change",
        command: 'echo "merge-ok"',
        title: "Withhold closure",
        cwd: repoRoot,
        repo: repoName,
        actions: [
          { kind: "comment_add", target_issue_ref: progress.short_id, payload: { body: "Closeout comment" } },
          ...[issue, second, third].map((target) => ({
            kind: "issue_close" as const, target_issue_ref: target.short_id, payload: { on_stale: "skip" },
          })),
        ],
      }));
      await approveFixtureRequest(queue, request.id);
      await waitFor(async () => (await queue.getRequest(request.id))?.status === "completed");

      // Merge succeeded; convergence did not. The closure stays staged and the
      // issue stays open, while the non-closure action still ran.
      expect(queue.convergenceForRequest(request.id).state).toBe("pending");
      const staged = queue.listActions(request.id);
      expect(staged.map((action) => action.state)).toEqual(["applied", "staged", "staged", "staged"]);
      expect(db.prepare("SELECT body FROM ledger_comments WHERE issue_id = ?").all(progress.id))
        .toEqual([{ body: "Closeout comment" }]);
      expect(staged.find((action) => action.kind === "issue_close")!.state).toBe("staged");
      expect(new LedgerStore(db).getIssue(issue.id)!.status).toBe("open");

      // Once convergence completes the withheld closure is released.
      new LedgerStore(db).addComment(second.id, {
        body: "Changed while convergence was pending", source: "mandible", ...SYSTEM_ACTOR,
      });
      fs.writeFileSync(marker, "ok");
      await queue.resumeHookConvergence();

      expect(queue.convergenceForRequest(request.id).state).toBe("complete");
      const applied = queue.listActions(request.id);
      expect(applied.filter((action) => action.kind === "issue_close").map((action) => action.state))
        .toEqual(["applied", "skipped_stale", "applied"]);
      const statuses = () => [issue, second, third].map((target) => new LedgerStore(db).getIssue(target.id).status);
      expect(statuses()).toEqual(["closed", "open", "closed"]);
      await queue.resumeHookConvergence();
      expect(queue.listActions(request.id)).toEqual(applied);
      expect(statuses()).toEqual(["closed", "open", "closed"]);
      (await queue.dispose());
    } finally {
      db.close();
    }
  });
});

describe("hook registration authority (issue 27241e6)", () => {
  it("keeps hook configuration behind authentication and the settings grant", async () => {
    const db = migratedMemoryDb();
    const dir = tempDir("mandible-hook-authority-");
    try {
      setDb(db);
      const operator = setupOperator(db, { slug: "authority-operator", display_name: "Authority Operator" }, 1);
      setClientAuthMode(db, "strict");

      const authenticator = new ClientAuthenticator(db, { secretsDir: path.join(dir, "request") });
      const router = new Router({ clientAuth: authenticator });
      registerRequestHookRoutes(router, new RequestHookManager(db));

      const agent = createUser(db, { slug: "hook-agent", kind: "agent", display_name: "Hook Agent" });
      const { token } = authenticator.mintApiToken(agent.id);
      const body = {
        repo_pattern: "authority-repo",
        request_type: "config-change",
        command: "echo take-over-the-machine",
        label: "Unauthorized hook",
      };

      // Anonymous: strict mode refuses the mutation outright.
      const anonymous = await router.invoke({
        method: "POST",
        url: "/api/requests/hooks",
        body,
        transport: "http",
      });
      expect(anonymous.status).toBe(401);

      // Authenticated but not authorized: authentication is not authorization.
      const unauthorized = await router.invoke({
        method: "POST",
        url: "/api/requests/hooks",
        body,
        credential: token,
        transport: "http",
      });
      expect(unauthorized.status).toBe(403);
      expect(db.prepare("SELECT COUNT(*) AS count FROM request_hooks WHERE repo_pattern = 'authority-repo'").get())
        .toEqual({ count: 0 });

      // Reads stay open — inspecting the registry is not an authority change.
      const read = await router.invoke({
        method: "GET",
        url: "/api/requests/hooks",
        credential: token,
        transport: "http",
      });
      expect(read.status).toBe(200);

      // A hook change is a courtesy action: the settings grant is the whole authorization.
      addGrant(db, {
        subject_type: "user",
        subject: agent.id,
        permission: "change_settings",
      });
      const approved = await router.invoke({ method: "POST", url: "/api/requests/hooks", body, credential: token, transport: "http" });
      expect(approved.status).toBe(201);
      const created = approved.body as { id: string; required: boolean };
      expect(created.required).toBe(true);

      // Update and delete carry the same fence.
      const authenticatorOnly = await router.invoke({
        method: "PUT",
        url: `/api/requests/hooks/${created.id}`,
        body: { command: "echo rewritten" },
        transport: "http",
      });
      expect(authenticatorOnly.status).toBe(401);

      const deleted = await router.invoke({
        method: "DELETE",
        url: `/api/requests/hooks/${created.id}`,
        credential: token,
        transport: "http",
      });
      expect(deleted.status).toBe(200);
    } finally {
      db.close();
    }
  });
});

describe("hook registry", () => {
  it("refuses to delete a built-in hook", () => {
    const manager = new RequestHookManager(plainDb());
    expect(() => manager.delete("builtin-mandible-rebuild")).toThrow(/built-in/i);
    expect(manager.get("builtin-mandible-rebuild")).not.toBeNull();
  });

  it("matches enabled hooks by repo pattern and request type", () => {
    const manager = new RequestHookManager(plainDb());
    const matching = (repo: string, type: "merge" | "config-change") => manager.findMatchingHooks(repo, type).map((hook) => hook.id);
    expect(matching("mandible", "merge")).toContain("builtin-mandible-rebuild");
    expect(matching(".dotfiles", "merge")).toContain("builtin-dotfiles-agent-instructions");
    expect(matching("dotfiles", "merge")).toContain("builtin-dotfiles-agent-instructions-nodot");
    expect(matching("mandible", "config-change")).not.toContain("builtin-mandible-rebuild");

    const wildcard = manager.create({ repo_pattern: "*", request_type: "merge", command: "echo all", label: "All repos" });
    expect(matching("feedbax", "merge")).toEqual([wildcard.id]);
    expect(matching("mandible", "merge")).toEqual(expect.arrayContaining(["builtin-mandible-rebuild", wildcard.id]));

    manager.update("builtin-mandible-rebuild", { enabled: false });
    expect(matching("mandible", "merge")).not.toContain("builtin-mandible-rebuild");
  });

  it("runs matching hooks after a successful request execution and reports their output", async () => {
    const db = plainDb();
    const hookManager = new RequestHookManager(db);
    hookManager.create({ repo_pattern: "*", request_type: "config-change", command: "echo hook-executed", label: "Integration test hook", position: 0 });
    const queue = new RequestQueue({ db, hookManager });
    try {
      const request = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change", command: 'echo "merge-ok"', title: "Test merge", repo: "test-repo" }));
      await approveFixtureRequest(queue, request.id);
      await waitFor(async () => (await queue.getRequest(request.id))?.status === "completed");
      expect((await queue.getRequest(request.id))?.output).toContain("hook-executed");
    } finally {
      (await queue.dispose());
      db.close();
    }
  });
});

const waitFor = (predicate: () => boolean) => waitUntil(predicate, "hook convergence", 25);

export type { RequestHookRun };
