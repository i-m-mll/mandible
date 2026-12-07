import { afterEach, beforeEach, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { setDb, type Db } from "../src/db.js";
import { configureIngestionWorker, configureProseIndexWriter, ingestBatchForWorker } from "../src/ingestion.js";
import { ProseIndexSearch, ProseIndexWriter } from "../src/conversations/prose-index.js";
import { readConversationSourceReadiness } from "../src/conversations/source-readiness.js";
import { ConversationSourceStore } from "../src/conversations/source-store.js";
import { addCredential, createUser } from "../src/users/store.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";

let tempDir = "";
let cacheDir = "";
let db: Db;
let writer: ProseIndexWriter;
let search: ProseIndexSearch;
const saved = { HOME: process.env.HOME, MANDIBLE_CONFIG_DIR: process.env.MANDIBLE_CONFIG_DIR, MANDIBLE_CONVERSATION_CACHE_DIR: process.env.MANDIBLE_CONVERSATION_CACHE_DIR };

function record(sessionId: string, uuid: string, role: "user" | "assistant", text: string, second: number): string {
  return `${JSON.stringify({
    uuid, type: role, timestamp: `2026-08-16T00:00:${String(second).padStart(2, "0")}.000Z`, sessionId, cwd: "/tmp/project",
    message: role === "user" ? { role, content: text } : { role, model: "claude-opus", content: text },
  })}\n`;
}

function writeSession(sessionId: string, turns: Array<[ "user" | "assistant", string ]>): string {
  const dir = path.join(tempDir, "home", ".claude", "projects", "-tmp-project");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, turns.map(([role, text], index) => record(sessionId, `${sessionId}-${index}`, role, text, index)).join(""));
  return file;
}

function conversationFor(file: string): string {
  return (db.prepare("SELECT conversation_id FROM conversation_current_paths WHERE path = ?").get(file) as { conversation_id: string }).conversation_id;
}

function indexFiles(): string[] {
  return fs.readdirSync(cacheDir).filter(name => name.startsWith("prose-index.") && name.endsWith(".db"));
}

async function until(condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-prose-index-"));
  cacheDir = path.join(tempDir, "cache");
  process.env.HOME = path.join(tempDir, "home");
  process.env.MANDIBLE_CONFIG_DIR = path.join(tempDir, "config");
  process.env.MANDIBLE_CONVERSATION_CACHE_DIR = cacheDir;
  db = migratedMemoryDb();
  setDb(db);
  configureIngestionWorker(() => {}, () => {});
  writer = new ProseIndexWriter(db);
  search = new ProseIndexSearch(db);
});

afterEach(() => {
  configureProseIndexWriter(null);
  search.close();
  writer.close();
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

it("backfills unindexed conversations and ranks a conversation holding every query word across blocks first", async () => {
  const both = writeSession("11111111-1111-4111-8111-111111111111", [["user", "Where is the quokka?"], ["assistant", "Ask the narwhal instead."]]);
  const one = writeSession("22222222-2222-4222-8222-222222222222", [["user", "Tell me about the quokka habitat"], ["assistant", "It lives on islands."]]);
  await ingestBatchForWorker([both, one], true);

  expect((await search.search({ text: "quokka", limit: 10 })).coverage).toMatchObject({ eligible: 2, indexed: 0, unindexed: 2 });

  const pass = await writer.backfill();
  expect(pass.indexed).toBe(2);

  const words = await search.search({ text: "Narwhal QUOKKA", limit: 10 });
  expect(words.coverage).toMatchObject({ eligible: 2, indexed: 2, unindexed: 0 });
  expect(words.hits.map(hit => hit.conversationId)).toEqual([conversationFor(both), conversationFor(one)]);
  expect(words.hits[0].matchedTerms).toBe(2);

  expect((await search.search({ text: '"quokka habitat"', limit: 10 })).hits.map(hit => hit.conversationId)).toEqual([conversationFor(one)]);
  expect((await search.search({ text: '"habitat quokka"', limit: 10 })).hits).toEqual([]);
  const mixed = await search.search({ text: '"quokka habitat" islands', limit: 10 });
  expect(mixed.terms).toBe(2);
  expect(mixed.hits.map(hit => [hit.conversationId, hit.matchedTerms])).toEqual([[conversationFor(one), 2]]);

  // Needles without a letter or digit match nothing, so they are dropped rather than failing every hit.
  const punctuated = await search.search({ text: "narwhal -> & \u{1F600} quokka", limit: 10 });
  expect(punctuated.terms).toBe(2);
  expect(punctuated.hits[0]).toMatchObject({ conversationId: conversationFor(both), matchedTerms: 2 });

  // The last unquoted word is also a prefix; earlier and quoted words are not.
  expect((await search.search({ text: "narwh", limit: 10 })).hits.map(hit => hit.conversationId)).toEqual([conversationFor(both)]);
  expect((await search.search({ text: "narwh quokka", limit: 10 })).hits.every(hit => hit.matchedTerms === 1)).toBe(true);
  expect((await search.search({ text: '"narwh"', limit: 10 })).hits).toEqual([]);

  // A type filter confines matches to that block type's column.
  expect((await search.search({ text: "quokka", limit: 10, types: ["assistant_message"] })).hits).toEqual([]);
  const assistant = await search.search({ text: "narwhal islands", limit: 10, types: ["assistant_message"] });
  expect(assistant.hits.map(hit => hit.conversationId).sort()).toEqual([conversationFor(both), conversationFor(one)].sort());
  expect(assistant.hits.every(hit => hit.positions.length === 1 && hit.positions[0] === 1)).toBe(true);
});

it("drops an unavailable conversation from the index and counts it apart", async () => {
  const file = writeSession("77777777-7777-4777-8777-777777777777", [["user", "Where is the tapir?"], ["assistant", "Gone"]]);
  await ingestBatchForWorker([file], true);
  await writer.backfill();
  expect((await search.search({ text: "tapir", limit: 10 })).hits).toHaveLength(1);

  new ConversationSourceStore(db).recordUnavailable(file);
  const pass = await writer.backfill();
  expect(pass).toMatchObject({ removed: 1, deferred: [] });
  const result = await search.search({ text: "tapir", limit: 10 });
  expect(result.hits).toEqual([]);
  expect(result.coverage).toEqual({ eligible: 0, indexed: 0, unindexed: 0, unavailable: 1 });
});

it("replaces an index file it cannot read", async () => {
  const file = writeSession("88888888-8888-4888-8888-888888888888", [["user", "Find the dugong"], ["assistant", "Done"]]);
  await ingestBatchForWorker([file], true);
  await writer.backfill();
  writer.close();
  search.close();
  const [indexFile] = indexFiles();
  for (const name of fs.readdirSync(cacheDir)) if (name.startsWith(`${indexFile}-`)) fs.rmSync(path.join(cacheDir, name));
  fs.writeFileSync(path.join(cacheDir, indexFile), "not a database".repeat(512));

  writer = new ProseIndexWriter(db);
  expect((await writer.backfill()).indexed).toBe(1);
  expect((await search.search({ text: "dugong", limit: 10 })).hits.map(hit => hit.conversationId)).toEqual([conversationFor(file)]);
});

it("indexes a live append through the ingestion publication without a backfill", async () => {
  configureProseIndexWriter(writer);
  const sessionId = "33333333-3333-4333-8333-333333333333";
  const file = writeSession(sessionId, [["user", "First question"], ["assistant", "First answer"]]);
  await ingestBatchForWorker([file], true);
  fs.appendFileSync(file, record(sessionId, `${sessionId}-2`, "user", "Now mention the axolotl", 2));
  await ingestBatchForWorker([file], false);

  const result = await search.search({ text: "axolotl", limit: 10 });
  expect(result.hits.map(hit => hit.conversationId)).toEqual([conversationFor(file)]);
  expect(result.coverage).toMatchObject({ eligible: 1, indexed: 1, unindexed: 0 });
});

it("prepares conversations without a ready structure generation before indexing them, and counts failed ones as unindexed", async () => {
  const repairable = writeSession("55555555-5555-4555-8555-555555555555", [["user", "Spot the okapi"], ["assistant", "Done"]]);
  const broken = writeSession("66666666-6666-4666-8666-666666666666", [["user", "Spot the okapi too"], ["assistant", "Done"]]);
  await ingestBatchForWorker([repairable, broken], true);
  const ids = [conversationFor(repairable), conversationFor(broken)];
  const blockCounts = ids.map(id => (db.prepare("SELECT block_count FROM conversations WHERE id = ?").get(id) as { block_count: number }).block_count);
  for (const id of ids) db.prepare("UPDATE conversations SET block_count = block_count + 1 WHERE id = ?").run(id);
  expect(ids.map(id => readConversationSourceReadiness(db, id).status)).toEqual(["repair_needed", "repair_needed"]);

  const prepared: string[] = [];
  writer.close();
  writer = new ProseIndexWriter(db, {
    prepare: async id => {
      prepared.push(id);
      if (id === ids[0]) db.prepare("UPDATE conversations SET block_count = ? WHERE id = ?").run(blockCounts[0], id);
      const readiness = readConversationSourceReadiness(db, id);
      return readiness.status === "ready" ? readiness : { ...readiness, status: "unavailable", reason: "repair_failed" };
    },
  });
  await writer.backfill();

  expect(prepared.sort()).toEqual([...ids].sort());
  const result = await search.search({ text: "okapi", limit: 10 });
  expect(result.hits.map(hit => hit.conversationId)).toEqual([ids[0]]);
  expect(result.coverage).toMatchObject({ eligible: 2, indexed: 1, unindexed: 1 });
});

it("the running backfill reindexes into a new file when the redaction epoch changes", async () => {
  const file = writeSession("44444444-4444-4444-8444-444444444444", [["user", "Find the pangolin"], ["assistant", "Done"]]);
  await ingestBatchForWorker([file], true);
  const stop = new AbortController();
  const running = writer.run({ signal: stop.signal, log: () => {}, pollMs: 10 });
  await until(async () => (await search.search({ text: "pangolin", limit: 10 })).hits.length === 1);
  const before = indexFiles();

  createUser(db, { slug: "agent", kind: "agent", display_name: "Agent" });
  addCredential(db, "agent", { type: "api_token", fingerprint: "f".repeat(64), label: "token" } as never);

  await until(async () => (await search.search({ text: "pangolin", limit: 10 })).hits.length === 1);
  stop.abort();
  await running;
  const after = indexFiles();
  expect(after).toHaveLength(1);
  expect(after).not.toEqual(before);
  expect((await search.search({ text: "pangolin", limit: 10 })).hits.map(hit => hit.conversationId)).toEqual([conversationFor(file)]);
});
