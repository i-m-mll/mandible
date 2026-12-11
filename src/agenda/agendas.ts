import { randomUUID } from "node:crypto";
import { exactAgentRef, type AmbientProviderIdentity } from "../ambient-provider-identity.js";
import { AGENDA_PROVIDERS, type Agenda, type AgendaSession } from "../contracts.js";
import type { Db } from "../db.js";

/** The agenda session an agent writes as: a Claude agent's enclosing session, else the agent's own thread or conversation. */
export function agendaSessionOf(agent: AmbientProviderIdentity): AgendaSession | null {
  const provider = AGENDA_PROVIDERS.find((known) => known === agent.provider);
  if (!provider) return null;
  const id = provider === "claude" ? agent.session_id : agent.agent_id ?? agent.session_id;
  return id ? { provider, provider_session_id: id } : null;
}

/** Whether the agent is a Claude subagent, which writes to its session's agenda but does not answer for it. */
export const isClaudeSubagent = (agent: AmbientProviderIdentity): boolean =>
  agent.provider === "claude" && agent.agent_id !== agent.session_id;

/** The exact ref of a session's main agent, which resolves to the session itself. */
export function agendaSessionRef(session: AgendaSession): string {
  const { provider, provider_session_id: id } = session;
  return exactAgentRef({ provider, agent_id: id, session_id: provider === "codex" ? null : id })!;
}

export const sameSession = (a: AgendaSession | null, b: AgendaSession | null): boolean =>
  a !== null && b !== null && a.provider === b.provider && a.provider_session_id === b.provider_session_id;

/** The agenda the session writes to: the agenda of its latest attachment. */
export function sessionAgendaId(db: Db, session: AgendaSession): string | null {
  const row = db.prepare(`SELECT agenda_id FROM agenda_attachments WHERE provider = ? AND provider_session_id = ?
    ORDER BY seq DESC LIMIT 1`).get(session.provider, session.provider_session_id) as { agenda_id: string } | undefined;
  return row?.agenda_id ?? null;
}

/** The session whose latest attachment names the agenda, the most recent such session first; null when none does. */
export function agendaHolder(db: Db, agendaId: string): AgendaSession | null {
  const row = db.prepare(`SELECT a.provider, a.provider_session_id FROM agenda_attachments a
    WHERE a.agenda_id = ? AND a.seq = (SELECT MAX(b.seq) FROM agenda_attachments b
      WHERE b.provider = a.provider AND b.provider_session_id = a.provider_session_id)
    ORDER BY a.seq DESC LIMIT 1`).get(agendaId) as AgendaSession | undefined;
  return row ?? null;
}

export function agendaView(db: Db, agendaId: string): Agenda {
  const row = db.prepare("SELECT id, name, signed, created_at FROM agendas WHERE id = ?").get(agendaId) as
    (Omit<Agenda, "holder" | "signed"> & { signed: number }) | undefined;
  if (!row) throw new Error(`Agenda ${agendaId} does not exist`);
  return { ...row, signed: row.signed === 1, holder: agendaHolder(db, agendaId) };
}

export function agendaIdByName(db: Db, name: string): string | null {
  return (db.prepare("SELECT id FROM agendas WHERE name = ?").get(name) as { id: string } | undefined)?.id ?? null;
}

/** Whether the agenda accepts only signed submissions. */
export function agendaSigned(db: Db, agendaId: string): boolean {
  return (db.prepare("SELECT signed FROM agendas WHERE id = ?").get(agendaId) as { signed: number } | undefined)?.signed === 1;
}

/** Creates an agenda, numbered from 1; only a named agenda can be signed. */
export function createAgenda(db: Db, name: string | null, now: number, signed = false): string {
  const id = randomUUID();
  db.prepare("INSERT INTO agendas (id, name, last_ordinal, created_at, signed) VALUES (?, ?, 0, ?, ?)").run(id, name, now, signed ? 1 : 0);
  return id;
}

/** Makes the agenda the session's, as its latest attachment. */
export function attachSession(db: Db, session: AgendaSession, agendaId: string, now: number): void {
  db.prepare("INSERT INTO agenda_attachments (provider, provider_session_id, agenda_id, since) VALUES (?, ?, ?, ?)")
    .run(session.provider, session.provider_session_id, agendaId, now);
}

/** The session's agenda, created and attached when it has none. */
export function ensureSessionAgenda(db: Db, session: AgendaSession, now: number): string {
  const existing = sessionAgendaId(db, session);
  if (existing) return existing;
  const id = createAgenda(db, null, now);
  attachSession(db, session, id, now);
  return id;
}

/** The agenda's next item number; numbers are never given twice. */
export function nextOrdinal(db: Db, agendaId: string): number {
  return (db.prepare("UPDATE agendas SET last_ordinal = last_ordinal + 1 WHERE id = ? RETURNING last_ordinal")
    .get(agendaId) as { last_ordinal: number }).last_ordinal;
}
