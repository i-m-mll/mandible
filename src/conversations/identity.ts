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

export interface ConversationReferenceColumn { table: string; column: string }
