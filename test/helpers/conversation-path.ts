import path from "node:path";
import type { Db } from "../../src/db.js";
import { setCurrentPath } from "../../src/conversations/current-path.js";

/**
 * Give a fixture conversation row `filePath` as its current transcript path:
 * a provider source (when it has none) and a current alias, as ingestion
 * records them. The conversation row must already exist.
 */
export function seedCurrentPath(db: Db, conversationId: string, filePath: string,
  availability: "available" | "missing" = "available"): void {
  const conversation = db.prepare("SELECT source, session_id FROM conversations WHERE id = ?").get(conversationId) as
    | { source: string; session_id: string } | undefined;
  if (!conversation) throw new Error(`no conversation ${conversationId}`);
  const now = Date.now();
  db.prepare(`INSERT OR IGNORE INTO conversation_sources (id, conversation_id, provider, native_session_id,
      parser_format, parser_version, normalization_version, availability, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'fixture', 'fixture', 'fixture', ?, ?, ?)`)
    .run(`cs_${conversationId}`, conversationId, conversation.source, conversation.session_id, availability, now, now);
  const source = db.prepare("SELECT id FROM conversation_sources WHERE conversation_id = ? AND provider = ?")
    .get(conversationId, conversation.source) as { id: string };
  const resolved = path.resolve(filePath);
  db.prepare(`INSERT INTO conversation_source_aliases (id, source_id, root_kind, root_path, relative_path, path,
      alias_kind, availability, first_seen_at, last_seen_at)
    VALUES (?, ?, 'provider', ?, ?, ?, 'provider', ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET source_id = excluded.source_id, availability = excluded.availability, is_current = 0`)
    .run(`csa_${conversationId}_${resolved}`, source.id, path.dirname(resolved), path.basename(resolved), resolved,
      availability, now, now);
  setCurrentPath(db, source.id, resolved);
}
