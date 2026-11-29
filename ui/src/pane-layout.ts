/** The most panes a right area stacks. */
export const MAX_PANES = 2;

export type StoredPane = { tabs: readonly string[]; active: string | null };

/** A view's arrangement of its tabs into vertically stacked panes, as stored. */
export type PaneLayout = {
  /** Upper pane first. One to `MAX_PANES` entries. */
  panes: readonly StoredPane[];
  /** The upper pane's share of the height, 0 to 1. Used only with two panes. */
  split: number;
};

export const SINGLE_PANE: PaneLayout = { panes: [{ tabs: [], active: null }], split: 0.5 };

/** A pane as shown: its registered tabs in order, and the one whose content is shown, or null when all are empty. */
export type ResolvedPane = { index: number; tabs: readonly string[]; shown: string | null };

export type ResolvedPaneLayout = {
  /** Only panes holding a registered tab. */
  panes: readonly ResolvedPane[];
  split: number;
  /** The stored layout with every registered tab placed; intent is applied to this, never to `stored`. */
  placed: PaneLayout;
};

/** Fits a stored layout to the tabs that exist now. */
export function resolvePaneLayout(stored: PaneLayout, tabs: readonly { id: string; empty?: boolean }[]): ResolvedPaneLayout {
  const registered = new Map(tabs.map(tab => [tab.id, tab]));
  const storedIds = new Set(stored.panes.flatMap(pane => pane.tabs));
  const unplaced = tabs.filter(tab => !storedIds.has(tab.id)).map(tab => tab.id);
  const placed: PaneLayout = unplaced.length === 0 ? stored : {
    ...stored,
    panes: stored.panes.map((pane, index) => index === 0 ? { ...pane, tabs: [...pane.tabs, ...unplaced] } : pane),
  };
  const choosable = (id: string) => !registered.get(id)!.empty;
  const panes = placed.panes.flatMap((pane, index): ResolvedPane[] => {
    const ids = pane.tabs.filter(id => registered.has(id));
    if (ids.length === 0) return [];
    const shown = pane.active !== null && ids.includes(pane.active) && choosable(pane.active)
      ? pane.active
      : ids.find(choosable) ?? null;
    return [{ index, tabs: ids, shown }];
  });
  return { panes, split: stored.split, placed };
}

/** Makes `tabId` its pane's active tab. A tab not yet placed joins the upper pane. */
export function activateTab(layout: PaneLayout, tabId: string): PaneLayout {
  const at = layout.panes.findIndex(pane => pane.tabs.includes(tabId));
  if (at >= 0 && layout.panes[at]!.active === tabId) return layout;
  const target = at >= 0 ? at : 0;
  return {
    ...layout,
    panes: layout.panes.map((pane, index) => index !== target ? pane : {
      tabs: at >= 0 ? pane.tabs : [...pane.tabs, tabId],
      active: tabId,
    }),
  };
}

/** Moves `tabId` to the end of pane `toPane`, where it becomes active. A pane left holding no tab is removed. */
export function moveTab(layout: PaneLayout, tabId: string, toPane: 0 | 1): PaneLayout {
  const from = layout.panes.findIndex(pane => pane.tabs.includes(tabId));
  if (from === toPane) return layout;
  const panes = layout.panes.map(pane => ({
    tabs: pane.tabs.filter(id => id !== tabId),
    active: pane.active === tabId ? null : pane.active,
  }));
  while (panes.length <= toPane) panes.push({ tabs: [], active: null });
  panes[toPane] = { tabs: [...panes[toPane]!.tabs, tabId], active: tabId };
  return { ...layout, panes: panes.filter(pane => pane.tabs.length > 0) };
}

/** Reads a stored layout; anything that is not one gives `SINGLE_PANE`. A tab id stored twice keeps its first place. */
export function normalizePaneLayout(value: unknown): PaneLayout {
  if (!value || typeof value !== 'object') return SINGLE_PANE;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.panes) || record.panes.length === 0 || record.panes.length > MAX_PANES) return SINGLE_PANE;
  const seen = new Set<string>();
  const panes: StoredPane[] = [];
  for (const pane of record.panes as unknown[]) {
    if (!pane || typeof pane !== 'object') return SINGLE_PANE;
    const { tabs, active } = pane as Record<string, unknown>;
    if (!Array.isArray(tabs) || !(active === null || typeof active === 'string')) return SINGLE_PANE;
    const ids = tabs.filter((id): id is string => typeof id === 'string' && !seen.has(id));
    ids.forEach(id => seen.add(id));
    panes.push({ tabs: ids, active: active !== null && ids.includes(active) ? active : null });
  }
  const split = typeof record.split === 'number' && record.split >= 0 && record.split <= 1 ? record.split : SINGLE_PANE.split;
  return { panes, split };
}

/** The smallest height of a pane while two are shown. */
export const MIN_PANE_HEIGHT = 160;

export type KeyedPane = { key: number; tabs: readonly string[] };

/**
 * Gives each shown pane the key of the pane it continues, so a pane whose tabs stay put is not remounted when the other
 * pane appears or collapses. A pane continues the earlier pane that held its first tab, since a moved tab joins the end
 * of its new pane; a pane that continues none, or whose predecessor an earlier pane already took, gets a fresh key.
 */
export function continuePaneKeys(previous: readonly KeyedPane[], panes: readonly { tabs: readonly string[] }[]): KeyedPane[] {
  let next = previous.reduce((max, pane) => Math.max(max, pane.key + 1), 0);
  const taken = new Set<number>();
  return panes.map(({ tabs }) => {
    const first = tabs[0];
    const from = previous.find(pane => first !== undefined && pane.tabs.includes(first) && !taken.has(pane.key));
    const key = from ? from.key : next++;
    taken.add(key);
    return { key, tabs };
  });
}
