import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { expect, it } from "vitest";
import { RequestHookManager } from "../src/request-hooks.js";
import { RequestQueue } from "../src/request-queue.js";
import { ClientAuthenticator } from "../src/client-auth/authenticator.js";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { createOutcomeReporter } from "../src/notices/report.js";
import { renderNotice } from "../src/notices/render.js";
import type { IssueAccounting } from "../src/contracts.js";
import { registerRequestRoutes } from "../src/routes/request.js";
import { Router } from "../src/server.js";
import { getOperator } from "../src/users/store.js";
import { LedgerStore } from "../src/ledger/store.js";
import { createMigratedDb, insertRawLedgerIssue, insertRawLedgerProject, SYSTEM_ACTOR } from "./helpers/ledger-fixtures.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";
import type { Db } from "../src/db.js";

const MERGE_SHA = "a".repeat(40);

function insertRequest(db: Db, fields: { status: string; output?: string; error?: string; finalizer?: unknown; accounting?: IssueAccounting }): string {
  const id = randomUUID();
  db.prepare(`INSERT INTO requests (id, type, command, title, status, output, error, merge_finalizer_state, issue_accounting_json, created_at, updated_at, expires_at)
    VALUES (?, 'merge', 'true', 'Fixture', ?, ?, ?, ?, ?, 1, 1, ?)`)
    .run(id, fields.status, fields.output ?? "", fields.error ?? null,
      fields.finalizer === undefined ? null : JSON.stringify(fields.finalizer),
      fields.accounting === undefined ? null : JSON.stringify(fields.accounting), Date.now() + 60_000);
  return id;
}

function insertAction(db: Db, requestId: string, ordinal: number, issue: string, state: string): void {
  db.prepare(`INSERT INTO request_actions (id, request_id, ordinal, kind, target_issue_ref, payload, state, staged_at, updated_at)
    VALUES (?, ?, ?, 'issue_close', ?, '{}', ?, 1, 1)`).run(randomUUID(), requestId, ordinal, issue, state);
}

function insertHook(db: Db, requestId: string, hookId: string, state: string, exitCode: number | null): void {
  db.prepare(`INSERT INTO request_hook_executions (id, request_id, hook_id, command, command_digest, required, state, exit_code, created_at, updated_at)
    VALUES (?, ?, ?, 'true', ?, 1, ?, ?, 1, 1)`).run(randomUUID(), requestId, hookId, "0".repeat(64), state, exitCode);
}

function seed(db: Db) {
  const projectId = insertRawLedgerProject(db, { name: "outcome" });
  for (const [id, shortId] of [["i4", "4444444"], ["i5", "5555555"], ["i6", "6666666"]]) insertRawLedgerIssue(db, { id, shortId, projectId });
  new LedgerStore(db).linkRelationshipEdges({
    source_entity: { entity_type: "issue", entity_id: "i5" },
    target_entities: [{ entity_type: "issue", entity_id: "i6" }],
    link_type: "parent_child",
    actor: SYSTEM_ACTOR,
  });
  const merge = insertRequest(db, {
    status: "completed",
    output: `MANDIBLE_MERGE_RESULT ${JSON.stringify({ merge_sha: MERGE_SHA })}`,
    finalizer: {
      revalidate_pending: { state: "done", attempts: 1, at: 1 },
      auto_dismiss_duplicates: { state: "failed", attempts: 3, at: 1, error: "boom" },
      remove_merged_branches: { state: "done", attempts: 1, at: 1, output: { branches: [
        { branch: "feature/b", result: "kept", reason: "preview_in_use", worktree_path: "/w/b" },
        { branch: "feature/a", result: "removed", reason: null, worktree_path: null },
      ] } },
    },
    accounting: {
      closing: [{ issue: "1111111", issue_id: "i1", title: "Closed", by: "done" }],
      kept_open: [{ issue: "4444444", issue_id: "i4", title: "Kept", remainder: "Needs a production measurement" }],
      held: [{ issue: "5555555", issue_id: "i5", title: "Held", open_children: ["6666666"], unmerged_units: [] }],
    },
  });
  insertAction(db, merge, 0, "2222222", "staged");
  insertAction(db, merge, 1, "1111111", "applied");
  insertAction(db, merge, 2, "3333333", "vetoed");
  insertHook(db, merge, "rebuild", "failed", 1);
  insertHook(db, merge, "notify", "complete", 0);

  const rejected = insertRequest(db, { status: "rejected" });
  db.prepare(`INSERT INTO request_lifecycle_events (id, request_id, revision, event_type, next_status, snapshot_json, snapshot_sha256, reason, occurred_at)
    VALUES (?, ?, 1, 'rejected', 'rejected', '{}', ?, 'Not this week', 1)`).run(randomUUID(), rejected, "0".repeat(64));
  const failed = insertRequest(db, { status: "failed", error: "merge conflict in src/a.ts\nfull trace" });
  const pending = insertRequest(db, { status: "pending" });
  return { merge, rejected, failed, pending };
}

it("reports each consequent action of a settled request with its state, stably", () => {
  const db = createMigratedDb({ operator: { slug: "outcome-report" } });
  try {
    const ids = seed(db);
    const report = createOutcomeReporter(db);
    expect(report(ids.merge)).toEqual({
      request_id: ids.merge, type: "merge", status: "completed", merge_commit: MERGE_SHA, reason: null,
      steps: [
        { kind: "action", action: "issue_close", issue: "1111111", state: "done", reason: null },
        { kind: "action", action: "issue_close", issue: "2222222", state: "withheld", reason: "awaiting_convergence" },
        { kind: "action", action: "issue_close", issue: "3333333", state: "skipped", reason: "vetoed" },
        { kind: "finalizer", step: "archive_worker_threads", state: "pending", reason: null },
        { kind: "finalizer", step: "auto_dismiss_duplicates", state: "failed", reason: null },
        { kind: "finalizer", step: "move_reviewed_renames", state: "pending", reason: null },
        { kind: "finalizer", step: "resolve_ancestry_work_units", state: "pending", reason: null },
        { kind: "finalizer", step: "revalidate_pending", state: "done", reason: null },
        { kind: "hook", hook_id: "notify", required: true, state: "done", reason: null },
        { kind: "hook", hook_id: "rebuild", required: true, state: "failed", reason: "exit 1" },
        { kind: "branch_removal", branch: "feature/a", state: "done", reason: null },
        { kind: "branch_removal", branch: "feature/b", state: "kept", reason: "preview_in_use" },
      ],
      left_open: [
        { issue: "4444444", remains: "Needs a production measurement" },
        { issue: "5555555", remains: "held by open children 6666666" },
      ],
    });
    const notice = renderNotice(report(ids.merge)!, { provider: "claude", agent_id: "s1", session_id: "s1" }, "main");
    const leftOpenLine = notice.split("\n").find((line) => line.includes("4444444"));
    expect(leftOpenLine).toContain("Needs a production measurement");
    expect(leftOpenLine).toContain("5555555");
    expect(report(ids.rejected)).toMatchObject({ status: "rejected", merge_commit: null, reason: "Not this week", steps: [] });
    expect(report(ids.failed)).toMatchObject({ status: "failed", reason: "merge conflict in src/a.ts" });
    expect(report(ids.pending)).toBeNull();

    const store = new LedgerStore(db);
    store.setIssueStatus("i6", "closed", "delivered", SYSTEM_ACTOR);
    expect(report(ids.merge)!.left_open).toEqual([
      { issue: "4444444", remains: "Needs a production measurement" },
      { issue: "5555555", remains: "no longer held" },
    ]);
    store.setIssueStatus("i4", "closed", "delivered", SYSTEM_ACTOR);
    expect(report(ids.merge)!.left_open).toEqual([{ issue: "5555555", remains: "no longer held" }]);
  } finally {
    db.close();
  }
});


it("serves the report through `mandible request show`", async () => {
  const dir = fs.mkdtempSync(path.join(testRuntimeRoot, "outcome-report-cli-"));
  const db = createMigratedDb({ operator: { slug: "outcome-report-cli" } });
  const auth = new ClientAuthenticator(db, { secretsDir: path.join(dir, "credentials") });
  const token = auth.mintApiToken(getOperator(db)!.id).token;
  const queue = new RequestQueue({ db, hookManager: new RequestHookManager(db), backgroundMaintenance: false });
  const router = new Router({ clientAuth: auth });
  registerRequestRoutes(router, queue, inlineLedgerReader(() => db));
  const server = http.createServer(async (req, res) => {
    if (req.url === "/api/instance") {
      res.setHeader("Content-Type", "application/json");
      const operations = router.operationCatalog("test");
      res.end(JSON.stringify({ instance: { role: "main", operational_mutations: "allow",
        instance_id: operations.runtime.instance_id, backend_generation: operations.runtime.backend_generation }, operations }));
      return;
    }
    if (!await router.handle(req, res)) { res.statusCode = 404; res.end(); }
  });
  try {
    const ids = seed(db);
    const report = createOutcomeReporter(db);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = (server.address() as { port: number }).port;
    const show = (...args: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn("zsh", ["bin/mandible", "request", "show", ...args], {
        cwd: process.cwd(), timeout: 15_000,
        env: { ...process.env, MANDIBLE_BASE: `http://127.0.0.1:${port}`, MANDIBLE_TOKEN: token, MANDIBLE_NO_KEYCHAIN_TOKEN: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "", stderr = "";
      child.stdout.on("data", data => { stdout += data; });
      child.stderr.on("data", data => { stderr += data; });
      child.once("error", reject);
      child.once("close", code => resolve({ code, stdout, stderr }));
    });
    for (const id of [ids.merge, ids.rejected, ids.failed]) {
      const json = await show(id, "--json");
      expect(json.code, json.stderr).toBe(0);
      expect(JSON.parse(json.stdout).outcome_report).toEqual(report(id));
    }
    const human = await show(ids.merge);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout).toContain("feature/b");
  } finally {
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await queue.dispose();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
