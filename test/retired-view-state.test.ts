// @vitest-environment jsdom
import { beforeEach, expect, it } from 'vitest';
import { renderHook } from './helpers/dom.js';
import { readSidebarFold } from '../ui/src/components/shared/sidebar-fold';
import { moveRetiredViewState } from '../ui/src/retired-view-state';
import { readInitialViewSidebarWidths } from '../ui/src/view-sidebar-geometry';
import { useHiddenViewSidebars } from '../ui/src/view-sidebar-visibility';

beforeEach(() => window.localStorage.clear());

it('finds view state stored under a retired tab under its successor after load', () => {
  window.localStorage.setItem('sidebar-width:auth', '412');
  window.localStorage.setItem('sidebar-width:work', '398');
  window.localStorage.setItem('mandible.sidebar.fold:v1:auth', JSON.stringify({ 'project:mandible': false }));
  window.localStorage.setItem('mandible.detail-footer.tab.auth', JSON.stringify('prerequisites'));
  window.localStorage.setItem('mandible.view-sidebar.hidden:v1', JSON.stringify(['auth', 'issues']));

  moveRetiredViewState(window.localStorage);

  expect(readInitialViewSidebarWidths()).toMatchObject({ requests: 412, projects: 398 });
  expect(readSidebarFold('requests')).toEqual({ 'project:mandible': false });
  expect(window.localStorage.getItem('mandible.detail-footer.tab.requests')).toBe(JSON.stringify('prerequisites'));
  const hidden = renderHook(useHiddenViewSidebars).result.current[0];
  expect([...hidden].sort()).toEqual(['issues', 'requests']);
});

it('keeps state already stored under the successor', () => {
  window.localStorage.setItem('sidebar-width:auth', '412');
  window.localStorage.setItem('sidebar-width:requests', '360');
  moveRetiredViewState(window.localStorage);
  expect(readInitialViewSidebarWidths().requests).toBe(360);
  moveRetiredViewState(window.localStorage);
  expect(readInitialViewSidebarWidths().requests).toBe(360);
});
