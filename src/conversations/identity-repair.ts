import type { Db } from '../db.js';
import {
  CONVERSATION_IDENTITY_AGENT_KEY_SQL,
  CONVERSATION_IDENTITY_INDEX_SQL,
  conversationReferenceColumns,
  deleteRetiredConversation,
  foldConversationIdentity,
  transcriptIdentity,
} from './identity.js';

/** Rows the repair changed, by the reason the ledger held them. */
export interface IdentityRepairReport {
  /** Claude main transcripts stored under their fork origin's session id. */
  reidentified: number;
  /** Rows an earlier repair had already retired behind a receipt. */
  retired: number;
  /** Codex rows indexed under an embedded ancestor's id, beside the right row at the same path. */
  staleTwins: number;
  /** Further rows of one identity, by provider. */
  duplicates: Record<string, number>;
  /** `PRAGMA foreign_key_check` rows after the repair that were not there before. */
  newForeignKeyViolations: Record<string, unknown>[];
}

interface ConversationRow {
  id: string;
  source: string;
  source_path: string;
  session_id: string;
  agent_key: string;
  block_count: number;
  updated_at: string;
  available: number;
}

class DryRun extends Error {}

function violationCounts(rows: Record<string, unknown>[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(JSON.stringify(row), (counts.get(JSON.stringify(row)) ?? 0) + 1);
  return counts;
}

/**
 * Leaves one row per conversation identity and per source path, computed
 * from ledger rows alone. A Claude main transcript is re-identified by its
 * file name, recording the stored id as its fork origin; a row that shares
 * its path with an available row is that row's conversation; every further
 * row of an identity folds into the one whose source is available, then the
 * fullest, then the latest. Then the identity indexes are created.
 *
 * `dryRun` applies the repair inside a transaction it rolls back and returns
 * the same report. Foreign keys are compared before and after when the
 * connection does not enforce them, or on a dry run; an enforcing connection
 * refuses a violating write as it happens.
 */
export function repairConversationIdentities(db: Db, options: { dryRun?: boolean } = {}): IdentityRepairReport {
  const compare = options.dryRun || Number(db.pragma('foreign_keys', { simple: true })) !== 1;
  const before = compare ? violationCounts(db.pragma('foreign_key_check') as Record<string, unknown>[]) : new Map<string, number>();
  let report: IdentityRepairReport | undefined;
  try {
    db.transaction(() => {
      report = applyRepair(db);
      if (!compare) return;
      const after = db.pragma('foreign_key_check') as Record<string, unknown>[];
      report.newForeignKeyViolations = after.filter((row) => {
        const key = JSON.stringify(row);
        const count = before.get(key) ?? 0;
        if (count === 0) return true;
        before.set(key, count - 1);
        return false;
      });
      if (options.dryRun) throw new DryRun();
      if (report.newForeignKeyViolations.length > 0) {
        throw new Error(`Conversation identity repair left foreign-key violations: ${JSON.stringify(report.newForeignKeyViolations.slice(0, 5))}`);
      }
    })();
  } catch (error) {
    if (!(error instanceof DryRun)) throw error;
  }
  return report!;
}

function applyRepair(db: Db): IdentityRepairReport {
  const report: IdentityRepairReport = { reidentified: 0, retired: 0, staleTwins: 0, duplicates: {}, newForeignKeyViolations: [] };

  const columns = conversationReferenceColumns(db);
  const retired = db.prepare('SELECT alias_id FROM conversation_identity_aliases WHERE alias_id IN (SELECT id FROM conversations) ORDER BY created_at, alias_id')
    .all() as { alias_id: string }[];
  for (const { alias_id } of retired) deleteRetiredConversation(db, alias_id, columns);
  report.retired = retired.length;

  const claude = db.prepare(`SELECT id, source_path, session_id, agent_id FROM conversations
    WHERE source = 'claude_code' AND source_path LIKE '/%'`).all() as { id: string; source_path: string; session_id: string; agent_id: string | null }[];
  for (const row of claude) {
    const identity = transcriptIdentity({ source: 'claude_code', path: row.source_path, recordSessionId: row.session_id });
    if (identity.sessionId === row.session_id && identity.agentId === row.agent_id) continue;
    db.prepare(`UPDATE conversations SET session_id = ?, agent_id = ?,
        forked_from_session_id = COALESCE(?, forked_from_session_id) WHERE id = ?`)
      .run(identity.sessionId, identity.agentId, identity.forkedFromSessionId, row.id);
    db.prepare('UPDATE conversation_sources SET native_session_id = ? WHERE conversation_id = ?').run(identity.sessionId, row.id);
    // Provider session ids copied per conversation from the stored id name the fork origin, not this transcript.
    for (const table of ['conversation_control_state', 'conversation_provider_usage']) {
      db.prepare(`UPDATE ${table} SET provider_session_id = ? WHERE conversation_id = ? AND provider_session_id = ?`)
        .run(identity.sessionId, row.id, row.session_id);
    }
    for (const column of ['provider_session_id', 'native_session_id']) {
      db.prepare(`UPDATE conversation_spawn_requests SET ${column} = ? WHERE id = ? AND ${column} = ?`).run(identity.sessionId, row.id, row.session_id);
    }
    report.reidentified++;
  }

  const rows = db.prepare(`SELECT id, source, source_path, session_id, ${CONVERSATION_IDENTITY_AGENT_KEY_SQL} AS agent_key,
      block_count, updated_at,
      COALESCE((SELECT MAX(s.availability = 'available') FROM conversation_sources s WHERE s.conversation_id = conversations.id), 0) AS available
    FROM conversations ORDER BY id`).all() as ConversationRow[];
  const byPath = new Map<string, ConversationRow[]>();
  for (const row of rows) byPath.set(row.source_path, [...(byPath.get(row.source_path) ?? []), row]);
  const identityOf = new Map<ConversationRow, string>();
  for (const row of rows) identityOf.set(row, `${row.source}\0${row.session_id}\0${row.agent_key}`);
  const staleTwins = new Set<string>();
  for (const [sourcePath, sharing] of byPath) {
    if (sharing.length < 2) continue;
    const owners = sharing.filter((row) => row.available);
    if (owners.length !== 1) throw new Error(`No single available conversation at shared path ${sourcePath}`);
    for (const row of sharing) {
      if (row === owners[0]) continue;
      identityOf.set(row, identityOf.get(owners[0])!);
      staleTwins.add(row.id);
    }
  }

  const groups = new Map<string, ConversationRow[]>();
  for (const row of rows) {
    if (row.session_id === '') continue;
    const key = identityOf.get(row)!;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const select = db.prepare('SELECT * FROM conversations WHERE id = ?');
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const [survivor, ...others] = [...group].sort((a, b) =>
      b.available - a.available || b.block_count - a.block_count
      || b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
    for (const other of others) {
      foldConversationIdentity(db, {
        alias: select.get(other.id) as Record<string, unknown>,
        canonical: select.get(survivor.id) as Record<string, unknown>,
        schema: 'mandible-conversation-identity-repair@1',
        aliasKey: 'duplicate',
        columns,
      });
      db.prepare('UPDATE conversation_spawn_requests SET provider_session_id = ? WHERE id = ? AND provider_session_id IS NULL')
        .run(survivor.session_id, other.id);
      if (staleTwins.has(other.id)) report.staleTwins++;
      else report.duplicates[other.source] = (report.duplicates[other.source] ?? 0) + 1;
    }
  }

  for (const statement of CONVERSATION_IDENTITY_INDEX_SQL) db.exec(statement);
  return report;
}
