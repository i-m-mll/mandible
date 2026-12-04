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
import { tableExists } from "./db-introspection.js";
import {
  resolveSessionAlias,
  sessionAliasIds,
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
  const identity = parseExactAgentRef(key);
  return identity ? { where: `${alias}.source = ?1 AND ${alias}.session_id = ?2 AND (${alias}.source != 'claude_code' OR COALESCE(${alias}.agent_id, ${alias}.session_id) = ?3)`,
    params: [identity.provider === "claude" ? "claude_code" : identity.provider,
      identity.provider === "claude" ? identity.session_id : identity.agent_id, identity.agent_id] }
    : { where: sessionConversationsSql(alias, "?1"), params: [key] };
}

function conversationFacts(db: Db, key: string): ConversationFacts | null {
  if (!tableExists(db, "conversations")) return null;
  const target = sessionConversationTarget(key);
  const spawnTasks = tableExists(db, "subagent_spawn_tasks");
  const row = db.prepare(`SELECT c.id, NULLIF(c.title, '') AS title, c.agent_id, c.opening_line, ${spawnTasks ? "spawn.task" : "NULL"} AS task,
           c.cwd, c.branch, c.started_at, c.ended_at, c.model, c.effort
    FROM conversations c
    ${spawnTasks ? "LEFT JOIN subagent_spawn_tasks spawn ON spawn.source = c.source AND spawn.session_id = c.session_id AND spawn.agent_id = c.agent_id" : ""}
    WHERE ${target.where}`)
    .get(...target.params) as ConversationFacts | undefined;
  return row ?? null;
}

function processRow(db: Db, sessionId: string | null): SessionProcess | null {
  if (!sessionId || !tableExists(db, "sessions")) return null;
  const row = db.prepare(`
    SELECT id, app, status, pid, task, agent_type, terminal, multiplexer, nav_session, nav_tab,
           nav_pane_id, worktree, cwd, branch, created_at, ended_at, last_active, owner_user_id
      FROM sessions WHERE id = ?
  `).get(sessionId) as (SessionProcess & { cwd: string | null; branch: string | null }) | undefined;
  return row ?? null;
}

/** Summarize a resolved session. */
export function summarizeResolvedSession(db: Db, resolution: SessionAliasResolution): SessionSummary {
  const id = sessionLinkKey(resolution);
  const conversation = conversationFacts(db, id);
  const process = processRow(db, resolution.mandible_session_id) as
    (SessionProcess & { cwd: string | null; branch: string | null }) | null;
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
}

function withoutLocation(row: SessionProcess & { cwd: string | null; branch: string | null }): SessionProcess {
  const { cwd: _cwd, branch: _branch, ...process } = row;
  return process;
}

/**
 * Summarize the session a stored key names, such as a work-unit holder.
 * A key Mandible cannot resolve is still listed, with no provider and no
 * liveness signal.
 */
export function summarizeSessionKey(db: Db, key: string): SessionSummary {
  const resolution = resolveSessionAlias(db, key);
  if (resolution) return summarizeResolvedSession(db, resolution);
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
 * The sessions created by `rootKey`'s session, and theirs, from conversation
 * lineage, breadth first, bounded in depth and count. Each parent's children
 * are in `compareSessionsByLiveness` order, so the count bound drops stopped
 * agents before live ones. An in-session child has no children of its own.
 */
export function sessionDescendants(
  db: Db,
  rootKey: string,
): { items: SessionDescendant[]; truncated: boolean } {
  if (!tableExists(db, "conversations")) return { items: [], truncated: false };
  const root = summarizeSessionKey(db, rootKey);
  const seen = new Set<string>([root.id]);
  const items: SessionDescendant[] = [];
  let frontier = [{ key: root.id, conversationId: root.conversation_id }];
  for (let depth = 1; frontier.length > 0; depth += 1) {
    const next: typeof frontier = [];
    for (const parent of frontier) {
      if (!parent.conversationId) continue;
      const parentTarget = sessionConversationTarget(parent.key, "parent");
      const rows = db.prepare(`SELECT c.source, c.session_id, c.agent_id FROM conversations c
        JOIN conversations parent ON parent.id = c.parent_conversation_id
        WHERE ${parentTarget.where}
        ORDER BY c.started_at ASC, c.id ASC`).all(...parentTarget.params) as Array<{
          source: string; session_id: string; agent_id: string | null;
        }>;
      const keys = [...new Set(rows.map(conversationAgentRef).filter((key): key is string => key !== null && !seen.has(key)))];
      if (keys.length > 0 && depth > SESSION_DESCENDANT_DEPTH_LIMIT) return { items, truncated: true };
      const children = keys.map((key) => ({ key, summary: summarizeSessionKey(db, key) }))
        .sort((a, b) => compareSessionsByLiveness(a.summary, b.summary));
      for (const { key, summary } of children) {
        if (items.length >= SESSION_DESCENDANT_COUNT_LIMIT) return { items, truncated: true };
        seen.add(key);
        items.push({ ...summary, parent_id: parent.key, depth });
        next.push({ key, conversationId: summary.conversation_id });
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
