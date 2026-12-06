// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from './helpers/dom.js';
import { treeBranch } from './helpers/sidebar-tree';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as api from '../ui/src/api';
import type { BriefingBundle, BriefingGroup } from '../ui/src/api';
import { CollectionsSidebar } from '../ui/src/views/feedback/CollectionsSidebar';
import type { FeedbackCollection } from '../ui/src/views/feedback/collection-model';
import {
  BRIEFING_VIEW_STATE_KEY, briefingSubgroupKey,
  useBriefingCollectionViewState,
} from '../ui/src/views/feedback/collection-view-state';

const rows: FeedbackCollection[] = ['One', 'Two', 'Three'].map((label, index) => ({
  id: `briefing:${index}`, collectionId: String(index), label,
  unansweredDirectiveCount: 0, latestRoundId: `round-${index}`, createdAt: 1, updatedAt: 1, projectIds: [],
}));
const bundle = (id: string, name = 'Skills', position = 0): BriefingBundle => ({
  id, name: id, createdAt: 1, updatedAt: 1, members: [],
  layout: position === 0
    ? [{ kind: 'subgroup', name, members: [{ kind: 'briefing', briefing: rows[0], source: null }] }]
    : [{ kind: 'briefing', briefing: rows[1], source: null }, { kind: 'subgroup', name, members: [{ kind: 'briefing', briefing: rows[2], source: null }] }],
});
const group = (current: BriefingBundle, id = 'policy'): BriefingGroup => ({
  id, key: id, name: id, current, updates: [], destinations: [], destinationHistory: [], createdAt: 1, updatedAt: 1,
});
function Harness({ groups, bundles = [], loaded = true }: { groups: BriefingGroup[]; bundles?: BriefingBundle[]; loaded?: boolean }) {
  const [viewState, setViewState] = useBriefingCollectionViewState();
  return <CollectionsSidebar collections={rows} groups={groups} bundles={bundles} confirmedLoaded={loaded}
    selectedCollectionId={null} viewState={viewState} setViewState={setViewState} onSelect={() => {}} />;
}
const saved = () => JSON.parse(window.localStorage.getItem('mandible.sidebar.fold:v1:briefing') ?? '{}');
const skills = `subgroup:${briefingSubgroupKey('policy', 'Skills')}`;
const storageDescriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
beforeEach(() => {
  const values = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    clear: () => values.clear(),
  } });
  vi.spyOn(api, 'getSidebarOrderPreference').mockResolvedValue({
    version: 1, key: 'sidebar_order', value: { pins: {}, briefingTopLevelIds: null, projectOrder: [], categories: {}, sorts: {} }, revision: 0,
  });
});
afterEach(() => {
  cleanup(); vi.restoreAllMocks();
  if (storageDescriptor) Object.defineProperty(window, 'localStorage', storageDescriptor);
});

it('keeps the last disclosure choice across replacement, reordering, search, and remount', async () => {
  const first = group(bundle('base-one'));
  const next = group(bundle('base-two', 'Skills', 1));
  const view = render(<Harness groups={[first]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Collapse Skills' }));
  await waitFor(() => expect(saved()[skills]).toBe(false));
  view.rerender(<Harness groups={[next]} />);
  expect(screen.getByRole('button', { name: 'Expand Skills' }).getAttribute('aria-expanded')).toBe('false');
  // Searching reveals matches without changing the stored choice.
  const search = screen.getByRole('combobox', { name: 'Search briefings' });
  fireEvent.input(search, { target: { value: 'Three' } });
  expect(screen.getByRole('button', { name: 'Collapse Skills' })).toBeTruthy();
  fireEvent.input(search, { target: { value: '' } });
  expect(screen.getByRole('button', { name: 'Expand Skills' })).toBeTruthy();
  view.unmount();
  const restored = render(<Harness groups={[next]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Expand Skills' }));
  await waitFor(() => expect(saved()[skills]).toBe(true));
  restored.unmount();
  render(<Harness groups={[group(bundle('base-three'))]} />);
  expect(screen.getByRole('button', { name: 'Collapse Skills' }).getAttribute('aria-expanded')).toBe('true');
});

it('scopes matching to the same parent and exact name', () => {
  window.localStorage.setItem(BRIEFING_VIEW_STATE_KEY, JSON.stringify({
    collapsedGroupSubgroupKeys: [briefingSubgroupKey('policy', 'Skills')],
  }));
  const view = render(<Harness groups={[group(bundle('one')), group(bundle('two'), 'other')]} />);
  const parent = (name: string) => treeBranch(screen.getByRole('button', { name }));
  expect(parent('policy').getByRole('button', { name: 'Expand Skills' })).toBeTruthy();
  expect(parent('other').getByRole('button', { name: 'Collapse Skills' })).toBeTruthy();
  view.rerender(<Harness groups={[group(bundle('three', 'skills'))]} />);
  expect(screen.getByRole('button', { name: 'Collapse skills' })).toBeTruthy();
  expect(briefingSubgroupKey('a:b', 'c')).not.toBe(briefingSubgroupKey('a', 'b:c'));
});

it('renders an ungrouped bundle as a folder node holding its members, folding and remembering its state', async () => {
  const standalone: BriefingBundle = {
    id: 'loose', name: 'Loose ends', createdAt: 1, updatedAt: 1, layout: [],
    members: [{ position: 0, briefing: rows[1], source: null }, { position: 1, briefing: rows[2], source: null }],
  };
  const view = render(<Harness groups={[]} bundles={[standalone]} />);
  const toggle = screen.getByRole('button', { name: 'Collapse Loose ends' });
  const node = treeBranch(toggle);
  expect(node.getAllByRole('button', { name: /Select briefing/ }).map((button) => button.getAttribute('aria-label')))
    .toEqual(['Select briefing Two', 'Select briefing Three']);
  // Members appear only inside their bundle; the unbundled briefing stays at the top level.
  expect(screen.getAllByRole('button', { name: 'Select briefing Two' })).toHaveLength(1);
  expect(screen.getByRole('button', { name: 'Select briefing One' }).closest('[role="treeitem"]')!.getAttribute('aria-level')).toBe('1');
  fireEvent.click(toggle);
  await waitFor(() => expect(saved()['bundle:loose']).toBe(false));
  expect(node.queryByRole('button', { name: 'Select briefing Two' })).toBeNull();
  view.unmount();
  render(<Harness groups={[]} bundles={[standalone]} />);
  expect(screen.getByRole('button', { name: 'Expand Loose ends' }).getAttribute('aria-expanded')).toBe('false');
});
