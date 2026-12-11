import { randomUUID } from "node:crypto";
import type {
  AgendaActor, AgendaItem, AgendaItemAddRequest, AgendaItemEditRequest, AgendaItemError, AgendaItemKind, AgendaItemMove,
  AgendaItemSubmission, AgendaPlace, AgendaSession,
} from "../contracts.js";
import type { Db } from "../db.js";
import { BriefingDirectiveError } from "../feedback/briefing-directives.js";
import type { Result } from "../tags/tag.js";
import { getOperatorId } from "../users/store.js";
import { ensureSessionAgenda, nextOrdinal } from "./agendas.js";
import { agendaItemReview } from "./item-review.js";
import { itemPositions, type AgendaFacts } from "./position.js";
import { agendaItemDirectives, agendaItemReviewRound } from "./review.js";

export type ItemRow = {
  id: string; agenda_id: string; ordinal: number; kind: AgendaItemKind; title: string; body: string; author_agent_ref: string;
  created_at: number; updated_at: number; closed_at: number | null; outcome: string | null;
  closed_by_kind: "agent" | "user" | null; closed_by_agent_ref: string | null;
};

const ITEM_COLUMNS = `id, agenda_id, ordinal, kind, title, body, author_agent_ref, created_at, updated_at,
  closed_at, outcome, closed_by_kind, closed_by_agent_ref`;

/** The shortest item ref prefix a lookup accepts. */
const ITEM_PREFIX_MIN = 8;

function latestSubmissions(db: Db, itemIds: readonly string[]): Map<string, AgendaItemSubmission> {
  if (itemIds.length === 0) return new Map();
  const rows = db.prepare(`SELECT r.agenda_item_id AS item_id, s.id AS submission_id, s.round_id, s.ordinal, s.created_at
    FROM review_rounds r JOIN briefing_submissions s ON s.round_id = r.id
    WHERE r.agenda_item_id IN (SELECT value FROM json_each(?))
    ORDER BY s.created_at, s.ordinal`).all(JSON.stringify(itemIds)) as Array<AgendaItemSubmission & { item_id: string }>;
  return new Map(rows.map(({ item_id, ...submission }) => [item_id, submission]));
}

export function toItems(db: Db, rows: readonly ItemRow[], facts?: Map<string, AgendaFacts>): AgendaItem[] {
  const submissions = latestSubmissions(db, rows.map((row) => row.id));
  const positions = itemPositions(db, rows, facts);
  const reviewer = getOperatorId(db);
  return rows.map((row) => ({
    id: row.id, agenda_id: row.agenda_id, ordinal: row.ordinal, kind: row.kind, title: row.title, body: row.body,
    directives: agendaItemDirectives(row), author_agent_ref: row.author_agent_ref, created_at: row.created_at, updated_at: row.updated_at,
    state: row.closed_at === null ? { status: "open" } : {
      status: "closed", outcome: row.outcome!, closed_at: row.closed_at,
      closed_by: row.closed_by_kind === "agent" ? { kind: "agent", agent_ref: row.closed_by_agent_ref! } : { kind: "user" },
    },
    round_id: agendaItemReviewRound(row).id,
    latest_submission: submissions.get(row.id) ?? null,
    position: positions.get(row.id)!,
    review: agendaItemReview(db, row, reviewer),
  }));
}

export const toItem = (db: Db, row: ItemRow): AgendaItem => toItems(db, [row])[0];

/** Every item row of the agenda: open items first, each group by ordinal. */
export function agendaItemRows(db: Db, agendaId: string): ItemRow[] {
  return db.prepare(`SELECT ${ITEM_COLUMNS} FROM agenda_items WHERE agenda_id = ? ORDER BY closed_at IS NOT NULL, ordinal`)
    .all(agendaId) as ItemRow[];
}

/** Every item of the agenda: open items first, each group by ordinal. */
export function agendaItems(db: Db, agendaId: string): AgendaItem[] {
  return toItems(db, agendaItemRows(db, agendaId));
}

export function itemRowById(db: Db, id: string): ItemRow | undefined {
  return db.prepare(`SELECT ${ITEM_COLUMNS} FROM agenda_items WHERE id = ?`).get(id) as ItemRow | undefined;
}

/**
 * Whose call an item route serves: an agent, which names items of its
 * session's agenda by number and writes only those, or the user, who names
 * items by ref and writes any.
 */
export type ItemScope = { kind: "agent"; agenda_id: string | null } | { kind: "user" };

const failure = (code: AgendaItemError["code"], error: string): { ok: false; error: AgendaItemError } => ({ ok: false, error: { code, error } });

/**
 * The item `ref` names: a number in the caller's agenda, followed to where its
 * item moved when it left, or an item ref (`item:<id>`, the id or a unique
 * prefix of at least 8 characters).
 */
function locateItem(db: Db, scope: ItemScope, ref: string): Result<ItemRow, AgendaItemError> {
  if (/^\d+$/.test(ref)) {
    const ordinal = Number(ref);
    if (scope.kind === "user" || !Number.isSafeInteger(ordinal) || ordinal < 1) {
      return failure("item_not_found", `${ref} is not an item ref.`);
    }
    if (scope.agenda_id === null) return failure("item_not_found", `This session's agenda has no item ${ordinal}.`);
    const row = db.prepare(`SELECT ${ITEM_COLUMNS} FROM agenda_items WHERE agenda_id = ? AND ordinal = ?`)
      .get(scope.agenda_id, ordinal) as ItemRow | undefined;
    if (row) return { ok: true, value: row };
    const moved = db.prepare("SELECT item_id FROM agenda_item_moves WHERE from_agenda_id = ? AND from_ordinal = ?")
      .get(scope.agenda_id, ordinal) as { item_id: string } | undefined;
    return moved ? { ok: true, value: itemRowById(db, moved.item_id)! }
      : failure("item_not_found", `This session's agenda has no item ${ordinal}.`);
  }
  const id = ref.replace(/^item:/, "");
  if (id.length < ITEM_PREFIX_MIN || !/^[0-9a-f-]+$/.test(id)) return failure("item_not_found", `${ref} is not an item ref.`);
  const rows = db.prepare(`SELECT ${ITEM_COLUMNS} FROM agenda_items WHERE id >= ?1 AND id < ?1 || 'g' LIMIT 2`).all(id) as ItemRow[];
  if (rows.length === 1) return { ok: true, value: rows[0] };
  return failure("item_not_found", rows.length === 0 ? `No agenda item matches ${ref}.` : `${ref} names more than one agenda item.`);
}

/** The item `ref` names, for reading: any agenda's. */
export function readableItem(db: Db, scope: ItemScope, ref: string): Result<ItemRow, AgendaItemError> {
  return locateItem(db, scope, ref);
}

/** The item `ref` names, for writing: an agent writes only the items of its session's agenda. */
export function writableItem(db: Db, scope: ItemScope, ref: string): Result<ItemRow, AgendaItemError> {
  const located = locateItem(db, scope, ref);
  if (!located.ok || scope.kind === "user" || located.value.agenda_id === scope.agenda_id) return located;
  const row = located.value;
  return failure("other_agenda", `${/^\d+$/.test(ref) ? `Item ${ref} has moved; it is` : `${ref} is`} item ${row.ordinal} of another agenda. `
    + `Take it into this session's agenda first: mandible agenda take item:${row.id}`);
}

/** Refuses a body whose answer directives are malformed, or that has any outside an `ask`. */
function checkDirectives(item: { kind: AgendaItemKind; title: string; body: string }): AgendaItemError | null {
  try {
    const directives = agendaItemDirectives(item);
    if (directives.length > 0 && item.kind !== "ask") {
      return { code: "invalid_directives", error: `Answer fields belong to an ask item; this one is a ${item.kind}.` };
    }
    return null;
  } catch (error) {
    if (!(error instanceof BriefingDirectiveError)) throw error;
    return { code: "invalid_directives", error: `The body's answer fields are malformed: ${error.message}.` };
  }
}

/** Adds an item to the session's agenda, which is created with its first item. */
export function addAgendaItem(db: Db, session: AgendaSession, authorAgentRef: string, input: AgendaItemAddRequest,
  now: number): Result<AgendaItem, AgendaItemError> {
  const refused = checkDirectives(input);
  if (refused) return { ok: false, error: refused };
  return db.transaction(() => {
    const agendaId = ensureSessionAgenda(db, session, now);
    const id = randomUUID();
    db.prepare(`INSERT INTO agenda_items (id, agenda_id, ordinal, kind, title, body, author_agent_ref, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, agendaId, nextOrdinal(db, agendaId), input.kind, input.title, input.body, authorAgentRef, now, now);
    return { ok: true as const, value: toItem(db, itemRowById(db, id)!) };
  }).immediate();
}

export function editAgendaItem(db: Db, scope: ItemScope, ref: string, edit: AgendaItemEditRequest,
  now: number): Result<AgendaItem, AgendaItemError> {
  return db.transaction((): Result<AgendaItem, AgendaItemError> => {
    const found = writableItem(db, scope, ref);
    if (!found.ok) return found;
    const row = found.value;
    const next = { kind: edit.kind ?? row.kind, title: edit.title ?? row.title, body: edit.body ?? row.body };
    const refused = checkDirectives(next);
    if (refused) return { ok: false, error: refused };
    db.prepare("UPDATE agenda_items SET kind = ?, title = ?, body = ?, updated_at = ? WHERE id = ?")
      .run(next.kind, next.title, next.body, now, row.id);
    return { ok: true, value: toItem(db, itemRowById(db, row.id)!) };
  }).immediate();
}

export function closeAgendaItem(db: Db, scope: ItemScope, ref: string, closer: AgendaActor, outcome: string,
  now: number): Result<AgendaItem, AgendaItemError> {
  return db.transaction((): Result<AgendaItem, AgendaItemError> => {
    const found = writableItem(db, scope, ref);
    if (!found.ok) return found;
    const row = found.value;
    if (row.closed_at !== null) return failure("item_state_conflict", `Item ${row.ordinal} is already closed: ${row.outcome}`);
    db.prepare(`UPDATE agenda_items SET closed_at = ?, outcome = ?, closed_by_kind = ?, closed_by_agent_ref = ?,
      updated_at = ? WHERE id = ?`)
      .run(now, outcome, closer.kind, closer.kind === "agent" ? closer.agent_ref : null, now, row.id);
    return { ok: true, value: toItem(db, itemRowById(db, row.id)!) };
  }).immediate();
}

export function reopenAgendaItem(db: Db, scope: ItemScope, ref: string, now: number): Result<AgendaItem, AgendaItemError> {
  return db.transaction((): Result<AgendaItem, AgendaItemError> => {
    const found = writableItem(db, scope, ref);
    if (!found.ok) return found;
    const row = found.value;
    if (row.closed_at === null) return failure("item_state_conflict", `Item ${row.ordinal} is open.`);
    db.prepare(`UPDATE agenda_items SET closed_at = NULL, outcome = NULL, closed_by_kind = NULL, closed_by_agent_ref = NULL,
      updated_at = ? WHERE id = ?`).run(now, row.id);
    return { ok: true, value: toItem(db, itemRowById(db, row.id)!) };
  }).immediate();
}

/** The item's moves between agendas, oldest first. */
export function agendaItemMoves(db: Db, itemId: string): AgendaItemMove[] {
  return (db.prepare(`SELECT item_id, from_agenda_id, from_ordinal, to_agenda_id, to_ordinal, moved_by_kind, moved_by_agent_ref, moved_at
    FROM agenda_item_moves WHERE item_id = ? ORDER BY seq`).all(itemId) as Array<{
      item_id: string; from_agenda_id: string; from_ordinal: number; to_agenda_id: string; to_ordinal: number;
      moved_by_kind: "agent" | "user"; moved_by_agent_ref: string | null; moved_at: number;
    }>).map((row) => ({
      item_id: row.item_id,
      from: { agenda_id: row.from_agenda_id, ordinal: row.from_ordinal },
      to: { agenda_id: row.to_agenda_id, ordinal: row.to_ordinal },
      moved_by: row.moved_by_kind === "agent" ? { kind: "agent", agent_ref: row.moved_by_agent_ref! } : { kind: "user" },
      moved_at: row.moved_at,
    }));
}

/**
 * Moves an item to another agenda, as that agenda's next number, and records
 * the move. The item keeps its id, so its text, author, times, review rounds
 * and submissions stay its own. Returns where it stood.
 */
export function moveAgendaItem(db: Db, row: ItemRow, toAgendaId: string, mover: AgendaActor, now: number): AgendaPlace {
  const ordinal = nextOrdinal(db, toAgendaId);
  db.prepare("UPDATE agenda_items SET agenda_id = ?, ordinal = ? WHERE id = ?").run(toAgendaId, ordinal, row.id);
  db.prepare(`INSERT INTO agenda_item_moves (item_id, from_agenda_id, from_ordinal, to_agenda_id, to_ordinal,
      moved_by_kind, moved_by_agent_ref, moved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(row.id, row.agenda_id, row.ordinal, toAgendaId, ordinal, mover.kind, mover.kind === "agent" ? mover.agent_ref : null, now);
  return { agenda_id: row.agenda_id, ordinal: row.ordinal };
}

/** The open item rows of every agenda. */
export function allOpenItemRows(db: Db): ItemRow[] {
  return db.prepare(`SELECT ${ITEM_COLUMNS} FROM agenda_items WHERE closed_at IS NULL`).all() as ItemRow[];
}

/** The item rows of the agendas, open or closed as asked, newest activity first. */
export function itemRowsOf(db: Db, agendaIds: readonly string[] | null, closed: boolean): ItemRow[] {
  return db.prepare(`SELECT ${ITEM_COLUMNS} FROM agenda_items WHERE (closed_at IS NOT NULL) = ?
    AND (?2 IS NULL OR agenda_id IN (SELECT value FROM json_each(?2))) ORDER BY updated_at DESC, id`)
    .all(closed ? 1 : 0, agendaIds === null ? null : JSON.stringify(agendaIds)) as ItemRow[];
}

/** The open item rows of the agenda, by ordinal. */
export function openItemRows(db: Db, agendaId: string): ItemRow[] {
  return db.prepare(`SELECT ${ITEM_COLUMNS} FROM agenda_items WHERE agenda_id = ? AND closed_at IS NULL ORDER BY ordinal`)
    .all(agendaId) as ItemRow[];
}
