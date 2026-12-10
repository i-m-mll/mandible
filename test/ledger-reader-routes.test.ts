// Route reads run on reader threads: each answers on a worker's read-only
// connection exactly as it does inline, and a slow read holds one thread only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Db } from "../src/db.js";
import { systemAction } from "../src/identity/resolver.js";
import { inlineLedgerReader, workerLedgerReaderPool, type LedgerReader } from "../src/ledger-reads/index.js";
import { resolveProjectForCheckout } from "../src/ledger/projects.js";
import { LedgerStore } from "../src/ledger/store.js";
import { migratedFileDb } from "./helpers/ledger-fixtures.js";

let root = "";
let db: Db;
let pool: LedgerReader;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-reader-routes-"));
  db = migratedFileDb(path.join(root, "ledger.db"));
});

afterEach(async () => {
  await pool?.close();
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

it("answers each route read on a worker as it does inline", async () => {
  const checkout = path.join(root, "repo");
  fs.mkdirSync(checkout);
  const project = resolveProjectForCheckout(db, { root: checkout, name: "repo", workRepoId: "repo", defaultBranch: "main", remoteUrl: "" });
  const store = new LedgerStore(db);
  const issue = store.createIssue({ project_id: project.project.id, title: "Read me", body: "Body", actor_type: "mandible_user", author_display: "Mandible", attribution: systemAction() });
  store.addComment(issue.id, { body: "A comment", actor_type: "mandible_user", author_display: "Mandible", attribution: systemAction() });
  const insert = db.prepare(`INSERT INTO requests (id, type, command, title, cwd, repo, base_branch, head_branch, status,
    created_at, updated_at, resolved_at, expires_at, output, execution_mode) VALUES (?, 'merge', 'true', ?, ?, 'repo', 'main', ?, ?, ?, ?, ?, ?, '', 'daemon')`);
  const now = Date.now();
  insert.run("request-pending", "Pending", checkout, "feature/a", "pending", now, now, null, now + 100_000);
  insert.run("request-done", "Done", checkout, "feature/b", "completed", now, now, now, now + 100_000);

  pool = workerLedgerReaderPool(db.name, { size: 2 });
  const inline = inlineLedgerReader(() => db);
  const session = "agent:claude:00000000-0000-4000-8000-000000000000:00000000-0000-4000-8000-000000000000";
  const reads = [
    ["issue_detail", { ref: issue.short_id }],
    ["issue_detail", { ref: issue.id, stage: "initial", warnings: [], extra: { marker: 1 } }],
    ["issue_detail", { ref: "fffffff" }],
    ["issue_detail", { ref: issue.short_id, checkout: { repo: "repo", repos: [] } }],
    ["overview", { ref: session, publicOrigin: "https://mandible.test" }],
    ["request_queue", { cutoff: now - 1000, tag: undefined }],
    ["request_queue", { cutoff: now - 1000, tag: "not a tag!" }],
    ["request_history", { limit: 50, tag: undefined }],
    ["request_check_target", { payload: { repo: "repo", head_branch: "feature/a" }, asked: false }],
  ] as const;
  for (const [kind, params] of reads) {
    const onWorker = await pool.run(kind, params as never);
    expect(onWorker, kind).toEqual(await inline.run(kind, params as never));
  }
  const detail = await pool.run("issue_detail", { ref: issue.short_id });
  expect(detail.status).toBe(200);
  expect((JSON.parse(detail.json) as { id: string }).id).toBe(issue.id);
  expect((await pool.run("issue_detail", { ref: "fffffff" })).status).toBe(404);
  const queue = await pool.run("request_queue", { cutoff: now - 1000, tag: undefined });
  expect(queue.ok && queue.value.map(row => row.request.id)).toEqual(["request-pending", "request-done"]);
});

it("gives a read the next free thread rather than queueing it behind a slow one", async () => {
  pool = workerLedgerReaderPool(db.name, { size: 2 });
  await Promise.all([pool.run("diagnostics_delay", { ms: 0 }), pool.run("diagnostics_delay", { ms: 0 })]);
  const slow = pool.run("diagnostics_delay", { ms: 2000 }).then(() => performance.now());
  const short = pool.run("diagnostics_delay", { ms: 100 });
  const fast = pool.run("diagnostics_delay", { ms: 0 }).then(() => performance.now());
  await short;
  expect(await fast).toBeLessThan(await slow);
});
