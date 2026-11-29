// One-time spawn-task backfill for Claude subagents indexed before the parser
// reported spawn tasks. The startup ingestion reconcile runs it once per
// database and records its result in `meta`. It reads the same provider
// records the Claude parser does, through the parser's own readers: a
// subagent's meta.json sidecar, and the Agent/Task calls and results in its
// parent's transcript.

import * as fs from "node:fs";
import * as readline from "node:readline";
import type { Db } from "../db.js";
import { recordSpawnTasks } from "../conversation-lineage.js";
import { ClaudeParser, readClaudeSubagentSpawnTask } from "../parsers/claude.js";

const BACKFILL_MARKER = "subagent_spawn_tasks_backfill_v1";
const SPAWN_RECORD_MARKERS = ['"agentId"', '"name":"Agent"', '"name":"Task"'];

export interface SpawnTaskBackfillResult {
  subagents: number;
  parents: number;
  unreadable: number;
  recorded: number;
  elapsed_ms: number;
}

/** Run the backfill unless this database has already recorded it. */
export async function backfillSubagentSpawnTasksOnce(
  db: Db,
  cooperate?: () => Promise<void>,
): Promise<SpawnTaskBackfillResult | null> {
  if (db.prepare("SELECT 1 FROM meta WHERE key = ?").get(BACKFILL_MARKER)) return null;
  const result = await backfillSubagentSpawnTasks(db, cooperate);
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING")
    .run(BACKFILL_MARKER, JSON.stringify({ completed_at: Date.now(), ...result }));
  return result;
}

const MISSING_TASK_SQL = `child.source = 'claude_code' AND child.agent_id IS NOT NULL AND child.parent_conversation_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM subagent_spawn_tasks t
                   WHERE t.source = child.source AND t.session_id = child.session_id AND t.agent_id = child.agent_id)`;

/**
 * Record the spawn tasks of every indexed Claude subagent that has none: from
 * its own sidecar, then from the structured spawn results in its parent's
 * transcript.
 */
export async function backfillSubagentSpawnTasks(
  db: Db,
  cooperate?: () => Promise<void>,
): Promise<SpawnTaskBackfillResult> {
  const started = performance.now();
  const result: SpawnTaskBackfillResult = { subagents: 0, parents: 0, unreadable: 0, recorded: 0, elapsed_ms: 0 };
  const subagents = db.prepare(`SELECT child.source_path, child.session_id FROM conversations child WHERE ${MISSING_TASK_SQL}`)
    .all() as Array<{ source_path: string; session_id: string }>;
  result.subagents = subagents.length;
  for (const [index, subagent] of subagents.entries()) {
    const task = await readClaudeSubagentSpawnTask(subagent.source_path);
    if (task) result.recorded += recordSpawnTasks(db, { source: "claude_code", session_id: subagent.session_id }, [task]);
    if (index % 100 === 99) await cooperate?.();
  }

  const parents = db.prepare(`
    SELECT DISTINCT parent.source_path, parent.session_id
      FROM conversations child JOIN conversations parent ON parent.id = child.parent_conversation_id
     WHERE parent.source = 'claude_code' AND ${MISSING_TASK_SQL}
  `).all() as Array<{ source_path: string; session_id: string }>;
  result.parents = parents.length;
  const parser = new ClaudeParser();
  for (const parent of parents) {
    const raw = await readSpawnRecords(parent.source_path);
    if (raw === null) {
      result.unreadable += 1;
      continue;
    }
    if (raw) {
      const parsed = await parser.parseIncremental({
        filePath: parent.source_path, raw, baseBlockCount: 0, baseRecordCount: 0,
        sourceHash: "spawn-task-backfill", sourceMtime: 0,
      });
      if (parsed) result.recorded += recordSpawnTasks(db, { source: "claude_code", session_id: parent.session_id }, parsed.spawnTasks);
    }
    await cooperate?.();
  }
  result.elapsed_ms = Math.round(performance.now() - started);
  return result;
}

/** The transcript's lines that can record a spawn, in order; null when the transcript cannot be read. */
async function readSpawnRecords(filePath: string): Promise<string | null> {
  const stream = fs.createReadStream(filePath, { encoding: "utf8", highWaterMark: 1 << 20 });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const kept: string[] = [];
  try {
    for await (const line of lines) {
      if (SPAWN_RECORD_MARKERS.some((marker) => line.includes(marker))) kept.push(line);
    }
  } catch {
    return null;
  } finally {
    lines.close();
    stream.destroy();
  }
  return kept.length ? `${kept.join("\n")}\n` : "";
}
