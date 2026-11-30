// One-time effort backfill for descendant conversations indexed before their
// parser reported effort. The startup ingestion reconcile runs it once per
// database and records its result in `meta`. It reads each transcript from its
// end for the last record that names an effort, through the parsers' own
// extractors, so it agrees with what a full parse would store.

import * as fs from "node:fs";
import type { Db } from "../db.js";
import { claudeRecordEffort } from "../parsers/claude.js";
import { codexRecordEffort } from "../parsers/codex.js";
import { runBackfillOnce } from "./spawn-task-backfill.js";

const BACKFILL_MARKER = "conversation_effort_backfill_v1";
const CHUNK_BYTES = 1 << 18;
const NEWLINE = 0x0a;

type EffortSource = { marker: string; effortOf(record: Record<string, unknown>): string | null };

const SOURCES: Readonly<Record<"claude_code" | "codex", EffortSource>> = {
  claude_code: { marker: '"api-request"', effortOf: claudeRecordEffort },
  codex: { marker: '"turn_context"', effortOf: codexRecordEffort },
};

export interface EffortBackfillResult {
  conversations: number;
  unreadable: number;
  recorded: number;
  elapsed_ms: number;
}

export async function backfillConversationEffortOnce(
  db: Db,
  cooperate?: () => Promise<void>,
): Promise<EffortBackfillResult | null> {
  return runBackfillOnce(db, BACKFILL_MARKER, () => backfillConversationEffort(db, cooperate));
}

/** Record the effort of every descendant conversation that has none, from its transcript's last effort record. */
export async function backfillConversationEffort(
  db: Db,
  cooperate?: () => Promise<void>,
): Promise<EffortBackfillResult> {
  const started = performance.now();
  const rows = db.prepare(`SELECT c.id, c.source, cur.path AS source_path
    FROM conversations c JOIN conversation_current_paths cur ON cur.conversation_id = c.id
    WHERE c.effort IS NULL AND c.parent_conversation_id IS NOT NULL AND c.source IN ('claude_code', 'codex')`)
    .all() as Array<{ id: string; source: "claude_code" | "codex"; source_path: string }>;
  const update = db.prepare("UPDATE conversations SET effort = ? WHERE id = ? AND effort IS NULL");
  const result: EffortBackfillResult = { conversations: rows.length, unreadable: 0, recorded: 0, elapsed_ms: 0 };
  for (const [index, row] of rows.entries()) {
    const effort = await lastEffort(row.source_path, SOURCES[row.source]);
    if (effort === undefined) result.unreadable += 1;
    else if (effort !== null) result.recorded += update.run(effort, row.id).changes;
    if (index % 100 === 99) await cooperate?.();
  }
  result.elapsed_ms = Math.round(performance.now() - started);
  return result;
}

/** The effort of the transcript's last record that names one; null when none does, undefined when it cannot be read. */
async function lastEffort(filePath: string, source: EffortSource): Promise<string | null | undefined> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(filePath, "r");
  } catch {
    return undefined;
  }
  try {
    let end = (await handle.stat()).size;
    let carry = Buffer.alloc(0);
    while (end > 0) {
      const start = Math.max(0, end - CHUNK_BYTES);
      const chunk = Buffer.alloc(end - start);
      await handle.read(chunk, 0, chunk.length, start);
      const data = Buffer.concat([chunk, carry]);
      const breakAt = start === 0 ? -1 : data.indexOf(NEWLINE);
      end = start;
      if (start > 0 && breakAt === -1) {
        carry = data;
        continue;
      }
      carry = data.subarray(0, Math.max(breakAt, 0));
      const effort = lastEffortIn(data.subarray(breakAt + 1), source);
      if (effort) return effort;
    }
    return null;
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

/** The effort of the last record among complete lines that names one. */
function lastEffortIn(lines: Buffer, source: EffortSource): string | null {
  for (let lineEnd = lines.length; lineEnd > 0;) {
    const at = lines.lastIndexOf(NEWLINE, lineEnd - 1);
    const effort = recordEffort(lines.subarray(at + 1, lineEnd), source);
    if (effort) return effort;
    lineEnd = Math.max(at, 0);
  }
  return null;
}

function recordEffort(line: Buffer, source: EffortSource): string | null {
  const text = line.toString("utf8");
  if (!text.includes(source.marker)) return null;
  try {
    const record: unknown = JSON.parse(text);
    return record && typeof record === "object" ? source.effortOf(record as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
