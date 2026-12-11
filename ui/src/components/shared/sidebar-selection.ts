import { createContext, useContext } from 'react';

/**
 * A sidebar's multi-row selection, by row id. While `ids` is empty the selection is the list's selected row alone;
 * `anchor` is where a range starts, by default that row.
 */
export type SidebarSelection = { ids: readonly string[]; anchor: string | null };

export const NO_SIDEBAR_SELECTION: SidebarSelection = { ids: [], anchor: null };

/** How a click or key changes the selection: `toggle` one row, extend a `range` to it, or start `over` at it. */
export type SidebarSelectionGesture = 'toggle' | 'range' | 'over';

/** The ids from `from` to `to`, inclusive, in `order`; just `to` when `from` is not in it. */
function range(order: readonly string[], from: string, to: string): string[] {
  const start = order.indexOf(from);
  const end = order.indexOf(to);
  if (start < 0 || end < 0) return [to];
  return order.slice(Math.min(start, end), Math.max(start, end) + 1);
}

/**
 * The selection after a gesture on row `id`. `order` is the rows' ids as the list shows them, and `primary` the
 * list's selected row, which a toggle or range starts from when nothing else is selected.
 */
export function selectSidebarRow(
  selection: SidebarSelection,
  gesture: SidebarSelectionGesture,
  id: string,
  order: readonly string[],
  primary: string | null,
): SidebarSelection {
  if (gesture === 'over') return { ids: [], anchor: id };
  if (gesture === 'range') return { ids: range(order, selection.anchor ?? primary ?? id, id), anchor: selection.anchor ?? primary ?? id };
  const base = selection.ids.length > 0 ? selection.ids : primary === null || primary === id ? [] : [primary];
  const ids = base.includes(id) ? base.filter((entry) => entry !== id) : [...base, id];
  return { ids, anchor: id };
}

/** The selected ids still listed, in list order: the selection, or the selected row alone while it is empty. */
export function selectedSidebarIds(selection: SidebarSelection, order: readonly string[], primary: string | null): string[] {
  const chosen = new Set(selection.ids.length > 0 ? selection.ids : primary === null ? [] : [primary]);
  return order.filter((id) => chosen.has(id));
}

/** How a pointer or key event's modifiers select: Shift extends a range, Command or Control toggles. */
export function sidebarSelectionGesture(event: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }): SidebarSelectionGesture {
  return event.shiftKey ? 'range' : event.metaKey || event.ctrlKey ? 'toggle' : 'over';
}

/**
 * A row's place in its list's selection: whether it is selected while several rows can be, null while the selection
 * is the list's selected row alone; and how a gesture on it selects.
 */
export type SidebarRowSelection = { selected: boolean | null; select(gesture: SidebarSelectionGesture): void };

export const SidebarRowSelectionContext = createContext<SidebarRowSelection | null>(null);

/** The selection of the row being rendered, in a list whose rows can be selected together. */
export function useSidebarRowSelection(): SidebarRowSelection | null {
  return useContext(SidebarRowSelectionContext);
}
