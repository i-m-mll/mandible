import path from 'node:path';

import type { Db } from '../db.js';
import type { ConversationSource } from '../parsers/types.js';
import { currentPathSql } from './current-path.js';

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

/**
 * SQL that holds for a Claude subagent transcript, nested under `subagents/`
 * or a legacy `agent-<id>.jsonl` sibling: the only Claude rows with an agent
 * id. A subagent is never a top-level chat.
 */
export function claudeSubagentSql(row: string): string {
  return `(${row}.source = 'claude_code' AND ${row}.agent_id IS NOT NULL)`;
}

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
    const sessionId = header.sessionMetaId
      || (stem.match(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:_|$)/i)?.[1] ?? stem);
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
  /** Its current path; null when it has none. */
  source_path: string | null;
  ended_at: string | null;
}

/**
 * The row of an identity: `session_id != ''` and the agent-key expression
 * match `idx_conv_identity`'s partial predicate and key, so SQLite searches
 * that index. A creation shell, whose session id is empty, has no identity.
 */
export const CONVERSATION_BY_IDENTITY_SQL = `
    SELECT c.id, ${currentPathSql("c")} AS source_path, c.ended_at
      FROM conversations c
     WHERE c.source = ? AND c.session_id = ? AND c.session_id != '' AND ${CONVERSATION_IDENTITY_AGENT_KEY_SQL} = ?`;

/** The conversation row of `identity`; the identity index admits at most one. */
export function findConversationByIdentity(db: Db, identity: ConversationIdentity): IdentityOwnerRow | undefined {
  return db.prepare(CONVERSATION_BY_IDENTITY_SQL)
    .get(identity.source, identity.sessionId, identity.agentId ?? '') as IdentityOwnerRow | undefined;
}

/**
 * SQL that holds for the conversation `row` whose transcript is at the path
 * bound to `?1`: any path of its source, current or further.
 */
export function conversationAtPathSql(row: string): string {
  return `${row}.id IN (SELECT source.conversation_id FROM conversation_source_aliases alias
      JOIN conversation_sources source ON source.id = alias.source_id WHERE alias.path = ?1)`;
}

/**
 * One row per conversation identity and per source path. A creation shell
 * whose provider session is not yet known has an empty session id and no
 * identity.
 */
export const CONVERSATION_IDENTITY_INDEX_SQL: readonly string[] = [
  `CREATE UNIQUE INDEX idx_conv_identity
    ON conversations(source, session_id, ${CONVERSATION_IDENTITY_AGENT_KEY_SQL})
    WHERE session_id != ''`,
  'DROP INDEX idx_conv_source_path',
  'CREATE UNIQUE INDEX idx_conv_source_path ON conversations(source_path)',
];

const IDENTITY_ALIAS_RECEIPT_TRIGGERS = [
  `CREATE TRIGGER conversation_identity_aliases_immutable_update BEFORE UPDATE ON conversation_identity_aliases BEGIN
    SELECT RAISE(ABORT, 'conversation identity repair receipts are immutable'); END`,
  `CREATE TRIGGER conversation_identity_aliases_immutable_delete BEFORE DELETE ON conversation_identity_aliases BEGIN
    SELECT RAISE(ABORT, 'conversation identity repair receipts are immutable'); END`,
] as const;

/** The v209 receipt table, whose retired row outlived its retirement. */
const CONVERSATION_IDENTITY_V209_SCHEMA_STATEMENTS = [
  `CREATE TABLE conversation_identity_aliases (
    alias_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE RESTRICT,
    canonical_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
    proof_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    CHECK(alias_id != canonical_id)
  )`,
  ...IDENTITY_ALIAS_RECEIPT_TRIGGERS,
] as const;
export const CONVERSATION_IDENTITY_V209_SCHEMA_SQL = CONVERSATION_IDENTITY_V209_SCHEMA_STATEMENTS.join(';\n');

/**
 * A receipt maps a retired conversation id to the conversation it was folded
 * into. The retired row is deleted, and its canonical may be retired in turn,
 * so neither id is a foreign key; `resolveConversationId` follows the chain.
 */
const CONVERSATION_IDENTITY_ALIAS_TABLE_SQL = `CREATE TABLE conversation_identity_aliases (
    alias_id TEXT PRIMARY KEY,
    canonical_id TEXT NOT NULL,
    proof_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    CHECK(alias_id != canonical_id)
  )`;
export const CONVERSATION_IDENTITY_SCHEMA_SQL = [CONVERSATION_IDENTITY_ALIAS_TABLE_SQL, ...IDENTITY_ALIAS_RECEIPT_TRIGGERS].join(';\n');

/**
 * A journal entry is immutable, except that it follows its conversation into
 * the conversation a receipt folds that one into.
 */
export const CONVERSATION_CONTROL_JOURNAL_UPDATE_TRIGGER_SQL = `CREATE TRIGGER conversation_control_journal_immutable_update
    BEFORE UPDATE ON conversation_control_journal
    WHEN NEW.id IS NOT OLD.id OR NEW.revision IS NOT OLD.revision OR NEW.generation IS NOT OLD.generation
      OR NEW.event_kind IS NOT OLD.event_kind OR NEW.event_json IS NOT OLD.event_json OR NEW.created_at IS NOT OLD.created_at
      OR NEW.conversation_id IS NOT (SELECT canonical_id FROM conversation_identity_aliases WHERE alias_id = OLD.conversation_id)
    BEGIN
      SELECT RAISE(ABORT, 'conversation control journal is immutable');
    END`;

/** The v269 shape changes that let a retired row be deleted; they precede the duplicate repair. */
export const CONVERSATION_RETIRED_ROW_SCHEMA_SQL: readonly string[] = [
  CONVERSATION_IDENTITY_ALIAS_TABLE_SQL.replace('conversation_identity_aliases', 'conversation_identity_aliases_next'),
  'INSERT INTO conversation_identity_aliases_next (alias_id, canonical_id, proof_json, created_at) SELECT alias_id, canonical_id, proof_json, created_at FROM conversation_identity_aliases',
  'DROP TABLE conversation_identity_aliases',
  'ALTER TABLE conversation_identity_aliases_next RENAME TO conversation_identity_aliases',
  ...IDENTITY_ALIAS_RECEIPT_TRIGGERS,
  'CREATE INDEX idx_conversation_identity_aliases_canonical ON conversation_identity_aliases(canonical_id, alias_id)',
  'DROP TRIGGER conversation_control_journal_immutable_update',
  CONVERSATION_CONTROL_JOURNAL_UPDATE_TRIGGER_SQL,
];

/** Whether the v209 receipt table exists, for reconciling historical migration collisions. */
export function validateConversationIdentitySchema(db: Db): boolean {
  const rows = db.prepare("SELECT name, sql FROM sqlite_schema WHERE name = 'conversation_identity_aliases' OR name LIKE 'conversation_identity_aliases_immutable_%'")
    .all() as { name: string; sql: string }[];
  if (rows.length === 0) return false;
  const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim();
  const expected = CONVERSATION_IDENTITY_V209_SCHEMA_STATEMENTS.map(normalize).sort();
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

const SINGLETON_TABLES = ['conversation_control_state', 'conversation_runtime_settings', 'conversation_archive_states', 'conversation_retention_state'] as const;

interface Retirement {
  references: { table: string; column: string; rows: Row[] }[];
  collisions: { table: string; rows: Row[] }[];
  /** Singleton rows of the pair that give way, by table. */
  discarded: { table: string; conversationId: string }[];
  active: Row | undefined;
  aliasControl: Row | undefined;
  canonicalControl: Row | undefined;
}

export interface ConversationReferenceColumn { table: string; column: string }

/** The columns that name a conversation row, other than its receipts and sources. */
export function conversationReferenceColumns(db: Db): ConversationReferenceColumn[] {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  const result: ConversationReferenceColumn[] = [];
  for (const { name } of tables) {
    if (name === 'conversation_identity_aliases' || name === 'conversation_sources') continue;
    const columns = db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[];
    const foreignKeys = db.prepare(`PRAGMA foreign_key_list("${name}")`).all() as { table: string; from: string }[];
    for (const column of columns) {
      if (['conversation_id', 'parent_conversation_id', 'topology_target_conversation_id'].includes(column.name)
          || foreignKeys.some((key) => key.table === 'conversations' && key.from === column.name)) {
        result.push({ table: name, column: column.name });
      }
    }
  }
  return result;
}

/** Everything that names `aliasId` and how each singleton pair resolves; throws when they cannot merge. */
function planRetirement(db: Db, aliasId: string, canonicalId: string, columns: readonly ConversationReferenceColumn[]): Retirement {
  const references: Retirement['references'] = [];
  for (const { table, column } of columns) {
    const rows = db.prepare(`SELECT * FROM "${table}" WHERE "${column}" = ?`).all(aliasId) as Row[];
    if (rows.length) references.push({ table, column, rows });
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
  const collisions: Retirement['collisions'] = [];
  const discarded: Retirement['discarded'] = [];
  for (const table of SINGLETON_TABLES) {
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
    discarded.push({ table, conversationId: keepAlias ? canonicalId : aliasId });
  }
  return { references, collisions, discarded, active, aliasControl, canonicalControl };
}

/**
 * Moves the alias's transcript locators onto the canonical conversation's
 * source: its paths become further aliases and its versions further versions.
 */
function moveSources(db: Db, aliasId: string, canonicalId: string): void {
  const sources = db.prepare('SELECT id, provider FROM conversation_sources WHERE conversation_id = ?').all(aliasId) as { id: string; provider: string }[];
  for (const source of sources) {
    const target = db.prepare('SELECT id FROM conversation_sources WHERE conversation_id = ? AND provider = ?')
      .get(canonicalId, source.provider) as { id: string } | undefined;
    if (!target) {
      db.prepare(`UPDATE conversation_sources SET conversation_id = ?,
          native_session_id = (SELECT session_id FROM conversations WHERE id = ?) WHERE id = ?`)
        .run(canonicalId, canonicalId, source.id);
      continue;
    }
    db.prepare(`DELETE FROM conversation_source_versions WHERE source_id = ? AND content_sha256 IN
      (SELECT content_sha256 FROM conversation_source_versions WHERE source_id = ?)`).run(source.id, target.id);
    db.prepare('UPDATE conversation_source_versions SET source_id = ? WHERE source_id = ?').run(target.id, source.id);
    db.prepare('UPDATE conversation_source_aliases SET source_id = ? WHERE source_id = ?').run(target.id, source.id);
    db.prepare('DELETE FROM conversation_sources WHERE id = ?').run(source.id);
  }
}

/**
 * Applies a planned retirement whose receipt is already recorded: references
 * follow the receipt, transcript locators join the canonical source, and the
 * retired row is deleted.
 */
function applyRetirement(db: Db, aliasId: string, canonicalId: string, plan: Retirement): void {
  for (const { table, conversationId } of plan.discarded) {
    db.prepare(`DELETE FROM ${table} WHERE conversation_id = ?`).run(conversationId);
  }
  for (const ref of plan.references) {
    db.prepare(`UPDATE "${ref.table}" SET "${ref.column}" = ? WHERE "${ref.column}" = ?`).run(canonicalId, aliasId);
  }
  // A row whose parent was another copy of itself takes its declared parent session's conversation.
  db.prepare(`UPDATE conversations SET parent_conversation_id = (
      SELECT parent.id FROM conversations parent
       WHERE parent.source = conversations.parent_source AND parent.session_id = conversations.parent_session_id
         AND (parent.source != 'claude_code' OR COALESCE(parent.agent_id, '') = '') AND parent.id != conversations.id)
    WHERE id = ? AND parent_conversation_id = id`).run(canonicalId);
  const maxRevision = (db.prepare('SELECT MAX(revision) AS revision FROM conversation_control_journal WHERE conversation_id = ?')
    .get(canonicalId) as { revision: number | null }).revision ?? 0;
  db.prepare('UPDATE conversation_control_state SET revision = MAX(revision, ?) WHERE conversation_id = ?').run(maxRevision, canonicalId);
  if (!plan.active && (plan.aliasControl || plan.canonicalControl)) {
    const generation = Math.max(Number(plan.aliasControl?.generation ?? 0), Number(plan.canonicalControl?.generation ?? 0)) + 1;
    db.prepare('UPDATE conversation_control_state SET generation = ? WHERE conversation_id = ?').run(generation, canonicalId);
    db.prepare("UPDATE conversation_control_outbox SET state = 'uncertain' WHERE conversation_id = ? AND state IN ('pending','delivering')").run(canonicalId);
  }
  moveSources(db, aliasId, canonicalId);
  db.prepare('DELETE FROM conversations WHERE id = ?').run(aliasId);
}

/**
 * Retires `alias` into `canonical`, two rows of one conversation, with an
 * immutable receipt. Every reference to the alias moves to the canonical row,
 * user metadata merges, the alias's transcript paths and versions join the
 * canonical source, and the alias row is deleted; its id stays resolvable
 * through `resolveConversationId`.
 */
export function foldConversationIdentity(db: Db, fold: {
  alias: Row;
  canonical: Row;
  /** Receipt schema and the receipt key naming the alias row. */
  schema: string;
  aliasKey: string;
  /** `conversationReferenceColumns(db)`, for callers that fold many rows under one schema. */
  columns?: readonly ConversationReferenceColumn[];
}): void {
  const aliasId = String(fold.alias.id);
  const canonicalId = String(fold.canonical.id);
  db.transaction(() => {
    const plan = planRetirement(db, aliasId, canonicalId, fold.columns ?? conversationReferenceColumns(db));
    const tags = [...new Set([...JSON.parse(String(fold.canonical.tags ?? '[]')), ...JSON.parse(String(fold.alias.tags ?? '[]'))])];
    const notes = [...new Set([fold.canonical.notes, fold.alias.notes].filter((note) => typeof note === 'string' && note.length))].join('\n\n');
    db.prepare('UPDATE conversations SET starred = ?, tags = ?, notes = ? WHERE id = ?')
      .run(fold.canonical.starred || fold.alias.starred ? 1 : 0, JSON.stringify(tags), notes || null, canonicalId);
    db.prepare('INSERT INTO conversation_identity_aliases (alias_id, canonical_id, proof_json, created_at) VALUES (?, ?, ?, ?)')
      .run(aliasId, canonicalId, JSON.stringify({
        schema: fold.schema, [fold.aliasKey]: fold.alias, canonical: fold.canonical,
        references: plan.references, collisions: plan.collisions,
      }), Date.now());
    applyRetirement(db, aliasId, canonicalId, plan);
  })();
}

/**
 * Deletes a row retired by an earlier receipt, from when retired rows were
 * kept: whatever still names it moves to its receipt's canonical.
 */
export function deleteRetiredConversation(db: Db, aliasId: string, columns: readonly ConversationReferenceColumn[] = conversationReferenceColumns(db)): void {
  const receipt = db.prepare('SELECT canonical_id FROM conversation_identity_aliases WHERE alias_id = ?').get(aliasId) as { canonical_id: string } | undefined;
  if (!receipt) throw new Error(`Conversation ${aliasId} has no retirement receipt`);
  db.transaction(() => applyRetirement(db, aliasId, receipt.canonical_id, planRetirement(db, aliasId, receipt.canonical_id, columns)))();
}
