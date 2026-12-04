import { useCallback, useEffect, useMemo, useState } from 'react';

/** The fold state a user set on a view's sidebar nodes: node key to expanded. Nodes without an entry use their default. */
export type SidebarFoldState = Readonly<Record<string, boolean>>;

export type SidebarFold = {
  expanded(node: string, byDefault?: boolean): boolean;
  toggle(node: string, byDefault?: boolean): void;
  /** Expand `node` if it is folded. */
  reveal(node: string, byDefault?: boolean): void;
  /** Give `into` the fold state stored for `from`, unless `into` has its own: a renamed or merged node stays as it was. */
  carry(from: string, into: string): void;
};

const storageKey = (view: string) => `mandible.sidebar.fold:v1:${view}`;

function normalize(value: unknown): SidebarFoldState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'));
}

function write(view: string, state: SidebarFoldState): void {
  try {
    window.localStorage.setItem(storageKey(view), JSON.stringify(state));
  } catch {
    // The in-memory fold state stays usable when browser storage is unavailable.
  }
}

/** The stored fold state of `view`; without one, `migrate`'s result is stored and returned. */
export function readSidebarFold(view: string, migrate?: () => SidebarFoldState): SidebarFoldState {
  try {
    const stored = window.localStorage.getItem(storageKey(view));
    if (stored !== null) return normalize(JSON.parse(stored));
  } catch {
    return {};
  }
  const migrated = migrate ? normalize(migrate()) : {};
  if (Object.keys(migrated).length > 0) write(view, migrated);
  return migrated;
}

/**
 * The fold state of one view's sidebar, kept in the browser per view and node. While `searching`, every node starts
 * expanded and folding applies only until the search ends, leaving the stored state as it was.
 */
export function useSidebarFold(view: string, searching = false, migrate?: () => SidebarFoldState): SidebarFold {
  const [stored, setStored] = useState(() => readSidebarFold(view, migrate));
  const [transient, setTransient] = useState<SidebarFoldState>({});
  useEffect(() => {
    if (!searching) setTransient({});
  }, [searching]);

  const expanded = useCallback((node: string, byDefault = true) => (
    searching ? transient[node] ?? true : stored[node] ?? byDefault
  ), [searching, stored, transient]);

  const set = useCallback((node: string, value: (current: boolean) => boolean, byDefault: boolean) => {
    if (searching) {
      setTransient((current) => ({ ...current, [node]: value(current[node] ?? true) }));
      return;
    }
    setStored((current) => {
      const next = { ...current, [node]: value(current[node] ?? byDefault) };
      write(view, next);
      return next;
    });
  }, [searching, view]);

  return useMemo(() => ({
    expanded,
    toggle: (node: string, byDefault = true) => set(node, (current) => !current, byDefault),
    reveal: (node: string, byDefault = true) => set(node, () => true, byDefault),
    carry: (from: string, into: string) => setStored((current) => {
      if (current[from] === undefined || current[into] !== undefined) return current;
      const next = { ...current, [into]: current[from] };
      write(view, next);
      return next;
    }),
  }), [expanded, set, view]);
}
