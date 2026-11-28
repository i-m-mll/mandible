/**
 * The Issues sidebar, built from the shared sidebar exactly as `ui/src/views/issues.tsx` builds it, over the scale
 * fixture. `scripts/bench-sidebar-browser.ts` loads it in headless Chromium and drives `window.sidebarBench`.
 */
import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';

import '../../ui/src/style.css';
import { SidebarArrangedList, useSidebarArrangement } from '../../ui/src/components/shared/SidebarArrangement';
import { arrangeSidebarItems } from '../../ui/src/components/shared/sidebar-arrangement';
import { flattenSidebarTree } from '../../ui/src/components/shared/sidebar-tree';
import { useSidebarFold } from '../../ui/src/components/shared/sidebar-fold';
import { SidebarItemBadge, SidebarItemRow } from '../../ui/src/components/shared/SidebarItemRow';
import { issueState } from '../../ui/src/components/shared/status';
import { useEntityQuery } from '../../ui/src/components/shared/EntityFilterMenu';
import { renderInlineMarkdown, stripMarkdownText } from '../../ui/src/lib/markdown';
import { matchesEntityFilter, parseEntityFilter } from '../../ui/src/query/entity-filter';
import { sortEntityRows } from '../../ui/src/query/entity-sort';
import { ISSUE_DECLARATION, type IssueRow } from '../../ui/src/types/entity-metadata';
import { StatusIndicator } from '@window-shell/react/indicators';
import { sidebarScaleFixture } from '../../test/helpers/sidebar-scale-fixture';

const params = new URLSearchParams(window.location.search);
const fixture = sidebarScaleFixture(Number(params.get('n')));
/** `search` matches every row by its project name, which lifts the group cap and shows every row of every section. */
const INITIAL_FILTER = params.get('layout') === 'search' ? 'status:all project' : 'status:all';

const itemId = (row: IssueRow) => `${row.repo.repo_id}:${row.issue.id}`;
const projectNames = new Map(fixture.repos.map((repo) => [repo.project_id!, repo.repo_name]));
const projectLabel = (id: string) => projectNames.get(id) ?? id;
const projectsOf = (row: IssueRow) => [row.repo.project_id!, ...fixture.extraProjects.get(itemId(row)) ?? []];
const rowLabel = (row: IssueRow) => stripMarkdownText(row.issue.title);
const allRows: IssueRow[] = fixture.repos
  .flatMap((repo) => repo.issues.map((issue) => ({ issue, repo })))
  .sort((left, right) => Date.parse(right.issue.created_at) - Date.parse(left.issue.created_at));

type Section = { key: string; size: number };
type Probe = { ready: boolean; filter(value: string): void; largestSection: string | null; motionSection: Section | null };
const probe: Probe = { ready: false, filter: () => undefined, largestSection: null, motionSection: null };

function IssuesSidebar() {
  const [filter, setFilter] = useState(INITIAL_FILTER);
  const [selected, setSelected] = useState<string | null>(null);
  const query = useEntityQuery(ISSUE_DECLARATION, filter, allRows, projectLabel);
  const searching = Boolean(query.filter.text.trim());
  const items = useMemo(() => {
    const parsed = parseEntityFilter(query.model, filter);
    return allRows.filter((row) => matchesEntityFilter(query.model, parsed, row));
  }, [query.model, filter]);
  const fold = useSidebarFold('issues', searching);
  const arrangement = useSidebarArrangement<IssueRow>({
    view: 'issues',
    declaration: ISSUE_DECLARATION,
    rows: items,
    getId: itemId,
    projects: projectsOf,
    projectLabel,
    rowLabel,
    searching,
    filtered: filter !== INITIAL_FILTER,
  });
  const showRepoLabels = arrangement.groupBy !== 'project';
  useEffect(() => {
    probe.ready = arrangement.order.ready;
    probe.filter = setFilter;
    const largest = (sections: readonly typeof arrangement.sections[number][]) => sections
      .filter((section) => section.kind === 'group' && section.projectId !== null)
      .reduce<Section | null>((best, section) => (
        best && best.size >= section.rows.length ? best : { key: section.key, size: section.rows.length }
      ), null);
    probe.largestSection = largest(arrangement.sections)?.key ?? null;
    // A section with rows below it, so its header can sit at the top of the viewport and its rows fill it.
    probe.motionSection = largest(arrangement.sections.slice(0, -1));
  });

  return (
    <SidebarArrangedList
      ariaLabel="Issues"
      className="issues-list"
      arrangement={arrangement}
      fold={fold}
      selectedId={selected}
      onSelect={(item) => setSelected(itemId(item))}
      renderRow={(item, place) => {
        const title = stripMarkdownText(item.issue.title);
        return (
          <SidebarItemRow
            key={place.key}
            ariaCurrent={selected === itemId(item) ? 'true' : undefined}
            label={title}
            content={<span dangerouslySetInnerHTML={{ __html: renderInlineMarkdown(item.issue.title) }} />}
            itemId={itemId(item)}
            selectionLabel={title}
            selected={selected === itemId(item)}
            onSelect={() => setSelected(itemId(item))}
            leading={<StatusIndicator entry={issueState(item.issue.status, item.issue.resolution)} display="icon" />}
            badges={showRepoLabels ? <SidebarItemBadge>{item.repo.repo_name}</SidebarItemBadge> : undefined}
            actions={place.actions()}
            reorder={place.reorder}
            drag={place.drag}
          />
        );
      }}
    />
  );
}

const longTasks: number[] = [];
new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) longTasks.push(entry.duration);
}).observe({ type: 'longtask', buffered: true });

/** Resolves after the next frame has been produced: a task queued from its animation frame runs after its paint. */
function nextFrame(): Promise<number> {
  return new Promise((resolve) => requestAnimationFrame(() => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => resolve(performance.now());
    channel.port2.postMessage(null);
  }));
}

async function until(condition: () => boolean, description: string, deadlineMs = 40_000): Promise<number> {
  const deadline = performance.now() + deadlineMs;
  for (;;) {
    const at = await nextFrame();
    if (condition()) return at;
    if (at > deadline) throw new Error(`${description} did not happen within ${deadlineMs} ms (${mountedRows()} rows mounted)`);
  }
}

const scroller = () => document.querySelector<HTMLElement>('.sidebar-tree')!;
const mountedRows = () => document.querySelectorAll('[data-sidebar-item]').length;
const mountedTreeRows = () => document.querySelectorAll('.sidebar-tree__row').length;
const moving = () => document.querySelector('[data-motion-key]') !== null;

/** Scrolls a section's header into view, as a user would, and returns its disclosure. */
async function sectionDisclosure(key: string, block: ScrollLogicalPosition): Promise<() => HTMLButtonElement> {
  const largest = `sidebar-${key.replace(/[^A-Za-z0-9_-]/g, '-')}-disclosure`;
  const disclosure = () => document.getElementById(largest) as HTMLButtonElement;
  const element = scroller();
  element.scrollTop = 0;
  await nextFrame();
  while (!disclosure()) {
    if (element.scrollTop + element.clientHeight >= element.scrollHeight - 1) throw new Error(`${largest} never mounted`);
    element.scrollTop += element.clientHeight;
    await nextFrame();
  }
  disclosure().scrollIntoView({ block });
  await nextFrame();
  return disclosure;
}

/**
 * Runs `act`, and again after `repeatAfter` frames if given, and samples every frame until the tree's motion ends: its
 * longest frame and the most rows mounted.
 */
async function sampleMotion(act: () => void, repeatAfter?: number) {
  await until(() => !moving(), 'A previous motion ending', 5_000);
  const before = longTasks.length;
  let previous = await nextFrame();
  act();
  // React commits a click's update in a microtask.
  await Promise.resolve();
  let frames = 0;
  let worstFrameMs = 0;
  let mostMounted = mountedTreeRows();
  while (moving()) {
    if (frames === repeatAfter) act();
    const at = await nextFrame();
    worstFrameMs = Math.max(worstFrameMs, at - previous);
    mostMounted = Math.max(mostMounted, mountedTreeRows());
    previous = at;
    frames += 1;
    if (frames > 600) throw new Error('The motion did not end within 600 frames');
  }
  return { frames, worstFrameMs: ms(worstFrameMs), mostMounted, longTasks: longTasks.slice(before).map(ms) };
}
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const ms = (value: number) => Math.round(value * 10) / 10;

async function timed(act: () => void): Promise<{ ms: number; longTasks: number[] }> {
  await nextFrame();
  const before = longTasks.length;
  const start = performance.now();
  act();
  const end = await nextFrame();
  return { ms: ms(end - start), longTasks: longTasks.slice(before).map(ms) };
}

const bench = {
  rows: allRows.length,

  async mount() {
    const start = performance.now();
    createRoot(document.getElementById('sidebar')!).render(<IssuesSidebar />);
    const firstPaint = await until(() => mountedRows() > 0, 'First paint of rows');
    const settled = await until(() => probe.ready, 'Loading the sidebar order', 5_000);
    return {
      rowsToFirstPaintMs: ms(firstPaint - start),
      settledMs: ms(settled - start),
      mountedRows: mountedRows(),
      longTasks: longTasks.map(ms),
      viewportPx: scroller().clientHeight,
      scrollHeightPx: scroller().scrollHeight,
    };
  },

  async fold() {
    const disclosure = await sectionDisclosure(probe.largestSection!, 'nearest');
    const label = disclosure().getAttribute('aria-label');
    const collapse = await timed(() => disclosure().click());
    const mountedFolded = mountedRows();
    const expand = await timed(() => disclosure().click());
    return { section: label, collapse, expand, mountedFolded };
  },

  /** Folds, unfolds, and folds and unfolds again mid-motion, a large section at the top of the viewport. */
  async motion() {
    const { key, size } = probe.motionSection!;
    const disclosure = await sectionDisclosure(key, 'start');
    const collapse = await sampleMotion(() => disclosure().click());
    const expand = await sampleMotion(() => disclosure().click());
    const interrupted = await sampleMotion(() => disclosure().click(), 4);
    return { sectionRows: size, collapse, expand, interrupted };
  },

  async select() {
    const row = (index: number) => document.querySelectorAll<HTMLButtonElement>('[data-sidebar-item]')[index]!;
    const first = await timed(() => row(10).click());
    const second = await timed(() => row(11).click());
    return { first, second };
  },

  async scroll(stepPx: number) {
    const element = scroller();
    element.scrollTop = 0;
    await nextFrame();
    const before = longTasks.length;
    const start = performance.now();
    let previous = start;
    let worstFrameMs = 0;
    let frames = 0;
    while (element.scrollTop + element.clientHeight < element.scrollHeight - 1) {
      element.scrollTop += stepPx;
      const at = await nextFrame();
      worstFrameMs = Math.max(worstFrameMs, at - previous);
      previous = at;
      frames += 1;
    }
    const tasks = longTasks.slice(before);
    element.scrollTop = 0;
    await nextFrame();
    return {
      stepPx,
      frames,
      totalMs: ms(previous - start),
      worstFrameMs: ms(worstFrameMs),
      longTaskCount: tasks.length,
      longestTaskMs: ms(Math.max(0, ...tasks)),
    };
  },

  async keystroke() {
    const result = await timed(() => probe.filter(`${INITIAL_FILTER} a`));
    return { ...result, mountedRows: mountedRows() };
  },

  arrange(iterations: number) {
    const sort = ISSUE_DECLARATION.defaultSort;
    const pinnedIds = fixture.sidebarOrder.pins.issues ?? [];
    const categories = fixture.sidebarOrder.categories.issues ?? [];
    const sortTimes: number[] = [];
    const arrangeTimes: number[] = [];
    const flattenTimes: number[] = [];
    for (let k = 0; k < iterations; k += 1) {
      const t0 = performance.now();
      const sorted = sortEntityRows(ISSUE_DECLARATION, sort, allRows);
      const t1 = performance.now();
      const sections = arrangeSidebarItems({
        rows: sorted,
        getId: itemId,
        pinnedIds,
        categories,
        groupBy: 'project',
        projects: projectsOf,
        fields: ISSUE_DECLARATION.fields as never,
        projectOrder: fixture.sidebarOrder.projectOrder,
        projectLabel,
      });
      const t2 = performance.now();
      flattenSidebarTree({ sections, getId: itemId, expanded: () => true, leading: false });
      const t3 = performance.now();
      sortTimes.push(t1 - t0);
      arrangeTimes.push(t2 - t1);
      flattenTimes.push(t3 - t2);
    }
    const total = sortTimes.map((value, index) => value + arrangeTimes[index]! + flattenTimes[index]!);
    return {
      iterations,
      sortMs: ms(median(sortTimes)),
      arrangeMs: ms(median(arrangeTimes)),
      flattenMs: ms(median(flattenTimes)),
      totalMs: ms(median(total)),
    };
  },
};

declare global {
  interface Window { sidebarBench: typeof bench }
}
window.sidebarBench = bench;
