// @vitest-environment jsdom
import { beforeEach, expect, it } from 'vitest';
import { readInitialViewSidebarWidths } from '../ui/src/view-sidebar-geometry';

beforeEach(() => window.localStorage.clear());

it('keeps the Projects sidebar width saved under the retired Work key', () => {
  window.localStorage.setItem('sidebar-width:work', '412');
  expect(readInitialViewSidebarWidths().projects).toBe(412);
  window.localStorage.setItem('sidebar-width:projects', '360');
  expect(readInitialViewSidebarWidths().projects).toBe(360);
});
