import {
  AGENDA_ATTENTION_POSITIONS, AGENDA_POSITIONS, type AgendaItemsListing, type AgendaListedItem, type AgendaPosition,
  type ManagedReminder, type SessionOverviewApproval,
} from '../../../src/contracts';

/** A row of an agenda: an item, or a derived row, a request awaiting the user's approval or an armed reminder. */
export type AgendaRow =
  | { kind: 'item'; id: string; item: AgendaListedItem }
  | { kind: 'approval'; id: string; approval: SessionOverviewApproval }
  | { kind: 'reminder'; id: string; reminder: ManagedReminder };

/** Where a row stands: an item's position; a request awaiting approval is the user's move, an armed reminder waits. */
export function rowPosition(row: AgendaRow): AgendaPosition {
  switch (row.kind) {
    case 'item': return row.item.position;
    case 'approval': return 'your_move';
    case 'reminder': return 'waiting';
  }
}

export const POSITION_TITLES: Readonly<Record<AgendaPosition, string>> = {
  rules: 'Rules', orphaned: 'Orphaned', not_received: 'Not received', your_move: 'Your move', waiting: 'Waiting', notes: 'Notes', closed: 'Closed',
};

const RANK = new Map(AGENDA_POSITIONS.map((position, index) => [position, index]));

export function rowCreatedAt(row: AgendaRow): number {
  switch (row.kind) {
    case 'item': return row.item.created_at;
    case 'approval': return row.approval.created_at;
    case 'reminder': return row.reminder.created_at;
  }
}

const pinnedAt = (row: AgendaRow) => (row.kind === 'item' ? row.item.pinned_at : null);

/**
 * The one order of an agenda's rows, which its sidebar, its item sequence and the Chat tab share: by position group,
 * then pinned rows first in the order they were pinned, then oldest first.
 */
export function compareAgendaRows(left: AgendaRow, right: AgendaRow): number {
  const rank = RANK.get(rowPosition(left))! - RANK.get(rowPosition(right))!;
  if (rank !== 0) return rank;
  const [leftPin, rightPin] = [pinnedAt(left), pinnedAt(right)];
  if ((leftPin === null) !== (rightPin === null)) return leftPin === null ? 1 : -1;
  if (leftPin !== null && rightPin !== null && leftPin !== rightPin) return leftPin - rightPin;
  return rowCreatedAt(left) - rowCreatedAt(right) || left.id.localeCompare(right.id);
}

/** The rows of the open listing and, once loaded, the closed one, in the agenda's order. */
export function agendaRows(open: AgendaItemsListing | null, closed: AgendaItemsListing | null): AgendaRow[] {
  const rows: AgendaRow[] = [
    ...[...(open?.items ?? []), ...(closed?.items ?? [])].map((item): AgendaRow => ({ kind: 'item', id: item.id, item })),
    ...(open?.approvals ?? []).map((approval): AgendaRow => ({ kind: 'approval', id: `request:${approval.request_id}`, approval })),
    ...(open?.reminders ?? []).map((reminder): AgendaRow => ({ kind: 'reminder', id: `reminder:${reminder.id}`, reminder })),
  ];
  return rows.sort(compareAgendaRows);
}

const ATTENTION = new Set<AgendaPosition>(AGENDA_ATTENTION_POSITIONS);

/** The rows that wait on the user: open items in an attention position, and requests awaiting approval. */
export function attentionCount(rows: readonly AgendaRow[]): number {
  return rows.filter((row) => ATTENTION.has(rowPosition(row))).length;
}

/** The session holding an item's agenda, by the short form of its provider session id. */
export function holderRef(item: AgendaListedItem): string | null {
  return item.holder ? item.holder.session.provider_session_id.slice(0, 8) : null;
}
