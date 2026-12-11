import { parseExactAgentRef } from "../ambient-provider-identity.js";
import {
  AGENDA_NAME, AGENDA_PROVIDERS, type AgendaActor, type AgendaItemError, type AgendaMovedItem, type AgendaSession, type AgendaTransferResponse,
} from "../contracts.js";
import type { Db } from "../db.js";
import { resolveSessionRef } from "../entity-refs.js";
import type { Result } from "../tags/tag.js";
import {
  agendaHolder, agendaIdByName, agendaSessionOf, agendaSigned, agendaSessionRef, agendaView, attachSession, createAgenda, ensureSessionAgenda,
  sameSession, sessionAgendaId,
} from "./agendas.js";
import { raiseHandNotice, raiseUnreceived } from "./delivery.js";
import { itemRowById, moveAgendaItem, openItemRows, openRules, readableItem, toItem, writableItem, type ItemRow } from "./items.js";

const failure = (code: AgendaItemError["code"], error: string): { ok: false; error: AgendaItemError } => ({ ok: false, error: { code, error } });

/**
 * What a transfer did beyond its response: the agendas it changed, for change
 * events (each moved item in both its agendas, and each agenda taken), and the
 * holders it raised unreceived submissions to, to be woken.
 */
export type AgendaTransfer = AgendaTransferResponse & {
  changed: Array<{ agenda_id: string; item_id: string | null }>;
  notified: AgendaSession[];
};

/** A session named by an exact agent ref, or by any session ref Mandible has recorded. */
export function resolveAgendaSession(db: Db, ref: string): AgendaSession | null {
  const agent = parseExactAgentRef(ref);
  if (agent) return agendaSessionOf(agent);
  const resolved = resolveSessionRef(db, ref);
  if (resolved.status !== "resolved") return null;
  const provider = AGENDA_PROVIDERS.find((known) => known === resolved.resolution.provider);
  const id = resolved.resolution.provider_session_id;
  return provider && id ? { provider, provider_session_id: id } : null;
}

type Moves = { moved: AgendaMovedItem[]; changed: AgendaTransfer["changed"]; destinations: Set<string> };

const noMoves = (): Moves => ({ moved: [], changed: [], destinations: new Set() });

function move(db: Db, moves: Moves, row: ItemRow, toAgendaId: string, mover: AgendaActor, now: number): void {
  if (row.agenda_id === toAgendaId) return;
  moves.destinations.add(toAgendaId);
  const from = moveAgendaItem(db, row, toAgendaId, mover, now);
  moves.moved.push({ from, item: toItem(db, itemRowById(db, row.id)!) });
  moves.changed.push({ agenda_id: from.agenda_id, item_id: row.id }, { agenda_id: toAgendaId, item_id: row.id });
}

const isNamed = (db: Db, agendaId: string) => agendaView(db, agendaId).name !== null;

/**
 * Makes `session` the holder of the agenda. Nothing on the agenda is copied or
 * renumbered. When the session held another agenda without a name, that
 * agenda's open items move into this one; an agenda the session has since
 * handed on keeps its items, and so does a named agenda, whose items belong to the name.
 */
function take(db: Db, moves: Moves, session: AgendaSession, agendaId: string, mover: AgendaActor, now: number): void {
  const previous = sessionAgendaId(db, session);
  if (previous === agendaId && sameSession(agendaHolder(db, agendaId), session)) return;
  if (previous !== null && previous !== agendaId && sameSession(agendaHolder(db, previous), session) && !isNamed(db, previous)) {
    for (const row of openItemRows(db, previous)) move(db, moves, row, agendaId, mover, now);
  }
  attachSession(db, session, agendaId, now);
  moves.destinations.add(agendaId);
  moves.changed.push({ agenda_id: agendaId, item_id: null });
}

/**
 * Ends a transfer: each agenda that gained a holder or items raises its
 * unreceived submissions to its holder, so an answer follows its item.
 */
function done(db: Db, session: AgendaSession, agendaId: string, moves: Moves, now: number): Result<AgendaTransfer, AgendaItemError> {
  const notified = [...moves.destinations].flatMap((destination) => {
    const holder = raiseUnreceived(db, destination, openItemRows(db, destination), now);
    return holder ? [holder] : [];
  });
  return { ok: true, value: { session, agenda: agendaView(db, agendaId), moved: moves.moved, rules: openRules(db, agendaId),
    changed: moves.changed, notified } };
}

/** What a take target names: an item, by `agenda-item:` ref; an agenda, by its name; or a session, whose agenda it is. */
type TakeTarget = { kind: "item"; row: ItemRow } | { kind: "agenda"; agenda_id: string };

function takeTarget(db: Db, target: string): Result<TakeTarget, AgendaItemError> {
  if (target.trim().toLowerCase().startsWith("agenda-item:")) {
    const row = readableItem(db, { kind: "user" }, target);
    return row.ok ? { ok: true, value: { kind: "item", row: row.value } } : row;
  }
  const named = AGENDA_NAME.safeParse(target).success ? agendaIdByName(db, target) : null;
  if (named) return { ok: true, value: { kind: "agenda", agenda_id: named } };
  const session = resolveAgendaSession(db, target);
  if (!session) return failure("invalid_target", `No agenda name, item ref or session matches ${target}.`);
  const agendaId = sessionAgendaId(db, session);
  return agendaId ? { ok: true, value: { kind: "agenda", agenda_id: agendaId } }
    : failure("agenda_not_found", `${agendaSessionRef(session)} has no agenda.`);
}

/**
 * `take <target>...`: in order, takes each agenda named, or moves each item
 * named into the caller's agenda. `named` takes the agenda of that name,
 * creating it on first use, signed when `signed` is set.
 */
export function takeAgenda(db: Db, session: AgendaSession, mover: AgendaActor,
  request: { targets: string[] } | { named: string; signed?: boolean }, now: number): Result<AgendaTransfer, AgendaItemError> {
  return db.transaction((): Result<AgendaTransfer, AgendaItemError> => {
    const moves = noMoves();
    if ("named" in request) {
      const existing = agendaIdByName(db, request.named);
      if (existing && request.signed && !agendaSigned(db, existing)) {
        return failure("invalid_target", `Agenda ${request.named} exists and is not signed; an agenda is signed from its creation.`);
      }
      const agendaId = existing ?? createAgenda(db, request.named, now, request.signed ?? false);
      take(db, moves, session, agendaId, mover, now);
      return done(db, session, agendaId, moves, now);
    }
    const targets: TakeTarget[] = [];
    for (const raw of request.targets) {
      const target = takeTarget(db, raw);
      if (!target.ok) return target;
      targets.push(target.value);
    }
    for (const target of targets) {
      if (target.kind === "agenda") take(db, moves, session, target.agenda_id, mover, now);
      else move(db, moves, itemRowById(db, target.row.id)!, ensureSessionAgenda(db, session, now), mover, now);
    }
    return done(db, session, sessionAgendaId(db, session)!, moves, now);
  }).immediate();
}

/** Who hands: an agent, from its session, which hands its agenda or items of it; or the user, who hands items of any agenda. */
export type Hander = { kind: "agent"; session: AgendaSession; agent_ref: string } | { kind: "user" };

/**
 * `hand --to <session> [<item>...]`: with items, moves them to the agenda of
 * `to`, created when it has none, and raises its holder one waking notice per
 * item; an agent hands items of its own agenda, the user any item by ref.
 * Without items, an agent makes `to` the holder of its agenda, as if it had taken it.
 */
export function handAgenda(db: Db, hander: Hander, request: { to: string; items: string[] },
  now: number): Result<AgendaTransfer, AgendaItemError> {
  const target = resolveAgendaSession(db, request.to);
  if (!target) return failure("invalid_target", `${request.to} names no session of ${AGENDA_PROVIDERS.join(", ")}.`);
  if (hander.kind === "agent" && sameSession(target, hander.session)) return failure("invalid_target", `${request.to} is this session.`);
  if (hander.kind === "user" && request.items.length === 0) return failure("invalid_target", "The user hands items, at least one.");
  const mover: AgendaActor = hander.kind === "agent" ? { kind: "agent", agent_ref: hander.agent_ref } : { kind: "user" };
  return db.transaction((): Result<AgendaTransfer, AgendaItemError> => {
    const moves = noMoves();
    const own = hander.kind === "agent" ? sessionAgendaId(db, hander.session) : null;
    if (request.items.length === 0) {
      if (!own) return failure("agenda_not_found", "This session has no agenda to hand on.");
      take(db, moves, target, own, mover, now);
      return done(db, target, own, moves, now);
    }
    const scope = hander.kind === "agent" ? { kind: "agent" as const, agenda_id: own } : { kind: "user" as const };
    const rows: ItemRow[] = [];
    for (const ref of request.items) {
      const row = writableItem(db, scope, ref);
      if (!row.ok) return row;
      rows.push(row.value);
    }
    const destination = ensureSessionAgenda(db, target, now);
    for (const row of rows) move(db, moves, itemRowById(db, row.id)!, destination, mover, now);
    const handed = rows.flatMap((row) => raiseHandNotice(db, itemRowById(db, row.id)!, mover, now) ?? []);
    const result = done(db, target, destination, moves, now);
    if (result.ok) for (const holder of handed) if (!result.value.notified.some((known) => sameSession(known, holder))) result.value.notified.push(holder);
    return result;
  }).immediate();
}
