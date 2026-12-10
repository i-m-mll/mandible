import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, type Readable } from "node:stream";

import { setDb, type Db } from "../src/db.js";
import { triggerTargetedIngest } from "../src/ingestion.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";

const sourceBytesRead = { total: 0 };

vi.mock("../src/conversations/logical-source.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/conversations/logical-source.js")>();
  return {
    ...actual,
    openLogicalSource: async (...args: Parameters<typeof actual.openLogicalSource>) => {
      const handle = await actual.openLogicalSource(...args);
      return new Proxy(handle, {
        get(target, property) {
          if (property === "read") {
            return async (...readArgs: unknown[]) => {
              const result = await (target.read as (...values: unknown[]) => Promise<{ bytesRead: number }>)(...readArgs);
              sourceBytesRead.total += result.bytesRead;
              return result;
            };
          }
          if (property === "createReadStream") {
            return (options: unknown) => {
              const counted = new PassThrough();
              counted.on("data", (chunk: Buffer) => { sourceBytesRead.total += chunk.length; });
              return (target.createReadStream(options as never) as Readable).pipe(counted);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
});

let tempDir = "";
let db: Db;

function row(text: string, second: number, role: "user" | "assistant" = "assistant"): string {
  return `${JSON.stringify({
    type: "response_item",
    timestamp: `2026-07-02T00:00:${String(second).padStart(2, "0")}.000Z`,
    payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
  })}\n`;
}

async function append(filePath: string, content: string, tick: number): Promise<void> {
  await fsp.appendFile(filePath, content, "utf8");
  const time = new Date(1_800_000_000_000 + tick * 1000);
  await fsp.utimes(filePath, time, time);
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-append-cost-"));
  process.env.HOME = path.join(tempDir, "home");
  db = migratedMemoryDb();
  setDb(db);
});

afterEach(() => {
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("append ingestion of a live transcript", () => {
  it("reads the appended bytes and the sealed prefix's last block, not the whole prefix", async () => {
    const sessionDir = path.join(tempDir, "home", ".codex", "sessions", "2026", "07", "02");
    await fsp.mkdir(sessionDir, { recursive: true });
    const sessionPath = path.join(sessionDir, "rollout-2026-07-02T00-00-00-appendcost.jsonl");
    await append(sessionPath, `${JSON.stringify({ type: "session_meta", timestamp: "2026-07-02T00:00:00.000Z",
      payload: { id: "appendcost", cwd: "/tmp/project", model_provider: "openai" } })}\n`
      + row("x".repeat(2 * 1024 * 1024), 1) + row("next turn", 2, "user") + row("ok", 3), 1);
    await triggerTargetedIngest({ transcriptPath: sessionPath, now: 1_000 });
    await append(sessionPath, row("first append", 4), 2);
    await triggerTargetedIngest({ transcriptPath: sessionPath, now: 2_000 });

    const appended = row("second append", 5);
    await append(sessionPath, appended, 3);
    sourceBytesRead.total = 0;

    await triggerTargetedIngest({ transcriptPath: sessionPath, now: 3_000 });

    const published = db.prepare(`
      SELECT version.byte_length FROM conversation_sources source
        JOIN conversation_source_versions version ON version.id = source.current_version_id
    `).get() as { byte_length: number };
    expect(published.byte_length).toBe(fs.statSync(sessionPath).size);
    expect(sourceBytesRead.total).toBeLessThan(Buffer.byteLength(appended) + 64 * 1024);
  });
});
