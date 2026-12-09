// Bug: bff6ed6 — macOS reassigns st_dev per mount, so a recorded filesystem
// device differs after every reboot. Startup reconcile and freshness reads
// compared it and re-ingested every unchanged source.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { setDb, type Db } from "../src/db.js";
import { configureIngestionWorker, triggerExactPathIngest, triggerReconcileForTest } from "../src/ingestion.js";
import { ensureExactConversationFresh } from "../src/conversations/freshness.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";

const SESSION = "5a0c2f6e-0d1b-4c8e-9f3a-7b2d1e4c6a90";

let tempDir = "";
let db: Db;
let codexFile = "";
let claudeFile = "";
let watchConfigs: Array<{ base: string; glob: string }> = [];

const jsonl = (rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
const claudeMessage = (uuid: string, role: "user" | "assistant", text: string) => ({
  uuid, type: role, timestamp: "2026-12-09T00:00:00.000Z", sessionId: SESSION, cwd: "/tmp/proj",
  message: { role, model: "claude-opus", content: role === "user" ? text : [{ type: "text", text }] },
});
const codexMessage = (role: "user" | "assistant", text: string) => ({
  type: "response_item", timestamp: "2026-12-09T00:00:01.000Z",
  payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
});

async function reconciled(): Promise<unknown[]> {
  const ingested: unknown[] = [];
  await triggerReconcileForTest({
    watchConfigs,
    log: (_level, event, data) => { if (event === "ingestion_complete") ingested.push(data?.file); },
  });
  return ingested;
}

async function freshnessIngests(): Promise<number> {
  const { id } = db.prepare("SELECT conversation_id AS id FROM conversation_current_paths WHERE path = ?").get(claudeFile) as { id: string };
  let ingests = 0;
  await ensureExactConversationFresh(db, id, {
    ingest: (file) => { ingests += 1; return triggerExactPathIngest(file); },
  });
  return ingests;
}

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(testRuntimeRoot, "source-reboot-"));
  const codexBase = path.join(tempDir, ".codex", "sessions");
  const claudeBase = path.join(tempDir, ".claude", "projects");
  codexFile = path.join(codexBase, "2026", "12", "09", "rollout-2026-12-09T00-00-00-reboot.jsonl");
  claudeFile = path.join(claudeBase, "-tmp-proj", `${SESSION}.jsonl`);
  fs.mkdirSync(path.dirname(codexFile), { recursive: true });
  fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
  fs.writeFileSync(codexFile, jsonl([
    { type: "session_meta", timestamp: "2026-12-09T00:00:00.000Z", payload: { id: "reboot", cwd: "/tmp/proj" } },
    codexMessage("user", "hello"), codexMessage("assistant", "hi"),
  ]));
  fs.writeFileSync(claudeFile, jsonl([claudeMessage("u1", "user", "hello"), claudeMessage("a1", "assistant", "hi")]));
  watchConfigs = [{ base: codexBase, glob: "**/*.jsonl" }, { base: claudeBase, glob: "**/*.jsonl" }];
  db = migratedMemoryDb();
  setDb(db);
  configureIngestionWorker(() => {}, () => {});
  await triggerReconcileForTest({ watchConfigs });
  expect(db.prepare("SELECT COUNT(*) AS n FROM conversation_source_versions").get()).toEqual({ n: 2 });
});

afterEach(() => {
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("conversation source identity across a reboot", () => {
  it.each([["a previous boot's device", "previous-boot"], ["no device", null]])(
    "ingests nothing for unchanged sources recorded with %s",
    async (_label, device) => {
      db.prepare("UPDATE conversation_source_versions SET filesystem_device = ?").run(device);
      expect(await reconciled()).toEqual([]);
      expect(await freshnessIngests()).toBe(0);
    },
  );

  it("re-ingests a source replaced at its path or rewritten in place", async () => {
    const original = fs.statSync(codexFile);
    const replacement = `${codexFile}.next`;
    fs.copyFileSync(codexFile, replacement);
    fs.utimesSync(replacement, original.atime, original.mtime);
    fs.renameSync(replacement, codexFile);
    expect(fs.statSync(codexFile).ino).not.toBe(original.ino);
    expect(await reconciled()).toEqual([codexFile]);

    const claude = fs.statSync(claudeFile, { bigint: true });
    fs.writeFileSync(claudeFile, fs.readFileSync(claudeFile));
    fs.utimesSync(claudeFile, claude.atime, claude.mtime);
    const rewritten = fs.statSync(claudeFile, { bigint: true });
    expect(rewritten.ino).toBe(claude.ino);
    expect(rewritten.ctimeNs).not.toBe(claude.ctimeNs);
    expect(await freshnessIngests()).toBe(1);
  });
});
