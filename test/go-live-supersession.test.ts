import { approvePausedFixtureRequest, completeFixturePublication, createRequestCheckRepo, commitOnBranch, git, registerWorkRepo, REQUEST_MERGE_REVIEW } from "./helpers/request-queue-fixtures.js";

import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RequestQueue } from "../src/request-queue.js";
import { RequestHookManager, type RuntimeHandoffClient, type RuntimeHandoffJournal } from "../src/request-hooks.js";
import { MANDIBLE_REBUILD_HOOK_ID } from "../src/runtime-build-scope.js";
import type { Db } from "../src/db.js";
import { addAttributionEvidence, getOperator } from "../src/users/store.js";
import { openDaemonIncident, raiseDaemonIncident } from "../src/operational-incidents.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";
import { waitUntil } from "./helpers/wait-until.js";
import { LedgerStore } from "../src/ledger/store.js";
import { SYSTEM_ACTOR, createLedgerIssue, createLedgerProject, createMigratedDb } from "./helpers/ledger-fixtures.js";

const tempDirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const recovery = (db: Db) => ({ mode: "verify-current" as const,
  actor: { user_id: getOperator(db)!.id, evidence_method: "local_socket" as const, authority_path: "operator" as const } });

function fixture() {
  const db = createMigratedDb({ setGlobal: true, operator: { slug: "go-live-test", display_name: "Go-live test" }, now: 1 });
  const repoRoot = createRequestCheckRepo();
  tempDirs.push(repoRoot);
  registerWorkRepo(db, repoRoot);
  const project = createLedgerProject(db, repoRoot, { defaultBranch: "main", remoteUrl: "" });
  const issue = (alias: string) => createLedgerIssue(db, { project_id: project.project.id, title: `Delivered ${alias}`, kind: "feature", alias });
  return { db, repoRoot, issue };
}

/** A rebuild hook row in the given state, as a self-update records it. */
function rebuild(db: Db, requestId: string, state: "complete" | "failed" | "retired" | "pending", finishedAt = Date.now()) {
  db.prepare(`INSERT OR REPLACE INTO request_hook_executions (id, request_id, hook_id, hook_label, command, command_digest, position, required,
      state, attempts, max_attempts, exit_code, output, attempt_history, started_at, finished_at, created_at, updated_at)
    VALUES (?, ?, ?, 'Rebuild', 'rebuild', ?, 0, 1, ?, 1, 1, ?, 'Terminal installed root changed.', '[]', 1, ?, 1, ?)`)
    .run(randomUUID(), requestId, MANDIBLE_REBUILD_HOOK_ID, "0".repeat(64), state, state === "complete" ? 0 : 1, finishedAt, finishedAt);
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * A self-update's runtime handoff that completed and was fenced, whose receipt
 * names an installed root a later install has since replaced: the hook row is
 * still pending and receipt verification can never succeed.
 */
function replacedHandoff(db: Db, requestId: string): RuntimeHandoffJournal {
  const executionId = randomUUID();
  const commandDigest = "c".repeat(64);
  db.prepare("DELETE FROM request_hook_executions WHERE request_id = ? AND hook_id = ?").run(requestId, MANDIBLE_REBUILD_HOOK_ID);
  db.prepare(`INSERT INTO request_hook_executions (id, request_id, hook_id, command, command_digest, state, attempts, exit_code, output, created_at, updated_at)
    VALUES (?, ?, ?, 'rebuild', ?, 'pending', 1, 75, ?, 1, 1)`).run(executionId, requestId, MANDIBLE_REBUILD_HOOK_ID, commandDigest, `MANDIBLE_RUNTIME_HANDOFF_PENDING:${"a".repeat(64)}`);
  const binding = { requestId, executionId, hookId: MANDIBLE_REBUILD_HOOK_ID, commandDigest, root: "/fixture" };
  const publication = { schema: "mandible-runtime-publication@1", ...binding };
  const digest = sha256(JSON.stringify(publication));
  const evidence = addAttributionEvidence(db, { evidence_method: "credential_signature", details: { runtime_publication: publication, runtime_publication_digest: digest } });
  const receipt = { schema: "mandible-runtime-receipt@2", bindingDigest: "a".repeat(64), attemptId: "attempt",
    installed: { root: "/Applications/Mandible.app", identity: { dev: 1, ino: 5509928 } } };
  return { schema: "mandible-runtime-handoff@1", binding: { ...binding, publicationEvidence: { evidenceId: evidence.id, digest } },
    bindingDigest: receipt.bindingDigest, phase: "complete", cleanup: { state: "pending" },
    attempt: { id: "attempt", actor: {}, enteredAt: 1, deadline: 2, state: "complete", effects: {}, receipt,
      receiptDigest: sha256(JSON.stringify(receipt)), fence: { fencedAt: 1, reason: "terminal-completion" } } } as unknown as RuntimeHandoffJournal;
}

/** Handoff runtime whose receipts all name a replaced root; cleanup records each journal it ran for. */
function replacedRootRuntime(journals: Map<string, RuntimeHandoffJournal>) {
  const cleaned: string[] = [];
  const client: RuntimeHandoffClient = {
    readRuntimeHandoff: (_home, requestId) => journals.get(requestId) ?? null,
    readRuntimeHandoffPhase: (_home, requestId) => journals.get(requestId)?.phase,
    verifyRuntimeHandoffReceipt: async () => { throw new Error("Terminal installed root changed."); },
    acknowledgeRuntimeHandoff: async () => { throw new Error("A replaced handoff is never acknowledged."); },
    runtimeHandoffNeedsAcknowledgment: () => false,
    scheduleRuntimeHandoffCleanup: async journal => {
      cleaned.push(journal.binding.requestId);
      journal.cleanup = { state: "complete" };
      return { cleanup: "complete" };
    },
    runtimeHandoffCleanupWake: () => "unchanged",
    retireFailedRuntimeHandoff: () => { throw new Error("A replaced handoff is never retired."); },
  };
  return { client, cleaned };
}

async function merge(queue: RequestQueue, repoRoot: string, branch: string, actions: Array<{ target: string }>, before?: (id: string) => void) {
  commitOnBranch(repoRoot, `feature/${branch}`, { [`${branch}.txt`]: `${branch}\n` });
  const request = await queue.submit({ ...REQUEST_MERGE_REVIEW, type: "merge", command: `mandible auth merge feature/${branch} --into main`,
    title: branch, cwd: repoRoot, repo: path.basename(repoRoot), execution_mode: "daemon", base_branch: "main",
    head_branch: `feature/${branch}`, merge_head_sha: git(repoRoot, ["rev-parse", `feature/${branch}`]),
    actions: actions.map(({ target }) => ({ kind: "issue_close" as const, target_issue_ref: target, payload: {} })) });
  before?.(request.id);
  await approvePausedFixtureRequest(queue, request.id);
  await completeFixturePublication(queue, request.id);
  await queue.drainFinalizers();
  return request.id;
}

describe("superseded go-live", () => {
  it("settles a predecessor's withheld closures at startup from an already verified successor, and recover reports it", async () => {
    const { db, repoRoot, issue } = fixture();
    let queue: RequestQueue | undefined;
    try {
      const open = issue("open1");
      const closedByHand = issue("hand1");
      const store = new LedgerStore(db);
      queue = new RequestQueue({ db, hookManager: new RequestHookManager(db), backgroundMaintenance: false });
      const predecessor = await merge(queue, repoRoot, "pred", [{ target: open.short_id }, { target: closedByHand.short_id }],
        id => rebuild(db, id, "failed"));
      expect(queue.listActions(predecessor).map(action => action.state)).toEqual(["staged", "staged"]);
      store.setIssueStatus(closedByHand.id, "closed", "delivered", { actor_type: "system", actor_id: null, ...SYSTEM_ACTOR }, "mandible");
      const successor = await merge(queue, repoRoot, "succ", []);
      rebuild(db, successor, "complete");
      await queue.dispose();

      queue = new RequestQueue({ db, hookManager: new RequestHookManager(db), backgroundMaintenance: true });
      await (queue as unknown as { startupRecovery: Promise<void> }).startupRecovery;

      expect(store.getIssue(open.id)).toMatchObject({ status: "closed", resolution: "delivered" });
      const actions = queue.listActions(predecessor);
      expect(actions.map(action => action.state)).toEqual(["applied", "applied"]);
      expect(actions[1].outcome_detail).toContain("already closed");
      expect(queue.convergenceForRequest(predecessor)).toMatchObject({ state: "complete", superseded_by: { successor_request_id: successor } });

      const recovered = await queue.retryHookConvergence(predecessor, undefined, recovery(db));
      expect(recovered.supersession).toMatchObject({ successor_request_id: successor,
        settled: [{ target_issue_ref: open.short_id, state: "applied" }, { target_issue_ref: closedByHand.short_id, state: "applied" }] });
    } finally { await queue?.dispose(); db.close(); }
  });

  it("settles a retired predecessor as soon as a containing successor converges", async () => {
    const { db, repoRoot, issue } = fixture();
    let queue: RequestQueue | undefined;
    try {
      const target = issue("retired1");
      queue = new RequestQueue({ db, hookManager: new RequestHookManager(db), backgroundMaintenance: false });
      const predecessor = await merge(queue, repoRoot, "retired", [{ target: target.short_id }], id => rebuild(db, id, "retired"));
      expect(new LedgerStore(db).getIssue(target.id).status).toBe("open");
      await merge(queue, repoRoot, "live", [], id => rebuild(db, id, "complete"));
      expect(new LedgerStore(db).getIssue(target.id)).toMatchObject({ status: "closed", resolution: "delivered" });
      expect(queue.listActions(predecessor)[0].outcome_detail).toContain("Settled by the verified go-live");
    } finally { await queue?.dispose(); db.close(); }
  });

  it("ends a replaced handoff whose request has no withheld actions, cleaning it up and resolving its stuck incident", async () => {
    vi.stubEnv("MANDIBLE_HOME", fs.mkdtempSync(path.join(testRuntimeRoot, "replaced-handoff-")));
    const { db, repoRoot } = fixture();
    let queue: RequestQueue | undefined;
    try {
      queue = new RequestQueue({ db, hookManager: new RequestHookManager(db), backgroundMaintenance: false });
      const predecessor = await merge(queue, repoRoot, "replaced", []);
      const successor = await merge(queue, repoRoot, "replacing", []);
      rebuild(db, successor, "complete");
      await queue.dispose();
      const journals = new Map([[predecessor, replacedHandoff(db, predecessor)]]);
      const task = `runtime-handoff-reconcile/${predecessor}`;
      raiseDaemonIncident(db, { task, exitClass: "runner" });

      const runtime = replacedRootRuntime(journals);
      queue = new RequestQueue({ db, hookManager: new RequestHookManager(db, { handoffClient: runtime.client }), backgroundMaintenance: true });
      await (queue as unknown as { startupRecovery: Promise<void> }).startupRecovery;

      expect(queue.convergenceForRequest(predecessor)).toMatchObject({ state: "complete", superseded_by: { successor_request_id: successor } });
      await waitUntil(() => runtime.cleaned.length > 0, "the replaced handoff's cleanup to run");
      expect(runtime.cleaned).toEqual([predecessor]);
      expect(openDaemonIncident(db, task)).toBeNull();
      expect(db.prepare("SELECT state FROM request_hook_executions WHERE request_id = ? AND hook_id = ?").get(predecessor, MANDIBLE_REBUILD_HOOK_ID))
        .toEqual({ state: "pending" });
    } finally { await queue?.dispose(); db.close(); }
  });

  it("keeps a replaced handoff stuck, without cleanup, when the live version does not contain its merge", async () => {
    vi.stubEnv("MANDIBLE_HOME", fs.mkdtempSync(path.join(testRuntimeRoot, "uncontained-handoff-")));
    const { db, repoRoot } = fixture();
    let queue: RequestQueue | undefined;
    try {
      queue = new RequestQueue({ db, hookManager: new RequestHookManager(db), backgroundMaintenance: false });
      const earlier = await merge(queue, repoRoot, "earlier", []);
      const later = await merge(queue, repoRoot, "later", []);
      rebuild(db, earlier, "complete", Date.now() + 60_000);
      await queue.dispose();
      const journals = new Map([[later, replacedHandoff(db, later)]]);

      const runtime = replacedRootRuntime(journals);
      queue = new RequestQueue({ db, hookManager: new RequestHookManager(db, { handoffClient: runtime.client }), backgroundMaintenance: true });
      await (queue as unknown as { startupRecovery: Promise<void> }).startupRecovery;
      await queue.resumeHookConvergence();

      expect(queue.convergenceForRequest(later).superseded_by).toBeUndefined();
      expect(openDaemonIncident(db, `runtime-handoff-reconcile/${later}`)).not.toBeNull();
      expect(runtime.cleaned).toEqual([]);
    } finally { await queue?.dispose(); db.close(); }
  });

  it("keeps refusing recovery, saying why, when the live version does not contain the merge", async () => {
    const { db, repoRoot, issue } = fixture();
    let queue: RequestQueue | undefined;
    try {
      const target = issue("later1");
      queue = new RequestQueue({ db, hookManager: new RequestHookManager(db), backgroundMaintenance: false });
      const earlier = await merge(queue, repoRoot, "earlier", []);
      const later = await merge(queue, repoRoot, "later", [{ target: target.short_id }], id => rebuild(db, id, "failed"));
      // The earlier merge went live only after the later one had merged.
      rebuild(db, earlier, "complete", Date.now() + 60_000);
      await expect(queue.retryHookConvergence(later, undefined, recovery(db)))
        .rejects.toMatchObject({ code: "recovery_refused", message: expect.stringContaining(`went live through request ${earlier.slice(0, 8)}`) });
      expect(queue.listActions(later)[0].state).toBe("staged");
      expect(new LedgerStore(db).getIssue(target.id).status).toBe("open");
    } finally { await queue?.dispose(); db.close(); }
  });
});
