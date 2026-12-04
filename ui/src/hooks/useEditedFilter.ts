import { useCallback, useMemo } from 'react';
import { usePersistedViewState } from './usePersistedViewState';

/** A view's filter: the default until the user edits it, then the user's. */
export type EditedFilter = { filter: string; filterEdited: boolean };

export function normalizeEditedFilter(value: unknown, defaults: Readonly<EditedFilter>): EditedFilter {
  const stored = value && typeof value === 'object' ? value as Partial<EditedFilter> : {};
  return stored.filterEdited === true && typeof stored.filter === 'string'
    ? { filter: stored.filter, filterEdited: true }
    : { filter: defaults.filter, filterEdited: false };
}

export function useEditedFilter(storageKey: string, defaultFilter: string): [string, (filter: string) => void] {
  const defaults = useMemo(() => ({ filter: defaultFilter, filterEdited: false }), [defaultFilter]);
  const [state, setState] = usePersistedViewState(storageKey, normalizeEditedFilter, defaults);
  const edit = useCallback((filter: string) => setState({ filter, filterEdited: true }), [setState]);
  return [state.filterEdited ? state.filter : defaultFilter, edit];
}
