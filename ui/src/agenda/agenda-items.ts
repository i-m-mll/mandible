import {
  AGENDA_ATTENTION_POSITIONS, AGENDA_POSITIONS, type AgendaItemsListing, type AgendaListedItem, type AgendaPosition,
} from '../../../src/contracts';

export const POSITION_TITLES: Readonly<Record<AgendaPosition, string>> = {
  rules: 'Rules', orphaned: 'Orphaned', not_received: 'Not received', your_move: 'Your move', waiting: 'Waiting', notes: 'Notes', closed: 'Closed',
};

const RANK = new Map(AGENDA_POSITIONS.map((position, index) => [position, index]));

/**
 * The one order of agenda items, which the sidebar, the item sequence and the Chat tab share: by position group, then
 * pinned items first in the order they were pinned, then oldest first.
 */
export function compareAgendaItems(left: AgendaListedItem, right: AgendaListedItem): number {
  const rank = RANK.get(left.position)! - RANK.get(right.position)!;
  if (rank !== 0) return rank;
  const [leftPin, rightPin] = [left.pinned_at, right.pinned_at];
  if ((leftPin === null) !== (rightPin === null)) return leftPin === null ? 1 : -1;
  if (leftPin !== null && rightPin !== null && leftPin !== rightPin) return leftPin - rightPin;
  return left.created_at - right.created_at || left.id.localeCompare(right.id);
}

/** The items of the open listing and, once loaded, the closed one, in the agenda's order. */
export function agendaItems(open: AgendaItemsListing | null, closed: AgendaItemsListing | null): AgendaListedItem[] {
  return [...(open?.items ?? []), ...(closed?.items ?? [])].sort(compareAgendaItems);
}

const ATTENTION = new Set<AgendaPosition>(AGENDA_ATTENTION_POSITIONS);

/** The items that wait on the user: open items that are orphaned, not received or the user's move. */
export function attentionCount(items: readonly AgendaListedItem[]): number {
  return items.filter((item) => ATTENTION.has(item.position)).length;
}

/** The session holding an item's agenda, by the short form of its provider session id. */
export function holderRef(item: AgendaListedItem): string | null {
  return item.holder ? item.holder.session.provider_session_id.slice(0, 8) : null;
}
