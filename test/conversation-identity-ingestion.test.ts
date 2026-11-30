// Conversation identity comes from the transcript file alone, and a path is
// only a locator (issue a96a259).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setDb, type Db } from "../src/db.js";
import { triggerReconcileForTest, triggerTargetedIngest } from "../src/ingestion.js";
import { backfillConversationForkOrigin } from "../src/conversations/fork-origin-backfill.js";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { registerConversationRoutes } from "../src/routes/conversations.js";
import { Router } from "../src/server.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";
import { CONVERSATION_BY_IDENTITY_SQL, conversationAtPathSql, findConversationByIdentity, transcriptIdentity } from "../src/conversations/identity.js";

const ORIGIN = "0a7a7a7a-0000-4000-8000-00000000000a";
const FORK = "0b7b7b7b-0000-4000-8000-00000000000b";

let tempDir = "";
let db: Db;
let clock = 1_000_000;

type Row = { id: string; session_id: string; agent_id: string | null; forked_from_session_id: string | null; block_count: number; path: string };

function rows(): Row[] {
  return db.prepare(`SELECT c.id, c.session_id, c.agent_id, c.forked_from_session_id, c.block_count, p.path
    FROM conversations c LEFT JOIN conversation_current_paths p ON p.conversation_id = c.id ORDER BY session_id, agent_id IS NOT NULL`).all() as Row[];
}

function writeJsonl(filePath: string, records: Array<Record<string, unknown>>): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  return filePath;
}

async function ingest(filePath: string): Promise<void> {
  clock += 100_000;
  await triggerTargetedIngest({ transcriptPath: filePath, now: clock });
}

function claudeMessage(sessionId: string, uuid: string, role: "user" | "assistant", text: string, second: number, extra: Record<string, unknown> = {}) {
  return {
    uuid, type: role, sessionId, cwd: "/tmp/project",
    timestamp: `2026-11-01T00:00:${String(second).padStart(2, "0")}.000Z`,
    message: { role, model: "claude-opus", content: role === "user" ? text : [{ type: "text", text }] },
    ...extra,
  };
}

function codexRollout(threadId: string, forkedFrom: string | null): string {
  const filePath = path.join(tempDir, ".codex", "sessions", "2026", "11", "01", `rollout-2026-11-01T00-00-00-${threadId}.jsonl`);
  const header = (id: string, origin: string | null) => ({
    type: "session_meta",
    timestamp: "2026-11-01T00:00:00.000Z",
    payload: { id, ...(origin ? { forked_from_id: origin } : {}), cwd: "/tmp/project", source: "vscode" },
  });
  return writeJsonl(filePath, [
    header(threadId, forkedFrom),
    ...(forkedFrom ? [header(forkedFrom, null)] : []),
    { type: "event_msg", timestamp: "2026-11-01T00:00:01.000Z", payload: { type: "user_message", message: `work for ${threadId}` } },
    { type: "response_item", timestamp: "2026-11-01T00:00:02.000Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] } },
  ]);
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-identity-"));
  db = migratedMemoryDb();
  setDb(db);
});

afterEach(() => {
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("conversation identity at ingest", () => {
  it("finds a row by identity through the identity index, and never finds a creation shell", () => {
    const insert = db.prepare(`INSERT INTO conversations (id, source, source_hash, source_mtime, started_at, session_id, agent_id)
      VALUES (?, ?, 'h', 0, '2026-11-01', ?, ?)`);
    insert.run("main", "claude_code", ORIGIN, null);
    insert.run("sub", "claude_code", ORIGIN, "x1");
    insert.run("shell", "claude_code", "", null);
    expect(findConversationByIdentity(db, { source: "claude_code", sessionId: ORIGIN, agentId: "x1" })?.id).toBe("sub");
    expect(findConversationByIdentity(db, { source: "claude_code", sessionId: ORIGIN, agentId: null })?.id).toBe("main");
    expect(findConversationByIdentity(db, { source: "claude_code", sessionId: "", agentId: null })).toBeUndefined();
    // Ingestion looks up every parsed file this way; a scan of one provider's rows costs about 90 times as much.
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${CONVERSATION_BY_IDENTITY_SQL}`).all("codex", "s", "") as Array<{ detail: string }>)
      .map((row) => row.detail).join("\n");
    expect(plan).toMatch(/SEARCH c USING INDEX idx_conv_identity/);
  });

  it("identifies a Claude fork by its file name, records its origin, and keeps copied subagents with the origin", async () => {
    const project = path.join(tempDir, ".claude", "projects", "-tmp-project");
    const origin = [
      claudeMessage(ORIGIN, "u1", "user", "start", 1),
      claudeMessage(ORIGIN, "a1", "assistant", "ok", 2),
    ];
    const subagent = [
      claudeMessage(ORIGIN, "s1", "user", "subtask", 3, { isSidechain: true }),
      claudeMessage(ORIGIN, "s2", "assistant", "subtask done", 4, { isSidechain: true }),
    ];
    const originPath = writeJsonl(path.join(project, `${ORIGIN}.jsonl`), origin);
    const originSubagent = writeJsonl(path.join(project, ORIGIN, "subagents", "agent-x1.jsonl"), subagent);
    const forkPath = writeJsonl(path.join(project, `${FORK}.jsonl`), [
      ...origin,
      claudeMessage(FORK, "u2", "user", "branch off", 5),
      claudeMessage(FORK, "a2", "assistant", "branched", 6),
    ]);
    const copiedSubagent = writeJsonl(path.join(project, FORK, "subagents", "agent-x1.jsonl"), subagent);

    for (const file of [originPath, originSubagent, forkPath, copiedSubagent]) await ingest(file);

    expect(rows().map(({ session_id, agent_id, forked_from_session_id, block_count, path }) =>
      ({ session_id, agent_id, forked_from_session_id, block_count, path }))).toEqual([
      { session_id: ORIGIN, agent_id: null, forked_from_session_id: null, block_count: 2, path: originPath },
      { session_id: ORIGIN, agent_id: "x1", forked_from_session_id: null, block_count: 2, path: originSubagent },
      { session_id: FORK, agent_id: null, forked_from_session_id: ORIGIN, block_count: 4, path: forkPath },
    ]);
    const subagentRow = rows().find((row) => row.agent_id === "x1")!;
    expect(db.prepare(`SELECT alias.path, alias.availability FROM conversation_source_aliases alias
      JOIN conversation_sources source ON source.id = alias.source_id
      WHERE source.conversation_id = ? ORDER BY alias.path`).all(subagentRow.id)).toEqual([
      { path: originSubagent, availability: "available" },
      { path: copiedSubagent, availability: "available" },
    ].sort((a, b) => a.path.localeCompare(b.path)));
    for (const locator of [originSubagent, copiedSubagent]) {
      expect(db.prepare(`SELECT c.id FROM conversations c WHERE ${conversationAtPathSql("c")}`).all(locator)).toEqual([{ id: subagentRow.id }]);
    }

    const router = new Router();
    registerConversationRoutes(router, inlineLedgerReader());
    for (const row of rows()) {
      expect((await router.invoke({ method: "GET", url: `/api/conversations/${row.id}` })).status).toBe(200);
    }

    const events: string[] = [];
    await triggerReconcileForTest({ watchConfigs: [{ base: project, glob: "**/*.jsonl" }], log: (_level, event) => events.push(event) });
    expect(events).not.toContain("ingestion_further_path_attached");
    expect(rows()).toHaveLength(3);
  });

  it("identifies a Codex fork by its own header and records forked_from_id, also by backfill", async () => {
    const originPath = codexRollout(ORIGIN, null);
    const forkPath = codexRollout(FORK, ORIGIN);
    await ingest(originPath);
    await ingest(forkPath);

    expect(rows().map(({ session_id, forked_from_session_id }) => ({ session_id, forked_from_session_id }))).toEqual([
      { session_id: ORIGIN, forked_from_session_id: null },
      { session_id: FORK, forked_from_session_id: ORIGIN },
    ]);

    db.prepare("UPDATE conversations SET forked_from_session_id = NULL").run();
    expect(await backfillConversationForkOrigin(db)).toEqual({ conversations: 2, unreadable: 0, recorded: 1 });
    expect(rows().map((row) => row.forked_from_session_id)).toEqual([null, ORIGIN]);
  });

  it("takes a headerless Codex rollout's whole thread id from its file name, also for a continuing segment", () => {
    for (const name of [`rollout-2026-08-12T09-55-57-${ORIGIN}.jsonl`, `rollout-2026-08-12T09-55-57-${ORIGIN}_2.jsonl`]) {
      expect(transcriptIdentity({ source: "codex", path: `/sessions/2026/08/12/${name}`, sessionMetaId: null, forkedFromId: null }).sessionId)
        .toBe(ORIGIN);
    }
  });
});
