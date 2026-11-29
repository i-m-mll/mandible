// One-time fork-origin backfill for Codex conversations indexed before the
// parser recorded `forked_from_id`. The startup ingestion reconcile runs it
// once per database and records its result in `meta`. It reads only each
// rollout's own header, the first `session_meta`. Claude forks are told apart
// by their file name, so their origins come from re-identification instead.

import type { Db } from "../db.js";
import { codexRelocationCandidates, loadCodexSessionHeader } from "../parsers/codex.js";
import { logicalSourceExists } from "./logical-source.js";
import { runBackfillOnce } from "./spawn-task-backfill.js";

const BACKFILL_MARKER = "conversation_fork_origin_backfill_v1";

export interface ForkOriginBackfillResult {
  conversations: number;
  unreadable: number;
  recorded: number;
}

export async function backfillConversationForkOriginOnce(
  db: Db,
  cooperate?: () => Promise<void>,
): Promise<ForkOriginBackfillResult | null> {
  return runBackfillOnce(db, BACKFILL_MARKER, () => backfillConversationForkOrigin(db, cooperate));
}

/** Record the fork origin of every Codex conversation whose rollout header names one. */
export async function backfillConversationForkOrigin(
  db: Db,
  cooperate?: () => Promise<void>,
): Promise<ForkOriginBackfillResult> {
  const rows = db.prepare(`SELECT c.id, cur.path AS source_path, c.session_id
    FROM conversations c JOIN conversation_current_paths cur ON cur.conversation_id = c.id
    WHERE c.source = 'codex' AND c.forked_from_session_id IS NULL`)
    .all() as Array<{ id: string; source_path: string; session_id: string }>;
  const update = db.prepare("UPDATE conversations SET forked_from_session_id = ? WHERE id = ? AND forked_from_session_id IS NULL");
  const result: ForkOriginBackfillResult = { conversations: rows.length, unreadable: 0, recorded: 0 };
  for (const [index, row] of rows.entries()) {
    const header = await readHeader(row.source_path);
    if (!header) result.unreadable += 1;
    else if (header.id === row.session_id && header.forkedFromId && header.forkedFromId !== header.id) {
      result.recorded += update.run(header.forkedFromId, row.id).changes;
    }
    if (index % 100 === 99) await cooperate?.();
  }
  return result;
}

/** The rollout's header wherever `codex archive` has moved it. */
async function readHeader(sourcePath: string): ReturnType<typeof loadCodexSessionHeader> {
  for (const candidate of [sourcePath, ...codexRelocationCandidates(sourcePath)]) {
    try {
      if (!await logicalSourceExists(candidate)) continue;
      const header = await loadCodexSessionHeader(candidate);
      if (header) return header;
    } catch {
      continue;
    }
  }
  return null;
}
