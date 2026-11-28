// @vitest-environment jsdom
// The shared sidebar tree at ledger scale: it mounts a viewport's worth of rows wherever it is scrolled, tells
// assistive technology each row's place in the whole tree, moves focus through rows it has not mounted, and keeps the
// first visible row in place when a refetch adds rows above it.

import { act, cleanup, fireEvent, render, waitFor } from './helpers/dom.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as api from '../ui/src/api';
import { __resetBrowserSessionForTests } from '../ui/src/client-auth-token';
import { SidebarArrangedList, useSidebarArrangement } from '../ui/src/components/shared/SidebarArrangement';
import { useSidebarFold } from '../ui/src/components/shared/sidebar-fold';
import { SidebarItemRow } from '../ui/src/components/shared/SidebarItemRow';
import { ISSUE_DECLARATION, type IssueRow } from '../ui/src/types/entity-metadata';
import type { IssueRepoSummary } from '../ui/src/views/issues';
import { sidebarScaleFixture } from './helpers/sidebar-scale-fixture';

const ROW_COUNT = 7000;
const VIEWPORT_PX = 600;
/** The rows of the viewport plus twice an overscan of a viewport, at the narrowest row height (24 px). */
const MOUNTED_ROW_BOUND = Math.ceil((VIEWPORT_PX * 3) / 24);

const itemId = (row: IssueRow) => `${row.repo.repo_id}:${row.issue.id}`;
const rowsOf = (repos: readonly IssueRepoSummary[]) => repos.flatMap((repo) => repo.issues.map((issue) => ({ issue, repo })));

function Harness({ rows, selectedId }: { rows: IssueRow[]; selectedId: string | null }) {
  const fold = useSidebarFold('issues', false);
  const arrangement = useSidebarArrangement<IssueRow>({
    view: 'issues',
    declaration: ISSUE_DECLARATION,
    rows,
    getId: itemId,
    projectLabel: (id) => id,
    rowLabel: (row) => row.issue.title,
    searching: false,
    filtered: false,
  });
  return (
    <SidebarArrangedList
      ariaLabel="Issues"
      arrangement={arrangement}
      fold={fold}
      selectedId={selectedId}
      renderRow={(row, place) => (
        <SidebarItemRow
          key={place.key}
          label={row.issue.title}
          itemId={itemId(row)}
          selectionLabel={row.issue.title}
          onSelect={() => undefined}
          actions={place.actions()}
        />
      )}
    />
  );
}

const scrollTops = new WeakMap<Element, number>();

beforeEach(() => {
  vi.spyOn(api, 'getSidebarOrderPreference').mockResolvedValue({
    version: 1, key: 'sidebar_order', revision: 1,
    value: { pins: {}, briefingTopLevelIds: null, projectOrder: [], categories: {} },
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('sidebar-tree') ? VIEWPORT_PX : 0;
  });
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
    const rows = this.querySelector<HTMLElement>(':scope > .sidebar-tree__rows');
    return rows ? parseFloat(rows.style.height) : 0;
  });
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
    return scrollTops.get(this) ?? 0;
  });
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, value: number) {
    scrollTops.set(this, value);
    queueMicrotask(() => this.dispatchEvent(new Event('scroll')));
  });
  Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
    this.scrollTop = typeof options === 'number' ? options : options?.top ?? 0;
  } as Element['scrollTo'];
});

afterEach(() => {
  cleanup();
  __resetBrowserSessionForTests();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

const tree = (container: HTMLElement) => container.querySelector<HTMLElement>('[role="tree"]')!;
const treeItems = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')];
const offsetOf = (row: HTMLElement) => Number(/translateY\((-?[\d.]+)px\)/.exec(row.style.transform)![1]);
const attr = (row: HTMLElement, name: string) => Number(row.getAttribute(name));

/** The mounted row under the top edge of the viewport, by its item id. */
function firstVisible(container: HTMLElement): { id: string; offset: number } {
  const top = tree(container).scrollTop;
  const row = treeItems(container).find((candidate) => offsetOf(candidate) <= top && top < offsetOf(candidate) + parseFloat(candidate.style.height))!;
  return { id: row.querySelector<HTMLElement>('[data-sidebar-item]')!.dataset.sidebarItem!, offset: offsetOf(row) - top };
}

describe('sidebar tree at ledger scale', () => {
  it('mounts a viewport of rows around a selection far down, with each row placed in the whole tree', async () => {
    const fixture = sidebarScaleFixture(ROW_COUNT);
    const rows = rowsOf(fixture.repos);
    const selected = itemId(rows[ROW_COUNT - 10]!);
    const view = render(<Harness rows={rows} selectedId={selected} />);

    await waitFor(() => expect(view.container.querySelector(`[data-sidebar-item="${selected}"]`)).toBeTruthy());
    const mounted = treeItems(view.container);
    expect(mounted.length).toBeLessThanOrEqual(MOUNTED_ROW_BOUND);

    const sizes = new Map(fixture.repos.map((repo) => [repo.repo_id, repo.issues.length]));
    for (const row of mounted) {
      if (attr(row, 'aria-level') === 1) {
        expect(attr(row, 'aria-setsize')).toBe(fixture.repos.length);
        continue;
      }
      const repo = row.querySelector<HTMLElement>('[data-sidebar-item]')!.dataset.sidebarItem!.split(':')[0]!;
      expect(attr(row, 'aria-level')).toBe(2);
      expect(attr(row, 'aria-setsize')).toBe(sizes.get(repo));
    }
    for (const [previous, next] of mounted.slice(0, -1).map((row, index) => [row, mounted[index + 1]!] as const)) {
      if (attr(previous, 'aria-level') !== 2) continue;
      if (attr(next, 'aria-level') === 2 && offsetOf(next) === offsetOf(previous) + parseFloat(previous.style.height)) {
        expect(attr(next, 'aria-posinset')).toBe(attr(previous, 'aria-posinset') + 1);
      }
      if (attr(next, 'aria-level') === 1) expect(attr(previous, 'aria-posinset')).toBe(attr(previous, 'aria-setsize'));
    }
  });

  it('moves focus to the last row with End and keeps it at the first row with Up', async () => {
    const fixture = sidebarScaleFixture(ROW_COUNT);
    const rows = rowsOf(fixture.repos);
    const view = render(<Harness rows={rows} selectedId={null} />);
    const first = await waitFor(() => view.container.querySelector<HTMLElement>('[data-tree-index="0"] [data-sidebar-tree-primary]')!);
    act(() => first.focus());

    const up = new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true });
    act(() => { first.dispatchEvent(up); });
    expect(up.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);

    // Selecting the row refetches, so the rows change before the scroll event of moving to it arrives.
    act(() => {
      fireEvent.keyDown(first, { key: 'End' });
      view.rerender(<Harness rows={[...rows]} selectedId={null} />);
    });
    const lastIndex = fixture.repos.length + ROW_COUNT - 1;
    await waitFor(() => expect(document.activeElement?.closest('[data-tree-index]')?.getAttribute('data-tree-index')).toBe(String(lastIndex)));
    const last = document.activeElement!.closest<HTMLElement>('[role="treeitem"]')!;
    expect(attr(last, 'aria-posinset')).toBe(attr(last, 'aria-setsize'));
    const scroller = tree(view.container);
    expect(offsetOf(last)).toBeGreaterThanOrEqual(scroller.scrollTop);
    expect(offsetOf(last) + parseFloat(last.style.height)).toBeLessThanOrEqual(scroller.scrollTop + VIEWPORT_PX);
    expect(treeItems(view.container).length).toBeLessThanOrEqual(MOUNTED_ROW_BOUND);
  });

  it('keeps the first visible row in place when a refetch adds rows above it', async () => {
    const fixture = sidebarScaleFixture(ROW_COUNT);
    const rows = rowsOf(fixture.repos);
    const view = render(<Harness rows={rows} selectedId={null} />);
    await waitFor(() => expect(treeItems(view.container).length).toBeGreaterThan(0));
    act(() => { tree(view.container).scrollTop = 40_000 + 13; });
    await waitFor(() => expect(() => firstVisible(view.container)).not.toThrow());
    const before = firstVisible(view.container);

    const top = fixture.repos[0]!;
    const added = Array.from({ length: 50 }, (_, index) => ({
      repo: top,
      issue: { ...top.issues[0]!, id: `new${index}`, created_at: '2030-01-01T00:00:00Z' },
    }));
    view.rerender(<Harness rows={[...added, ...rows]} selectedId={null} />);

    await waitFor(() => expect(firstVisible(view.container)).toEqual(before));
    expect(tree(view.container).scrollTop).toBe(40_000 + 13 + 50 * 32);
  });
});
