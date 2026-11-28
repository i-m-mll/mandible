import { useCallback, useMemo, useState } from 'react';

/** How many rows each section a user disclosed with Show more shows. Sections without an entry show the limit. */
type SidebarDisclosureState = Readonly<Record<string, number>>;

export type SidebarDisclosure = {
  /** How many rows of section `key` show; every row while searching. */
  shown(key: string, limit: number): number;
  /** Show at least `count` rows of section `key`. */
  reveal(key: string, count: number): void;
};

/** Disclosure lasts as long as the running app, so a reload or restart returns every section to the limit. */
const disclosures = new Map<string, SidebarDisclosureState>();

/** Forget every view's disclosure, as a reload does. */
export function resetSidebarDisclosure(): void {
  disclosures.clear();
}

/**
 * The Show more state of one view's sidebar, per section, held in memory for the running app. While `searching`,
 * every row shows and the held state is left as it was.
 */
export function useSidebarDisclosure(view: string, searching = false): SidebarDisclosure {
  const [state, setState] = useState<SidebarDisclosureState>(() => disclosures.get(view) ?? {});

  const shown = useCallback((key: string, limit: number) => (
    searching ? Number.POSITIVE_INFINITY : Math.max(limit, state[key] ?? 0)
  ), [searching, state]);

  const reveal = useCallback((key: string, count: number) => {
    setState((current) => {
      if ((current[key] ?? 0) >= count) return current;
      const next = { ...current, [key]: count };
      disclosures.set(view, next);
      return next;
    });
  }, [view]);

  return useMemo(() => ({ shown, reveal }), [reveal, shown]);
}
