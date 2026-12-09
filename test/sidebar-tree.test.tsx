// @vitest-environment jsdom
// The shared sidebar tree at ledger scale: it mounts a viewport's worth of rows wherever it is scrolled, tells
// assistive technology each row's place in the whole tree, moves focus through rows it has not mounted, and keeps the
// first visible row in place when a refetch adds rows above it. Each grouping shows the group limit of rows until
// Show more, so one large project does not push the next out of reach.

import { act, cleanup, fireEvent, render, waitFor } from './helpers/dom.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as api from '../ui/src/api';
import { __resetBrowserSessionForTests } from '../ui/src/client-auth-token';
import { SidebarArrangedList, useSidebarArrangement } from '../ui/src/components/shared/SidebarArrangement';
import type { SidebarArrangedSection, SidebarGroupSection, SidebarItemSection } from '../ui/src/components/shared/sidebar-arrangement';
import { resetSidebarDisclosure } from '../ui/src/components/shared/sidebar-disclosure';
import { useSidebarFold } from '../ui/src/components/shared/sidebar-fold';
import { SidebarGroupLimitContext } from '../ui/src/components/shared/sidebar-group-settings';
import { flattenSidebarTree, sidebarTreePath, type SidebarSectionPaging } from '../ui/src/components/shared/sidebar-tree';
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

/** A limit beyond any group, for the windowing contracts, which do not concern the cap. */
const UNCAPPED = 100_000;
const LIMIT = 5;

function Harness({ rows, selectedId, limit = UNCAPPED, searching = false }: {
  rows: IssueRow[];
  selectedId: string | null;
  limit?: number;
  searching?: boolean;
}) {
  return (
    <SidebarGroupLimitContext.Provider value={limit}>
      <HarnessList rows={rows} selectedId={selectedId} searching={searching} />
    </SidebarGroupLimitContext.Provider>
  );
}

function HarnessList({ rows, selectedId, searching }: { rows: IssueRow[]; selectedId: string | null; searching: boolean }) {
  const fold = useSidebarFold('issues', searching);
  const arrangement = useSidebarArrangement<IssueRow>({
    view: 'issues',
    declaration: ISSUE_DECLARATION,
    rows,
    getId: itemId,
    projectLabel: (id) => id,
    rowLabel: (row) => row.issue.title,
    searching,
    filtered: searching,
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
    value: { pins: {}, briefingTopLevelIds: null, projectOrder: [], categories: {}, sorts: {} },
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
  resetSidebarDisclosure();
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
      if (attr(row, 'aria-level') === 2) {
        expect(attr(row, 'aria-setsize')).toBe(fixture.repos.length);
        continue;
      }
      const repo = row.querySelector<HTMLElement>('[data-sidebar-item]')!.dataset.sidebarItem!.split(':')[0]!;
      expect(attr(row, 'aria-level')).toBe(3);
      expect(attr(row, 'aria-setsize')).toBe(sizes.get(repo));
    }
    for (const [previous, next] of mounted.slice(0, -1).map((row, index) => [row, mounted[index + 1]!] as const)) {
      if (attr(previous, 'aria-level') !== 3) continue;
      if (attr(next, 'aria-level') === 3 && offsetOf(next) === offsetOf(previous) + parseFloat(previous.style.height)) {
        expect(attr(next, 'aria-posinset')).toBe(attr(previous, 'aria-posinset') + 1);
      }
      if (attr(next, 'aria-level') === 2) expect(attr(previous, 'aria-posinset')).toBe(attr(previous, 'aria-setsize'));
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
    const lastIndex = 1 + fixture.repos.length + ROW_COUNT - 1;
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

/** Stand-in Web Animations: each animation holds at its start until `finish`. */
function fakeAnimations() {
  const running: Array<() => void> = [];
  vi.spyOn(Element.prototype, 'animate').mockImplementation(() => {
    let resolve!: () => void;
    const finished = new Promise<void>((done) => { resolve = done; });
    running.push(resolve);
    return { finished, effect: { getComputedTiming: () => ({ progress: 0 }) }, cancel: () => undefined } as unknown as Animation;
  });
  return { finish: () => act(async () => { running.splice(0).forEach((resolve) => resolve()); }) };
}

describe('sidebar tree fold motion', () => {
  const fixture = sidebarScaleFixture(ROW_COUNT);
  const rows = rowsOf(fixture.repos);
  const motionRows = (container: HTMLElement) => container.querySelectorAll('[data-motion-key]').length;
  /** The first project node's disclosure, below the Projects header. */
  const disclosure = (container: HTMLElement) => container.querySelectorAll<HTMLElement>('.sidebar-tree__row--section .sidebar-group-node__disclosure')[1]!;

  beforeEach(() => {
    const { animate } = Element.prototype;
    const { matchMedia } = window;
    Element.prototype.animate = () => { throw new Error('Element.animate is not stubbed'); };
    const tokens = document.head.appendChild(document.createElement('style'));
    tokens.textContent = '.sidebar-tree { --sidebar-disclosure-duration: 180ms; --sidebar-disclosure-easing: ease; }';
    window.matchMedia = vi.fn((query: string) => ({ matches: false, media: query }) as MediaQueryList);
    return () => {
      tokens.remove();
      Element.prototype.animate = animate;
      window.matchMedia = matchMedia;
    };
  });

  it('keeps the rows of a folded section of thousands mounted only within the viewport until its motion ends', async () => {
    expect(fixture.repos[0]!.issues.length).toBeGreaterThan(2000);
    const motion = fakeAnimations();
    const view = render(<Harness rows={rows} selectedId={null} />);
    await waitFor(() => expect(disclosure(view.container)).toBeTruthy());

    fireEvent.click(disclosure(view.container));
    expect(motionRows(view.container)).toBeGreaterThan(0);
    const leaving = view.container.querySelectorAll('[data-sidebar-item]').length - treeItems(view.container).filter((row) => attr(row, 'aria-level') === 3).length;
    expect(leaving).toBeGreaterThan(0);
    expect(view.container.querySelectorAll('.sidebar-tree__row').length).toBeLessThanOrEqual(MOUNTED_ROW_BOUND);

    await motion.finish();
    expect(motionRows(view.container)).toBe(0);
    expect(treeItems(view.container).filter((row) => row.querySelector(`[data-sidebar-item^="${fixture.repos[0]!.repo_id}:"]`))).toHaveLength(0);

    fireEvent.click(disclosure(view.container));
    expect(motionRows(view.container)).toBeGreaterThan(0);
    expect(view.container.querySelectorAll('.sidebar-tree__row').length).toBeLessThanOrEqual(MOUNTED_ROW_BOUND);
    await motion.finish();

    const top = fixture.repos[0]!;
    const added = Array.from({ length: 50 }, (_, index) => ({ repo: top, issue: { ...top.issues[0]!, id: `new${index}`, created_at: '2030-01-01T00:00:00Z' } }));
    view.rerender(<Harness rows={[...added, ...rows]} selectedId={null} />);
    expect(motionRows(view.container)).toBe(0);
  });

  it('mounts each row once when unpinning the last pinned item, and leaves no row behind', async () => {
    const few = rows.slice(0, 5);
    const pinned = itemId(few[2]!);
    const value = { pins: { issues: [pinned] }, briefingTopLevelIds: null, projectOrder: [], categories: {}, sorts: {} };
    vi.mocked(api.getSidebarOrderPreference).mockResolvedValue({ version: 1, key: 'sidebar_order', revision: 1, value });
    vi.spyOn(api, 'updateSidebarOrderPreference').mockImplementation(async (next) => ({ version: 1, key: 'sidebar_order', revision: 2, value: next }));
    const motion = fakeAnimations();
    const view = render(<Harness rows={few} selectedId={null} />);
    const unpin = () => view.container.querySelector<HTMLButtonElement>(`[aria-label="Unpin ${few[2]!.issue.title}"]`);
    await waitFor(() => expect(unpin()?.disabled).toBe(false));

    const mountedOnce = () => {
      const ids = [...view.container.querySelectorAll<HTMLElement>('[data-sidebar-item]')].map((row) => row.dataset.sidebarItem!);
      expect(ids.length).toBe(new Set(ids).size);
    };
    fireEvent.click(unpin()!);
    mountedOnce();
    await motion.finish();
    await waitFor(() => expect(unpin()).toBeNull());
    mountedOnce();
    expect(view.container.querySelectorAll('.sidebar-tree__row[inert]')).toHaveLength(0);
  });

  it('folds at once when the user prefers reduced motion', async () => {
    fakeAnimations();
    window.matchMedia = vi.fn((query: string) => ({ matches: query.includes('reduce'), media: query }) as MediaQueryList);
    const view = render(<Harness rows={rows} selectedId={null} />);
    await waitFor(() => expect(disclosure(view.container)).toBeTruthy());
    fireEvent.click(disclosure(view.container));
    expect(motionRows(view.container)).toBe(0);
    expect(view.container.querySelectorAll(`[data-sidebar-item^="${fixture.repos[0]!.repo_id}:"]`)).toHaveLength(0);
  });
});

/** The mounted rows below the Projects header in tree order: a project node, an item by its id, or a Show more row. */
function layout(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>('[data-tree-index]')]
    .filter((row) => !(row.classList.contains('sidebar-tree__row--section') && attr(row, 'aria-level') === 1))
    .sort((left, right) => Number(left.dataset.treeIndex) - Number(right.dataset.treeIndex))
    .map((row) => (row.classList.contains('sidebar-tree__row--section') ? 'section'
      : row.classList.contains('sidebar-tree__row--more') ? 'more'
        : row.querySelector<HTMLElement>('[data-sidebar-item]')!.dataset.sidebarItem!));
}

/** The items each section shows, in tree order, and whether a Show more row follows them. */
function sectionsShown(container: HTMLElement): { items: number; more: boolean }[] {
  const sections: { items: number; more: boolean }[] = [];
  for (const row of layout(container)) {
    if (row === 'section') sections.push({ items: 0, more: false });
    else if (row === 'more') sections.at(-1)!.more = true;
    else sections.at(-1)!.items += 1;
  }
  return sections;
}

const showMore = (container: HTMLElement, index = 0) => fireEvent.click(container.querySelectorAll<HTMLElement>('.sidebar-tree__row--more button')[index]!);

describe('sidebar groupings capped by the group limit', () => {
  const fixture = sidebarScaleFixture(ROW_COUNT);
  const rows = rowsOf(fixture.repos);
  const largest = fixture.repos[0]!;

  it('shows the limit of a group of thousands, so the next group header follows within limit + 2 rows', async () => {
    expect(largest.issues.length).toBeGreaterThan(2000);
    const view = render(<Harness rows={rows} selectedId={null} limit={LIMIT} />);
    await waitFor(() => expect(layout(view.container).length).toBeGreaterThan(0));
    const order = layout(view.container);
    expect(order.slice(0, LIMIT + 3)).toEqual(['section', ...order.slice(1, LIMIT + 1), 'more', 'section']);
    expect(order.slice(1, LIMIT + 1).every((id) => id.startsWith(`${largest.repo_id}:`))).toBe(true);
  });

  it('shows one more limit per Show more, leaving other groups, and keeps it through a refetch and a remount but not a reload', async () => {
    const view = render(<Harness rows={rows} selectedId={null} limit={LIMIT} />);
    await waitFor(() => expect(sectionsShown(view.container).length).toBeGreaterThan(2));
    showMore(view.container);
    await waitFor(() => expect(sectionsShown(view.container)[0]).toEqual({ items: 2 * LIMIT, more: true }));
    expect(sectionsShown(view.container)[1]).toEqual({ items: LIMIT, more: true });
    expect(document.activeElement?.closest('[data-sidebar-item]')?.getAttribute('data-sidebar-item'))
      .toBe(layout(view.container)[LIMIT + 1]);

    view.rerender(<Harness rows={[...rows]} selectedId={null} limit={LIMIT} />);
    expect(sectionsShown(view.container)[0]).toEqual({ items: 2 * LIMIT, more: true });

    view.unmount();
    const remounted = render(<Harness rows={rows} selectedId={null} limit={LIMIT} />);
    await waitFor(() => expect(sectionsShown(remounted.container)[0]).toEqual({ items: 2 * LIMIT, more: true }));
    remounted.unmount();

    resetSidebarDisclosure();
    const reloaded = render(<Harness rows={rows} selectedId={null} limit={LIMIT} />);
    await waitFor(() => expect(sectionsShown(reloaded.container)[0]).toEqual({ items: LIMIT, more: true }));
  });

  it('shows a selected row that lies beyond its group limit', async () => {
    const selected = itemId({ repo: largest, issue: largest.issues[100]! });
    const view = render(<Harness rows={rows} selectedId={selected} limit={LIMIT} />);
    await waitFor(() => expect(view.container.querySelector(`[data-sidebar-item="${selected}"]`)).toBeTruthy());
  });

  it('shows every match while searching and returns to the disclosed rows after', async () => {
    const matches = rows.filter((row) => row.repo.repo_id === largest.repo_id).slice(0, 4 * LIMIT);
    const view = render(<Harness rows={rows} selectedId={null} limit={LIMIT} />);
    await waitFor(() => expect(sectionsShown(view.container).length).toBeGreaterThan(0));
    showMore(view.container);
    await waitFor(() => expect(sectionsShown(view.container)[0]!.items).toBe(2 * LIMIT));

    view.rerender(<Harness rows={matches} selectedId={null} limit={LIMIT} searching />);
    await waitFor(() => expect(sectionsShown(view.container)).toEqual([{ items: 4 * LIMIT, more: false }]));

    view.rerender(<Harness rows={rows} selectedId={null} limit={LIMIT} />);
    await waitFor(() => expect(sectionsShown(view.container)[0]).toEqual({ items: 2 * LIMIT, more: true }));
  });
});

describe('which sections the group limit caps', () => {
  type Row = { id: string };
  const items = (prefix: string, count: number): Row[] => Array.from({ length: count }, (_, index) => ({ id: `${prefix}${index}` }));
  const group = (key: string, rows: Row[], projectId: string | null = null): SidebarGroupSection<Row> => (
    projectId === null
      ? { kind: 'group', key, label: key, groupBy: 'field:status', value: key, rows }
      : { kind: 'group', key, label: key, groupBy: 'project', value: projectId, rows });
  const grouping = (...groups: SidebarGroupSection<Row>[]): SidebarArrangedSection<Row> => ({
    kind: 'grouping', key: 'grouping:project', groupBy: 'project', label: 'Projects', groups,
  });
  const rest = (rows: Row[], heading: 'ungrouped' | 'entities' | null = 'ungrouped'): SidebarArrangedSection<Row> => ({ kind: 'rest', key: 'rest', heading, rows });
  const flatten = (sections: SidebarArrangedSection<Row>[], options: {
    nested?: (row: Row) => ReturnType<NonNullable<Parameters<typeof flattenSidebarTree<Row>>[0]['nested']>>;
    paging?: (section: SidebarItemSection<Row>) => SidebarSectionPaging | undefined;
    shown?: number;
    folded?: string[];
  } = {}) => flattenSidebarTree<Row>({
    sections, getId: (row) => row.id, expanded: (key) => !options.folded?.includes(key), leading: false, rowPx: 32, nested: options.nested, paging: options.paging,
    cap: { limit: LIMIT, shown: () => options.shown ?? LIMIT },
  });
  const itemCount = (rows: ReturnType<typeof flatten>, key: string) => rows.filter((row) => row.kind === 'item' && row.section.key === key).length;

  it('shows every row of a group that would hide only one', () => {
    const rows = flatten([grouping(group('g', items('g', LIMIT + 1)))]);
    expect(itemCount(rows, 'g')).toBe(LIMIT + 1);
    expect(rows.some((row) => row.kind === 'more')).toBe(false);
  });

  it('never caps Pinned, a category, the ungrouped rows, or the rows nested under an item', () => {
    const many = 4 * LIMIT;
    const rows = flatten([
      { kind: 'pinned', key: 'pinned', rows: items('p', many) },
      { kind: 'category', key: 'category:c', categoryId: 'c', label: 'C', rows: items('c', many) },
      rest(items('r', many)),
    ], { nested: (row) => (row.id === 'r0' ? { foldKey: 'r0', nodes: items('n', many).map((node) => ({ key: node.id, render: () => null })) } : undefined) });
    expect([itemCount(rows, 'pinned'), itemCount(rows, 'category:c'), itemCount(rows, 'rest')]).toEqual([many, many, many]);
    expect(rows.filter((row) => row.kind === 'node')).toHaveLength(many);
    expect(rows.some((row) => row.kind === 'more')).toBe(false);
  });

  it('separates top-level sections by twice the space between group nodes', () => {
    const rows = flatten([
      { kind: 'pinned', key: 'pinned', rows: items('p', 2) },
      { kind: 'category', key: 'category:c', categoryId: 'c', label: 'C', rows: items('c', 2) },
      grouping(group('g', items('g', 2)), group('h', items('h', 2))),
      rest(items('r', 2)),
    ]);
    const gaps = rows.filter((row) => row.gap > 0).map((row) => [row.key, row.gap]);
    const groupGap = gaps.find(([key]) => key === 'h')![1] as number;
    expect(groupGap).toBeGreaterThan(0);
    expect(gaps).toEqual([['category:c', 2 * groupGap], ['grouping:project', 2 * groupGap], ['h', groupGap], ['rest', 2 * groupGap]]);
    rows.forEach((row, index) => { if (index > 0) expect(row.start).toBe(rows[index - 1]!.start + rows[index - 1]!.size); });
  });

  it('places the grouping header, its group nodes, their items and the Ungrouped items in the tree', () => {
    const rows = flatten([
      { kind: 'pinned', key: 'pinned', rows: items('p', 1) },
      grouping(group('project:a', items('a', 2), 'a'), group('field:x', items('x', 1))),
      rest(items('r', 3)),
    ]);
    const place = (key: string) => {
      const row = rows.find((candidate) => candidate.key === key)!;
      return [row.level, row.posInSet, row.setSize, row.parentKey, row.indent];
    };
    expect(place('grouping:project')).toEqual([1, 2, 3, null, 0]);
    expect(place('field:x')).toEqual([2, 2, 2, 'grouping:project', 0]);
    expect(place('project:a/a1')).toEqual([3, 2, 2, 'project:a', 1]);
    expect(place('field:x/x0')).toEqual([3, 1, 1, 'field:x', 1]);
    expect(place('rest')).toEqual([1, 3, 3, null, 0]);
    expect(place('rest/r2')).toEqual([2, 3, 3, 'rest', 0]);
  });

  it('lists ungrouped items at the top level when they have no header', () => {
    const rows = flatten([rest(items('r', 2), null)]);
    expect(rows.map((row) => [row.kind, row.level, row.posInSet, row.setSize])).toEqual([['item', 1, 1, 2], ['item', 1, 2, 2]]);
  });

  it('hides every group node when the grouping header is folded, and unfolds it to reveal an item in a group', () => {
    const sections = [grouping(group('g', items('g', 2)), group('h', items('h', 2))), rest(items('r', 1))];
    expect(flatten(sections, { folded: ['grouping:project'] }).map((row) => row.key)).toEqual(['grouping:project', 'rest', 'rest/r0']);
    expect(sidebarTreePath({ sections, getId: (row) => row.id }, 'h1')?.foldKeys).toEqual(['grouping:project', 'h']);
    expect(sidebarTreePath({ sections, getId: (row) => row.id }, 'r0')?.foldKeys).toEqual(['rest']);
  });

  it('asks a paged section for a page only once Show more passes the rows it holds', () => {
    const paging = { total: 100, loading: false, onShowMore: () => undefined };
    const section = rest(items('r', 2 * LIMIT));
    const more = (shown: number) => flatten([section], { paging: () => paging, shown }).find((row) => row.kind === 'more')!;
    expect(more(LIMIT)).toMatchObject({ next: 2 * LIMIT, fetch: false });
    expect(more(2 * LIMIT)).toMatchObject({ next: 3 * LIMIT, fetch: true });
  });
});
