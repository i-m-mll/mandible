import { viewTabFromId } from '../../src/app-routes';
import { HIDDEN_VIEW_SIDEBARS_STORAGE_KEY } from './view-sidebar-visibility';

type StateStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

type Move = readonly [from: string, to: string];

/** Browser-local keys of retired tabs and the key each moved to. */
const MOVED_KEYS: readonly Move[] = [
  ['sidebar-width:work', 'sidebar-width:projects'],
  ['sidebar-width:auth', 'sidebar-width:requests'],
  ['sidebar-width:auth:stacked-height', 'sidebar-width:requests:stacked-height'],
  ['mandible.sidebar.fold:v1:auth', 'mandible.sidebar.fold:v1:requests'],
  ['mandible.detail-footer.folded.auth', 'mandible.detail-footer.folded.requests'],
  ['mandible.detail-footer.tab.auth', 'mandible.detail-footer.tab.requests'],
];

/** Prefixes of browser-local keys per request, as named before and after the auth → request rename (issue 4501b79). */
const MOVED_PREFIXES: readonly Move[] = [
  ['auth-action-expanded:', 'request-action-expanded:'],
  ['auth-breakdown-scroll:', 'request-breakdown-scroll:'],
  ['auth-change-order:', 'request-change-order:'],
  ['auth-protected-root-expanded:', 'request-protected-root-expanded:'],
  ['auth-review-scroll:', 'request-review-scroll:'],
  ['auth-review-tab:', 'request-review-tab:'],
  ['auth-spec-expanded:', 'request-spec-expanded:'],
  ['mandible:auth:change-breakdown:v1:', 'mandible:request:change-breakdown:v1:'],
  ['mandible:changes:auth:', 'mandible:changes:request:'],
];

/** Tab-local keys renamed by the auth → request rename. */
const MOVED_SESSION_KEYS: readonly Move[] = [
  ['mandible.auth.retained-finalized-selection', 'mandible.request.retained-finalized-selection'],
];

/** The navigation key of a copied `#comment-range` link, as named after the auth → request rename (issue 4501b79). */
export function movedCommentRangeKey(key: string): string {
  return key.startsWith('auth.') ? `request.${key.slice('auth.'.length)}` : key;
}

/** The issues view state as stored before and after issue labels became tags (issue 0887119). */
const LABELED_ISSUES_VIEW_STATE: Move = ['mandible_issues_view_state:v1', 'mandible_issues_view_state:v2'];

/** Browser-local state that stores issue filter chips and predicates: the Timeline's filter rows and Space board drafts. */
const LABELED_PREDICATE_PREFIXES = ['mandible_timeline_view_state:v1:', 'mandible.spaces.board:'];

/** A stored issues query with its `label:` tokens as `tag:` tokens. */
export function taggedIssueQuery(query: string): string {
  return query.replace(/(^|\s)(-?)label:/g, '$1$2tag:');
}

/** Stored filter chips, drafts and predicates with the `label` field, predicate type and query prefix as `tag`. */
function taggedPredicates(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(taggedPredicates);
  if (!value || typeof value !== 'object') return value;
  const record = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, taggedPredicates(child)]));
  if (record.field === 'label') record.field = 'tag';
  if (record.type === 'label') record.type = 'tag';
  for (const key of ['token', 'title'] as const) {
    if (typeof record[key] === 'string') record[key] = taggedIssueQuery(record[key]);
  }
  return record;
}

function rewriteJson(storage: StateStorage, key: string, rewrite: (value: unknown) => unknown): void {
  const stored = storage.getItem(key);
  if (stored === null) return;
  let next: string;
  try {
    next = JSON.stringify(rewrite(JSON.parse(stored)));
  } catch {
    return;
  }
  if (next !== stored) storage.setItem(key, next);
}

function moveLabelsToTags(local: StateStorage): void {
  const [from, to] = LABELED_ISSUES_VIEW_STATE;
  if (local.getItem(from) !== null) {
    rewriteJson(local, from, (value) => (
      value && typeof value === 'object' && typeof (value as { filter?: unknown }).filter === 'string'
        ? { ...value, filter: taggedIssueQuery((value as { filter: string }).filter) }
        : value
    ));
    moveKey(local, from, to);
  }
  const stored = Array.from({ length: local.length }, (_, index) => local.key(index));
  for (const key of stored) {
    if (key !== null && LABELED_PREDICATE_PREFIXES.some((prefix) => key.startsWith(prefix))) rewriteJson(local, key, taggedPredicates);
  }
}

function moveKey(storage: StateStorage, from: string, to: string): void {
  const value = storage.getItem(from);
  if (value === null) return;
  if (storage.getItem(to) === null) storage.setItem(to, value);
  storage.removeItem(from);
}

function moveKeys(storage: StateStorage, keys: readonly Move[], prefixes: readonly Move[] = []): void {
  for (const [from, to] of keys) moveKey(storage, from, to);
  if (prefixes.length === 0) return;
  const stored = Array.from({ length: storage.length }, (_, index) => storage.key(index));
  for (const key of stored) {
    if (key === null) continue;
    const move = prefixes.find(([from]) => key.startsWith(from));
    if (move) moveKey(storage, key, move[1] + key.slice(move[0].length));
  }
}

/**
 * Move browser-local view state stored under a retired name to its successor, once, before anything reads it. A value
 * already stored under the new key wins.
 */
export function moveRetiredViewState(local: StateStorage, session: StateStorage): void {
  moveKeys(session, MOVED_SESSION_KEYS);
  moveKeys(local, MOVED_KEYS, MOVED_PREFIXES);
  moveLabelsToTags(local);
  const hidden = local.getItem(HIDDEN_VIEW_SIDEBARS_STORAGE_KEY);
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
  if (next !== hidden) local.setItem(HIDDEN_VIEW_SIDEBARS_STORAGE_KEY, next);
}
