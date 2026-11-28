import { normalizeOrderedPinIds } from '../../components/shared/orderedPins';
import { usePersistedViewState } from '../../hooks/usePersistedViewState';
import type { SidebarFoldState } from '../../components/shared/sidebar-fold';

// Bundle validation requires unique, trimmed subgroup names. A new bundle or
// position therefore does not create a new disclosure identity; a rename does.
export function briefingSubgroupKey(groupId: string, name: string): string {
  return JSON.stringify([groupId, name]);
}

export const BRIEFING_VIEW_STATE_KEY = 'mandible.briefing.viewState:v1';
export type BriefingCollectionSort = 'activity' | 'name' | 'unanswered-count';
export type BriefingCollectionLifecycle = 'active' | 'all' | 'archived';
export type BriefingCollectionViewState = {
  collectionSourceFilter: string;
  pinnedOnly: boolean;
  collectionSort: BriefingCollectionSort;
  collectionLifecycle: BriefingCollectionLifecycle;
  pinnedCollectionIds: string[];
  selectedGroupUpdateIds: Record<string, string>;
  selectedGroupId: string | null;
  selectedCollectionId: string | null;
  selectedRoundIds: Record<string, string>;
};
export const DEFAULT_BRIEFING_COLLECTION_VIEW_STATE: BriefingCollectionViewState = {
  collectionSourceFilter: '', pinnedOnly: false, collectionSort: 'activity', collectionLifecycle: 'active', pinnedCollectionIds: [],
  selectedGroupUpdateIds: {}, selectedGroupId: null,
  selectedCollectionId: null, selectedRoundIds: {},
};
export function normalizeBriefingCollectionViewState(value: unknown): BriefingCollectionViewState {
  const row = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const rawPins = Array.isArray(row.pinnedCollectionIds) ? row.pinnedCollectionIds : [];
  const rawRounds = row.selectedRoundIds && typeof row.selectedRoundIds === 'object' && !Array.isArray(row.selectedRoundIds) ? row.selectedRoundIds as Record<string, unknown> : {};
  const rawGroupUpdates = row.selectedGroupUpdateIds && typeof row.selectedGroupUpdateIds === 'object' && !Array.isArray(row.selectedGroupUpdateIds) ? row.selectedGroupUpdateIds as Record<string, unknown> : {};
  const selectedGroupId = typeof row.selectedGroupId === 'string' && row.selectedGroupId.trim() ? row.selectedGroupId : null;
  return {
    collectionSourceFilter: typeof row.collectionSourceFilter === 'string' ? row.collectionSourceFilter : '',
    pinnedOnly: row.pinnedOnly === true,
    collectionSort: row.collectionSort === 'name' || row.collectionSort === 'unanswered-count'
      ? row.collectionSort
      : 'activity',
    collectionLifecycle: row.collectionLifecycle === 'all' || row.collectionLifecycle === 'archived'
      ? row.collectionLifecycle
      : 'active',
    pinnedCollectionIds: normalizeOrderedPinIds(rawPins),
    selectedGroupUpdateIds: Object.fromEntries(Object.entries(rawGroupUpdates).filter((entry): entry is [string, string] => Boolean(entry[0]) && typeof entry[1] === 'string' && Boolean(entry[1].trim())).slice(0, 1000)),
    selectedGroupId,
    selectedCollectionId: !selectedGroupId && typeof row.selectedCollectionId === 'string' && row.selectedCollectionId.trim() ? row.selectedCollectionId : null,
    selectedRoundIds: Object.fromEntries(Object.entries(rawRounds).filter((entry): entry is [string, string] => Boolean(entry[0]) && typeof entry[1] === 'string' && Boolean(entry[1].trim())).slice(0, 1000)),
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
