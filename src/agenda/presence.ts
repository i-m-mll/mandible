import type { AgendaNeedsShowing, AgendaScreen, AgendaSession } from "../contracts.js";
import type { Db } from "../db.js";
import { agendaHolder, sameSession, sessionAgendaId } from "./agendas.js";
import { openItemRows } from "./items.js";
import { itemPositions } from "./position.js";
import { agendaItemReviewRound } from "./review.js";
import { sessionAgendaUrl } from "./session-overview.js";

const key = (session: AgendaSession) => `${session.provider}\0${session.provider_session_id}`;

/** A user's-move item of a session's agenda, with the review round of its current text. */
export type YourMoveItem = { ordinal: number; round: string };

/** Where the session's agenda stands on screen, and the item texts it has presented. */
export type AgendaPresenceView = { screen: AgendaScreen; presented: readonly string[] };

/**
 * The user's-move items of the agenda the session holds, by ordinal; none when it
 * holds no agenda. Rules are never the user's move.
 */
export function yourMoveItems(db: Db, session: AgendaSession): YourMoveItem[] {
  const agendaId = sessionAgendaId(db, session);
  if (!agendaId || !sameSession(agendaHolder(db, agendaId), session)) return [];
  const rows = openItemRows(db, agendaId);
  const positions = itemPositions(db, rows);
  return rows.filter((row) => positions.get(row.id) === "your_move")
    .map((row) => ({ ordinal: row.ordinal, round: agendaItemReviewRound(row).id }));
}

/**
 * The pages connected to the daemon and what each reports, and the item texts
 * each session's agenda has presented. Held in memory: a page's report goes
 * with its connection, and after a restart an item may be asked for once more.
 * It is display state and authorises nothing.
 */
export class AgendaPresence {
  private readonly pages = new Map<object, { sessions: readonly AgendaSession[]; visible: boolean }>();
  private readonly presented = new Map<string, Set<string>>();

  /** `yourMove` reads a session's user's-move items, which a visible page presents. */
  constructor(private readonly yourMove: (session: AgendaSession) => readonly YourMoveItem[]) {}

  /** Records what `page` shows; a visible page presents its sessions' current user's-move items. */
  report(page: object, sessions: readonly AgendaSession[], visible: boolean): void {
    this.pages.set(page, { sessions, visible });
    if (visible) for (const session of sessions) this.presentCurrent(session);
  }

  closed(page: object): void {
    this.pages.delete(page);
  }

  /** After an agenda changed: every agenda on screen presents its current user's-move items. */
  agendaChanged(): void {
    const shown = new Map<string, AgendaSession>();
    for (const page of this.pages.values()) if (page.visible) for (const session of page.sessions) shown.set(key(session), session);
    for (const session of shown.values()) this.presentCurrent(session);
  }

  screen(session: AgendaSession): AgendaScreen {
    let open = false;
    for (const page of this.pages.values()) {
      if (!page.sessions.some((shown) => sameSession(shown, session))) continue;
      if (page.visible) return "on_screen";
      open = true;
    }
    return open ? "hidden" : "absent";
  }

  /** Marks these item texts of the session's agenda presented. */
  present(session: AgendaSession, rounds: Iterable<string>): void {
    const marks = this.presented.get(key(session)) ?? new Set<string>();
    for (const round of rounds) marks.add(round);
    this.presented.set(key(session), marks);
  }

  view(session: AgendaSession): AgendaPresenceView {
    return { screen: this.screen(session), presented: [...this.presented.get(key(session)) ?? []] };
  }

  private presentCurrent(session: AgendaSession): void {
    this.present(session, this.yourMove(session).map((item) => item.round));
  }
}

function showingLine(items: readonly number[], screen: AgendaNeedsShowing["screen"], url: string): string {
  const which = items.length === 1 ? `item ${items[0]} is` : `items ${items.join(", ")} are`;
  const where = screen === "hidden" ? "a page has it open but hidden" : "no page has it open";
  return `Mandible: this session's agenda is not on screen (${where}); ${which} the user's move. Show ${url}`;
}

/**
 * Whether the session's agenda needs showing: it holds user's-move items whose
 * current text it has not presented, and no visible page shows it. With the
 * line, the rounds of those items, which issuing the line presents.
 */
export function agendaNeedsShowing(db: Db, session: AgendaSession, view: AgendaPresenceView, publicOrigin: string):
  { showing: AgendaNeedsShowing; rounds: string[] } | null {
  if (view.screen === "on_screen") return null;
  const presented = new Set(view.presented);
  const items = yourMoveItems(db, session).filter((item) => !presented.has(item.round));
  if (items.length === 0) return null;
  const ordinals = items.map((item) => item.ordinal);
  const url = sessionAgendaUrl(db, publicOrigin, session);
  return {
    showing: { items: ordinals, url, screen: view.screen, line: showingLine(ordinals, view.screen, url) },
    rounds: items.map((item) => item.round),
  };
}
