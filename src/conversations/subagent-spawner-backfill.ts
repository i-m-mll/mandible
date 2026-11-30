// One-time backfill of the spawning subagent for Claude subagents indexed
// before the parser read `parentAgentId` from their meta.json sidecar, which
// left a nested subagent declared as a child of its session's main thread.
// The startup ingestion reconcile runs it once per database and records its
// result in `meta`. It reads the same sidecar the parser does.

import type { Db } from "../db.js";
import { exactAgentRef } from "../ambient-provider-identity.js";
import { recordConversationParent } from "../conversation-lineage.js";
import { readClaudeSubagentMeta } from "../parsers/claude.js";
import { runBackfillOnce } from "./spawn-task-backfill.js";

const BACKFILL_MARKER = "claude_subagent_spawner_backfill_v1";

export interface SubagentSpawnerBackfillResult {
  subagents: number;
  declared: number;
  linked: number;
}

export async function backfillClaudeSubagentSpawnersOnce(
  db: Db,
  cooperate?: () => Promise<void>,
): Promise<SubagentSpawnerBackfillResult | null> {
  return runBackfillOnce(db, BACKFILL_MARKER, () => backfillClaudeSubagentSpawners(db, cooperate));
}

/** Declare the spawning subagent of every indexed Claude subagent declared a child of its main thread. */
export async function backfillClaudeSubagentSpawners(
  db: Db,
  cooperate?: () => Promise<void>,
): Promise<SubagentSpawnerBackfillResult> {
  const rows = db.prepare(`SELECT c.id, cur.path AS source_path, c.session_id
    FROM conversations c JOIN conversation_current_paths cur ON cur.conversation_id = c.id
    WHERE c.source = 'claude_code' AND c.agent_id IS NOT NULL AND c.parent_session_id = c.session_id`)
    .all() as Array<{ id: string; source_path: string; session_id: string }>;
  const linkedParent = db.prepare("SELECT parent_conversation_id FROM conversations WHERE id = ?");
  const result: SubagentSpawnerBackfillResult = { subagents: rows.length, declared: 0, linked: 0 };
  for (const [index, row] of rows.entries()) {
    const parentAgentId = (await readClaudeSubagentMeta(row.source_path))?.parentAgentId;
    if (parentAgentId) {
      recordConversationParent(db, row.id, {
        source: "claude_code",
        sessionId: exactAgentRef({ provider: "claude", agent_id: parentAgentId, session_id: row.session_id })!,
      });
      result.declared += 1;
      if ((linkedParent.get(row.id) as { parent_conversation_id: string | null }).parent_conversation_id) result.linked += 1;
    }
    if (index % 100 === 99) await cooperate?.();
  }
  return result;
}
