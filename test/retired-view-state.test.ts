// @vitest-environment jsdom
import { beforeEach, expect, it } from 'vitest';
import { renderHook } from './helpers/dom.js';
import { readSidebarFold } from '../ui/src/components/shared/sidebar-fold';
import { commentRangeFromHash } from '../ui/src/components/shared/DocumentComments';
import { moveRetiredViewState } from '../ui/src/retired-view-state';
import { readInitialViewSidebarWidths } from '../ui/src/view-sidebar-geometry';
import { useHiddenViewSidebars } from '../ui/src/view-sidebar-visibility';
import { requestChangeBreakdownStorageKey } from '../ui/src/views/request-change-breakdown-state';

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});

it('finds view state stored under a retired tab under its successor after load', () => {
  window.localStorage.setItem('sidebar-width:auth', '412');
  window.localStorage.setItem('sidebar-width:work', '398');
  window.localStorage.setItem('mandible.sidebar.fold:v1:auth', JSON.stringify({ 'project:mandible': false }));
  window.localStorage.setItem('mandible.detail-footer.tab.auth', JSON.stringify('prerequisites'));
  window.localStorage.setItem('mandible.view-sidebar.hidden:v1', JSON.stringify(['auth', 'issues']));

  moveRetiredViewState(window.localStorage, window.sessionStorage);

  expect(readInitialViewSidebarWidths()).toMatchObject({ requests: 412, projects: 398 });
  expect(readSidebarFold('requests')).toEqual({ 'project:mandible': false });
  expect(window.localStorage.getItem('mandible.detail-footer.tab.requests')).toBe(JSON.stringify('prerequisites'));
  const hidden = renderHook(useHiddenViewSidebars).result.current[0];
  expect([...hidden].sort()).toEqual(['issues', 'requests']);
});

it('keeps state already stored under the successor', () => {
  window.localStorage.setItem('sidebar-width:auth', '412');
  window.localStorage.setItem('sidebar-width:requests', '360');
  moveRetiredViewState(window.localStorage, window.sessionStorage);
  expect(readInitialViewSidebarWidths().requests).toBe(360);
  moveRetiredViewState(window.localStorage, window.sessionStorage);
  expect(readInitialViewSidebarWidths().requests).toBe(360);
});

it('finds per-request state stored before the auth to request rename under its new key', () => {
  const id = 'b5a1c2d3e4f5';
  const local: Record<string, string> = {
    [`auth-breakdown-scroll:${id}:tree:src`]: '120',
    [`auth-review-scroll:${id}:console`]: '48',
    [`auth-review-tab:${id}`]: JSON.stringify('review'),
    [`auth-action-expanded:${id}`]: JSON.stringify(['a1']),
    [`auth-spec-expanded:${id}`]: 'true',
    [`auth-protected-root-expanded:${id}`]: 'false',
    [`auth-change-order:${id}`]: JSON.stringify('files'),
    [`mandible:auth:change-breakdown:v1:${id}`]: JSON.stringify({ view: 'tree' }),
    [`mandible:changes:auth:${id}:narrative`]: JSON.stringify({ expanded: ['x'] }),
  };
  for (const [key, value] of Object.entries(local)) window.localStorage.setItem(key, value);
  window.localStorage.setItem('mandible:changes:issue:abc', 'kept');
  window.sessionStorage.setItem('mandible.auth.retained-finalized-selection', id);

  moveRetiredViewState(window.localStorage, window.sessionStorage);

  const stored = Object.fromEntries(Object.keys(window.localStorage).map((key) => [key, window.localStorage.getItem(key)]));
  expect(stored).toEqual({
    [`request-breakdown-scroll:${id}:tree:src`]: '120',
    [`request-review-scroll:${id}:console`]: '48',
    [`request-review-tab:${id}`]: JSON.stringify('review'),
    [`request-action-expanded:${id}`]: JSON.stringify(['a1']),
    [`request-spec-expanded:${id}`]: 'true',
    [`request-protected-root-expanded:${id}`]: 'false',
    [`request-change-order:${id}`]: JSON.stringify('files'),
    [requestChangeBreakdownStorageKey(id)]: JSON.stringify({ view: 'tree' }),
    [`mandible:changes:request:${id}:narrative`]: JSON.stringify({ expanded: ['x'] }),
    'mandible:changes:issue:abc': 'kept',
  });
  expect(window.sessionStorage.getItem('mandible.request.retained-finalized-selection')).toBe(id);
  expect(window.sessionStorage.getItem('mandible.auth.retained-finalized-selection')).toBeNull();
});

it('opens a comment range link copied before the auth to request rename at its range', () => {
  const copied = `#${new URLSearchParams({ 'comment-range': 'auth.binding-7.12:40:96' })}`;
  expect(commentRangeFromHash(copied)).toEqual({ navigationKey: 'request.binding-7.12', range: { start: 40, end: 96 } });
  const current = `#${new URLSearchParams({ 'comment-range': 'artifact.notes.md:3:9' })}`;
  expect(commentRangeFromHash(current)).toEqual({ navigationKey: 'artifact.notes.md', range: { start: 3, end: 9 } });
});

it('reads issue filters and board columns saved with label predicates as tag predicates', () => {
  window.localStorage.setItem('mandible_issues_view_state:v1', JSON.stringify({ filter: 'label:ui -label:wip label', sort: 'updated' }));
  window.localStorage.setItem('mandible.spaces.board:space-1', JSON.stringify({
    filterDraft: { token: 'label:unfinished' },
    columns: [{ title: 'label:urgent', chips: [{ field: 'label', values: ['urgent'] }], scope: { type: 'not', predicate: { type: 'label', name: 'urgent' } } }],
  }));

  moveRetiredViewState(window.localStorage, window.sessionStorage);

  expect(window.localStorage.getItem('mandible_issues_view_state:v1')).toBeNull();
  expect(JSON.parse(window.localStorage.getItem('mandible_issues_view_state:v2')!)).toEqual({ filter: 'tag:ui -tag:wip label', sort: 'updated' });
  expect(JSON.parse(window.localStorage.getItem('mandible.spaces.board:space-1')!)).toEqual({
    filterDraft: { token: 'tag:unfinished' },
    columns: [{ title: 'tag:urgent', chips: [{ field: 'tag', values: ['urgent'] }], scope: { type: 'not', predicate: { type: 'tag', name: 'urgent' } } }],
  });
});
