import type { AmbientProviderIdentity } from "../ambient-provider-identity.js";
import type { AgendaItemKind, AgendaSession } from "../contracts.js";
import type { Db } from "../db.js";
import type { NoticeCaller } from "../notices/contract.js";
import type { HookEventClass } from "../parsers/hook-adapters.js";
import { agendaHolder, agendaSessionOf, isClaudeSubagent, sameSession, sessionAgendaId } from "./agendas.js";
import { openRules } from "./items.js";
import { agendaNeedsShowing, type AgendaPresence } from "./presence.js";
import { ruleText } from "./rules.js";

const key = (session: AgendaSession) => `${session.provider}\u0000${session.provider_session_id}`;

/**
 * For each session's main agent, the order of its current turn's start and of
 * its last run of `mandible agenda`. Held in memory: after a daemon restart a
 * turn whose start was not seen is never refused.
 */
export class AgendaTurns {
  private readonly turns = new Map<string, { started: number | null; reviewed: number | null }>();
  private sequence = 0;

  turnStarted(session: AgendaSession): void {
    this.turns.set(key(session), { started: ++this.sequence, reviewed: this.turns.get(key(session))?.reviewed ?? null });
  }

  /** Records a review by `agent`; only the main agent's own review counts for its turn. */
  reviewed(agent: AmbientProviderIdentity): void {
    const session = agendaSessionOf(agent);
    if (!session || isClaudeSubagent(agent)) return;
    this.turns.set(key(session), { started: this.turns.get(key(session))?.started ?? null, reviewed: ++this.sequence });
  }

  /** Whether the session's current turn is known to have started after its last review. */
  unreviewedThisTurn(session: AgendaSession): boolean {
    const turn = this.turns.get(key(session));
    if (!turn || turn.started === null) return false;
    return turn.reviewed === null || turn.reviewed < turn.started;
  }
}

type OpenItem = { ordinal: number; kind: AgendaItemKind; title: string; updated_at: number };

function openItems(db: Db, agendaId: string): OpenItem[] {
  return db.prepare(`SELECT ordinal, kind, title, updated_at FROM agenda_items
    WHERE agenda_id = ? AND closed_at IS NULL AND kind != 'rule' ORDER BY ordinal`).all(agendaId) as OpenItem[];
}

function age(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

const itemLines = (items: readonly OpenItem[], now: number) =>
  items.map((item) => `  ${item.ordinal}\t${item.kind}\t${item.title}\t${age(now - item.updated_at)}`).join("\n");

const plural = (n: number) => n === 1 ? "1 open item" : `${n} open items`;

/** The review the main agent owes when it holds its agenda, the agenda has open items, and it has not run `mandible agenda` this turn. */
function reviewNotice(db: Db, turns: AgendaTurns, session: AgendaSession, now: number): string | null {
  if (!turns.unreviewedThisTurn(session)) return null;
  const agendaId = sessionAgendaId(db, session);
  if (!agendaId || !sameSession(agendaHolder(db, agendaId), session)) return null;
  const items = openItems(db, agendaId);
  if (items.length === 0) return null;
  return `Mandible: this session's agenda has ${plural(items.length)}, and you have not run \`mandible agenda\` this turn:
${itemLines(items, now)}
Close each item that is settled (\`mandible agenda close <n> --outcome <text>\`), update each that changed (\`mandible agenda edit <n>\`), and verify any claim in them about another agent or run that you have not checked this turn.`;
}

/** The daemon's agenda state in memory: each session's turns, where agendas stand on screen, and the origin of agenda pages. */
export type AgendaState = { turns: AgendaTurns; presence: AgendaPresence; publicOrigin: string };

/**
 * What the session's agenda adds to the notices hook at `event`. A turn start
 * records the turn. At the main agent's turn end, when the session holds its
 * agenda: if it has open items and the agent has not run `mandible agenda`
 * this turn, the agent is told to review them, rules never counted; and if the
 * agenda needs showing, the agent is told so, which presents those items, so
 * one item text is asked for at most once. After a compaction each rule of the
 * session's agenda is printed in full, then one line per other open item,
 * whether or not it still holds it. Subagents and mid-turn steps get nothing.
 * The notice is computed, never stored, so the hook's once-per-turn guard is
 * the only thing that keeps it from repeating.
 */
export function agendaHookNotice(db: Db, { turns, presence, publicOrigin }: AgendaState, caller: NoticeCaller,
  event: HookEventClass, now: number): { id: string; text: string } | null {
  if (caller.agent_id !== undefined && caller.agent_id !== caller.session_id) return null;
  const session: AgendaSession = { provider: caller.provider, provider_session_id: caller.session_id };
  const id = `agenda:${caller.provider}:${caller.session_id}:${event}`;
  switch (event) {
    case "turn_start":
      turns.turnStarted(session);
      return null;
    case "step":
      return null;
    case "turn_end": {
      const showing = agendaNeedsShowing(db, session, presence.view(session), publicOrigin);
      if (showing) presence.present(session, showing.rounds);
      const texts = [reviewNotice(db, turns, session, now), showing?.showing.line ?? null].filter((text): text is string => text !== null);
      return texts.length === 0 ? null : { id, text: texts.join("\n\n") };
    }
    case "compacted": {
      const agendaId = sessionAgendaId(db, session);
      const rules = agendaId ? openRules(db, agendaId) : [];
      const items = agendaId ? openItems(db, agendaId) : [];
      const sections = [
        ...(rules.length === 0 ? [] : [`Mandible: the rules of this session's agenda, in force until the user withdraws them:
${rules.map(ruleText).join("\n")}`]),
        ...(items.length === 0 ? [] : [`Mandible: this session's agenda has ${plural(items.length)}:
${itemLines(items, now)}
\`mandible agenda show <n>\` prints one in full.`]),
      ];
      return sections.length === 0 ? null : { id, text: sections.join("\n\n") };
    }
  }
}
