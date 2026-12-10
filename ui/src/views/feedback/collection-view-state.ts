import { useSyncExternalStore } from 'react';
import { normalizeOrderedPinIds } from '../../components/shared/orderedPins';
import { usePersistedViewState } from '../../hooks/usePersistedViewState';
import type { SidebarFoldState } from '../../components/shared/sidebar-fold';
import { appSessionStore } from '../../app-session-storage';

// Bundle validation requires unique, trimmed subgroup names. A new bundle or
// position therefore does not create a new disclosure identity; a rename does.
export function briefingSubgroupKey(groupId: string, name: string): string {
  return JSON.stringify([groupId, name]);
}

export const BRIEFING_VIEW_STATE_KEY = 'mandible.briefing.viewState:v1';
export type BriefingCollectionViewState = {
  /** The sidebar's search query: free text and field tokens. */
  query: string;
  pinnedOnly: boolean;
  pinnedCollectionIds: string[];
  selectedGroupUpdateIds: Record<string, string>;
  selectedGroupId: string | null;
  selectedCollectionId: string | null;
};
export const DEFAULT_BRIEFING_COLLECTION_VIEW_STATE: BriefingCollectionViewState = {
  query: '', pinnedOnly: false, pinnedCollectionIds: [],
  selectedGroupUpdateIds: {}, selectedGroupId: null,
  selectedCollectionId: null,
};

const selectedRounds = appSessionStore('mandible:briefing-round:');
const selectedRoundListeners = new Set<() => void>();
let selectedRoundVersion = 0;
/** The round chosen in each briefing, for one app session; none means the briefing follows its latest round. */
export const briefingSelectedRound = {
  get: (briefingId: string): string | null => selectedRounds.get(briefingId),
  set: (briefingId: string, roundId: string | null): void => {
    if (selectedRounds.get(briefingId) === roundId) return;
    if (roundId) selectedRounds.set(briefingId, roundId);
    else selectedRounds.remove(briefingId);
    selectedRoundVersion += 1;
    for (const listener of selectedRoundListeners) listener();
  },
};
/** Render again whenever a briefing's selected round changes. */
export function useBriefingSelectedRounds(): typeof briefingSelectedRound {
  useSyncExternalStore((listener) => {
    selectedRoundListeners.add(listener);
    return () => { selectedRoundListeners.delete(listener); };
  }, () => selectedRoundVersion);
  return briefingSelectedRound;
}
/** The query of a state saved before the sidebar kept one: its search text and its lifecycle. */
function legacyBriefingQuery(row: Record<string, unknown>): string {
  const text = typeof row.collectionSourceFilter === 'string' ? row.collectionSourceFilter.trim() : '';
  const lifecycle = row.collectionLifecycle === 'all' || row.collectionLifecycle === 'archived' ? `lifecycle:${row.collectionLifecycle}` : '';
  return [text, lifecycle].filter(Boolean).join(' ');
}

export function normalizeBriefingCollectionViewState(value: unknown): BriefingCollectionViewState {
  const row = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const rawPins = Array.isArray(row.pinnedCollectionIds) ? row.pinnedCollectionIds : [];
  const rawGroupUpdates = row.selectedGroupUpdateIds && typeof row.selectedGroupUpdateIds === 'object' && !Array.isArray(row.selectedGroupUpdateIds) ? row.selectedGroupUpdateIds as Record<string, unknown> : {};
  const selectedGroupId = typeof row.selectedGroupId === 'string' && row.selectedGroupId.trim() ? row.selectedGroupId : null;
  return {
    query: typeof row.query === 'string' ? row.query : legacyBriefingQuery(row),
    pinnedOnly: row.pinnedOnly === true,
    pinnedCollectionIds: normalizeOrderedPinIds(rawPins),
    selectedGroupUpdateIds: Object.fromEntries(Object.entries(rawGroupUpdates).filter((entry): entry is [string, string] => Boolean(entry[0]) && typeof entry[1] === 'string' && Boolean(entry[1].trim())).slice(0, 1000)),
    selectedGroupId,
    selectedCollectionId: !selectedGroupId && typeof row.selectedCollectionId === 'string' && row.selectedCollectionId.trim() ? row.selectedCollectionId : null,
  };
}
export function useBriefingCollectionViewState() {
  return usePersistedViewState(BRIEFING_VIEW_STATE_KEY, normalizeBriefingCollectionViewState, DEFAULT_BRIEFING_COLLECTION_VIEW_STATE);
}

/** The sidebar fold state the Briefing view state kept before the shared fold mechanism: its folded nodes. */
export function migrateBriefingFold(): SidebarFoldState {
  try {
    const row: unknown = JSON.parse(window.localStorage.getItem(BRIEFING_VIEW_STATE_KEY) ?? '{}');
    const ids = (field: string) => {
      const value = row && typeof row === 'object' ? (row as Record<string, unknown>)[field] : null;
      return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
    };
    return Object.fromEntries([
      ...ids('collapsedGroupIds').map((id) => [`group:${id}`, false]),
      ...ids('collapsedBundleIds').map((id) => [`bundle:${id}`, false]),
      ...ids('collapsedGroupSubgroupKeys').map((key) => [`subgroup:${key}`, false]),
    ]);
  } catch {
    return {};
  }
}
