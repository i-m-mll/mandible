import type { AmbientProviderIdentity } from "../ambient-provider-identity.js";
import type { OverviewItemKind } from "../contracts.js";
import type { Db } from "../db.js";
import type { NoticeCaller } from "../notices/contract.js";
import type { HookEventClass } from "../parsers/hook-adapters.js";
import { overviewSessionOf, type OverviewSession } from "./items.js";

const key = (session: OverviewSession) => `${session.provider}\u0000${session.provider_session_id}`;

/**
 * For each session's main agent, the order of its current turn's start and of
 * its last run of `mandible overview`. Held in memory: after a daemon restart a
 * turn whose start was not seen is never refused.
 */
export class OverviewTurns {
  private readonly turns = new Map<string, { started: number | null; reviewed: number | null }>();
  private sequence = 0;

  turnStarted(session: OverviewSession): void {
    this.turns.set(key(session), { started: ++this.sequence, reviewed: this.turns.get(key(session))?.reviewed ?? null });
  }

  /** Records a review by `agent`; only the main agent's own review counts for its turn. */
  reviewed(agent: AmbientProviderIdentity): void {
    const session = overviewSessionOf(agent);
    if (!session || (agent.provider === "claude" && agent.agent_id !== agent.session_id)) return;
    this.turns.set(key(session), { started: this.turns.get(key(session))?.started ?? null, reviewed: ++this.sequence });
  }

  /** Whether the session's current turn is known to have started after its last review. */
  unreviewedThisTurn(session: OverviewSession): boolean {
    const turn = this.turns.get(key(session));
    if (!turn || turn.started === null) return false;
    return turn.reviewed === null || turn.reviewed < turn.started;
  }
}

type OpenItem = { ordinal: number; kind: OverviewItemKind; title: string; updated_at: number };

function openItems(db: Db, session: OverviewSession): OpenItem[] {
  return db.prepare(`SELECT ordinal, kind, title, updated_at FROM session_overview_items
    WHERE provider = ? AND provider_session_id = ? AND closed_at IS NULL ORDER BY ordinal`)
    .all(session.provider, session.provider_session_id) as OpenItem[];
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

const plural = (n: number) => n === 1 ? "1 open overview item" : `${n} open overview items`;

/**
 * What the session's overview adds to the notices hook at `event`. A turn
 * start records the turn. At the main agent's turn end, a session with open
 * items whose agent has not run `mandible overview` this turn is told to
 * review them; after a compaction the open items are printed. Subagents and
 * mid-turn steps get nothing. The notice is computed, never stored, so the
 * hook's once-per-turn guard is the only thing that keeps it from repeating.
 */
export function overviewHookNotice(db: Db, turns: OverviewTurns, caller: NoticeCaller, event: HookEventClass,
  now: number): { id: string; text: string } | null {
  if (caller.agent_id !== undefined && caller.agent_id !== caller.session_id) return null;
  const session: OverviewSession = { provider: caller.provider, provider_session_id: caller.session_id };
  const id = `overview:${caller.provider}:${caller.session_id}:${event}`;
  switch (event) {
    case "turn_start":
      turns.turnStarted(session);
      return null;
    case "step":
      return null;
    case "turn_end": {
      if (!turns.unreviewedThisTurn(session)) return null;
      const items = openItems(db, session);
      if (items.length === 0) return null;
      return { id, text: `Mandible: this session has ${plural(items.length)}, and you have not run \`mandible overview\` this turn:
${itemLines(items, now)}
Close each item that is settled (\`mandible overview close <n> --outcome <text>\`), update each that changed (\`mandible overview edit <n>\`), and verify any claim in them about another agent or run that you have not checked this turn.` };
    }
    case "compacted": {
      const items = openItems(db, session);
      if (items.length === 0) return null;
      return { id, text: `Mandible: this session has ${plural(items.length)}:
${itemLines(items, now)}
\`mandible overview show <n>\` prints one in full.` };
    }
  }
}
