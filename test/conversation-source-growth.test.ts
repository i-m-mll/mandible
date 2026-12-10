import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDb, type Db } from "../src/db.js";
import { ConversationSourceStore } from "../src/conversations/source-store.js";
import { CURRENT_CONVERSATION_SOURCE_EPOCHS } from "../src/conversations/source-types.js";
import { getConversationStructureCache } from "../src/conversations/structure-cache.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";

/** Runs once after the snapshot's stream yields its first chunk, while the index pass is reading. */
let duringIndexPass: (() => void) | null = null;
vi.mock("../src/conversations/logical-source.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/conversations/logical-source.js")>();
  return {
    ...actual,
    openLogicalSource: async (...args: Parameters<typeof actual.openLogicalSource>) => {
      const handle = await actual.openLogicalSource(...args);
      const hook = duringIndexPass;
      if (!hook) return handle;
      duringIndexPass = null;
      return new Proxy(handle, {
        get(target, property) {
          if (property !== "createReadStream") return Reflect.get(target, property, target);
          return (options: Parameters<typeof target.createReadStream>[0]) => {
            const inner = target.createReadStream(options);
            return Readable.from((async function* () {
              let first = true;
              for await (const chunk of inner) {
                yield chunk;
                if (first) { first = false; hook(); }
              }
            })(), { objectMode: false });
          };
        },
      });
    },
  };
});

const row = (text: string) => `${JSON.stringify({ uuid: text, type: "user", timestamp: "2026-10-01T00:00:00Z",
  sessionId: "growth", cwd: "/tmp/project", message: { role: "user", content: text } })}\n`;
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

let root: string;
let file: string;
let db: Db;
const initial = row("first") + row("second");

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-source-growth-"));
  file = path.join(root, ".claude", "projects", "fixture", "growth.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, initial);
  db = migratedMemoryDb();
  setDb(db);
  db.prepare(`INSERT INTO conversations (id, source, source_hash, source_mtime, title, started_at, block_count, session_id, created_at, updated_at)
    VALUES ('growth', 'claude_code', 'hash', 1, 'growth', '2026-01-01', 0, 'growth', '2026-01-01', '2026-01-01')`).run();
});

afterEach(() => {
  duringIndexPass = null;
  getConversationStructureCache(db).close();
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const input = () => ({ conversationId: "growth", provider: "claude_code" as const, nativeSessionId: "growth",
  filePath: file, blocks: [], structuralMode: "replace" as const, ...CURRENT_CONVERSATION_SOURCE_EPOCHS });

/** One index pass with no expected snapshot; `beforePublication` runs after preparation, while the pass waits for the writer. */
async function indexPass(beforePublication?: () => void): Promise<void> {
  const prepared = await new ConversationSourceStore(db).prepareConversation(input());
  try {
    beforePublication?.();
    db.transaction(() => prepared.publish()).immediate();
  } finally { await prepared.dispose(); }
}

function published(): { byte_length: number; content_sha256: string } | undefined {
  return db.prepare(`SELECT v.byte_length, v.content_sha256 FROM conversation_sources s
    JOIN conversation_source_versions v ON v.id = s.current_version_id WHERE s.conversation_id = 'growth'`).get() as never;
}

const append = () => fs.appendFileSync(file, row("appended"));
/** Rewrites the file in place, on the same inode, leaving it longer than before. */
const rewrite = () => fs.writeFileSync(file, row("rewritten first") + row("rewritten second") + row("third"));

/** The points between snapshot and publication where a change lands, each running one index pass. */
const points: Array<[string, (change: () => void) => Promise<void>]> = [
  ["during the index pass", (change) => {
    duringIndexPass = change;
    return indexPass();
  }],
  ["between preparation and publication", (change) => indexPass(change)],
];

describe("a source that changes between snapshot and publication", () => {
  it.each(points)("publishes the snapshot's extent when a line is appended %s", async (_point, run) => {
    await run(append);
    expect(published()).toEqual({ byte_length: Buffer.byteLength(initial), content_sha256: sha256(initial) });

    await indexPass();
    const grown = fs.readFileSync(file);
    expect(published()).toEqual({ byte_length: grown.length, content_sha256: sha256(grown) });
  });

  it.each(points)("refuses a rewrite in place that leaves the file longer %s", async (_point, run) => {
    await expect(run(rewrite)).rejects.toThrow(/conversation source changed/);
    expect(published()).toBeUndefined();
  });
});
