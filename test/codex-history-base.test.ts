// A Codex rollout whose header carries history_base continues another rollout
// (paginated history, an edited message, or a fork): its transcript is the
// base's up to the cut, then its own records (issue 6ee21d7).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDb, type Db } from "../src/db.js";
import { triggerTargetedIngest } from "../src/ingestion.js";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { registerConversationRoutes } from "../src/routes/conversations.js";
import { Router } from "../src/server.js";
import { CodexParser } from "../src/parsers/codex.js";
import { ConversationCustodyStore } from "../src/conversations/custody-store.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";

// UUIDv7 ids dated 2026-11-23/24 UTC, as Codex mints them.
const THREAD = "01a209ac-04ec-7d50-b6e3-2563d7b73b11";
const SEGMENT = "01a20c3b-2254-7d62-babe-6b2ab3a13aa5";
const SEGMENT2 = "01a20c3c-0000-7000-8000-000000000002";
const FORK = "01a20c3d-0000-7000-8000-000000000003";

let tempDir = "";
let codexRoot = "";
let db: Db;
let clock = 1_000_000;

const line = (record: unknown) => `${JSON.stringify(record)}\n`;
const header = (id: string, extra: Record<string, unknown> = {}) => line({
  type: "session_meta", timestamp: "2026-11-23T18:29:58.124Z",
  payload: { id, timestamp: "2026-11-23T18:29:58.124Z", cwd: "/tmp/project", source: "vscode", thread_source: "user", base_instructions: { text: "x".repeat(70_000) }, ...extra },
});
const user = (text: string, minute: number) => line({ type: "response_item", timestamp: `2026-11-24T00:${String(minute).padStart(2, "0")}:00.000Z`, payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
const assistant = (text: string, minute: number) => line({ type: "response_item", timestamp: `2026-11-24T00:${String(minute).padStart(2, "0")}:30.000Z`, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } });
const lines = (text: string) => text.split("\n").length - 1;

function write(relative: string, content: string): string {
  const file = path.join(codexRoot, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

async function ingest(file: string): Promise<void> {
  clock += 100_000;
  await triggerTargetedIngest({ transcriptPath: file, now: clock });
}

async function texts(conversationId: string): Promise<string[]> {
  const router = new Router();
  registerConversationRoutes(router, inlineLedgerReader());
  const response = await router.invoke({ method: "GET", url: `/api/conversations/${conversationId}/blocks?limit=500` });
  expect(response.status).toBe(200);
  return (response.body as { blocks: Array<{ type: string; content: string }> }).blocks
    .filter((block) => block.type === "user_message" || block.type === "assistant_message")
    .map((block) => block.content);
}

/** A thread paginated into a first rollout and two further ones, the first cut before an edited tail; and a fork of its first segment. */
function thread() {
  const kept = header(THREAD) + user("one", 1) + assistant("first answer", 2);
  const base = write(`sessions/2026/11/23/rollout-2026-11-23T13-29-58-${THREAD}.jsonl`, kept + user("edited away", 3) + assistant("dropped", 4));
  const segmentBody = header(THREAD, { history_base: { thread_id: THREAD, end_ordinal_exclusive: lines(kept), end_byte_offset: Buffer.byteLength(kept) } })
    + user("two", 5) + assistant("second answer", 6);
  const segment = write(`sessions/2026/11/24/rollout-2026-11-24T01-25-31-${THREAD}_${SEGMENT}.jsonl`, segmentBody);
  const segment2 = write(`sessions/2026/11/24/rollout-2026-11-24T01-40-00-${THREAD}_${SEGMENT2}.jsonl`,
    header(THREAD, { history_base: { thread_id: SEGMENT, end_ordinal_exclusive: lines(kept) + lines(segmentBody), end_byte_offset: Buffer.byteLength(segmentBody) } })
    + user("three", 7) + assistant("third answer", 8));
  const fork = write(`archived_sessions/rollout-2026-11-24T01-50-00-${FORK}.jsonl`,
    header(FORK, { forked_from_id: THREAD, history_base: { thread_id: SEGMENT, end_ordinal_exclusive: lines(kept) + lines(segmentBody), end_byte_offset: Buffer.byteLength(segmentBody) } })
    + user("fork work", 9) + assistant("fork answer", 10));
  return { base, segment, segment2, fork };
}

type Row = { id: string; session_id: string; path: string; forked_from_session_id: string | null; started_at: string };
const rows = () => db.prepare("SELECT c.id, c.session_id, p.path, c.forked_from_session_id, c.started_at FROM conversations c LEFT JOIN conversation_current_paths p ON p.conversation_id = c.id ORDER BY c.session_id").all() as Row[];

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-history-base-"));
  codexRoot = path.join(tempDir, ".codex");
  db = migratedMemoryDb();
  setDb(db);
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("Codex history_base", () => {
  it("indexes a paginated thread as one conversation read through its rollouts, and a fork with its origin's history", async () => {
    const { base, segment, segment2, fork } = thread();
    for (const file of [segment2, base, fork, segment]) await ingest(file);

    const [thread_, forked] = rows();
    expect(rows()).toHaveLength(2);
    expect(thread_).toMatchObject({ session_id: THREAD, path: segment2, forked_from_session_id: null });
    expect(await texts(thread_.id)).toEqual(["one", "first answer", "two", "second answer", "three", "third answer"]);
    expect(forked).toMatchObject({ session_id: FORK, path: fork, forked_from_session_id: THREAD, started_at: "2026-11-23T18:29:58.124Z" });
    expect(await texts(forked.id)).toEqual(["one", "first answer", "two", "second answer", "fork work", "fork answer"]);

    fs.appendFileSync(segment2, user("four", 11) + assistant("fourth answer", 12));
    const fullParse = vi.spyOn(CodexParser.prototype, "parse");
    await ingest(segment2);
    expect(fullParse).not.toHaveBeenCalled();
    expect(await texts(thread_.id)).toEqual(["one", "first answer", "two", "second answer", "three", "third answer", "four", "fourth answer"]);
  });

  it("does not index a rollout whose base is missing", async () => {
    const { base, segment, segment2 } = thread();
    fs.unlinkSync(base);
    await ingest(segment);
    await ingest(segment2);
    expect(rows()).toEqual([]);
  });

  it("captures a continued rollout's bases into custody", async () => {
    const { base, segment, segment2 } = thread();
    for (const file of [base, segment]) {
      fs.writeFileSync(`${file}.zst`, zstdCompressSync(fs.readFileSync(file)));
      fs.unlinkSync(file);
    }
    const captured = await new ConversationCustodyStore(path.join(tempDir, "custody"))
      .capture({ conversation_id: "conv-thread", provider: "codex", session_id: THREAD, source_path: segment2 });
    expect(captured.manifest.files.filter((file) => file.dependency_role.endsWith("rollout"))
      .map((file) => [file.dependency_role, file.provider_relative_path])).toEqual(expect.arrayContaining([
      ["selected_rollout", path.relative(codexRoot, segment2)],
      ["history_base_rollout", path.relative(codexRoot, segment)],
      ["history_base_rollout", path.relative(codexRoot, base)],
    ]));
    const baseFile = captured.manifest.files.find((file) => file.provider_relative_path === path.relative(codexRoot, base))!;
    expect(fs.readFileSync(path.join(captured.version_path, baseFile.path), "utf8")).toContain("dropped");
  });
});
