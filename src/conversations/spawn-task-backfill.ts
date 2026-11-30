// One-time spawn-task backfills for subagents indexed before their parser
// reported spawn tasks, one per provider. The startup ingestion reconcile runs
// each once per database and records its result in `meta`. For Claude it reads
// the same provider records the parser does, through the parser's own readers:
// a subagent's meta.json sidecar, and the Agent/Task calls and results in its
// parent's transcript. For Codex it reads each thread's agent path from Codex's
// own thread registry, which outlives the rollouts Codex prunes.

import * as fs from "node:fs";
import * as readline from "node:readline";
import type { Db } from "../db.js";
import { recordSpawnTasks } from "../conversation-lineage.js";
import { ClaudeParser, readClaudeSubagentMeta } from "../parsers/claude.js";
import { CodexThreadRegistry } from "./lineage-backfill.js";

const BACKFILL_MARKER = "subagent_spawn_tasks_backfill_v1";
const CODEX_BACKFILL_MARKER = "subagent_spawn_tasks_backfill_codex_v1";
const SPAWN_RECORD_MARKERS = ['"agentId"', '"name":"Agent"', '"name":"Task"'];

export interface SpawnTaskBackfillResult {
  subagents: number;
  parents: number;
  unreadable: number;
  recorded: number;
  elapsed_ms: number;
}

/** Run each provider's backfill unless this database has already recorded it; null when none ran. */
export async function backfillSubagentSpawnTasksOnce(
  db: Db,
  cooperate?: () => Promise<void>,
): Promise<{ claude: SpawnTaskBackfillResult | null; codex: CodexSpawnTaskBackfillResult | null } | null> {
  const claude = await runBackfillOnce(db, BACKFILL_MARKER, () => backfillSubagentSpawnTasks(db, cooperate));
  const codex = await runBackfillOnce(db, CODEX_BACKFILL_MARKER, async () => backfillCodexSpawnTasks(db));
  return claude || codex ? { claude, codex } : null;
}

export async function runBackfillOnce<T extends object>(db: Db, marker: string, run: () => Promise<T>): Promise<T | null> {
  if (db.prepare("SELECT 1 FROM meta WHERE key = ?").get(marker)) return null;
  const result = await run();
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING")
    .run(marker, JSON.stringify({ completed_at: Date.now(), ...result }));
  return result;
}

function missingTaskSql(source: "claude_code" | "codex"): string {
  return `child.source = '${source}' AND child.agent_id IS NOT NULL AND child.parent_conversation_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM subagent_spawn_tasks t
                   WHERE t.source = child.source AND t.session_id = child.session_id AND t.agent_id = child.agent_id)`;
}

const MISSING_TASK_SQL = missingTaskSql("claude_code");

export interface CodexSpawnTaskBackfillResult {
  subagents: number;
  recorded: number;
  elapsed_ms: number;
}

/** Record the task name of every indexed Codex subagent that has none, from Codex's thread registry. */
export function backfillCodexSpawnTasks(db: Db, registry = new CodexThreadRegistry()): CodexSpawnTaskBackfillResult {
  const started = performance.now();
  const subagents = db.prepare(`SELECT cur.path AS source_path, child.session_id, child.agent_id FROM conversations child
    JOIN conversation_current_paths cur ON cur.conversation_id = child.id WHERE ${missingTaskSql("codex")}`)
    .all() as Array<{ source_path: string; session_id: string; agent_id: string }>;
  let recorded = 0;
  try {
    for (const subagent of subagents) {
      const lineage = registry.threadLineage(subagent.source_path, subagent.session_id);
      if (lineage?.taskName) {
        recorded += recordSpawnTasks(db, { source: "codex", session_id: subagent.session_id },
          [{ agentId: subagent.agent_id, task: lineage.taskName }]);
      }
    }
  } finally {
    registry.close();
  }
  return { subagents: subagents.length, recorded, elapsed_ms: Math.round(performance.now() - started) };
}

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
  const subagents = db.prepare(`SELECT cur.path AS source_path, child.session_id FROM conversations child
    JOIN conversation_current_paths cur ON cur.conversation_id = child.id WHERE ${MISSING_TASK_SQL}`)
    .all() as Array<{ source_path: string; session_id: string }>;
  result.subagents = subagents.length;
  for (const [index, subagent] of subagents.entries()) {
    const task = (await readClaudeSubagentMeta(subagent.source_path))?.spawnTask;
    if (task) result.recorded += recordSpawnTasks(db, { source: "claude_code", session_id: subagent.session_id }, [task]);
    if (index % 100 === 99) await cooperate?.();
  }

  const parents = db.prepare(`
    SELECT DISTINCT cur.path AS source_path, parent.session_id
      FROM conversations child JOIN conversations parent ON parent.id = child.parent_conversation_id
      JOIN conversation_current_paths cur ON cur.conversation_id = parent.id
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
