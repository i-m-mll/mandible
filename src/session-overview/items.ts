import { randomUUID } from "node:crypto";
import { exactAgentRef, parseExactAgentRef, type AmbientProviderIdentity } from "../ambient-provider-identity.js";
import type {
  OverviewItem, OverviewItemAddRequest, OverviewItemCloser, OverviewItemEditRequest, OverviewItemError, OverviewItemKind,
  OverviewItemSubmission,
} from "../contracts.js";
import type { Db } from "../db.js";
import { BriefingDirectiveError } from "../feedback/briefing-directives.js";
import type { Result } from "../tags/tag.js";
import { getOperatorId } from "../users/store.js";
import { overviewItemReview } from "./item-review.js";
import { overviewItemDirectives, overviewItemReviewRound } from "./review.js";

export const OVERVIEW_PROVIDERS = ["claude", "codex", "antigravity"] as const;

/** The session an overview belongs to: a provider session, which a Claude subagent shares with its main thread. */
export type OverviewSession = { provider: (typeof OVERVIEW_PROVIDERS)[number]; provider_session_id: string };

/**
 * The overview session an agent writes to: a Claude agent's enclosing session,
 * else the agent's own thread or conversation.
 */
export function overviewSessionOf(agent: AmbientProviderIdentity): OverviewSession | null {
  const provider = OVERVIEW_PROVIDERS.find((known) => known === agent.provider);
  if (!provider) return null;
  const id = provider === "claude" ? agent.session_id : agent.agent_id ?? agent.session_id;
  return id ? { provider, provider_session_id: id } : null;
}

/** The exact ref of a session's main agent, which resolves to the session itself. */
export function overviewSessionRef(session: OverviewSession): string {
  const { provider, provider_session_id: id } = session;
  return exactAgentRef({ provider, agent_id: id, session_id: provider === "codex" ? null : id })!;
}

export type ItemRow = {
  id: string; ordinal: number; kind: OverviewItemKind; title: string; body: string; author_agent_ref: string;
  created_at: number; updated_at: number; closed_at: number | null; outcome: string | null;
  closed_by_kind: "agent" | "user" | null; closed_by_agent_ref: string | null;
};

const ITEM_COLUMNS = `id, ordinal, kind, title, body, author_agent_ref, created_at, updated_at,
  closed_at, outcome, closed_by_kind, closed_by_agent_ref`;

function latestSubmissions(db: Db, itemIds: readonly string[]): Map<string, OverviewItemSubmission> {
  if (itemIds.length === 0) return new Map();
  const rows = db.prepare(`SELECT r.overview_item_id AS item_id, s.id AS submission_id, s.round_id, s.ordinal, s.created_at
    FROM review_rounds r JOIN briefing_submissions s ON s.round_id = r.id
    WHERE r.overview_item_id IN (SELECT value FROM json_each(?))
    ORDER BY s.created_at, s.ordinal`).all(JSON.stringify(itemIds)) as Array<OverviewItemSubmission & { item_id: string }>;
  return new Map(rows.map(({ item_id, ...submission }) => [item_id, submission]));
}

function toItems(db: Db, rows: readonly ItemRow[]): OverviewItem[] {
  const submissions = latestSubmissions(db, rows.map((row) => row.id));
  const reviewer = getOperatorId(db);
  return rows.map((row) => ({
    id: row.id, ordinal: row.ordinal, kind: row.kind, title: row.title, body: row.body, directives: overviewItemDirectives(row),
    author_agent_ref: row.author_agent_ref, created_at: row.created_at, updated_at: row.updated_at,
    state: row.closed_at === null ? { status: "open" } : {
      status: "closed", outcome: row.outcome!, closed_at: row.closed_at,
      closed_by: row.closed_by_kind === "agent" ? { kind: "agent", agent_ref: row.closed_by_agent_ref! } : { kind: "user" },
    },
    round_id: overviewItemReviewRound(row).id,
    latest_submission: submissions.get(row.id) ?? null,
    review: overviewItemReview(db, row, reviewer),
  }));
}

/** Every item row of the session: open items first, each group by ordinal. */
export function overviewItemRows(db: Db, session: OverviewSession): ItemRow[] {
  return db.prepare(`SELECT ${ITEM_COLUMNS} FROM session_overview_items
    WHERE provider = ? AND provider_session_id = ? ORDER BY closed_at IS NOT NULL, ordinal`)
    .all(session.provider, session.provider_session_id) as ItemRow[];
}

/** Every item of the session: open items first, each group by ordinal. */
export function overviewItems(db: Db, session: OverviewSession): OverviewItem[] {
  return toItems(db, overviewItemRows(db, session));
}

export function itemRow(db: Db, session: OverviewSession, ordinal: number): ItemRow | undefined {
  return db.prepare(`SELECT ${ITEM_COLUMNS} FROM session_overview_items WHERE provider = ? AND provider_session_id = ? AND ordinal = ?`)
    .get(session.provider, session.provider_session_id, ordinal) as ItemRow | undefined;
}

const notFound = (ordinal: number): { ok: false; error: OverviewItemError } =>
  ({ ok: false, error: { code: "item_not_found", error: `This session has no overview item ${ordinal}.` } });

export function overviewItem(db: Db, session: OverviewSession, ordinal: number): Result<OverviewItem, OverviewItemError> {
  const row = itemRow(db, session, ordinal);
  return row ? { ok: true, value: toItems(db, [row])[0] } : notFound(ordinal);
}

/** Refuses a body whose answer directives are malformed, or that has any outside an `ask`. */
function checkDirectives(item: { kind: OverviewItemKind; title: string; body: string }): OverviewItemError | null {
  try {
    const directives = overviewItemDirectives(item);
    if (directives.length > 0 && item.kind !== "ask") {
      return { code: "invalid_directives", error: `Answer fields belong to an ask item; this one is a ${item.kind}.` };
    }
    return null;
  } catch (error) {
    if (!(error instanceof BriefingDirectiveError)) throw error;
    return { code: "invalid_directives", error: `The body's answer fields are malformed: ${error.message}.` };
  }
}

export function addOverviewItem(db: Db, session: OverviewSession, authorAgentRef: string, input: OverviewItemAddRequest,
  now: number): Result<OverviewItem, OverviewItemError> {
  const refused = checkDirectives(input);
  if (refused) return { ok: false, error: refused };
  return db.transaction(() => {
    const { next } = db.prepare(`SELECT COALESCE(MAX(ordinal), 0) + 1 AS next FROM session_overview_items
      WHERE provider = ? AND provider_session_id = ?`).get(session.provider, session.provider_session_id) as { next: number };
    db.prepare(`INSERT INTO session_overview_items
      (id, provider, provider_session_id, ordinal, kind, title, body, author_agent_ref, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), session.provider, session.provider_session_id, next, input.kind, input.title, input.body, authorAgentRef, now, now);
    return overviewItem(db, session, next);
  }).immediate();
}

export function editOverviewItem(db: Db, session: OverviewSession, ordinal: number, edit: OverviewItemEditRequest,
  now: number): Result<OverviewItem, OverviewItemError> {
  return db.transaction((): Result<OverviewItem, OverviewItemError> => {
    const row = itemRow(db, session, ordinal);
    if (!row) return notFound(ordinal);
    const next = { kind: edit.kind ?? row.kind, title: edit.title ?? row.title, body: edit.body ?? row.body };
    const refused = checkDirectives(next);
    if (refused) return { ok: false, error: refused };
    db.prepare("UPDATE session_overview_items SET kind = ?, title = ?, body = ?, updated_at = ? WHERE id = ?")
      .run(next.kind, next.title, next.body, now, row.id);
    return overviewItem(db, session, ordinal);
  }).immediate();
}

export function closeOverviewItem(db: Db, session: OverviewSession, ordinal: number, closer: OverviewItemCloser,
  outcome: string, now: number): Result<OverviewItem, OverviewItemError> {
  return db.transaction((): Result<OverviewItem, OverviewItemError> => {
    const row = itemRow(db, session, ordinal);
    if (!row) return notFound(ordinal);
    if (row.closed_at !== null) {
      return { ok: false, error: { code: "item_state_conflict", error: `Item ${ordinal} is already closed: ${row.outcome}` } };
    }
    db.prepare(`UPDATE session_overview_items SET closed_at = ?, outcome = ?, closed_by_kind = ?, closed_by_agent_ref = ?,
      updated_at = ? WHERE id = ?`)
      .run(now, outcome, closer.kind, closer.kind === "agent" ? closer.agent_ref : null, now, row.id);
    return overviewItem(db, session, ordinal);
  }).immediate();
}

export function reopenOverviewItem(db: Db, session: OverviewSession, ordinal: number, now: number): Result<OverviewItem, OverviewItemError> {
  return db.transaction((): Result<OverviewItem, OverviewItemError> => {
    const row = itemRow(db, session, ordinal);
    if (!row) return notFound(ordinal);
    if (row.closed_at === null) return { ok: false, error: { code: "item_state_conflict", error: `Item ${ordinal} is open.` } };
    db.prepare(`UPDATE session_overview_items SET closed_at = NULL, outcome = NULL, closed_by_kind = NULL, closed_by_agent_ref = NULL,
      updated_at = ? WHERE id = ?`).run(now, row.id);
    return overviewItem(db, session, ordinal);
  }).immediate();
}

/** One item a move carried: the source item, closed, and the target item it opened as. */
export type MovedOverviewItem = { source: OverviewItem; target: OverviewItem };

/** A move's result: the target overview session, its main agent's ref, and the items carried. */
export type OverviewMove = { target: OverviewSession; to: string; moved: MovedOverviewItem[] };

/**
 * Hands every open item of `source` to the overview session of the agent
 * `to`, in one transaction. Each is opened there as a new item, numbered after
 * the target's items in source order, with its kind, text, author and times;
 * here it is closed by `mover` with the outcome "handed to <target session>".
 * Review rounds are keyed on the item, so they and their submissions stay with
 * the closed source item and the new item starts with none.
 */
export function moveOverviewItems(db: Db, source: OverviewSession, to: string, moverAgentRef: string,
  now: number): Result<OverviewMove, OverviewItemError> {
  const agent = parseExactAgentRef(to);
  const target = agent && overviewSessionOf(agent);
  if (!target) return { ok: false, error: { code: "invalid_target", error: `${to} is not an exact agent ref of ${OVERVIEW_PROVIDERS.join(", ")}.` } };
  if (target.provider === source.provider && target.provider_session_id === source.provider_session_id) {
    return { ok: false, error: { code: "invalid_target", error: `${to} writes to this session's own overview.` } };
  }
  const targetRef = overviewSessionRef(target);
  const outcome = `handed to ${targetRef}`;
  return db.transaction((): Result<OverviewMove, OverviewItemError> => {
    const open = db.prepare(`SELECT ${ITEM_COLUMNS} FROM session_overview_items
      WHERE provider = ? AND provider_session_id = ? AND closed_at IS NULL ORDER BY ordinal`)
      .all(source.provider, source.provider_session_id) as ItemRow[];
    const { last } = db.prepare(`SELECT COALESCE(MAX(ordinal), 0) AS last FROM session_overview_items
      WHERE provider = ? AND provider_session_id = ?`).get(target.provider, target.provider_session_id) as { last: number };
    const insert = db.prepare(`INSERT INTO session_overview_items
      (id, provider, provider_session_id, ordinal, kind, title, body, author_agent_ref, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const close = db.prepare(`UPDATE session_overview_items SET closed_at = ?, outcome = ?, closed_by_kind = 'agent',
      closed_by_agent_ref = ?, updated_at = ? WHERE id = ?`);
    const moved = open.map((row, index) => {
      const ordinal = last + 1 + index;
      insert.run(randomUUID(), target.provider, target.provider_session_id, ordinal, row.kind, row.title, row.body,
        row.author_agent_ref, row.created_at, row.updated_at);
      close.run(now, outcome, moverAgentRef, now, row.id);
      return { source: row.ordinal, target: ordinal };
    });
    const item = (session: OverviewSession, ordinal: number) => (overviewItem(db, session, ordinal) as { ok: true; value: OverviewItem }).value;
    return { ok: true, value: { target, to: targetRef, moved: moved.map((pair) => ({ source: item(source, pair.source), target: item(target, pair.target) })) } };
  }).immediate();
}
