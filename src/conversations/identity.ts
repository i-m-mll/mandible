import path from 'node:path';

import type { Db } from '../db.js';
import type { ConversationSource } from '../parsers/types.js';

/**
 * The conversation a transcript file holds. A provider session id names one
 * transcript; a Claude subagent shares its session's id and is told apart by
 * its agent id, which is null for every other transcript.
 */
export interface ConversationIdentity {
  source: ConversationSource;
  sessionId: string;
  agentId: string | null;
}

export interface TranscriptIdentity extends ConversationIdentity {
  /** The session of the same provider whose history this one began as a copy of. */
  forkedFromSessionId: string | null;
}

/** What a transcript's location and first records say about whose it is. */
export type TranscriptHeader =
  | { source: 'claude_code'; path: string; recordSessionId: string | null }
  | { source: 'codex'; path: string; sessionMetaId: string | null; forkedFromId: string | null };

/**
 * The agent-id component of a stored row's identity, as SQL over a
 * `conversations` row. Only Claude subagents have one.
 */
export const CONVERSATION_IDENTITY_AGENT_KEY_SQL = "(CASE WHEN source = 'claude_code' THEN COALESCE(agent_id, '') ELSE '' END)";

export interface ClaudeSubagentPathInfo {
  parentSessionId: string;
  agentId: string;
}

/** The session directory and agent id of a transcript under `<session>/subagents/`. */
export function parseClaudeSubagentPath(filePath: string): ClaudeSubagentPathInfo | null {
  const normalized = filePath.replace(/\\/g, '/');
  const match = normalized.match(/\/([^/]+)\/subagents\/workflows\/wf_[^/]+\/agent-([^/]+)\.jsonl$/)
    ?? normalized.match(/\/([^/]+)\/subagents\/agent-([^/]+)\.jsonl$/);
  return match ? { parentSessionId: match[1], agentId: match[2] } : null;
}

/**
 * The identity of the conversation in a transcript file, from the file alone.
 *
 * - Codex: the `id` of the rollout's first `session_meta`; a fork's rollout
 *   embeds its ancestors' headers after its own. `forked_from_id` names the origin.
 * - Claude main transcript: the file name stem. A forked or resumed-as-new
 *   session starts with records copied from its origin, still stamped with the
 *   origin's `sessionId`; that id is the fork origin.
 * - Claude subagent (`<session>/subagents/agent-<id>.jsonl`, or a legacy sibling
 *   `agent-<id>.jsonl`): the `sessionId` its records carry and the agent id in
 *   its file name. A fork's `subagents/` holds copies of its origin's subagent
 *   transcripts, which are further paths of the origin's subagents.
 */
export function transcriptIdentity(header: TranscriptHeader): TranscriptIdentity {
  if (header.source === 'codex') {
    const stem = path.basename(header.path, '.jsonl');
    const sessionId = header.sessionMetaId || (stem.match(/rollout-.*-(.+)$/)?.[1] ?? stem);
    const forkedFrom = header.forkedFromId && header.forkedFromId !== sessionId ? header.forkedFromId : null;
    return { source: 'codex', sessionId, agentId: null, forkedFromSessionId: forkedFrom };
  }
  const stem = path.basename(header.path, '.jsonl');
  const nested = parseClaudeSubagentPath(header.path);
  const legacyAgentId = nested ? null : stem.match(/^agent-(.+)$/)?.[1] ?? null;
  if (nested || (legacyAgentId && header.recordSessionId)) {
    return {
      source: 'claude_code',
      sessionId: header.recordSessionId || nested!.parentSessionId,
      agentId: nested?.agentId ?? legacyAgentId,
      forkedFromSessionId: null,
    };
  }
  const forkedFrom = header.recordSessionId && header.recordSessionId !== stem ? header.recordSessionId : null;
  return { source: 'claude_code', sessionId: stem, agentId: null, forkedFromSessionId: forkedFrom };
}

export interface IdentityOwnerRow {
  id: string;
  source_path: string;
  ended_at: string | null;
}

/**
 * The conversation row of `identity`, never a retired alias. Ledgers indexed
 * before identity came from the file alone can hold several; the row at
 * `preferredPath`, then one with an available source, then the fullest and
 * latest is chosen.
 */
export function findConversationByIdentity(
  db: Db,
  identity: ConversationIdentity,
  preferredPath: string,
): IdentityOwnerRow | undefined {
  return db.prepare(`
    SELECT id, source_path, ended_at
      FROM conversations
     WHERE source = ? AND session_id = ? AND ${CONVERSATION_IDENTITY_AGENT_KEY_SQL} = ?
       AND NOT EXISTS (SELECT 1 FROM conversation_identity_aliases alias WHERE alias.alias_id = conversations.id)
     ORDER BY source_path = ? DESC,
              EXISTS (SELECT 1 FROM conversation_sources s
                       WHERE s.conversation_id = conversations.id AND s.availability = 'available') DESC,
              block_count DESC, updated_at DESC, id
     LIMIT 1
  `).get(identity.source, identity.sessionId, identity.agentId ?? '', preferredPath) as IdentityOwnerRow | undefined;
}

export const CONVERSATION_IDENTITY_SCHEMA_STATEMENTS = [
  `CREATE TABLE conversation_identity_aliases (
    alias_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE RESTRICT,
    canonical_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
    proof_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    CHECK(alias_id != canonical_id)
  )`,
  `CREATE TRIGGER conversation_identity_aliases_immutable_update BEFORE UPDATE ON conversation_identity_aliases BEGIN
    SELECT RAISE(ABORT, 'conversation identity repair receipts are immutable'); END`,
  `CREATE TRIGGER conversation_identity_aliases_immutable_delete BEFORE DELETE ON conversation_identity_aliases BEGIN
    SELECT RAISE(ABORT, 'conversation identity repair receipts are immutable'); END`,
] as const;
export const CONVERSATION_IDENTITY_SCHEMA_SQL = CONVERSATION_IDENTITY_SCHEMA_STATEMENTS.join(';\n');

export function validateConversationIdentitySchema(db: Db): boolean {
  const rows = db.prepare("SELECT name, sql FROM sqlite_schema WHERE name = 'conversation_identity_aliases' OR name LIKE 'conversation_identity_aliases_immutable_%'")
    .all() as { name: string; sql: string }[];
  if (rows.length === 0) return false;
  const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim();
  const expected = CONVERSATION_IDENTITY_SCHEMA_STATEMENTS.map(normalize).sort();
  const actual = rows.map(row => normalize(row.sql)).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Unrecognized conversation identity alias schema');
  return true;
}

/** Durable IDs remain valid after an explicitly proven creation-shell repair. */
export function resolveConversationId(db: Db, id: string): string {
  const seen = new Set<string>();
  let current = id;
  while (!seen.has(current)) {
    seen.add(current);
    const alias = db.prepare('SELECT canonical_id FROM conversation_identity_aliases WHERE alias_id = ?')
      .get(current) as { canonical_id: string } | undefined;
    if (!alias) return current;
    current = alias.canonical_id;
  }
  throw new Error(`Conversation identity alias cycle: ${id}`);
}

type Row = Record<string, unknown>;

function activeController(row: Row | undefined): boolean {
  return !!row && (row.owner_kind === 'mandible' || row.owner_kind === 'external')
    && !['stopped', 'failed', 'unknown'].includes(String(row.controller_state));
}

/**
 * Retires `aliasId` into `canonicalId` with an immutable receipt. Every
 * identity-bound reference to the alias moves to the canonical row, user
 * metadata merges, and the alias stays resolvable through
 * `resolveConversationId`. `retainedTables` names tables whose alias rows are
 * derived from the alias's own transcript and stay with it.
 */
export function foldConversationIdentity(db: Db, fold: {
  alias: Row;
  canonical: Row;
  /** Receipt schema and the receipt key naming the alias row. */
  schema: string;
  aliasKey: string;
  retainedTables?: readonly string[];
}): void {
  const aliasId = String(fold.alias.id);
  const canonicalId = String(fold.canonical.id);
  const retained = new Set(['conversation_identity_aliases', ...(fold.retainedTables ?? [])]);
  db.transaction(() => {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    const references: { table: string; column: string; rows: Row[] }[] = [];
    for (const { name } of tables) {
      if (retained.has(name)) continue;
      const columns = db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[];
      const foreignKeys = db.prepare(`PRAGMA foreign_key_list("${name}")`).all() as { table: string; from: string }[];
      for (const column of columns) {
        if (!['conversation_id', 'parent_conversation_id', 'topology_target_conversation_id'].includes(column.name)
            && !foreignKeys.some((key) => key.table === 'conversations' && key.from === column.name)) continue;
        const rows = db.prepare(`SELECT * FROM "${name}" WHERE "${column.name}" = ?`).all(aliasId) as Row[];
        if (rows.length) references.push({ table: name, column: column.name, rows });
      }
    }
    const aliasControl = db.prepare('SELECT * FROM conversation_control_state WHERE conversation_id = ?').get(aliasId) as Row | undefined;
    const canonicalControl = db.prepare('SELECT * FROM conversation_control_state WHERE conversation_id = ?').get(canonicalId) as Row | undefined;
    if (activeController(aliasControl) && activeController(canonicalControl)) {
      throw new Error(`Conflicting active controllers for Chat identities ${aliasId} and ${canonicalId}`);
    }
    const active = activeController(aliasControl) ? aliasControl : activeController(canonicalControl) ? canonicalControl : undefined;
    const inactive = active === aliasControl ? canonicalControl : aliasControl;
    if (active && inactive && Number(inactive.generation) >= Number(active.generation)) {
      throw new Error(`Overlapping historical controller fences for ${aliasId} and ${canonicalId}`);
    }
    const collisions: { table: string; rows: Row[] }[] = [];
    const singletons = ['conversation_control_state', 'conversation_runtime_settings', 'conversation_archive_states', 'conversation_retention_state'];
    for (const table of singletons) {
      if (retained.has(table)) continue;
      const from = db.prepare(`SELECT * FROM ${table} WHERE conversation_id = ?`).get(aliasId) as Row | undefined;
      const to = db.prepare(`SELECT * FROM ${table} WHERE conversation_id = ?`).get(canonicalId) as Row | undefined;
      if (!from || !to) continue;
      collisions.push({ table, rows: [from, to] });
      // Preserve the alias's controller unless the canonical row has the only
      // active controller. Explicit settings use the latest update; archive
      // and retention markers retain their canonical state and both receipts.
      let keepAlias = table === 'conversation_control_state' && !activeController(to);
      if (table === 'conversation_runtime_settings') {
        const fromTime = Number(from.updated_at);
        const toTime = Number(to.updated_at);
        if (fromTime === toTime && from.options_json !== to.options_json) {
          throw new Error(`Ambiguous explicit Chat settings for ${aliasId} and ${canonicalId}`);
        }
        keepAlias = fromTime > toTime;
      }
      db.prepare(`DELETE FROM ${table} WHERE conversation_id = ?`).run(keepAlias ? canonicalId : aliasId);
    }
    for (const ref of references) {
      // Documentary references retain their original identity bytes; the
      // alias resolver keeps them usable.
      if (ref.table === 'conversation_control_journal') continue;
      db.prepare(`UPDATE "${ref.table}" SET "${ref.column}" = ? WHERE "${ref.column}" = ?`).run(canonicalId, aliasId);
    }
    const maxRevision = (db.prepare('SELECT MAX(revision) AS revision FROM conversation_control_journal WHERE conversation_id IN (?, ?)')
      .get(aliasId, canonicalId) as { revision: number | null }).revision ?? 0;
    db.prepare('UPDATE conversation_control_state SET revision = MAX(revision, ?) WHERE conversation_id = ?').run(maxRevision, canonicalId);
    if (!active && (aliasControl || canonicalControl)) {
      const generation = Math.max(Number(aliasControl?.generation ?? 0), Number(canonicalControl?.generation ?? 0)) + 1;
      db.prepare('UPDATE conversation_control_state SET generation = ? WHERE conversation_id = ?').run(generation, canonicalId);
      db.prepare("UPDATE conversation_control_outbox SET state = 'uncertain' WHERE conversation_id = ? AND state IN ('pending','delivering')").run(canonicalId);
    }
    const tags = [...new Set([...JSON.parse(String(fold.canonical.tags ?? '[]')), ...JSON.parse(String(fold.alias.tags ?? '[]'))])];
    const notes = [...new Set([fold.canonical.notes, fold.alias.notes].filter((note) => typeof note === 'string' && note.length))].join('\n\n');
    db.prepare('UPDATE conversations SET starred = ?, tags = ?, notes = ? WHERE id = ?')
      .run(fold.canonical.starred || fold.alias.starred ? 1 : 0, JSON.stringify(tags), notes || null, canonicalId);
    db.prepare('INSERT INTO conversation_identity_aliases (alias_id, canonical_id, proof_json, created_at) VALUES (?, ?, ?, ?)')
      .run(aliasId, canonicalId, JSON.stringify({
        schema: fold.schema, [fold.aliasKey]: fold.alias, canonical: fold.canonical, references, collisions,
      }), Date.now());
  })();
}

/**
 * Historical exception: keep the already indexed transcript ID and turn the
 * empty creation shell into an auditable alias. Never infer identity by title.
 */
export function reconcileConversationIdentities(db: Db): number {
  const shells = db.prepare(`SELECT shell.* FROM conversations shell
    JOIN conversation_spawn_requests spawn ON spawn.id = shell.id
      AND spawn.schema_version = 'mandible-conversation-spawn-request@3'
      AND spawn.provider = shell.source
      AND (spawn.provider_session_id IS NULL OR spawn.provider_session_id = shell.session_id)
    WHERE shell.source_path = 'mandible://chat/' || shell.id
      AND shell.session_id IS NOT NULL AND shell.session_id != ''
      AND shell.is_sidechain = 0 AND shell.parent_conversation_id IS NULL AND shell.agent_id IS NULL
      AND shell.block_count = 0
      AND NOT EXISTS (SELECT 1 FROM conversation_sources WHERE conversation_id = shell.id)
      AND NOT EXISTS (SELECT 1 FROM conversation_identity_aliases WHERE alias_id = shell.id)`)
    .all() as Row[];
  let repaired = 0;
  for (const shell of shells) {
    const matches = db.prepare(`SELECT * FROM conversations c
      WHERE source = ? AND session_id = ? AND id != ? AND block_count > 0
        AND is_sidechain = 0 AND parent_conversation_id IS NULL AND agent_id IS NULL
        AND LOWER(source_path) NOT LIKE '%/subagents/%'
        AND EXISTS (SELECT 1 FROM conversation_sources source WHERE source.conversation_id = c.id
          AND source.provider = c.source AND source.native_session_id = c.session_id)
        AND NOT EXISTS (SELECT 1 FROM conversation_identity_aliases WHERE alias_id = c.id)`)
      .all(shell.source, shell.session_id, shell.id) as Row[];
    if (matches.length === 0) continue;
    if (matches.length !== 1) throw new Error(`Ambiguous native Chat identity for creation shell ${shell.id}`);
    const canonical = matches[0];
    db.transaction(() => {
      foldConversationIdentity(db, { alias: shell, canonical, schema: 'mandible-chat-identity-repair@1', aliasKey: 'shell' });
      db.prepare('UPDATE conversation_spawn_requests SET provider_session_id = ? WHERE id = ? AND provider_session_id IS NULL')
        .run(shell.session_id, shell.id);
    })();
    repaired++;
  }
  return repaired;
}
