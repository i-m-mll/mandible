import { afterEach, beforeEach, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { setDb, type Db } from "../src/db.js";
import { configureIngestionWorker, ingestBatchForWorker } from "../src/ingestion.js";
import { IngestionWorkerService } from "../src/ingestion-worker-service.js";
import { readConversationSourceReadiness } from "../src/conversations/source-readiness.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";

let tempDir = "";
let db: Db;
const saved = { HOME: process.env.HOME, MANDIBLE_CONFIG_DIR: process.env.MANDIBLE_CONFIG_DIR, MANDIBLE_CONVERSATION_CACHE_DB: process.env.MANDIBLE_CONVERSATION_CACHE_DB };

function writeSession(sessionId: string, turns: number): string {
  const dir = path.join(tempDir, "home", ".claude", "projects", "-tmp-project");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, Array.from({ length: turns }, (_, index) => {
    const role = index % 2 ? "assistant" : "user";
    return `${JSON.stringify({
      uuid: `${sessionId}-${index}`, type: role, timestamp: new Date(Date.UTC(2026, 7, 16, 0, 0, index)).toISOString(),
      sessionId, cwd: "/tmp/project",
      message: role === "user" ? { role, content: `question ${index}` } : { role, model: "claude-opus", content: `answer ${index}` },
    })}\n`;
  }).join(""));
  return file;
}

function published(file: string): boolean {
  return db.prepare("SELECT 1 FROM conversation_current_paths WHERE path = ?").get(file) !== undefined;
}

function conversationFor(file: string): string {
  return (db.prepare("SELECT conversation_id FROM conversation_current_paths WHERE path = ?").get(file) as { conversation_id: string }).conversation_id;
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-ingestion-preemption-"));
  process.env.HOME = path.join(tempDir, "home");
  process.env.MANDIBLE_CONFIG_DIR = path.join(tempDir, "config");
  process.env.MANDIBLE_CONVERSATION_CACHE_DB = path.join(tempDir, "cache", "search-cache.db");
  db = migratedMemoryDb();
  setDb(db);
  configureIngestionWorker(() => {}, () => {});
});

afterEach(() => {
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

it("serves a selected read that arrives during a background preparation before that preparation completes", async () => {
  const background = writeSession("11111111-1111-4111-8111-111111111111", 400);
  const selected = writeSession("22222222-2222-4222-8222-222222222222", 4);
  let backgroundPublishedAtSelection: boolean | undefined;
  let selectedRead: Promise<void> | undefined;
  const service = new IngestionWorkerService({
    ingest: async (filePath, requirements, withinPass, cooperate) => {
      if (filePath === background) {
        selectedRead = service.execute({ kind: "ingest", paths: [selected], bypassSameMtimeUnchanged: true, priority: true })
          .then(() => { backgroundPublishedAtSelection = published(background); });
      }
      await ingestBatchForWorker([filePath], requirements.forceFull, requirements.bypassSameMtimeUnchanged, true, cooperate, withinPass);
    },
    needsFollowup: async () => false,
    reconcile: async () => {},
    fullIngest: async () => undefined,
  });

  await service.execute({ kind: "ingest", paths: [background], bypassSameMtimeUnchanged: true, priority: false });
  await selectedRead;

  expect(backgroundPublishedAtSelection).toBe(false);
  expect(readConversationSourceReadiness(db, conversationFor(background)).status).toBe("ready");
  expect(readConversationSourceReadiness(db, conversationFor(selected)).status).toBe("ready");
});
