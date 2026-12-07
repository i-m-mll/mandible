import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { ConversationSourceReader } from "../src/conversations/source-reader.js";
import { CURRENT_CONVERSATION_SOURCE_EPOCHS } from "../src/conversations/source-types.js";
import { Worker } from "node:worker_threads";
import { ClientAuthenticator } from "../src/client-auth/authenticator.js";
import { setupOperator } from "../src/users/store.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";
import { nativeSearchSource } from "./helpers/search-native-source.js";
import { settleConversationSearch, type SearchObserver } from "./helpers/settle-conversation-search.js";
import { setDb, type Db } from "../src/db.js";
import { Router } from "../src/server.js";
import { registerConversationRoutes } from "../src/routes/conversations.js";
import { inlineLedgerReader, workerLedgerReaderPool } from "../src/ledger-reads/index.js";
import { configureSearchJobRuntime, getFullTextSearchJobs } from "../src/conversations/full-text-search-jobs.js";
import { getConversationExactScanner, SourceBackedConversationSearchSourceAdapter } from "../src/conversations/exact-scan.js";
let db: Db;
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "search-jobs-")); process.env.MANDIBLE_CONVERSATION_STRUCTURE_DB = path.join(root, "structure.db"); db = migratedMemoryDb(); setDb(db); });
afterEach(() => { getFullTextSearchJobs(db).close(); db.close(); delete process.env.MANDIBLE_CONVERSATION_STRUCTURE_DB; fs.rmSync(root, { recursive: true, force: true }); });
async function conversation(id: string, content = "needle"): Promise<string> {
  db.prepare(`INSERT INTO conversations(id,source,source_hash,source_mtime,title,started_at,session_id,block_count,created_at,updated_at) VALUES (?,'codex','hash',1,?,'2026-10-01',?,1,'2026-10-01','2026-10-01')`).run(id, id, id);
  return nativeSearchSource(db, root, id, content);
}
function finish(router: Router, url: string, observer?: SearchObserver) {
  return settleConversationSearch(router, { method: "GET", url }, observer);
}
it("admits through real HTTP promptly before worker startup and settles with every match", async () => {
  for (const id of ["a", "b", "c"])
    await conversation(id);
  const dbPath = path.join(root, "ledger.db");
  fs.writeFileSync(dbPath, db.serialize());
  const reader = workerLedgerReaderPool(dbPath, { size: 1 });
  const router = new Router();
  registerConversationRoutes(router, reader);
  const server = http.createServer((request, response) => { void router.handle(request, response); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as {
      port: number;
    }).port}/api/conversations/search?q=needle&exact=true&limit=3`;
    const start = performance.now();
    const first = await fetch(url);
    const pending = await first.json() as {
      state: string;
      search_id: string;
      observer_token: string;
    };
    expect(first.status).toBe(202);
    expect(performance.now() - start).toBeLessThan(250);
    expect(pending).not.toHaveProperty("results");
    const complete = await finish(router, new URL(url).pathname + new URL(url).search, pending);
    expect(complete.status).toBe(200);
    expect(complete.body).toMatchObject({ total: 3, coverage: { complete: true } });
    expect((complete.body as { results: Array<{ conversation: { id: string } }> }).results.map(row => row.conversation.id)).toEqual(["a", "b", "c"]);
  }
  finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await reader.close();
  }
});
it("reuses facts without rescanning, rejects a search ID for another query and invalidates removed source custody", async () => {
  const source = await conversation("a");
  await conversation("b");
  const router = new Router();
  registerConversationRoutes(router, inlineLedgerReader());
  const url = "/api/conversations/search?q=needle&exact=true&limit=2";
  const first = await finish(router, url);
  expect(first.status).toBe(200);
  const searchId = (first.body as {
    search_id: string;
  }).search_id;
  const scan = vi.spyOn(getConversationExactScanner(db), "search");
  const again = await finish(router, `${url}&search_id=${searchId}`);
  expect(again.body).toMatchObject({ total: 2, results: [{ conversation: { id: "a" } }, { conversation: { id: "b" } }] });
  expect(scan).not.toHaveBeenCalled();
  const mismatch = await finish(router, `/api/conversations/search?q=other&exact=true&limit=2&search_id=${searchId}`);
  expect(mismatch.status).toBe(409);
  expect(mismatch.body).not.toHaveProperty("total");
  fs.unlinkSync(source);
  const removed = await finish(router, `${url}&search_id=${searchId}`);
  expect(removed.status).toBe(200);
  expect(removed.body).toMatchObject({ total: 1, results: [{ conversation: { id: "b" } }], coverage: { complete: false, failed: 1 } });
  scan.mockRestore();
});
it("shares observers without cancelling a sibling and bounds queued corpus keys before preparation", async () => {
  await conversation("a");
  db.exec("UPDATE conversation_sources SET parser_format='provider-jsonl',parser_version='old',normalization_version='old',redaction_epoch=0; UPDATE conversation_source_versions SET parser_format='provider-jsonl',parser_version='old',normalization_version='old',redaction_epoch=0");
  // Hold actual readiness repair to exercise admitted jobs, without a fake matcher.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  configureSearchJobRuntime(db, { publish() { }, async repair() { await gate; } });
  const router = new Router();
  registerConversationRoutes(router, inlineLedgerReader());
  const base = "/api/conversations/search?q=needle&exact=true";
  const first = await router.invoke({ method: "GET", url: base });
  const a = first.body as {
    search_id: string;
    observer_token: string;
  };
  const second = await router.invoke({ method: "GET", url: base });
  const b = second.body as typeof a;
  expect(b.search_id).toBe(a.search_id);
  expect(b.observer_token).not.toBe(a.observer_token);
  await router.invoke({ method: "GET", url: `${base}&search_id=${a.search_id}&observer_token=${a.observer_token}&cancel=true` });
  const still = await router.invoke({ method: "GET", url: `${base}&search_id=${b.search_id}&observer_token=${b.observer_token}` });
  expect(still.status).toBe(202);
  for (let index = 0; index < 8; index++)
    expect((await router.invoke({ method: "GET", url: `/api/conversations/search?q=needle${index}&exact=true` })).status).toBe(202);
  const overflow = await router.invoke({ method: "GET", url: "/api/conversations/search?q=overflow&exact=true" });
  expect(overflow.status).toBe(409);
  expect(overflow.body).toMatchObject({ reason: "admission_full" });
  getFullTextSearchJobs(db).close();
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
});
it("discards a replaced match rather than publish it, and names a corrupt source it could not read", async () => {
  const source = await conversation("a");
  const cache = getConversationExactScanner(db);
  const original = cache.search.bind(cache);
  const scan = vi.spyOn(cache, "search").mockImplementation(async (input) => {
    const result = await original(input);
    fs.writeFileSync(source, "replaced transcript");
    return result;
  });
  const router = new Router();
  registerConversationRoutes(router, inlineLedgerReader());
  const changed = await finish(router, "/api/conversations/search?q=needle&exact=true");
  expect(changed.status).toBe(200);
  expect(changed.body).toMatchObject({ total: 0, results: [], coverage: { complete: false, failed: 1, unread: { source_changed: { count: 1, examples: ["a"] } } } });
  scan.mockRestore();
  const corrupt = await finish(router, "/api/conversations/search?q=transcript&exact=true");
  expect(corrupt.status).toBe(200);
  expect(corrupt.body).toMatchObject({ results: [], total: 0, coverage: { complete: false, failed: 1 } });
});
it("drops only the rendered match whose source became unreadable", async () => {
  await conversation("a");
  await conversation("b");
  const cache = getConversationExactScanner(db);
  const original = cache.search.bind(cache);
  const scan = vi.spyOn(cache, "search").mockImplementationOnce(async (input) => {
    const result = await original(input);
    db.prepare("UPDATE conversation_sources SET availability='stale' WHERE conversation_id='a'").run();
    return result;
  });
  const router = new Router();
  registerConversationRoutes(router, inlineLedgerReader());
  const result = await finish(router, "/api/conversations/search?q=needle&exact=true");
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ total: 1, results: [{ conversation: { id: "b" } }],
    coverage: { complete: false, eligible: 2, scanned: 1, matched: 1, failed: 1, unread: { source_unavailable: { count: 1, examples: ["a"] } } } });
  scan.mockRestore();
});
it("stops a dedicated search at its limit, newest first, and scans separately for a larger limit", async () => {
  for (const id of ["a", "b", "c", "d", "e", "f"])
    await conversation(id);
  const router = new Router();
  registerConversationRoutes(router, inlineLedgerReader());
  const limited = await finish(router, "/api/conversations/search?q=needle&exact=true&limit=1");
  expect(limited.status).toBe(200);
  expect(limited.body).toMatchObject({ total: 1, results: [{ conversation: { id: "a" } }], coverage: { complete: false, stopped: "match_limit", failed: 0 } });
  expect((limited.body as { coverage: { scanned: number } }).coverage.scanned).toBeLessThan(6);
  const all = await finish(router, "/api/conversations/search?q=needle&exact=true&limit=6");
  expect(all.status).toBe(200);
  expect(all.body).toMatchObject({ total: 6, coverage: { complete: true, scanned: 6 } });
  expect((all.body as { results: Array<{ conversation: { id: string } }> }).results.map(row => row.conversation.id)).toEqual(["a", "b", "c", "d", "e", "f"]);
});
it("settles an exact search at its deadline with the matches it read, interrupting a stalled transcript and a queued search", async () => {
  for (const id of ["a", "b", "c"])
    await conversation(id);
  const scan = SourceBackedConversationSearchSourceAdapter.prototype.scanMaskedBlocks;
  vi.spyOn(SourceBackedConversationSearchSourceAdapter.prototype, "scanMaskedBlocks").mockImplementation(function (this: SourceBackedConversationSearchSourceAdapter, id, visitor, options = {}) {
    if (id !== "b")
      return scan.call(this, id, visitor, options);
    return new Promise(resolve => options.signal!.addEventListener("abort", () => resolve({ status: "cancelled", reason: "conversation source read cancelled" }), { once: true }));
  });
  const router = new Router();
  registerConversationRoutes(router, inlineLedgerReader());
  const started = performance.now();
  const [running, queued] = await Promise.all([
    finish(router, "/api/conversations/search?q=needle&exact=true&deadline_ms=300"),
    finish(router, "/api/conversations/search?q=need&exact=true&deadline_ms=300"),
  ]);
  expect(performance.now() - started).toBeLessThan(3000);
  expect(running.body).toMatchObject({ state: "complete", total: 2, results: [{ conversation: { id: "a" } }, { conversation: { id: "c" } }],
    coverage: { eligible: 3, scanned: 2, failed: 0, unread: {}, stopped: "deadline", complete: false } });
  expect(queued.body).toMatchObject({ state: "complete", total: 0, coverage: { eligible: 3, scanned: 0, stopped: "deadline", complete: false } });
  vi.restoreAllMocks();
});
it("skips transcripts gone from disk without repairing them, and still returns the rest", async () => {
  await conversation("gone");
  await conversation("kept");
  db.prepare("UPDATE conversation_sources SET availability='missing', position_space_id=NULL WHERE conversation_id='gone'").run();
  const repair = vi.fn(async () => {});
  configureSearchJobRuntime(db, { publish() { }, repair });
  const router = new Router();
  registerConversationRoutes(router, inlineLedgerReader());
  const result = await finish(router, "/api/conversations/search?q=needle&exact=true");
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ state: "complete", total: 1, results: [{ conversation: { id: "kept" } }],
    coverage: { complete: false, eligible: 2, scanned: 1, failed: 1, unread: { source_unavailable: { count: 1, examples: ["gone"] } } } });
  expect(repair).not.toHaveBeenCalled();
});
it("reports a daemon failure as itself, not as an unavailable source", async () => {
  await conversation("a");
  vi.spyOn(getConversationExactScanner(db), "search").mockRejectedValueOnce(new Error("scan exploded"));
  const router = new Router();
  registerConversationRoutes(router, inlineLedgerReader());
  const result = await finish(router, "/api/conversations/search?q=needle&exact=true");
  expect(result.status).toBe(409);
  expect(result.body).toMatchObject({ state: "incomplete", reason: "internal_error", detail: "scan exploded" });
  vi.restoreAllMocks();
});
it("expires idle snapshots explicitly and evicts the oldest completed snapshot after four", async () => {
  await conversation("a", "needle0 needle1 needle2 needle3 needle4");
  const router = new Router();
  registerConversationRoutes(router, inlineLedgerReader());
  const ids: string[] = [];
  for (let index = 0; index < 5; index++) {
    const result = await finish(router, `/api/conversations/search?q=needle${index}&exact=true`);
    expect(result.status).toBe(200);
    ids.push((result.body as {
      search_id: string;
    }).search_id);
  }
  const evicted = await finish(router, `/api/conversations/search?q=needle0&exact=true&search_id=${ids[0]}`);
  expect(evicted.status).toBe(409);
  expect(evicted.body).toMatchObject({ state: "expired", reason: "snapshot_expired" });
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 300001);
  try {
    const expired = await finish(router, `/api/conversations/search?q=needle4&exact=true&search_id=${ids[4]}`);
    expect(expired.status).toBe(409);
    expect(expired.body).toMatchObject({ state: "expired" });
  }
  finally {
    clock.mockRestore();
  }
});
it("settles a lost worker snapshot and permits an explicit refresh", async () => {
  await conversation("a");
  const dbPath = path.join(root, "ledger.db");
  fs.writeFileSync(dbPath, db.serialize());
  const reader = workerLedgerReaderPool(dbPath, { size: 1 });
  const router = new Router();
  registerConversationRoutes(router, reader);
  let worker: Worker | undefined;
  const post = Worker.prototype.postMessage;
  const capture = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, ...args: Parameters<Worker["postMessage"]>) {
    if (args[0]?.kind === "conversation_search")
      worker = this;
    return post.apply(this, args);
  });
  try {
    const url = "/api/conversations/search?q=needle&exact=true";
    const first = await router.invoke({ method: "GET", url });
    expect(first.status).toBe(202);
    capture.mockRestore();
    expect(worker).toBeDefined();
    await worker!.terminate();
    const id = (first.body as {
      search_id: string;
    }).search_id;
    const expired = await router.invoke({ method: "GET", url: `${url}&search_id=${id}` });
    expect(expired.status).toBe(409);
    expect(expired.body).toMatchObject({ state: "expired", reason: "worker_restarted" });
    expect(expired.body).not.toHaveProperty("total");
    const refreshed = await finish(router, url);
    expect(refreshed.status).toBe(200);
    expect(refreshed.body).toMatchObject({ total: 1 });
  }
  finally {
    capture.mockRestore();
    await reader.close();
  }
});
it("invalidates every completed snapshot when credential redaction facts change", async () => {
  await conversation("a");
  const router = new Router();
  registerConversationRoutes(router, inlineLedgerReader());
  const url = "/api/conversations/search?q=needle&exact=true";
  const first = await finish(router, url);
  expect(first.status).toBe(200);
  const user = setupOperator(db, { display_name: "Operator" });
  const credentials = new ClientAuthenticator(db, { secretsDir: path.join(root, "secrets") });
  credentials.mintApiToken(user.id, { label: "redaction epoch" });
  const id = (first.body as {
    search_id: string;
  }).search_id;
  const invalid = await finish(router, `${url}&search_id=${id}`);
  expect(invalid.status).toBe(409);
  expect(invalid.body).toMatchObject({ state: "superseded", reason: "redaction_changed" });
  expect(invalid.body).not.toHaveProperty("results");
});
it("rechecks the job redaction epoch after the last asynchronous physical proof", async () => {
  await conversation("a");
  const router = new Router();
  registerConversationRoutes(router, inlineLedgerReader());
  const original = ConversationSourceReader.prototype.verifyVersion;
  let changed = false;
  const proof = vi.spyOn(ConversationSourceReader.prototype, "verifyVersion").mockImplementation(async function (this: ConversationSourceReader, ...args: Parameters<ConversationSourceReader["verifyVersion"]>) {
    const result = await original.apply(this, args);
    if (!changed) {
      changed = true;
      const user = setupOperator(db, { display_name: "Operator" });
      new ClientAuthenticator(db, { secretsDir: path.join(root, "race-secrets") }).mintApiToken(user.id, { label: "during proof" });
    }
    return result;
  });
  try {
    const result = await finish(router, "/api/conversations/search?q=needle&exact=true");
    expect(changed).toBe(true);
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ state: "superseded", reason: "redaction_changed" });
    expect(result.body).not.toHaveProperty("total");
  }
  finally {
    proof.mockRestore();
  }
});
it("pins route ordering after readiness repair rather than before it", async () => {
  await conversation("a");
  await conversation("b");
  db.exec("UPDATE conversations SET started_at='2020-01-01' WHERE id='a'; UPDATE conversation_sources SET parser_format='provider-jsonl',parser_version='old',normalization_version='old',redaction_epoch=0 WHERE conversation_id='a'; UPDATE conversation_source_versions SET parser_format='provider-jsonl',parser_version='old',normalization_version='old',redaction_epoch=0 WHERE source_id IN (SELECT id FROM conversation_sources WHERE conversation_id='a')");
  configureSearchJobRuntime(db, { publish() { }, async repair(id) {
      expect(id).toBe("a");
      const { parserFormat, parserVersion, normalizationVersion, redactionEpoch } = CURRENT_CONVERSATION_SOURCE_EPOCHS;
      const current = `parser_format='${parserFormat}',parser_version='${parserVersion}',normalization_version='${normalizationVersion}',redaction_epoch=${redactionEpoch}`;
      db.exec(`UPDATE conversation_sources SET ${current} WHERE conversation_id='a'; UPDATE conversation_source_versions SET ${current} WHERE source_id IN (SELECT id FROM conversation_sources WHERE conversation_id='a'); UPDATE conversations SET started_at='2027-01-01' WHERE id='a'`);
    } });
  const router = new Router();
  registerConversationRoutes(router, inlineLedgerReader());
  const result = await finish(router, "/api/conversations/search?q=needle&exact=true");
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ total: 2, results: [{ conversation: { id: "a" } }, { conversation: { id: "b" } }] });
});
it("keeps frozen display fields when live metadata changes", async () => {
  await conversation("a");
  const router = new Router();
  registerConversationRoutes(router, inlineLedgerReader());
  const url = "/api/conversations/search?q=needle&exact=true";
  const first = await finish(router, url);
  expect(first.status).toBe(200);
  const id = (first.body as {
    search_id: string;
  }).search_id;
  db.prepare("UPDATE conversations SET title='z' WHERE id='a'").run();
  const pinned = await finish(router, `${url}&search_id=${id}`);
  expect(pinned.body).toMatchObject({ total: 1, results: [{ conversation: { id: "a", title: "a" } }] });
});
