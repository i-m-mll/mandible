import {
  AGENDA_ATTENTION_POSITIONS, type AgendaHolderPresence, type AgendaItemKind, type AgendaPosition, type AgendaSession,
} from "../contracts.js";
import type { Db } from "../db.js";
import { agendaSessionRef } from "./agendas.js";
import { AGENDA_NOTICE_KINDS, unreceivedSubmissions } from "./delivery.js";
import { allOpenItemRows, type ItemRow } from "./items.js";
import { agendaItemReviewRound } from "./review.js";

/** What an item's position needs of its agenda: its name, holder, and the latest session to take it. */
export type AgendaFacts = { name: string | null; signed: boolean; holder: AgendaHolderPresence | null; latest: AgendaSession | null };

/**
 * The facts of each agenda. The holder is the session whose latest attachment
 * names the agenda, most recent first; it is gone when its execution state is
 * `ended` or its conversation is archived, both read now, so a resumed or
 * unarchived session is present again.
 */
export function agendaFacts(db: Db, agendaIds: Iterable<string>): Map<string, AgendaFacts> {
  const ids = JSON.stringify([...new Set(agendaIds)]);
  const agendas = db.prepare("SELECT id, name, signed FROM agendas WHERE id IN (SELECT value FROM json_each(?))").all(ids) as
    Array<{ id: string; name: string | null; signed: number }>;
  // SQLite takes a bare column from the row that gives MAX its value.
  const holders = new Map((db.prepare(`WITH latest AS (
      SELECT provider, provider_session_id, agenda_id, MAX(seq) AS seq FROM agenda_attachments GROUP BY provider, provider_session_id)
    SELECT agenda_id, provider, provider_session_id, MAX(seq) AS seq FROM latest
      WHERE agenda_id IN (SELECT value FROM json_each(?)) GROUP BY agenda_id`).all(ids) as Array<AgendaSession & { agenda_id: string }>)
    .map(({ agenda_id, provider, provider_session_id }) => [agenda_id, { provider, provider_session_id }]));
  const latest = new Map((db.prepare(`SELECT agenda_id, provider, provider_session_id, MAX(seq) AS seq FROM agenda_attachments
      WHERE agenda_id IN (SELECT value FROM json_each(?)) GROUP BY agenda_id`).all(ids) as Array<AgendaSession & { agenda_id: string }>)
    .map(({ agenda_id, provider, provider_session_id }) => [agenda_id, { provider, provider_session_id }]));
  const gone = goneSessions(db, [...holders.values()]);
  return new Map(agendas.map(({ id, name, signed }) => {
    const holder = holders.get(id);
    return [id, {
      name,
      signed: signed === 1,
      holder: holder ? { session: holder, agent_ref: agendaSessionRef(holder), gone: gone.has(sessionKey(holder)) } : null,
      latest: latest.get(id) ?? null,
    }];
  }));
}

const sessionKey = (session: AgendaSession) => `${session.provider}\0${session.provider_session_id}`;

/** The sessions, of those given, that have ended or whose main conversation is archived. */
function goneSessions(db: Db, sessions: readonly AgendaSession[]): Set<string> {
  if (sessions.length === 0) return new Set();
  const rows = db.prepare(`WITH s(provider, provider_session_id) AS (
      SELECT json_extract(value, '$.provider'), json_extract(value, '$.provider_session_id') FROM json_each(?))
    SELECT provider, provider_session_id FROM s WHERE EXISTS (
        SELECT 1 FROM provider_session_execution e WHERE e.provider = s.provider AND e.provider_session_id = s.provider_session_id
          AND json_extract(e.state_json, '$.kind') = 'ended')
      OR EXISTS (
        SELECT 1 FROM conversations c JOIN conversation_archive_states a ON a.conversation_id = c.id
         WHERE c.source = CASE s.provider WHEN 'claude' THEN 'claude_code' ELSE s.provider END
           AND c.session_id = s.provider_session_id AND COALESCE(c.agent_id, c.session_id) = c.session_id)`)
    .all(JSON.stringify(sessions)) as AgendaSession[];
  return new Set(rows.map(sessionKey));
}

/** The facts an item's position is derived from. */
type PositionFacts = {
  kind: AgendaItemKind | "rule";
  closed: boolean;
  agenda: Pick<AgendaFacts, "name" | "holder">;
  unreceived: boolean;
  /** Whether the item's current text has a submission. */
  answered: boolean;
};

/** Where an item stands: the first case of `AgendaPosition` that applies. */
export function position(item: PositionFacts): AgendaPosition {
  if (item.closed) return "closed";
  if (item.kind === "rule") return "rules";
  if (item.agenda.name === null && (item.agenda.holder === null || item.agenda.holder.gone)) return "orphaned";
  if (item.unreceived) return "not_received";
  switch (item.kind) {
    case "ask": return item.answered ? "waiting" : "your_move";
    case "wait": return "waiting";
    case "note": return "notes";
  }
}

/** The position of each item, by id; `facts` may hold the items' agendas already. */
export function itemPositions(db: Db, rows: readonly ItemRow[], facts?: Map<string, AgendaFacts>): Map<string, AgendaPosition> {
  const open = rows.filter((row) => row.closed_at === null);
  const agendas = facts ?? agendaFacts(db, open.map((row) => row.agenda_id));
  const unreceived = unreceivedSubmissions(db, open.map((row) => row.id));
  const handed = undeliveredHands(db, open, agendas);
  const submitted = new Set((db.prepare(`SELECT DISTINCT round_id FROM briefing_submissions
    WHERE round_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(open.map((row) => agendaItemReviewRound(row).id))) as
    Array<{ round_id: string }>).map((row) => row.round_id));
  return new Map(rows.map((row) => [row.id, position({
    kind: row.kind,
    closed: row.closed_at !== null,
    agenda: agendas.get(row.agenda_id) ?? { name: null, holder: null },
    unreceived: unreceived.has(row.id) || handed.has(row.id),
    answered: submitted.has(agendaItemReviewRound(row).id),
  })]));
}

/** The items, of those given, whose hand-over notice to their agenda's current holder is not yet delivered. */
function undeliveredHands(db: Db, rows: readonly ItemRow[], agendas: Map<string, AgendaFacts>): Set<string> {
  const owed = rows.flatMap((row) => {
    const holder = agendas.get(row.agenda_id)?.holder?.session;
    return holder ? [{ item: row.id, provider: holder.provider, session: holder.provider_session_id }] : [];
  });
  if (owed.length === 0) return new Set();
  return new Set((db.prepare(`WITH o(item, provider, session) AS (SELECT json_extract(value, '$.item'),
      json_extract(value, '$.provider'), json_extract(value, '$.session') FROM json_each(?))
    SELECT o.item FROM o WHERE EXISTS (SELECT 1 FROM notifications n WHERE n.subject_kind = '${AGENDA_NOTICE_KINDS.hand}'
      AND n.subject_id = o.item AND n.delivered_at IS NULL AND n.recipient_kind = 'session'
      AND n.recipient_provider = o.provider AND n.recipient_id = o.session)`).all(JSON.stringify(owed)) as Array<{ item: string }>)
    .map((row) => row.item));
}

/** The open items that wait on the user, across every agenda: the nav's count. */
export function countAgendaAttention(db: Db): number {
  const rows = allOpenItemRows(db);
  const attention = new Set<AgendaPosition>(AGENDA_ATTENTION_POSITIONS);
  let count = 0;
  for (const value of itemPositions(db, rows).values()) if (attention.has(value)) count += 1;
  return count;
}
