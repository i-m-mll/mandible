import { viewTabFromId } from '../../src/app-routes';
import { HIDDEN_VIEW_SIDEBARS_STORAGE_KEY } from './view-sidebar-visibility';

type StateStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Browser-local keys of retired tabs and the key each moved to. */
const MOVED_KEYS: ReadonlyArray<readonly [from: string, to: string]> = [
  ['sidebar-width:work', 'sidebar-width:projects'],
  ['sidebar-width:auth', 'sidebar-width:requests'],
  ['sidebar-width:auth:stacked-height', 'sidebar-width:requests:stacked-height'],
  ['mandible.sidebar.fold:v1:auth', 'mandible.sidebar.fold:v1:requests'],
  ['mandible.detail-footer.folded.auth', 'mandible.detail-footer.folded.requests'],
  ['mandible.detail-footer.tab.auth', 'mandible.detail-footer.tab.requests'],
];

/**
 * Move browser-local view state stored under a retired tab to its successor, once, before anything reads it. A value
 * already stored under the new key wins.
 */
export function moveRetiredViewState(storage: StateStorage): void {
  for (const [from, to] of MOVED_KEYS) {
    const value = storage.getItem(from);
    if (value === null) continue;
    if (storage.getItem(to) === null) storage.setItem(to, value);
    storage.removeItem(from);
  }
  const hidden = storage.getItem(HIDDEN_VIEW_SIDEBARS_STORAGE_KEY);
  if (hidden === null) return;
  let tabs: unknown;
  try {
    tabs = JSON.parse(hidden);
  } catch {
    return;
  }
  if (!Array.isArray(tabs)) return;
  const current = [...new Set(tabs.map((tab) => (typeof tab === 'string' ? viewTabFromId(tab) ?? tab : tab)))];
  const next = JSON.stringify(current);
  if (next !== hidden) storage.setItem(HIDDEN_VIEW_SIDEBARS_STORAGE_KEY, next);
}
