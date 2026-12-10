import { conversationAgentRef } from "./conversation-agent-identity.js";
import { parseExactAgentRef } from "./ambient-provider-identity.js";
import { readOpeningLine } from "./lineage-marker.js";
// What Mandible knows about one agent session, whatever provider runs it and
// whether or not a process attachment (`sessions` row) exists: identity and
// liveness from the alias resolver, facts from the indexed conversation, and
// the process attachment when there is one. Every session list — the overview,
// its children, an issue's work-unit holders — reads sessions through this module.

import type { ConversationParent, SessionDescendant, SessionOverviewFork, SessionProcess, SessionSummary } from "./contracts.js";
import type { Db } from "./db.js";
import {
  sessionAliasIds,
  sessionAliasResolverFor,
  sessionLinkKey,
  type SessionAliasResolution,
} from "./session-liveness.js";

/**
 * SQL predicate selecting, as `alias`, the conversation rows that record the
 * session keyed at `keySql`: rows of that provider session, less its in-session
 * children, or the row of the in-session child (a Claude subagent) whose agent
 * id is the key.
 */
export function sessionConversationsSql(alias: string, keySql = "?"): string {
  return `((${alias}.session_id = ${keySql} AND ${alias}.parent_session_id IS NOT ${alias}.session_id)
    OR (${alias}.agent_id = ${keySql} AND ${alias}.parent_session_id = ${alias}.session_id))`;
}

interface ConversationFacts {
  id: string;
  title: string | null;
  agent_id: string | null;
  opening_line: string | null;
  task: string | null;
  cwd: string | null;
  branch: string | null;
  started_at: string | null;
  ended_at: string | null;
  model: string | null;
  effort: string | null;
}

export function sessionConversationTarget(key: string, alias = "c"): { where: string; params: (string | null)[] } {
  const exact = exactConversationTarget(key);
  return exact ? { where: `${alias}.source = ?1 AND ${alias}.session_id = ?2 AND ${alias}.session_id != '' AND (${alias}.source != 'claude_code' OR COALESCE(${alias}.agent_id, ${alias}.session_id) = ?3)`,
    params: [exact.source, exact.session_id, exact.agent_id] }
    : { where: sessionConversationsSql(alias, "?1"), params: [key] };
}

/** The conversation identity an exact agent ref names; `session_id != ''` lets SQLite use `idx_conv_identity`. */
function exactConversationTarget(key: string): { source: string; session_id: string; agent_id: string } | null {
  const identity = parseExactAgentRef(key);
  if (!identity) return null;
  const agentId = identity.agent_id!;
  return { source: identity.provider === "claude" ? "claude_code" : identity.provider,
    session_id: identity.provider === "claude" ? identity.session_id! : agentId, agent_id: agentId };
}

/**
 * One statement selecting `columns` for the conversation rows, as `alias`, of
 * every session in `keys`, each row carrying the key it records as `key`.
 * `joins` may join further tables to `alias`.
 */
function sessionsConversationsQuery(keys: readonly string[], alias: string, columns: string, joins = ""): { sql: string; params: [string, string] } {
  const exact: Array<{ key: string; source: string; session_id: string; agent_id: string }> = [];
  const bare: string[] = [];
  for (const key of new Set(keys)) {
    const target = exactConversationTarget(key);
    if (target) exact.push({ key, ...target });
    else bare.push(key);
  }
  const field = (name: string) => `json_extract(t.value, '$.${name}')`;
  return {
    sql: `SELECT ${field("key")} AS key, ${columns} FROM json_each(?1) t
      JOIN conversations ${alias} ON ${alias}.source = ${field("source")} AND ${alias}.session_id = ${field("session_id")}
        AND ${alias}.session_id != '' AND (${alias}.source != 'claude_code' OR COALESCE(${alias}.agent_id, ${alias}.session_id) = ${field("agent_id")})
      ${joins}
      UNION ALL
      SELECT t.value AS key, ${columns} FROM json_each(?2) t
      JOIN conversations ${alias} ON ${sessionConversationsSql(alias, "t.value")}
      ${joins}`,
    params: [JSON.stringify(exact), JSON.stringify(bare)],
  };
}

type ProcessRow = SessionProcess & { cwd: string | null; branch: string | null };

/** The facts of each key's conversation, the earliest started where a session has several rows. */
function conversationFacts(db: Db, keys: readonly string[]): Map<string, ConversationFacts> {
  const query = sessionsConversationsQuery(keys, "c", `c.id, NULLIF(c.title, '') AS title, c.agent_id, c.opening_line, spawn.task AS task,
           c.cwd, c.branch, c.started_at, c.ended_at, c.model, c.effort`,
  "LEFT JOIN subagent_spawn_tasks spawn ON spawn.source = c.source AND spawn.session_id = c.session_id AND spawn.agent_id = c.agent_id");
  const rows = db.prepare(`SELECT * FROM (${query.sql}) ORDER BY key, started_at, id`).all(...query.params) as Array<ConversationFacts & { key: string }>;
  const facts = new Map<string, ConversationFacts>();
  for (const { key, ...row } of rows) if (!facts.has(key)) facts.set(key, row);
  return facts;
}

function processRows(db: Db, sessionIds: readonly string[]): Map<string, ProcessRow> {
  const rows = sessionIds.length === 0 ? [] : db.prepare(`
    SELECT id, app, status, pid, task, agent_type, terminal, multiplexer, nav_session, nav_tab,
           nav_pane_id, worktree, cwd, branch, created_at, ended_at, last_active, owner_user_id
      FROM sessions WHERE id IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(sessionIds)) as ProcessRow[];
  return new Map(rows.map((row) => [row.id, row]));
}

/** Summarize a resolved session. */
export function summarizeResolvedSession(db: Db, resolution: SessionAliasResolution): SessionSummary {
  return summarizeResolutions(db, [resolution])[0];
}

/** Summarize resolved sessions, in a fixed number of statements. */
export function summarizeResolutions(db: Db, resolutions: readonly SessionAliasResolution[]): SessionSummary[] {
  const ids = resolutions.map(sessionLinkKey);
  const conversations = conversationFacts(db, ids);
  const processes = processRows(db, resolutions.flatMap((resolution) => resolution.mandible_session_id ? [resolution.mandible_session_id] : []));
  return resolutions.map((resolution, index) => {
    const id = ids[index];
    const conversation = conversations.get(id) ?? null;
    const process = resolution.mandible_session_id ? processes.get(resolution.mandible_session_id) ?? null : null;
    const providerAgent = conversation?.agent_id && conversation.agent_id !== id ? conversation.agent_id : null;
    const opening = conversation?.opening_line ? readOpeningLine(conversation.opening_line) : null;
    const markedRole = opening?.kind === "marker" ? opening.marker.role : null;
    return {
      id,
      provider: resolution.provider,
      provider_session_id: resolution.provider_session_id,
      liveness: resolution.liveness,
      execution: resolution.execution ?? null,
      conversation_id: conversation?.id ?? null,
      title: conversation?.title ?? process?.task ?? null,
      task: conversation?.task ?? null,
      agent: process?.agent_type ?? markedRole ?? providerAgent,
      cwd: conversation?.cwd ?? process?.cwd ?? null,
      branch: conversation?.branch ?? process?.branch ?? null,
      started_at: conversation?.started_at ?? process?.created_at ?? null,
      ended_at: conversation?.ended_at ?? process?.ended_at ?? null,
      last_activity: resolution.last_activity,
      process: process ? withoutLocation(process) : null,
      model: conversation?.model ?? null,
      effort: conversation?.effort ?? null,
    };
  });
}

function withoutLocation(row: ProcessRow): SessionProcess {
  const { cwd: _cwd, branch: _branch, ...process } = row;
  return process;
}

/**
 * Summarize the session a stored key names, such as a work-unit holder.
 * A key Mandible cannot resolve is still listed, with no provider and no
 * liveness signal.
 */
export function summarizeSessionKey(db: Db, key: string): SessionSummary {
  return summarizeSessionKeys(db, [key]).get(key)!;
}

/** {@link summarizeSessionKey} for every key, in a fixed number of statements. */
export function summarizeSessionKeys(db: Db, keys: readonly string[]): Map<string, SessionSummary> {
  const resolve = sessionAliasResolverFor(db, keys);
  const resolved: Array<{ key: string; resolution: SessionAliasResolution }> = [];
  const summaries = new Map<string, SessionSummary>();
  for (const key of keys) {
    const resolution = resolve(db, key);
    if (resolution) resolved.push({ key, resolution });
    else summaries.set(key, unresolvedSummary(key));
  }
  const resolvedSummaries = summarizeResolutions(db, resolved.map(({ resolution }) => resolution));
  resolved.forEach(({ key }, index) => summaries.set(key, resolvedSummaries[index]));
  return summaries;
}

function unresolvedSummary(key: string): SessionSummary {
  return {
    id: key,
    provider: null,
    provider_session_id: null,
    liveness: "stopped",
    execution: null,
    conversation_id: null,
    title: null,
    task: null,
    agent: null,
    cwd: null,
    branch: null,
    started_at: null,
    ended_at: null,
    last_activity: null,
    process: null,
    model: null,
    effort: null,
  };
}

/**
 * The conversations forked from `session`'s conversation that it did not spawn:
 * a subagent started with its parent's context is a descendant, not a fork.
 */
export function sessionForks(db: Db, session: SessionSummary): SessionOverviewFork[] {
  if (!session.conversation_id || !session.provider) return [];
  const rows = db.prepare(`SELECT fork.id, fork.title, fork.started_at
    FROM conversations origin
    JOIN conversations fork ON fork.source = origin.source AND fork.forked_from_session_id = origin.session_id
     AND fork.parent_session_id IS NOT origin.session_id
    WHERE origin.id = ? AND (origin.source != 'claude_code' OR COALESCE(origin.agent_id, origin.session_id) = origin.session_id)
    ORDER BY fork.started_at ASC, fork.id ASC`).all(session.conversation_id) as Omit<SessionOverviewFork, "provider">[];
  return rows.map((row) => ({ ...row, provider: session.provider! }));
}

/** The conversation of the session `conversationId` was forked from, when that session is indexed. */
export function conversationForkOrigin(db: Db, conversationId: string): ConversationParent | null {
  const row = db.prepare(`SELECT origin.id, origin.title
    FROM conversations fork
    JOIN conversations origin ON origin.source = fork.source AND ${sessionConversationsSql("origin", "fork.forked_from_session_id")}
    WHERE fork.id = ?`).get(conversationId) as ConversationParent | undefined;
  return row ?? null;
}

const LIVENESS_RANK: Record<SessionSummary["liveness"], number> = { live: 0, unknown: 1, stopped: 2 };

/** Session list order: live, then unknown, then stopped; within each, most recently active first. */
export function compareSessionsByLiveness(a: SessionSummary, b: SessionSummary): number {
  const activity = (session: SessionSummary) => session.last_activity ?? session.started_at ?? "";
  return LIVENESS_RANK[a.liveness] - LIVENESS_RANK[b.liveness] || activity(b).localeCompare(activity(a));
}

export const SESSION_DESCENDANT_DEPTH_LIMIT = 5;
export const SESSION_DESCENDANT_COUNT_LIMIT = 200;


/**
 * The sessions created by `root`, and theirs, from conversation lineage,
 * breadth first, bounded in depth and count, in a fixed number of statements
 * per generation. Each parent's children are in `compareSessionsByLiveness`
 * order, so the count bound drops stopped agents before live ones. An
 * in-session child has no children of its own.
 */
export function sessionDescendants(
  db: Db,
  root: SessionSummary,
): { items: SessionDescendant[]; truncated: boolean } {
  const seen = new Set<string>([root.id]);
  const items: SessionDescendant[] = [];
  let frontier = root.conversation_id ? [root.id] : [];
  for (let depth = 1; frontier.length > 0; depth += 1) {
    const query = sessionsConversationsQuery(frontier, "parent", "c.source, c.session_id, c.agent_id, c.started_at, c.id",
      "JOIN conversations c ON c.parent_conversation_id = parent.id");
    const rows = db.prepare(`SELECT * FROM (${query.sql}) ORDER BY started_at, id`).all(...query.params) as Array<{
      key: string; source: string; session_id: string; agent_id: string | null;
    }>;
    const childKeys = new Map<string, string[]>(frontier.map((key) => [key, []]));
    const claimed = new Set<string>();
    for (const row of rows) {
      const key = conversationAgentRef(row);
      if (key === null || seen.has(key) || claimed.has(key)) continue;
      claimed.add(key);
      childKeys.get(row.key)!.push(key);
    }
    if (claimed.size > 0 && depth > SESSION_DESCENDANT_DEPTH_LIMIT) return { items, truncated: true };
    const summaries = summarizeSessionKeys(db, [...claimed]);
    const next: string[] = [];
    for (const parent of frontier) {
      const children = childKeys.get(parent)!.map((key) => ({ key, summary: summaries.get(key)! }))
        .sort((a, b) => compareSessionsByLiveness(a.summary, b.summary));
      for (const { key, summary } of children) {
        if (items.length >= SESSION_DESCENDANT_COUNT_LIMIT) return { items, truncated: true };
        seen.add(key);
        items.push({ ...summary, parent_id: parent, depth });
        if (summary.conversation_id) next.push(key);
      }
    }
    frontier = next;
  }
  return { items, truncated: false };
}

/** Every id a session and its descendants are recorded under, for keyed reads. */
export function sessionFamilyAliasIds(
  resolution: SessionAliasResolution,
  descendants: SessionDescendant[],
): string[] {
  const ids = new Set(sessionAliasIds(resolution));
  for (const child of descendants) {
    ids.add(child.id);
    const identity = parseExactAgentRef(child.id);
    if (identity && identity.provider !== "claude" && child.provider_session_id) ids.add(child.provider_session_id);
    if (child.process) ids.add(child.process.id);
  }
  return [...ids];
}
