import { withRequestOrigin } from "../src/request-origin.js";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { REQUEST_COMMAND_REVIEW, REQUEST_MERGE_REVIEW } from "./helpers/request-queue-fixtures.js";
import { approvePausedFixtureRequest, completeFixturePublication, seedHistoricalRequestCompletion, createRequestCheckRepo, commitOnBranch, git, registerWorkRepo } from "./helpers/request-queue-fixtures.js";
import { createNoopHookManager } from "./helpers/noop-hook-manager.js";

import fs from "node:fs";

import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RequestQueue, RequestQueueError } from "../src/request-queue.js";
import { listRequestActions, normalizeRequestActionInput } from "../src/request-actions.js";
import type { Db } from "../src/db.js";
import { getLedgerIssueHead } from "../src/ledger/issue-heads.js";
import { systemAction } from "../src/identity/resolver.js";
import { LedgerStore } from "../src/ledger/store.js";
import { registerRequestRoutes } from "../src/routes/request.js";
import { Router } from "../src/server.js";
import { PRODUCTION_EFFECTS } from "../src/security/effect-policy.js";
import { addCredential, getOperator } from "../src/users/store.js";
import {
  SYSTEM_ACTOR,
  createLedgerIssue as createSharedLedgerIssue,
  createLedgerProject,
  createMigratedDb as createSharedMigratedDb,
} from "./helpers/ledger-fixtures.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createMigratedDb(): Db {
  return createSharedMigratedDb({
    // Route handlers in this file resolve state through the getDb() singleton.
    setGlobal: true,
    operator: { slug: "request-action-test", display_name: "Request Action Test" },
    now: 1,
  });
}

function actionRouter(db: Db): Router {
  const user = getOperator(db)!;
  return new Router({ clientAuth: { authenticate: () => ({ user_id: user.id, slug: user.slug,
    method: "local_socket", source: "local_socket", credential_id: null, effect_ceiling: PRODUCTION_EFFECTS }),
    mode: () => "strict", recordUnattributedWrite: () => undefined } });
}

function createLedgerIssue(db: Db, alias = "act123", branch?: string) {
  const repoRoot = createRequestCheckRepo();
  registerWorkRepo(db, repoRoot);
  if (branch) commitOnBranch(repoRoot, `feature/${branch}`, { [`${branch}.txt`]: `${branch}\n` });
  tempDirs.push(repoRoot);
  const project = createLedgerProject(db, repoRoot, { defaultBranch: "main", remoteUrl: "" });
  const issue = createSharedLedgerIssue(db, {
    project_id: project.project.id,
    title: "Request action target",
    kind: "feature",
    priority: "normal",
    actor_type: "agent",
    author_display: "Codex",
    alias,
  });
  return { repoRoot, issue };
}

async function submitActionMerge(queue: RequestQueue, payload: Parameters<RequestQueue['submit']>[0]) {
  const head = payload.command.match(/merge ([^ ]+)/)![1];
  return (await queue.submit({ ...REQUEST_MERGE_REVIEW,  ...payload, execution_mode: 'daemon', base_branch: 'main', head_branch: head,
    merge_head_sha: git(payload.cwd!, ['rev-parse', head]) }));
}

describe("request action schema", () => {
  it("rejects executable command fields in declarative Briefing promotion actions", () => {
    expect(() => normalizeRequestActionInput({
      kind: "briefing_group_promote",
      target_issue_ref: "policy-issue",
      payload: { group_ref: "group", expected_base_bundle_ref: "base", proposal_bundle_ref: "proposal",
        command: "rm -rf /" },
    })).toThrow(/unsupported field 'command'/);
  });

});

describe("a stored preview_teardown action", () => {
  it("is settled without effect, and no new one can be staged", async () => {
    expect(() => normalizeRequestActionInput({ kind: "preview_teardown", target_issue_ref: "", payload: { branch: "feature/x" } })).toThrow();
    const db = createMigratedDb();
    try {
      const { repoRoot, issue } = createLedgerIssue(db, "tear123", "tear");
      const queue = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false });
      vi.spyOn(queue as unknown as { applyDeferredLedgerActions(): Promise<void> }, "applyDeferredLedgerActions").mockResolvedValue();
      const request = await submitActionMerge(queue, {
        command: "mandible auth merge feature/tear --into main", title: "Stored teardown", cwd: repoRoot, type: "merge",
        actions: [{ kind: "comment_add", target_issue_ref: issue.id, payload: { body: "kept" } }],
      });
      await approvePausedFixtureRequest(queue, request.id);
      await completeFixturePublication(queue, request.id);
      await queue.drainFinalizers();
      await queue.dispose();
      db.prepare("UPDATE request_actions SET kind = 'preview_teardown', payload = '{}' WHERE request_id = ?").run(request.id);
      const restarted = new RequestQueue({ db, hookManager: createNoopHookManager() });
      await (restarted as unknown as { startupRecovery: Promise<void> }).startupRecovery;
      expect(listRequestActions(db, request.id)).toMatchObject([{ kind: "preview_teardown", state: "skipped_stale" }]);
      await restarted.dispose();
    } finally { db.close(); }
  });
});

describe("request action execution", () => {
  it("applies staged actions once in ordinal order when a merge succeeds", async () => {
    const db = createMigratedDb();
    try {
      const { repoRoot, issue } = createLedgerIssue(db, "exec123", "exec");
      let now = 10_000;
      const queue = new RequestQueue({ db, now: () => now });
      const request = (await submitActionMerge(queue, {
        type: "merge",
        command: "mandible auth merge feature/exec --into main",
        title: "Execute staged actions",
        cwd: repoRoot,
        repo: path.basename(repoRoot),
        execution_mode: "remote",
        actions: [
          { kind: "comment_add", target_issue_ref: issue.short_id, payload: { body: "Closeout comment" } },
          { kind: "tag_add", target_issue_ref: issue.short_id, payload: { tag: "verified" } },
          { kind: "worker_status_set", target_issue_ref: issue.short_id, payload: { value: "done" } },
          { kind: "checkpoint_add", target_issue_ref: issue.short_id, payload: { kind: "handoff", payload: { ok: true } } },
          { kind: "issue_close", target_issue_ref: issue.short_id, payload: { reason_comment: "Merged cleanly" } },
        ],
      }));

      // Issue 08a5f04 (review F2) — canonical-command verification needs the
      // structured branches; the fixture cwd is not a git repo, so they are
      // recorded directly instead of via submit-time preflight.
      await approvePausedFixtureRequest(queue, request.id);
      now = 11_000;
      await completeFixturePublication(queue, request.id);

      const finalized = (await queue.getRequest(request.id))!;
      expect(db.prepare(
        "SELECT COUNT(*) AS count FROM request_merge_succeeded_facts WHERE request_id = ?",
      ).get(request.id)).toEqual({ count: 1 });
      const completionEvent = db.prepare(
        `SELECT actor_type, actor_user_id, evidence_method, evidence_id
         FROM ledger_events
         WHERE entity_type = 'request' AND entity_id = ? AND event_type = 'request.completed'
         LIMIT 1`,
      ).get(request.id);
      expect(completionEvent).toEqual({
        actor_type: "system",
        actor_user_id: systemAction().user_id,
        evidence_method: "credential_signature",
        evidence_id: finalized.execution_evidence_id,
      });
      const evidence = db.prepare("SELECT details_json FROM attribution_evidence WHERE id = ?")
        .get(finalized.execution_evidence_id) as { details_json: string };
      expect(JSON.parse(evidence.details_json)).toMatchObject({
        authorizer_user_id: finalized.approved_by_user_id,
        executor_user_id: systemAction().user_id,
        verified: true,
        authorization_evidence_method: "credential_signature",
      });
      const authorizationEvidenceId = JSON.parse(evidence.details_json)
        .authorization_evidence_id as string;
      expect(db.prepare("SELECT evidence_method FROM attribution_evidence WHERE id = ?")
        .get(authorizationEvidenceId)).toEqual({ evidence_method: "credential_signature" });

      expect(queue.listActions(request.id).map((action) => action.state)).toEqual([
        "applied",
        "applied",
        "applied",
        "applied",
        "applied",
      ]);
      expect(new LedgerStore(db).getIssue(issue.id)).toMatchObject({
        status: "closed",
        resolution: "delivered",
        worker_status: "done",
      });
      expect(
        db.prepare("SELECT tag FROM entity_tags WHERE entity_kind = 'issue' AND entity_id = ? AND tag = 'verified' AND deleted_at IS NULL")
          .get(issue.id),
      ).toEqual({ tag: "verified" });
      expect(
        db.prepare("SELECT body FROM ledger_comments WHERE issue_id = ? ORDER BY ordinal").all(issue.id),
      ).toEqual([{ body: "Closeout comment" }, { body: "Merged cleanly" }]);
      expect(
        db.prepare("SELECT kind FROM ledger_issue_checkpoints WHERE issue_id = ?").get(issue.id),
      ).toEqual({ kind: "handoff" });

      now = 12_000;
      const restarted = new RequestQueue({ db, now: () => now });
      try {
        (await restarted.getRequest(request.id));
        expect(
          db.prepare("SELECT COUNT(*) AS count FROM ledger_comments WHERE issue_id = ?").get(issue.id),
        ).toEqual({ count: 2 });
        expect(
          db.prepare("SELECT COUNT(*) AS count FROM ledger_issue_checkpoints WHERE issue_id = ?").get(issue.id),
        ).toEqual({ count: 1 });
        expect(db.prepare(
          "SELECT COUNT(*) AS count FROM request_merge_succeeded_facts WHERE request_id = ?",
        ).get(request.id)).toEqual({ count: 1 });
      } finally {
        (await restarted.dispose());
      }
    } finally {
      db.close();
    }
  });

  it("announces each applied action with the request's current action list", async () => {
    const db = createMigratedDb();
    try {
      const { repoRoot, issue } = createLedgerIssue(db, "live123", "live");
      const events: Array<{ event: string; data: unknown }> = [];
      const queue = new RequestQueue({ db, now: () => 30_000, broadcast: (event) => events.push(event) });
      const request = (await submitActionMerge(queue, {
        type: "merge",
        command: "mandible auth merge feature/live --into main",
        title: "Live action progress",
        cwd: repoRoot,
        repo: path.basename(repoRoot),
        execution_mode: "remote",
        actions: [
          { kind: "tag_add", target_issue_ref: issue.short_id, payload: { tag: "verified" } },
          { kind: "comment_add", target_issue_ref: issue.short_id, payload: { body: "Closeout" } },
        ],
      }));
      await approvePausedFixtureRequest(queue, request.id);
      await completeFixturePublication(queue, request.id);

      const announced = events
        .filter((event) => event.event === "request:updated")
        .map((event) => (event.data as { request: { id: string; actions?: Array<{ state: string }> } }).request)
        .filter((announcedRequest) => announcedRequest.id === request.id && announcedRequest.actions);
      expect(announced.map((announcedRequest) => announcedRequest.actions!.map((action) => action.state))).toEqual([
        ["applied", "staged"],
        ["applied", "applied"],
      ]);
    } finally {
      db.close();
    }
  });

  it("records failed actions and continues applying remaining staged actions", async () => {
    const db = createMigratedDb();
    try {
      const { repoRoot, issue } = createLedgerIssue(db, "fail123", "fail");
      const queue = new RequestQueue({ db, now: () => 20_000 });
      const request = (await submitActionMerge(queue, {
        type: "merge",
        command: "mandible auth merge feature/fail --into main",
        title: "Failure isolation",
        cwd: repoRoot,
        repo: path.basename(repoRoot),
        execution_mode: "remote",
        actions: [
          { kind: "comment_add", target_issue_ref: "missing123", payload: { body: "Will fail" } },
          { kind: "tag_add", target_issue_ref: issue.short_id, payload: { tag: "still-applied" } },
          { kind: "comment_add", target_issue_ref: issue.short_id, payload: { body: "Vetoed" } },
        ],
      }));
      const actions = queue.listActions(request.id);
      const operator = getOperator(db)!;
      const credential = addCredential(db, operator.id, { type: "api_token", fingerprint: `action-fixture-${crypto.randomUUID()}` });
      queue.setActionVeto(request.id, actions[2].id, true, {
        user_id: operator.id, evidence_method: 'api_token', credential_id: credential.id, authority_path: 'operator',
      }, 1, 0);

      // Issue 08a5f04 (review F2) — canonical-command verification needs the
      // structured branches; the fixture cwd is not a git repo, so they are
      // recorded directly instead of via submit-time preflight.
      await approvePausedFixtureRequest(queue, request.id);
      await completeFixturePublication(queue, request.id);

      const after = queue.listActions(request.id);
      expect(after.map((action) => action.state)).toEqual(["failed", "applied", "vetoed"]);
      expect(after[0].outcome_detail).toContain("could not be resolved");
      expect(
        db.prepare("SELECT tag FROM entity_tags WHERE entity_kind = 'issue' AND entity_id = ? AND tag = 'still-applied' AND deleted_at IS NULL")
          .get(issue.id),
      ).toEqual({ tag: "still-applied" });
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM ledger_comments WHERE issue_id = ?").get(issue.id),
      ).toEqual({ count: 0 });
    } finally {
      db.close();
    }
  });

  // Each staged closure is guarded on its own: a stale target with on_stale
  // skip stays open, a stale target without it closes with an annotation, and
  // a failed or refused close never blocks or undoes its siblings, even when
  // request-wide completion and withheld-closure release are replayed.
  it("guards each staged closure independently", async () => {
    const db = createMigratedDb();
    let queue: RequestQueue | undefined;
    try {
      const { repoRoot, issue: fresh } = createLedgerIssue(db, "guard1", "stale");
      const store = new LedgerStore(db);
      const target = (alias: string, kind: "feature" | "tracker" = "feature") => createSharedLedgerIssue(db, {
        project_id: fresh.project_id, title: `Guarded ${alias}`, kind, alias,
      });
      const staleSkip = target("guard2");
      const staleDefault = target("guard3");
      const tracker = target("guard4", "tracker");
      const injected = target("guard5");
      const lastFresh = target("guard6");
      queue = new RequestQueue({ db, now: () => 30_000, backgroundMaintenance: false });
      const skip = { on_stale: "skip" };
      const request = (await submitActionMerge(queue, {
        type: "merge", command: "mandible auth merge feature/stale --into main",
        title: "Independent guarded closures", cwd: repoRoot, repo: path.basename(repoRoot),
        actions: [
          { kind: "issue_close", target_issue_ref: fresh.short_id, payload: skip },
          { kind: "issue_close", target_issue_ref: staleSkip.short_id, payload: skip },
          { kind: "issue_close", target_issue_ref: staleDefault.short_id, payload: {} },
          { kind: "issue_close", target_issue_ref: tracker.short_id, payload: skip },
          { kind: "issue_close", target_issue_ref: injected.short_id, payload: skip },
          { kind: "issue_close", target_issue_ref: lastFresh.short_id, payload: skip },
        ],
      }));
      const apply = (queue as any).applyDeferredLedgerAction.bind(queue);
      (queue as any).applyDeferredLedgerAction = (request: unknown, action: { ordinal: number }) => {
        if (action.ordinal === 5) throw new Error("Injected target execution failure");
        return apply(request, action);
      };
      for (const issue of [staleSkip, staleDefault]) {
        store.addComment(issue.id, { body: "Changed since review", source: "mandible", ...SYSTEM_ACTOR });
      }
      await approvePausedFixtureRequest(queue, request.id);
      await completeFixturePublication(queue, request.id);

      const actions = queue.listActions(request.id);
      expect(actions.map((action) => action.state))
        .toEqual(["applied", "skipped_stale", "applied", "failed", "failed", "applied"]);
      expect(actions[1]).toMatchObject({ applied_at: null, outcome_detail: expect.stringContaining("digest moved") });
      expect(actions[2].outcome_detail).toContain("digest moved");
      const statuses = () => [fresh, staleSkip, staleDefault, tracker, injected, lastFresh]
        .map((issue) => store.getIssue(issue.id).status);
      expect(statuses()).toEqual(["closed", "open", "closed", "open", "open", "closed"]);
      expect(store.getIssue(fresh.id).resolution).toBe("delivered");

      await queue.drainFinalizers();
      const current = (await queue.getRequest(request.id))!;
      (await (queue as any).applyLedgerCompletionForRequest(current));
      (await (queue as any).releaseWithheldClosures(current));
      expect(queue.listActions(request.id)).toEqual(actions);
      expect(statuses()).toEqual(["closed", "open", "closed", "open", "open", "closed"]);
    } finally { (await queue?.dispose()); db.close(); }
  });

  it.each(["startup", "idle"])("resumes an interrupted closure release exactly once on the %s sweep", async (sweep) => {
    const db = createMigratedDb();
    let queue: RequestQueue | undefined;
    try {
      const { repoRoot, issue } = createLedgerIssue(db, "bulk-close", "bulk-close");
      const targets = [issue, ...Array.from({ length: 79 }, (_, index) => createSharedLedgerIssue(db, {
        project_id: issue.project_id, title: `Closure ${index}`, kind: "feature",
      }))];
      let withheld = true;
      const hooks = createNoopHookManager();
      hooks.convergence = () => ({ state: withheld ? "pending" : "complete", hooks: [] });
      hooks.listRuns = () => [];
      hooks.listRequestIdsWithRunnableHooks = () => [];
      queue = new RequestQueue({ db, hookManager: hooks, now: () => 40_000, backgroundMaintenance: false });
      const origin = { provider: "codex", agent_id: "queued-closure-origin", session_id: null };
      const request = await withRequestOrigin(origin, () => submitActionMerge(queue!, {
        type: "merge", command: "mandible auth merge feature/bulk-close --into main",
        title: "Release bulk closures", cwd: repoRoot, repo: path.basename(repoRoot),
        actions: targets.map((target) => ({
          kind: "issue_close", target_issue_ref: target.short_id,
          payload: { reason_comment: "Delivered" },
        })),
      }));
      await approvePausedFixtureRequest(queue, request.id);
      await completeFixturePublication(queue, request.id);
      await queue.drainFinalizers();
      expect(queue.listActions(request.id).every((action) => action.state === "staged")).toBe(true);
      withheld = false;
      const current = (await queue.getRequest(request.id))!;
      expect(current.merge_finalized_at).not.toBeNull();
      const interrupted = queue;
      const apply = (interrupted as any).applyDeferredLedgerAction.bind(interrupted);
      let stopped: Promise<void> | undefined;
      (interrupted as any).applyDeferredLedgerAction = (request: unknown, action: { ordinal: number }) => {
        const result = apply(request, action);
        if (action.ordinal === 3) setImmediate(() => { stopped = interrupted.dispose(); });
        return result;
      };
      // Force each slice to yield so disposal occurs after a committed action,
      // rather than relying on host speed to hit the 20 ms budget.
      let clock = 0;
      const timing = vi.spyOn(performance, "now").mockImplementation(() => clock += 21);
      try { await (interrupted as any).releaseWithheldClosures(current); }
      finally { timing.mockRestore(); }
      await stopped;
      expect(interrupted.listActions(request.id).filter((action) => action.state === "applied")).toHaveLength(3);
      expect(interrupted.listActions(request.id).filter((action) => action.state === "staged")).toHaveLength(targets.length - 3);

      queue = new RequestQueue({ db, hookManager: hooks, backgroundMaintenance: sweep === "startup" });
      if (sweep === "startup") await (queue as any).startupRecovery;
      else await (queue as any).convergeWhileIdle();
      const actions = queue.listActions(request.id);
      expect(actions).toHaveLength(targets.length);
      expect(actions.every((action) => action.state === "applied")).toBe(true);
      await (queue as any).applyLedgerCompletionForRequest(current);
      await (queue as any).convergeWhileIdle();
      await (queue as any).releaseWithheldClosures(current);
      expect(queue.listActions(request.id)).toEqual(actions);
      const store = new LedgerStore(db);
      for (const target of targets) {
        const event = db.prepare("SELECT payload_json FROM ledger_events WHERE entity_id=? AND event_type='issue.closed'").get(target.id) as { payload_json: string };
        expect(JSON.parse(event.payload_json).request_origin).toEqual(origin);
        expect(store.getIssue(target.id)).toMatchObject({ status: "closed", resolution: "delivered" });
        expect(db.prepare("SELECT body FROM ledger_comments WHERE issue_id = ?").all(target.id))
          .toEqual([{ body: "Delivered" }]);
        expect(db.prepare("SELECT COUNT(*) AS count FROM ledger_events WHERE entity_id = ? AND event_type = 'issue.closed'")
          .get(target.id)).toEqual({ count: 1 });
        expect(db.prepare(`SELECT event_type, COUNT(*) AS count FROM ledger_events
          WHERE entity_id = ? AND json_extract(payload_json, '$.issue_id') = ?
            AND event_type IN ('request.completed', 'request.issue_linked') GROUP BY event_type`)
          .all(request.id, target.id)).toEqual([
            { event_type: "request.completed", count: 1 },
            { event_type: "request.issue_linked", count: 1 },
          ]);
        expect(db.prepare(`SELECT COUNT(*) AS count FROM ledger_events
          WHERE event_type = 'commit.issue_linked' AND json_extract(payload_json, '$.issue_id') = ?`)
          .get(target.id)).toEqual({ count: 1 });
      }
    } finally { await queue?.dispose(); db.close(); }
  });

  it("creates resolves operational links for staged issue_close actions", async () => {
    const db = createMigratedDb();
    try {
      const { repoRoot, issue } = createLedgerIssue(db, "link123");
      const queue = new RequestQueue({ db, now: () => 50_000 });
      const request = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change",
        command: "echo link",
        title: "Link staged close",
        cwd: repoRoot,
        repo: path.basename(repoRoot),
        actions: [{ kind: "issue_close", target_issue_ref: issue.short_id, payload: {} }],
      }));

      expect(
        db.prepare(
          `SELECT link_type, metadata_json
           FROM ledger_request_issue_links
           WHERE request_id = ? AND issue_id = ?`,
        ).get(request.id, issue.id),
      ).toMatchObject({
        link_type: "resolves",
      });
      const metadata = db.prepare(
        "SELECT metadata_json FROM ledger_request_issue_links WHERE request_id = ? AND issue_id = ?",
      ).get(request.id, issue.id) as { metadata_json: string };
      expect(JSON.parse(metadata.metadata_json).source_fields).toContain("request_actions");
    } finally {
      db.close();
    }
  });
});

describe("request action queue persistence", () => {
  it("submits actions with target digests and edits one row without touching siblings", async () => {
    const db = createMigratedDb();
    try {
      const { repoRoot, issue } = createLedgerIssue(db);
      const digest = getLedgerIssueHead(db, issue.id).digest;
      let now = 1000;
      const queue = new RequestQueue({ db, now: () => now });

      const request = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change",
        command: "echo staged",
        title: "Staged actions",
        cwd: repoRoot,
        repo: path.basename(repoRoot),
        actions: [
          { kind: "comment_add", target_issue_ref: issue.short_id, payload: { body: "First" } },
          { kind: "tag_add", target_issue_ref: issue.short_id, payload: { tag: "ready" } },
          { kind: "checkpoint_add", target_issue_ref: issue.short_id, payload: { kind: "handoff", payload: { ok: true } } },
        ],
      }));

      const before = queue.listActions(request.id);
      expect(before).toHaveLength(3);
      expect(before.map((action) => action.ordinal)).toEqual([1, 2, 3]);
      expect(before.map((action) => action.target_digest)).toEqual([digest, digest, digest]);

      now = 2000;
      await queue.updateAction(request.id, before[1].id, {
        kind: "tag_rm",
        target_issue_ref: issue.short_id,
        payload: { tag: "ready" },
      });

      const after = queue.listActions(request.id);
      expect(after[0]).toMatchObject({
        id: before[0].id,
        payload: before[0].payload,
        updated_at: before[0].updated_at,
      });
      expect(after[1]).toMatchObject({
        id: before[1].id,
        kind: "tag_rm",
        payload: { tag: "ready" },
        updated_at: 2000,
      });
      expect(after[2]).toMatchObject({
        id: before[2].id,
        payload: before[2].payload,
        updated_at: before[2].updated_at,
      });
    } finally {
      db.close();
    }
  });

  it("denies CRUD after a request succeeds", async () => {
    const db = createMigratedDb();
    try {
      const queue = new RequestQueue({ db });
      const request = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change",
        command: "echo done",
        title: "Done",
        actions: [{ kind: "issue_close", target_issue_ref: "abc123", payload: {} }],
      }));
      (await seedHistoricalRequestCompletion(queue, request.id, "ok"));

      await expect(queue.addAction(request.id, {
        kind: "tag_add",
        target_issue_ref: "abc123",
        payload: { tag: "late" },
      })).rejects.toThrow(RequestQueueError);
    } finally {
      db.close();
    }
  });
});

describe("request action routes", () => {
  /** A merge-ready branch whose delivery work unit the operator holds. */
  function promotionBranch(db: Db) {
    const { repoRoot, issue } = createLedgerIssue(db, "promo123", "promo");
    db.prepare(
      `INSERT INTO work_units (id, issue_id, repo_id, branch, kind, state, created_at, activated_at, last_commit_at,
         ledger_issue_id, owner_user_id, custody_generation)
       VALUES ('wu-promo', 'promo123', ?, 'feature/promo', 'solo', 'committed', 1, 1, 1, ?, ?, 1)`,
    ).run(issue.project_id, issue.id, getOperator(db)!.id);
    return { repoRoot };
  }

  function seedBriefingPromotion(db: Db) {
    const baseId = "briefing-base-000000000000000000000000";
    const otherBaseId = "briefing-other-0000000000000000000";
    const proposalId = "briefing-proposal-00000000000000000000";
    const groupId = "briefing-group-00000000000000000000000";
    const insertBundle = db.prepare(
      "INSERT INTO briefing_bundles (id, name, created_at, updated_at) VALUES (?, ?, 1, 1)",
    );
    insertBundle.run(baseId, "Base");
    insertBundle.run(otherBaseId, "Other base");
    insertBundle.run(proposalId, "Proposal");
    db.prepare(`INSERT INTO briefing_groups
      (id, key, name, current_bundle_id, created_at, updated_at)
      VALUES (?, 'policy', 'Policy', ?, 1, 1)`)
      .run(groupId, baseId);
    db.prepare(`INSERT INTO briefing_group_updates
      (group_id, bundle_id, position, created_at) VALUES (?, ?, 0, 1)`)
      .run(groupId, proposalId);
    return { baseId, otherBaseId, proposalId, groupId };
  }

  it("atomically creates a request with an exact validated Briefing promotion", async () => {
    const db = createMigratedDb();
    try {
      const refs = seedBriefingPromotion(db);
      const { repoRoot } = promotionBranch(db);
      const router = actionRouter(db);
      const queue = new RequestQueue({ db });
      registerRequestRoutes(router, queue, inlineLedgerReader(() => queue.db));
      const response = await router.invoke({
        method: "POST",
        url: "/api/requests",
        body: { ...REQUEST_MERGE_REVIEW,
          command: "echo merge",
          title: "Promote reviewed policy",
          type: "merge",
          cwd: repoRoot,
          head_branch: "feature/promo",
          base_branch: "main",
          issue_closures: ["promo123"],
          actions: [{
            kind: "briefing_group_promote",
            target_issue_ref: "policy123",
            payload: {
              group_ref: "briefing-group-0",
              expected_base_bundle_ref: "briefing-base-0",
              proposal_bundle_ref: "briefing-proposal-0",
            },
          }],
        },
      });
      expect(response.status).toBe(201);
      const requestId = (response.body as { request_id: string }).request_id;
      const readback = await router.invoke({
        method: "GET",
        url: `/api/requests/${requestId}/actions`,
      });
      expect(readback.status).toBe(200);
      const promotions = (readback.body as { actions: Array<{ kind: string }> }).actions
        .filter(action => action.kind === "briefing_group_promote");
      expect(promotions).toMatchObject([{
        kind: "briefing_group_promote",
        target_issue_ref: "policy123",
        state: "staged",
        payload: {
          group_ref: refs.groupId,
          expected_base_bundle_ref: refs.baseId,
          proposal_bundle_ref: refs.proposalId,
        },
      }]);
    } finally {
      db.close();
    }
  });

  it("rolls back the whole request when the expected Briefing Base has drifted", async () => {
    const db = createMigratedDb();
    try {
      const refs = seedBriefingPromotion(db);
      const { repoRoot } = promotionBranch(db);
      const router = actionRouter(db);
      const queue = new RequestQueue({ db });
      registerRequestRoutes(router, queue, inlineLedgerReader(() => queue.db));
      const response = await router.invoke({
        method: "POST",
        url: "/api/requests",
        body: { ...REQUEST_MERGE_REVIEW,
          command: "echo merge",
          title: "Stale policy promotion",
          type: "merge",
          cwd: repoRoot,
          head_branch: "feature/promo",
          base_branch: "main",
          issue_closures: ["promo123"],
          actions: [{
            kind: "briefing_group_promote",
            target_issue_ref: "policy123",
            payload: {
              group_ref: refs.groupId,
              expected_base_bundle_ref: refs.otherBaseId,
              proposal_bundle_ref: refs.proposalId,
            },
          }],
        },
      });
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        error: "Briefing group Base does not match expected_base_bundle_ref",
      });
      expect(db.prepare("SELECT COUNT(*) AS count FROM requests").get()).toEqual({ count: 0 });
      expect(db.prepare("SELECT COUNT(*) AS count FROM request_actions").get()).toEqual({ count: 0 });
    } finally {
      db.close();
    }
  });

  it("allows pending user veto toggles and denies them after completion", async () => {
    const db = createMigratedDb();
    try {
      const router = actionRouter(db);
      const queue = new RequestQueue({ db });
      registerRequestRoutes(router, queue, inlineLedgerReader(() => queue.db));
      const request = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change",
        command: "echo route",
        title: "Route veto",
        actions: [{ kind: "comment_add", target_issue_ref: "abc123", payload: { body: "One" } }],
      }));
      const action = queue.listActions(request.id)[0];

      const veto = await router.invoke({
        method: "POST",
        url: `/api/requests/${request.id}/actions/${action.id}/veto`,
        body: { vetoed: true, expected_revision: queue.listLifecycleEvents(request.id).at(-1)!.revision, expected_custody_generation: 0 },
      });
      expect(veto.status).toBe(200);
      expect((veto.body as { action: { state: string } }).action.state).toBe("vetoed");

      const restore = await router.invoke({
        method: "POST",
        url: `/api/requests/${request.id}/actions/${action.id}/veto`,
        body: { vetoed: false, expected_revision: queue.listLifecycleEvents(request.id).at(-1)!.revision, expected_custody_generation: 0 },
      });
      expect(restore.status).toBe(200);
      expect((restore.body as { action: { state: string } }).action.state).toBe("staged");

      (await seedHistoricalRequestCompletion(queue, request.id, "ok"));
      const denied = await router.invoke({
        method: "POST",
        url: `/api/requests/${request.id}/actions/${action.id}/veto`,
        body: { vetoed: true, expected_revision: queue.listLifecycleEvents(request.id).at(-1)!.revision, expected_custody_generation: 0 },
      });
      expect(denied.status).toBe(409);
      expect(denied.body).toMatchObject({ status: "completed" });
    } finally {
      db.close();
    }
  });

  it("rejects invalid action payloads with a clear client error", async () => {
    const db = createMigratedDb();
    try {
      const router = actionRouter(db);
      const queue = new RequestQueue({ db });
      registerRequestRoutes(router, queue, inlineLedgerReader(() => queue.db));

      const response = await router.invoke({
        method: "POST",
        url: "/api/requests",
        body: { ...REQUEST_COMMAND_REVIEW,
          type: "config-change",
          command: "echo bad",
          title: "Bad staged action",
          actions: [{ kind: "tag_add", target_issue_ref: "abc123", payload: {} }],
        },
      });

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: "tag_add payload.tag is required" });
    } finally {
      db.close();
    }
  });
});
