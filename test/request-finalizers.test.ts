import { REQUEST_COMMAND_REVIEW, REQUEST_MERGE_REVIEW } from "./helpers/request-queue-fixtures.js";
/**
 * @vitest-environment node
 *
 * The merge finalizer pipeline: staged lifecycle events (request:merged ->
 * request:resolved -> request:finalized), bounded crash-safe finalizer steps,
 * work-unit resolution, and Codex worker-thread archival.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { RequestQueue } from "../src/request-queue.js";
import type { Db } from "../src/db.js";
import { LedgerStore } from "../src/ledger/store.js";
import SqliteDatabase from "../src/sqlite.ts";
import type { MandibleRequest, SseEvent } from "../src/types.js";
import { approveFixtureRequest, approvePausedFixtureRequest, commitOnBranch, completeFixturePublication, awaitFixtureResolution, createRequestCheckRepo, createLedgerIssue, createLedgerProject, createMigratedDb, git, insertConsoleSession, insertMandibleSession, insertWorkUnit, pausedFixtureExecution, publishFixtureExecution, registerWorkRepo, waitForStatus, writeFile } from "./helpers/request-queue-fixtures.js";
import { createNoopHookManager } from "./helpers/noop-hook-manager.js";
import { SYSTEM_ACTOR } from "./helpers/ledger-fixtures.js";
import { getOperator } from "../src/users/store.js";
import { linkRequestToLedgerIssue } from "../src/ledger/operational-links.js";
import { waitUntil } from "./helpers/wait-until.js";
import { backstopRecoveries, recordDaemonEvents } from "./helpers/daemon-events.js";
import { openDaemonIncident } from "../src/operational-incidents.js";

function controlledFinalStep(queue: RequestQueue, action: () => Promise<void>): void {
  vi.spyOn(queue as unknown as { archiveCompletedWorkerThreads(request: MandibleRequest): Promise<{ request_id: string; archived: number; attempt_failures: number; candidates: [] }> }, "archiveCompletedWorkerThreads")
    .mockImplementation(async request => {
      try { await action(); return { request_id: request.id, archived: 1, attempt_failures: 0, candidates: [] }; }
      catch { return { request_id: request.id, archived: 0, attempt_failures: 1, candidates: [] }; }
    });
}

/** A merge (or commit) request approved through operator proof and paused at execution. */
async function submitSuccessfulRequest(
  queue: RequestQueue,
  options: { type?: "merge" | "commit" | "config-change"; command?: string; issue_closures?: string[] } = {},
): Promise<string> {
  const type = options.type ?? "merge";
  const repo = createRequestCheckRepo();
  registerWorkRepo((queue as unknown as { db: Db }).db, repo);
  commitOnBranch(repo, "feature/x", { "finalizer.txt": "reviewed\n" });
  const request = (await queue.submit({ ...(type === "merge" ? REQUEST_MERGE_REVIEW : REQUEST_COMMAND_REVIEW),
    type,
    command: options.command ?? (type === "merge" ? "mandible auth merge feature/x --into main" : "mandible auth commit"),
    title: "Finalizer test",
    repo: "finalizer-repo",
    cwd: repo,
    base_branch: type === "merge" ? "main" : undefined,
    head_branch: type === "merge" ? "feature/x" : undefined,
    merge_head_sha: git(repo, ["rev-parse", "feature/x"]),
    issue_closures: options.issue_closures,
    execution_mode: "daemon",
  }));
  await approvePausedFixtureRequest(queue, request.id);
  return request.id;
}

/** A codex work unit linked to the request through a stopped console session. */
function insertCodexWorkUnit(
  db: Db,
  id: string,
  requestId: string,
  providerSessionId: string,
  state: "committed" | "resolved" = "committed",
): void {
  insertConsoleSession(db, { id: `console-${id}`, providerSessionId });
  db.prepare(
    `INSERT INTO work_units (
      id, issue_id, repo_id, branch, kind, state, assigned_session_id, provider,
      provider_session_id, created_at, resolved_at, request_id
    ) VALUES (?, ?, 'finalizer-repo', NULL, 'solo', ?, ?, 'codex', ?, 0, ?, ?)`,
  ).run(id, `issue-${id}`, state, `console-${id}`, providerSessionId,
    state === "resolved" ? 100 : null, requestId);
}

function eventsFor(events: SseEvent[], requestId: string, name: string): SseEvent[] {
  return events.filter((event) => (
    event.event === name && (event.data as { request_id?: string } | undefined)?.request_id === requestId
  ));
}

describe("staged finalizer lifecycle", () => {
  it.each(["own progress", "branch", "closures", "proof"])("validates completed authority after the final scheduling await: %s", async change => {
    const db = createMigratedDb();
    const events: SseEvent[] = [];
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const queue = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false,
      broadcast: event => events.push(event),
    });
    controlledFinalStep(queue, async () => { enter(); await gate; });
    try {
      const id = await submitSuccessfulRequest(queue);
      insertCodexWorkUnit(db, "wu-final-step", id, "thread-final-step");
      await completeFixturePublication(queue, id);
      await entered;
      const before = queue.getRequestExact(id)!;
      expect(JSON.parse(before.merge_finalizer_state!).move_reviewed_renames.state).toBe("done");
      if (change === "branch") db.prepare("UPDATE requests SET head_branch = 'feature/changed' WHERE id = ?").run(id);
      if (change === "closures") db.prepare("UPDATE requests SET issue_closures = '[\"changed-closure\"]' WHERE id = ?").run(id);
      if (change === "proof") db.prepare("UPDATE requests SET execution_evidence_id = NULL WHERE id = ?").run(id);
      release();
      await queue.drainFinalizers();
      const after = queue.getRequestExact(id)!;
      if (change === "own progress") {
        expect(after.merge_finalized_at).not.toBeNull();
        expect(eventsFor(events, id, "request:finalized")).toHaveLength(1);
      } else {
        expect(after.merge_finalized_at).toBeNull();
        expect(eventsFor(events, id, "request:finalized")).toHaveLength(0);
        expect(JSON.parse(after.merge_finalizer_state!).archive_worker_threads?.state).not.toBe("done");
      }
    } finally { release(); await queue.dispose(); db.close(); }
  });

  it("lets a dependent be approved at request:resolved while the prerequisite's finalizer is held open", async () => {
    const db = createMigratedDb();
    let dependentId: string | undefined;
    let stateAtResolved: string | undefined;
    let archiveStarted = false;
    let releaseArchive!: () => void;
    const archiveGate = new Promise<void>((resolve) => { releaseArchive = resolve; });
    const queue: RequestQueue = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false,
      broadcast: (event) => {
        if (event.event === "request:resolved" && dependentId) {
          stateAtResolved = queue.dependenciesForRequest(queue.getRequestExact(dependentId)!)[0]?.state;
        }
      },
    });
    controlledFinalStep(queue, async () => { archiveStarted = true; await archiveGate; });
    try {
      const id = await submitSuccessfulRequest(queue);
      const dependent = await queue.submit({ ...REQUEST_COMMAND_REVIEW, type: "config-change",
        command: "echo dependent", title: "Dependent", depends_on_ids: [id] });
      dependentId = dependent.id;
      await completeFixturePublication(queue, id);
      await waitUntil(() => archiveStarted, "the prerequisite's final finalizer step to start");
      expect(stateAtResolved).toBe("ready");
      expect(queue.getRequestExact(id)?.merge_finalized_at).toBeNull();
      expect((await approveFixtureRequest(queue, dependent.id)).status).toBe("executing");
    } finally { releaseArchive(); await queue.dispose(); db.close(); }
  });

  it("emits merged, resolved and finalized in order, with finalizers off the critical path", async () => {
    const db = createMigratedDb();
    const events: SseEvent[] = [];
    let directStateAtResolved: string | undefined;
    let markerAtFinalized: number | null | undefined;
    let archiveStarted = false;
    let releaseArchive!: () => void;
    const archiveGate = new Promise<void>((resolve) => { releaseArchive = resolve; });
    const queue = new RequestQueue({
      db,
      broadcast: (event) => {
        events.push(event);
        const requestId = (event.data as { request_id?: string } | undefined)?.request_id;
        if (event.event === "request:resolved") {
          directStateAtResolved = (db.prepare("SELECT state FROM work_units WHERE id = 'wu-direct'")
            .get() as { state: string } | undefined)?.state;
        }
        if (event.event === "request:finalized") {
          markerAtFinalized = (db.prepare("SELECT merge_finalized_at FROM requests WHERE id = ?")
            .get(requestId) as { merge_finalized_at: number | null }).merge_finalized_at;
        }
      },
    });
    controlledFinalStep(queue, async () => { archiveStarted = true; await archiveGate; });
    try {
      const id = await submitSuccessfulRequest(queue);
      db.prepare(
        `INSERT INTO work_units (id, issue_id, repo_id, branch, kind, state, created_at, request_id)
         VALUES ('wu-direct', 'issue-direct', 'finalizer-repo', NULL, 'solo', 'committed', 0, ?)`,
      ).run(id);
      insertCodexWorkUnit(db, "wu-off-loop", id, "thread-off-loop");

      await completeFixturePublication(queue, id);
      await waitUntil(() => archiveStarted, "the archive step to start");

      // Direct work units resolve in Stage 2; the blocked archive step holds Stage 3.
      expect(directStateAtResolved).toBe("resolved");
      expect(eventsFor(events, id, "request:resolved")).toHaveLength(1);
      expect(eventsFor(events, id, "request:finalized")).toHaveLength(0);
      expect((await queue.getRequest(id))?.merge_finalized_at).toBeNull();

      releaseArchive();
      await queue.drainFinalizers();

      expect(events
        .filter((event) => ["request:merged", "request:resolved", "request:finalized"].includes(String(event.event)))
        .map((event) => event.event)).toEqual(["request:merged", "request:resolved", "request:finalized"]);
      // At-least-once: the event fires before the durable marker, so a crash
      // between them re-emits rather than drops it.
      expect(markerAtFinalized).toBeNull();
      const persisted = (await queue.getRequest(id))?.merge_finalized_at;
      expect(persisted).not.toBeNull();
      expect(eventsFor(events, id, "request:finalized")[0].data).toMatchObject({
        merge_finalized_at: persisted,
        archived_thread_count: 1,
      });
    } finally {
      (await queue.dispose());
      db.close();
    }
  });

  it("does not emit request:merged for a non-merge success but still stages resolved and finalized", async () => {
    const db = createMigratedDb();
    const events: SseEvent[] = [];
    const queue = new RequestQueue({ db, broadcast: (event) => events.push(event) });
    try {
      const id = await submitSuccessfulRequest(queue, { type: "config-change" });
      await completeFixturePublication(queue, id);
      await queue.drainFinalizers();

      expect(eventsFor(events, id, "request:merged")).toHaveLength(0);
      expect(eventsFor(events, id, "request:resolved")).toHaveLength(1);
      expect(eventsFor(events, id, "request:finalized")).toHaveLength(1);
    } finally {
      (await queue.dispose());
      db.close();
    }
  });

  it("classifies a request as a merge by its type, never by its stored command", async () => {
    const db = createMigratedDb();
    const events: SseEvent[] = [];
    const queue = new RequestQueue({ db, broadcast: (event) => events.push(event) });
    try {
      const merge = await submitSuccessfulRequest(queue, { command: "land whatever was reviewed" });
      expect(pausedFixtureExecution(merge).mandibleArgs).toEqual(["request", "land", "feature/x", "--into", "main"]);
      await completeFixturePublication(queue, merge);

      const command = "mandible request land feature/x --into main";
      const other = await submitSuccessfulRequest(queue, { type: "config-change", command });
      expect(pausedFixtureExecution(other)).toMatchObject({ command, mandibleArgs: undefined });
      await completeFixturePublication(queue, other);
      await queue.drainFinalizers();

      expect(eventsFor(events, merge, "request:merged")).toHaveLength(1);
      expect((await queue.getRequest(merge))?.merge_finalized_at).not.toBeNull();
      expect(eventsFor(events, other, "request:merged")).toHaveLength(0);
      expect((await queue.getRequest(other))?.merge_finalized_at).toBeNull();
    } finally {
      (await queue.dispose());
      db.close();
    }
  });

  it.each([
    { failures: 2, state: "done" },
    { failures: 3, state: "failed" },
  ])("retries a scheduling step that fails $failures times 30 s and then 2 minutes later, and finalizes with it $state", async ({ failures, state }) => {
    const db = createMigratedDb();
    const events: SseEvent[] = [];
    let archiveCalls = 0;
    const queue = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false, broadcast: (event) => events.push(event) });
    controlledFinalStep(queue, async () => { archiveCalls += 1; if (archiveCalls <= failures) throw new Error("scheduling failed"); });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const id = await submitSuccessfulRequest(queue);
      insertCodexWorkUnit(db, "wu-archive-fail", id, "thread-archive-fail");
      const attempted = async (calls: number) => {
        await waitUntil(() => archiveCalls === calls, `attempt ${calls}`);
        await queue.drainFinalizers();
      };

      await completeFixturePublication(queue, id);
      await attempted(1);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(archiveCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await attempted(2);
      expect((await queue.getRequest(id))?.merge_finalized_at).toBeNull();
      await vi.advanceTimersByTimeAsync(119_999);
      expect(archiveCalls).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      await attempted(3);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await queue.drainFinalizers();

      const finalizedRow = (await queue.getRequest(id));
      expect(finalizedRow?.merge_finalized_at).not.toBeNull();
      expect(JSON.parse(finalizedRow?.merge_finalizer_state ?? "{}").archive_worker_threads).toMatchObject({ state, attempts: 3 });
      expect(archiveCalls).toBe(3);
      const finalized = eventsFor(events, id, "request:finalized");
      expect(finalized).toHaveLength(1);
      expect((finalized[0].data as { steps: Array<{ name: string; state: string }> }).steps.find((step) => step.name === "archive_worker_threads"))
        .toMatchObject({ state });
    } finally {
      vi.useRealTimers();
      (await queue.dispose());
      db.close();
    }
  });

  it("finalizes on the 15-minute check a merge whose finalizer was never enqueued, and reports it", async () => {
    const db = createMigratedDb();
    const events = recordDaemonEvents();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const queue = new RequestQueue({ db, hookManager: createNoopHookManager() });
    const finalized = () => (db.prepare("SELECT merge_finalized_at FROM requests WHERE id = ?").get(id) as { merge_finalized_at: number | null }).merge_finalized_at;
    let id = "";
    try {
      await (queue as unknown as { startupRecovery: Promise<void> }).startupRecovery;
      id = await submitSuccessfulRequest(queue);
      const finalizers = (queue as unknown as { finalizerQueue: { enqueue(id: string): boolean } }).finalizerQueue;
      const lost = vi.spyOn(finalizers, "enqueue").mockReturnValue(false);
      await completeFixturePublication(queue, id);
      await waitUntil(() => lost.mock.calls.length > 0, "the lost enqueue");
      lost.mockRestore();
      await vi.advanceTimersByTimeAsync(14 * 60_000);
      expect(finalized()).toBeNull();
      expect(backstopRecoveries(events)).toEqual([]);

      await vi.advanceTimersByTimeAsync(60_000);
      await waitUntil(finalized, "the backstop finalization");
      expect(backstopRecoveries(events)).toEqual([{ job: "finalizer", request_id: id }]);
      expect(openDaemonIncident(db, "request-backstop/finalizer")).not.toBeNull();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      (await queue.dispose());
      db.close();
    }
  });

  it("leaves to its own finalization a merge the 15-minute check finds between completion and enqueue", async () => {
    const db = createMigratedDb();
    const events = recordDaemonEvents();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const queue = new RequestQueue({ db, hookManager: createNoopHookManager() });
    const row = (id: string) => db.prepare("SELECT status, merge_finalized_at FROM requests WHERE id = ?").get(id) as { status: string; merge_finalized_at: number | null };
    try {
      await (queue as unknown as { startupRecovery: Promise<void> }).startupRecovery;
      const id = await submitSuccessfulRequest(queue);
      const internals = queue as unknown as { successfulMergeEvidenceFailure(request: { id: string }): Promise<unknown>; runBackstop(): Promise<void> };
      const evidenceFailure = internals.successfulMergeEvidenceFailure.bind(queue);
      const held = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      let holding = true;
      vi.spyOn(internals, "successfulMergeEvidenceFailure").mockImplementation(async request => {
        if (holding && request.id === id && row(id).status === "completed") {
          holding = false;
          entered.resolve();
          await held.promise;
        }
        return evidenceFailure(request);
      });
      const backstops: Array<Promise<void>> = [];
      const runBackstop = internals.runBackstop.bind(queue);
      vi.spyOn(internals, "runBackstop").mockImplementation(() => { const check = runBackstop(); backstops.push(check); return check; });
      const publication = completeFixturePublication(queue, id);
      await entered.promise;
      expect(row(id).merge_finalized_at).toBeNull();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(backstops).toHaveLength(1);
      await backstops[0];
      held.resolve();
      await publication;
      await waitUntil(() => row(id).merge_finalized_at, "the merge's own finalization");
      expect(backstopRecoveries(events)).toEqual([]);
      expect(openDaemonIncident(db, "request-backstop/finalizer")).toBeNull();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      (await queue.dispose());
      db.close();
    }
  });

  it("resumes only the unfinished steps after a crash and rebuilds the payload from persisted outputs", async () => {
    const db = createMigratedDb();
    const archived: string[] = [];
    const events: SseEvent[] = [];
    const first = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false });
    const id = await submitSuccessfulRequest(first);
    await completeFixturePublication(first, id);
    await first.drainFinalizers();
    (await first.dispose());
    db.prepare("UPDATE requests SET merge_finalized_at = NULL, merge_finalizer_state = ? WHERE id = ?").run(
      JSON.stringify({
        revalidate_pending: { state: "done", attempts: 1, at: 0 },
        auto_dismiss_duplicates: { state: "done", attempts: 1, at: 0 },
        archive_worker_threads: { state: "pending", attempts: 1, error: "boom", at: 0 },
      }),
      id,
    );
    insertCodexWorkUnit(db, "wu-crash", id, "thread-crash", "resolved");

    const recovered = new RequestQueue({
      db,
      broadcast: (event) => events.push(event),
    });
    controlledFinalStep(recovered, async () => { archived.push("thread-crash"); });
    try {
      await waitUntil(async () => (await recovered.getRequest(id))?.merge_finalized_at, "the startup sweep to finalize");
      await recovered.drainFinalizers();
      expect(archived).toEqual(["thread-crash"]);
      expect(JSON.parse((await recovered.getRequest(id))?.merge_finalizer_state ?? "{}").archive_worker_threads.state)
        .toBe("done");
      expect(eventsFor(events, id, "request:finalized")[0].data).toMatchObject({
        resolved_work_unit_ids: ["wu-crash"],
        archived_thread_count: 1,
      });
    } finally {
      (await recovered.dispose());
      db.close();
    }
  });

  it("bounds finalizer admission and accepts overflow after the first batch drains", async () => {
    const db = createMigratedDb();
    const owner = new RequestQueue({ db, backgroundMaintenance: false });
    try {
      type Queue = { enqueue(id: string): boolean; drain(): Promise<void> };
      const QueueClass = (owner as unknown as {
        finalizerQueue: { constructor: new (run: (id: string) => Promise<void>) => Queue };
      }).finalizerQueue.constructor;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const processed: string[] = [];
      const queue = new QueueClass(async (id) => { await gate; processed.push(id); });
      const overflow: string[] = [];
      for (let n = 0; n < 40; n++) if (!queue.enqueue(String(n))) overflow.push(String(n));
      expect(overflow.length).toBeGreaterThan(0);
      release();
      await queue.drain();
      for (const id of overflow) expect(queue.enqueue(id)).toBe(true);
      await queue.drain();
      expect(processed).toHaveLength(40);
      expect(new Set(processed).size).toBe(40);
    } finally {
      (await owner.dispose());
      db.close();
    }
  });
});

describe("work-unit resolution on merge", () => {
  it("resolves only the units a merge delivered by a recorded relationship", async () => {
    const now = 10_000;
    const repo = createRequestCheckRepo();
    const rp = fs.realpathSync(repo);
    const repoId = path.basename(repo);
    const db = createMigratedDb();
    try {
      const project = createLedgerProject(db, repo);
      const closedIssue = createLedgerIssue(db, project.project.id, "closed1", "Closed lane");
      const keptIssue = createLedgerIssue(db, project.project.id, "kept123", "Kept-open lane");
      registerWorkRepo(db, repo);
      const head = "integration/batch";
      const forkPoint = git(repo, ["rev-parse", "main"]);

      // The b0ce8f41 case: a lane forked from an ancestor of the merge, whose
      // scanner snapshot predates its first commit. It never reaches the head.
      git(repo, ["commit", "--allow-empty", "-m", "advance main"]);
      git(repo, ["branch", "feature/forked", forkPoint]);
      git(repo, ["checkout", "feature/forked"]);
      writeFile(repo, "forked.txt", "forked\n");
      git(repo, ["add", "."]);
      git(repo, ["commit", "-m", "forked work"]);
      git(repo, ["checkout", "main"]);

      const merged = ["reg-live", "reg-snap", "reg-abandoned", "reg-nested", "reg-open", "reg-ahead", "reg-other-request", "unregistered", "named-abandoned", "kept", "named-gone"];
      const tips: Record<string, string> = {};
      for (const name of merged) {
        commitOnBranch(repo, `feature/${name}`, { [`${name}.txt`]: `${name}\n` });
        tips[name] = git(repo, ["rev-parse", `feature/${name}`]);
      }
      git(repo, ["checkout", "-b", head, "main"]);
      for (const name of merged) git(repo, ["merge", "--no-ff", `feature/${name}`, "-m", `merge ${name}`]);
      const mergeHead = git(repo, ["rev-parse", head]);
      git(repo, ["checkout", "feature/reg-ahead"]);
      writeFile(repo, "reg-ahead-more.txt", "more\n");
      git(repo, ["add", "."]);
      git(repo, ["commit", "-m", "work after the integration merge"]);
      git(repo, ["checkout", "main"]);
      // Integration cleanup deleted these lanes; only reg-snap left a scanner snapshot.
      git(repo, ["branch", "-D", "feature/reg-snap"]);
      git(repo, ["branch", "-D", "feature/named-gone"]);

      const insertBranch = db.prepare("INSERT INTO branches (repo_root, branch, last_commit_hash) VALUES (?, ?, ?)");
      insertBranch.run(rp, "feature/reg-snap", tips["reg-snap"]);
      insertBranch.run(rp, "feature/reg-ahead", tips["reg-ahead"]);
      insertBranch.run(rp, "feature/forked", forkPoint);
      const insertUnit = db.prepare(
        `INSERT INTO work_units (id, issue_id, ledger_issue_id, repo_id, branch, parent_branch, kind, state, request_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'partition', ?, ?, ?)`,
      );
      const unit = (id: string, branch: string, state: string, extra: { parent?: string; ledgerIssue?: string; request?: string } = {}) =>
        insertUnit.run(id, `${id}-issue`, extra.ledgerIssue ?? null, repoId, branch, extra.parent ?? null, state, extra.request ?? null, now);
      unit("wu-head", head, "committed");
      unit("wu-reg-live", "feature/reg-live", "committed", { parent: head });
      unit("wu-reg-snap", "feature/reg-snap", "committed", { parent: head });
      unit("wu-reg-abandoned", "feature/reg-abandoned", "abandoned", { parent: head });
      unit("wu-reg-nested", "feature/reg-nested", "committed", { parent: "feature/reg-live" });
      unit("wu-reg-open", "feature/reg-open", "open", { parent: head });
      unit("wu-reg-ahead", "feature/reg-ahead", "committed", { parent: head });
      unit("wu-unregistered", "feature/unregistered", "committed");
      unit("wu-forked", "feature/forked", "committed");
      unit("wu-named-abandoned", "feature/named-abandoned", "abandoned", { ledgerIssue: closedIssue.id });
      unit("wu-kept", "feature/kept", "committed", { ledgerIssue: keptIssue.id });
      unit("wu-named-gone", "feature/named-gone", "committed", { ledgerIssue: closedIssue.id });
      unit("wu-reg-other-request", "feature/reg-other-request", "committed", { parent: head, request: "other-request" });

      const queue = new RequestQueue({
        executor: async (options) => publishFixtureExecution(queue, options),
        db,
        now: () => now,
      });
      const request = (await queue.submit({ ...REQUEST_MERGE_REVIEW,
        type: "merge",
        command: `mandible auth merge ${head} --into main`,
        title: "Merge integration",
        repo: repoId,
        cwd: rp,
        target_repo_root: rp,
        base_branch: "main",
        head_branch: head,
        merge_head_sha: mergeHead,
        issue_closures: [closedIssue.id],
        actions: [
          { kind: "issue_close", target_issue_ref: closedIssue.id, payload: {} },
          { kind: "issue_keep_open", target_issue_ref: keptIssue.id, payload: { remainder: "More to do" } },
        ],
        execution_mode: "daemon",
      }));
      await awaitFixtureResolution(queue, request.id, async () => {
        await approveFixtureRequest(queue, request.id);
        await waitForStatus(queue, request.id, "completed");
      });
      await queue.drainFinalizers();

      const states = Object.fromEntries((db.prepare("SELECT id, state, request_id FROM work_units ORDER BY id").all() as Array<{ id: string; state: string; request_id: string | null }>)
        .map(row => [row.id, row.state === "resolved" ? row.request_id === request.id ? "resolved" : `resolved by ${row.request_id}` : row.state]));
      expect(states).toEqual({
        "wu-head": "resolved",
        "wu-reg-live": "resolved",
        "wu-reg-snap": "resolved",
        "wu-reg-abandoned": "resolved",
        "wu-reg-nested": "resolved",
        "wu-reg-open": "open",
        "wu-reg-ahead": "committed",
        "wu-reg-other-request": "committed",
        "wu-unregistered": "committed",
        "wu-forked": "committed",
        "wu-named-abandoned": "resolved",
        "wu-kept": "resolved",
        "wu-named-gone": "resolved",
      });
      (await queue.dispose());
    } finally {
      db.close();
    }
  });

  it.each([[0, 1], [1, 0]])("leaves the other repository's delivery unit of a closed issue in its request's custody (repo %i merges first)", async (first, second) => {
    const db = createMigratedDb();
    const operator = getOperator(db)!;
    const branch = "feature/shared-name";
    const repos = [createRequestCheckRepo(), createRequestCheckRepo()].map(repo => fs.realpathSync(repo));
    const projects = repos.map(repo => createLedgerProject(db, repo).project);
    const issue = createLedgerIssue(db, projects[0]!.id, "two1234", "Work in two repos");
    const store = new LedgerStore(db);
    const queue = new RequestQueue({
      executor: async (options) => publishFixtureExecution(queue, options),
      db,
    });
    const land = async (id: string) => {
      await awaitFixtureResolution(queue, id, async () => {
        await approveFixtureRequest(queue, id);
        await waitForStatus(queue, id, "completed");
      });
      await queue.drainFinalizers();
    };
    const units = () => db.prepare("SELECT id, state, request_id, landed_commit FROM work_units ORDER BY id").all();
    const closureStates = (id: string) => queue.listActions(id).filter(action => action.kind === "issue_close").map(action => action.state);
    try {
      const requests: MandibleRequest[] = [];
      for (const [index, repo] of repos.entries()) {
        registerWorkRepo(db, repo);
        commitOnBranch(repo, branch, { [`part-${index}.txt`]: `${index}\n` });
        db.prepare(
          `INSERT INTO work_units (id, issue_id, ledger_issue_id, repo_id, branch, kind, state, created_at, activated_at,
             owner_user_id, custody_generation)
           VALUES (?, 'two1234', ?, ?, ?, 'solo', 'committed', 1, 1, ?, 1)`,
        ).run(`wu-${index}`, issue.id, projects[index]!.project_key, branch, operator.id);
      }
      for (const [index, repo] of repos.entries()) {
        // As `mandible request merge --closes-issue` sends it, with the custody the merge route requires.
        requests.push(await queue.submit({ ...REQUEST_MERGE_REVIEW,
          type: "merge",
          command: `mandible auth merge ${branch} --into main`,
          title: `Merge part ${index}`,
          repo: projects[index]!.project_key,
          cwd: repo,
          target_repo_root: repo,
          base_branch: "main",
          head_branch: branch,
          merge_head_sha: git(repo, ["rev-parse", branch]),
          require_delivery_custody: true,
          issue_references: null,
          issue_closures: ["two1234"],
          actions: [{ kind: "issue_close", target_issue_ref: "two1234", payload: {} }],
          execution_mode: "daemon",
        }, operator.id));
      }
      expect(requests.map(request => request.custody_work_unit_id)).toEqual(["wu-0", "wu-1"]);
      // The CLI once also sent --closes-issue refs as legacy `issues`, which linked every request as resolving the issue.
      for (const request of requests) linkRequestToLedgerIssue(db, { request_id: request.id, issue_ref: issue.id, link_type: "resolves" });

      await land(requests[first]!.id);
      expect(units()).toContainEqual({ id: `wu-${second}`, state: "committed", request_id: requests[second]!.id, landed_commit: null });
      expect(units()).toContainEqual(expect.objectContaining({ id: `wu-${first}`, state: "resolved", request_id: requests[first]!.id }));
      expect(closureStates(requests[first]!.id)).toEqual(["skipped_held"]);
      expect(store.getIssue(issue.id).status).toBe("open");
      expect((await queue.getRequest(requests[second]!.id))?.status).toBe("pending");

      await land(requests[second]!.id);
      expect(units()).toEqual([0, 1].map(index => expect.objectContaining({ id: `wu-${index}`, state: "resolved", request_id: requests[index]!.id })));
      expect(closureStates(requests[second]!.id)).toEqual(["applied"]);
      expect(store.getIssue(issue.id).status).toBe("closed");
    } finally {
      await queue.dispose();
      db.close();
    }
  });

  it("recovers a same-head work unit abandoned before successful Stage 2 finalization", async () => {
    const db = createMigratedDb();
    const events: SseEvent[] = [];
    const queue = new RequestQueue({ db, broadcast: (event) => events.push(event) });
    try {
      const id = await submitSuccessfulRequest(queue, { issue_closures: ["issue-raced"] });
      const insert = db.prepare(
        `INSERT INTO work_units (id, issue_id, repo_id, branch, kind, state, created_at)
         VALUES (?, ?, ?, ?, 'solo', 'abandoned', 0)`,
      );
      insert.run("wu-raced", "issue-raced", "finalizer-repo", "feature/x");
      insert.run("wu-other-repo", "issue-other", "other-repo", "feature/x");
      insert.run("wu-same-issue-old-branch", "issue-raced", "finalizer-repo", "feature/old");

      await completeFixturePublication(queue, id);
      await queue.drainFinalizers();

      expect(db.prepare("SELECT state, request_id, resolved_at FROM work_units WHERE id = 'wu-raced'").get())
        .toEqual({ state: "resolved", request_id: id, resolved_at: expect.any(Number) });
      expect((eventsFor(events, id, "request:finalized")[0].data as { resolved_work_unit_ids: string[] })
        .resolved_work_unit_ids).toContain("wu-raced");
      expect(db.prepare("SELECT state FROM work_units WHERE id = 'wu-other-repo'").get())
        .toEqual({ state: "abandoned" });
      expect(db.prepare("SELECT state, request_id FROM work_units WHERE id = 'wu-same-issue-old-branch'").get())
        .toEqual({ state: "abandoned", request_id: null });
    } finally {
      (await queue.dispose());
      db.close();
    }
  });

  it("does not replay finalized same-branch merge finalizers against newer pending requests on restart", async () => {
    let now = 1000;
    const db = createMigratedDb();
    const repo = createRequestCheckRepo();
    commitOnBranch(repo, "integration/reused", { "first.txt": "first\n" });
    const firstHead = git(repo, ["rev-parse", "integration/reused"]);
    registerWorkRepo(db, repo);
    const submitWave = async (queue: RequestQueue, title: string) => (await queue.submit({ ...REQUEST_MERGE_REVIEW,
      type: "merge",
      command: "mandible auth merge integration/reused --into main",
      title,
      repo: path.basename(repo),
      cwd: repo,
      base_branch: "main",
      head_branch: "integration/reused",
      merge_head_sha: git(repo, ["rev-parse", "integration/reused"]),
      execution_mode: "daemon",
    }));
    const queue = new RequestQueue({ executor: async (options) => publishFixtureExecution(queue, options), db, now: () => now });
    const completed = (await submitWave(queue, "First wave"));
    await awaitFixtureResolution(queue, completed.id, async () => {
      await approveFixtureRequest(queue, completed.id);
      await waitForStatus(queue, completed.id, "completed");
    });
    await queue.drainFinalizers();
    (await queue.dispose());

    // The first merge's finalizer removes the merged branch; the second wave reuses its name.
    git(repo, ["checkout", "-B", "integration/reused", firstHead]);
    writeFile(repo, "second.txt", "second\n");
    git(repo, ["add", "second.txt"]);
    git(repo, ["commit", "-m", "second wave"]);
    git(repo, ["checkout", "main"]);
    now = 2000;
    const secondQueue = new RequestQueue({ db, now: () => now });
    const pending = (await submitWave(secondQueue, "Second wave"));
    (await secondQueue.dispose());

    now = 3000;
    const restarted = new RequestQueue({ db, now: () => now });
    try {
      expect((await restarted.getRequest(completed.id))?.merge_finalized_at).toBe(1000);
      expect((await restarted.getRequest(pending.id))).toMatchObject({ status: "pending", error: null });
    } finally {
      (await restarted.dispose());
      db.close();
    }
  });

  it.each(["same", "different"] as const)(
    "leaves unverified historical completion and its %s-head pending sibling unchanged",
    async (headKind) => {
      const db = createMigratedDb();
      const oldHead = "a".repeat(40);
      const pendingHead = headKind === "same" ? oldHead : "b".repeat(40);
      db.prepare(`INSERT INTO requests (
        id, type, command, title, repo, base_branch, head_branch, merge_head_sha,
        status, created_at, updated_at, resolved_at, expires_at, exit_code, output,
        execution_mode, files_changed, additions, deletions
      ) VALUES ('history', 'merge', 'mandible auth merge feature/reused --into main',
        'Historical completion', 'repo', 'main', 'feature/reused', ?,
        'completed', 100, 1000, 1000, 10000, 0, 'ok', 'remote', 0, 0, 0)`).run(oldHead);
      db.prepare(`INSERT INTO requests (
        id, type, command, title, repo, base_branch, head_branch, merge_head_sha,
        status, created_at, updated_at, expires_at, output, execution_mode,
        files_changed, additions, deletions
      ) VALUES ('pending', 'merge', 'mandible auth merge feature/reused --into main',
        'Pending sibling', 'repo', 'main', 'feature/reused', ?,
        'pending', 900, 900, 10000, '', 'remote', 0, 0, 0)`).run(pendingHead);
      const queue = new RequestQueue({ db, now: () => 2000 });
      try {
        await queue.drainFinalizers();
        expect((await queue.getRequest("history"))).toMatchObject({ status: "completed", merge_finalized_at: null });
        expect((await queue.getRequest("pending")))
          .toMatchObject({ status: "pending", error: null, superseded_by_request_id: null });
      } finally {
        (await queue.dispose());
        db.close();
      }
    },
  );
});
