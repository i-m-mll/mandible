import type { AgendaItemProject, AgendaItemsListing, AgendaListedItem, AgendaSession } from "../contracts.js";
import { createCanonicalProjectResolver, type ConversationSidebarRow } from "../conversations/sidebar-projection.js";
import type { Db } from "../db.js";
import { resolveSessionRef } from "../entity-refs.js";
import { loadSidebarProjects, SIDEBAR_CONVERSATION_FROM } from "../ledger-reads/conversations.js";
import { itemRowsOf, toItems } from "./items.js";
import { agendaFacts } from "./position.js";
import { agendaSessionOfResolution, armedReminders, awaitingApprovals, sessionFamily, type Family } from "./session-overview.js";

export type AgendaListingQuery = { closed: boolean; session: string | null };

export type AgendaListingError = { code: "session_not_found" | "ambiguous_session"; error: string };

/** The project of each session's main conversation, as the conversation sidebar places it. */
function sessionProjects(db: Db, sessions: readonly AgendaSession[]): Map<string, AgendaItemProject | null> {
  const resolve = createCanonicalProjectResolver(loadSidebarProjects(db));
  const conversation = db.prepare(`SELECT c.id, c.source, c.project_path, c.cwd, c.starred, c.started_at, c.block_count,
      s.project_id AS canonical_project_id, CASE WHEN s.id IS NULL THEN 0 ELSE 1 END AS canonical_placement_explicit
    ${SIDEBAR_CONVERSATION_FROM}
    WHERE c.source = ? AND c.session_id = ? AND COALESCE(c.agent_id, c.session_id) = c.session_id
    ORDER BY c.started_at LIMIT 1`);
  return new Map(sessions.map((session) => {
    const row = conversation.get(session.provider === "claude" ? "claude_code" : session.provider, session.provider_session_id) as
      ConversationSidebarRow | undefined;
    const project = row ? resolve(row) : null;
    return [sessionKey(session), project ? { id: project.id, project_key: project.project_key, display_name: project.display_name } : null];
  }));
}

const sessionKey = (session: AgendaSession) => `${session.provider}\0${session.provider_session_id}`;

/** The project of a session's main conversation, as the conversation sidebar places it. */
export function sessionProject(db: Db, session: AgendaSession): AgendaItemProject | null {
  return sessionProjects(db, [session]).get(sessionKey(session)) ?? null;
}

/** The agendas a session has taken at any time. */
function agendasHeldBy(db: Db, session: AgendaSession): string[] {
  return (db.prepare("SELECT DISTINCT agenda_id FROM agenda_attachments WHERE provider = ? AND provider_session_id = ?")
    .all(session.provider, session.provider_session_id) as Array<{ agenda_id: string }>).map((row) => row.agenda_id);
}

/**
 * Items across agendas, each with its agenda, holder, project and position,
 * and the derived rows: everyone's, or with `session` the items of every
 * agenda it held and its family's derived rows.
 */
export function agendaListing(db: Db, query: AgendaListingQuery): { ok: true; value: AgendaItemsListing } | { ok: false; error: AgendaListingError } {
  let agendaIds: string[] | null = null;
  let family: Family | null = null;
  if (query.session !== null) {
    const resolved = resolveSessionRef(db, query.session);
    if (resolved.status === "not_found") return { ok: false, error: { code: "session_not_found", error: "Mandible has not recorded this session yet." } };
    if (resolved.status === "ambiguous") return { ok: false, error: { code: "ambiguous_session", error: `${query.session} names more than one session.` } };
    const session = agendaSessionOfResolution(resolved.resolution);
    agendaIds = session ? agendasHeldBy(db, session) : [];
    family = sessionFamily(db, resolved.resolution);
  }
  const rows = itemRowsOf(db, agendaIds, query.closed);
  const facts = agendaFacts(db, rows.map((row) => row.agenda_id));
  const projects = sessionProjects(db, [...facts.values()].flatMap((agenda) => agenda.latest ? [agenda.latest] : []));
  const items = toItems(db, rows, facts).map((item): AgendaListedItem => {
    const agenda = facts.get(item.agenda_id)!;
    return {
      ...item,
      agenda: { id: item.agenda_id, name: agenda.name, signed: agenda.signed },
      holder: agenda.holder,
      project: agenda.latest ? projects.get(sessionKey(agenda.latest)) ?? null : null,
    };
  });
  return { ok: true, value: { as_of: Date.now(), items, approvals: awaitingApprovals(db, family), reminders: armedReminders(db, family) } };
}
