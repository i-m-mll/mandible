import { describe, expect, it } from 'vitest';

import type { SidebarCategory, SidebarOrderPreferenceValue, SidebarSectionSort } from '../ui/src/api';
import { pinsOf, reorderProjects } from '../ui/src/components/shared/SidebarArrangement';
import type { SidebarOrder } from '../ui/src/hooks/useSidebarOrderPreference';
import {
  arrangeSidebarItems,
  orderSidebarSections,
  placeInSidebarCategory,
  readSidebarViewOrder,
  resolveSidebarSectionOrder,
  withSidebarOrderChoice,
  sidebarRowSections,
  sidebarSectionLabel,
  type SidebarGroupBy,
} from '../ui/src/components/shared/sidebar-arrangement';
import type { EntitySort } from '../ui/src/query/entity-sort';
import type { EntityField } from '../ui/src/types/entity-metadata';

type Row = { id: string; projects: string[]; priority: string | null };

const rows: Row[] = [
  { id: 'a', projects: ['alpha'], priority: 'low' },
  { id: 'b', projects: [], priority: 'urgent' },
  { id: 'c', projects: ['beta', 'alpha'], priority: null },
  { id: 'd', projects: ['gamma'], priority: 'low' },
  { id: 'e', projects: ['beta'], priority: 'urgent' },
];

const priority: EntityField<Row> = {
  key: 'priority', label: 'Priority', type: 'enum', values: ['low', 'normal', 'urgent'], select: 'many',
  valueLabels: { low: 'Can wait', normal: 'Normal', urgent: 'Now' },
  filter: true, group: true, sort: true, value: (row) => row.priority,
};

function sections(
  groupBy: SidebarGroupBy,
  pinnedIds: string[] = [],
  projectOrder: string[] = [],
  categories: SidebarCategory[] = [],
  filtered = false,
  shown: Row[] = rows,
) {
  return arrangeSidebarItems({
    rows: shown,
    categories,
    filtered,
    getId: (row) => row.id,
    pinnedIds,
    groupBy,
    projects: (row) => row.projects,
    fields: [priority],
    projectOrder,
    projectLabel: (id) => id.toUpperCase(),
  });
}

function arrange(...args: Parameters<typeof sections>) {
  return sidebarRowSections(sections(...args)).map((section) => [section.key, section.rows.map((row) => row.id)]);
}

/** Each top-level header's label, with the labels of the group nodes under a grouping header. */
function headers(...args: Parameters<typeof sections>) {
  return sections(...args).map((section) => (section.kind === 'grouping'
    ? [section.label, section.groups.map((group) => group.label)]
    : sidebarSectionLabel(section, 'issues')));
}

describe('sidebar arrangement', () => {
  it('puts pins first in pin order, then projects in the shared order, then items with no project', () => {
    expect(arrange('project', ['e', 'a'], ['gamma', 'alpha'])).toEqual([
      ['pinned', ['e', 'a']],
      ['project:gamma', ['d']],
      ['project:alpha', ['c']],
      ['project:beta', ['c']],
      ['rest', ['b']],
    ]);
  });

  it('shows a project only where it has unpinned items', () => {
    expect(arrange('project', ['d'], ['gamma', 'beta']).map(([key]) => key))
      .toEqual(['pinned', 'project:beta', 'project:alpha', 'rest']);
  });

  it('groups an enum field in its declared order and leaves items with no value ungrouped', () => {
    expect(arrange('field:priority')).toEqual([
      ['field:priority:low', ['a', 'd']],
      ['field:priority:urgent', ['b', 'e']],
      ['rest', ['c']],
    ]);
  });

  it('shows a reported group with no row in it, for a field as for a project', () => {
    const reported = (groupBy: SidebarGroupBy, emptyGroups: string[]) => sidebarRowSections(arrangeSidebarItems({
      rows, getId: (row) => row.id, pinnedIds: ['a', 'd'], groupBy, projects: (row) => row.projects, fields: [priority],
      projectOrder: [], projectLabel: (id) => id, emptyGroups,
    })).map((section) => [section.key, section.rows.length]);
    expect(reported('field:priority', ['low'])).toContainEqual(['field:priority:low', 0]);
    expect(reported('project', ['gamma'])).toContainEqual(['project:gamma', 0]);
  });

  it('heads an enum group with the value\'s declared name', () => {
    expect(headers('field:priority')).toEqual([['Priority', ['Can wait', 'Now']], 'Ungrouped']);
  });

  it('heads the project nodes with Projects and the items with no project with Ungrouped', () => {
    expect(headers('project', ['e'])).toEqual(['Pinned', ['Projects', ['ALPHA', 'BETA', 'GAMMA']], 'Ungrouped']);
  });

  it('shows no grouping header without a group, and no Ungrouped section without an ungrouped item', () => {
    expect(headers('project', [], [], [], true, rows.filter((row) => row.id === 'b'))).toEqual([null]);
    expect(headers('project', [], [], [], true, rows.filter((row) => row.id === 'a'))).toEqual([['Projects', ['ALPHA']]]);
  });

  it('heads the ungrouped items with the entity plural under Group by None only when a section precedes them', () => {
    expect(headers('none', ['c'])).toEqual(['Pinned', 'Issues']);
    expect(headers('none')).toEqual([null]);
  });

  it('lists everything unpinned in one run when not grouped', () => {
    expect(arrange('none', ['c'])).toEqual([
      ['pinned', ['c']],
      ['rest', ['a', 'b', 'd', 'e']],
    ]);
  });

  const categories: SidebarCategory[] = [
    { id: 'later', label: 'Later', itemIds: ['d', 'a'] },
    { id: 'empty', label: 'Empty', itemIds: [] },
  ];

  it('puts categories after Pinned in the user order, taking their items out of the groups', () => {
    expect(arrange('project', ['a'], [], categories)).toEqual([
      ['pinned', ['a']],
      ['category:later', ['d']],
      ['category:empty', []],
      ['project:alpha', ['c']],
      ['project:beta', ['c', 'e']],
      ['rest', ['b']],
    ]);
  });

  it('shows an empty category while nothing narrows the rows, and only a matching one under a filter', () => {
    const matching = rows.filter((row) => row.id !== 'a');
    expect(arrange('none', [], [], categories, false, matching).map(([key]) => key))
      .toEqual(['category:later', 'category:empty', 'rest']);
    expect(arrange('none', [], [], categories, true, matching)).toEqual([
      ['category:later', ['d']],
      ['rest', ['b', 'c', 'e']],
    ]);
    expect(arrange('none', [], [], categories, true, rows.filter((row) => row.id === 'b')))
      .toEqual([['rest', ['b']]]);
  });

  it('moves an item between categories, keeping it in at most one', () => {
    const moved = placeInSidebarCategory(categories, 'd', 'empty');
    expect(moved.map((category) => [category.id, category.itemIds])).toEqual([['later', ['a']], ['empty', ['d']]]);
    expect(placeInSidebarCategory(moved, 'd', null).flatMap((category) => category.itemIds)).toEqual(['a']);
  });
});

describe('per-section sort', () => {
  const declaration = { fields: [priority], naturalOrder: 'Default', defaultSort: 'natural' as const };
  const sortRows: Row[] = [
    { id: 'r1', projects: ['alpha'], priority: 'low' },
    { id: 'r2', projects: ['alpha'], priority: 'urgent' },
    { id: 'r3', projects: ['beta'], priority: 'low' },
    { id: 'r4', projects: ['beta'], priority: 'urgent' },
    { id: 'r5', projects: [], priority: 'low' },
    { id: 'r6', projects: [], priority: 'urgent' },
  ];
  const ordered = (
    choices: Record<string, SidebarSectionSort>,
    viewSort: EntitySort,
    groupBy: SidebarGroupBy,
    pinnedIds: string[] = [],
  ) => {
    const sorts = readSidebarViewOrder(declaration, choices).sections;
    return Object.fromEntries(sidebarRowSections(orderSidebarSections(
      sections(groupBy, pinnedIds, ['alpha', 'beta'], [], false, sortRows),
      declaration,
      (key) => resolveSidebarSectionOrder(sorts, viewSort, groupBy, key),
    )).map((section) => [section.key, section.rows.map((row) => row.id)]));
  };

  it('reorders only the project whose sort is set', () => {
    expect(ordered({ 'project:beta': 'priority:desc' }, 'natural', 'project')).toEqual({
      'project:alpha': ['r1', 'r2'], 'project:beta': ['r4', 'r3'], rest: ['r5', 'r6'],
    });
  });

  it('applies the Projects header\'s sort to every project without its own, and not to the ungrouped items', () => {
    expect(ordered({ 'grouping:project': 'priority:desc', 'project:beta': 'priority:asc' }, 'natural', 'project')).toEqual({
      'project:alpha': ['r2', 'r1'], 'project:beta': ['r3', 'r4'], rest: ['r5', 'r6'],
    });
  });

  it('lets the view sort reach only sections with no choice of their own or of their header', () => {
    expect(ordered({ 'project:alpha': 'natural' }, 'priority:desc', 'project')).toEqual({
      'project:alpha': ['r1', 'r2'], 'project:beta': ['r4', 'r3'], rest: ['r6', 'r5'],
    });
  });

  it('keeps Pinned in pin order by default, sorts it on its own choice, and puts a new pin in sorted place', () => {
    expect(ordered({}, 'priority:asc', 'none', ['r4', 'r1']).pinned).toEqual(['r4', 'r1']);
    expect(ordered({ pinned: 'priority:asc' }, 'natural', 'none', ['r4', 'r1']).pinned).toEqual(['r1', 'r4']);
    expect(ordered({ pinned: 'priority:asc' }, 'natural', 'none', ['r4', 'r1', 'r3']).pinned).toEqual(['r1', 'r3', 'r4']);
  });

  it('writes the displayed pin order with the move applied, and makes Pinned manual, when a pin is dragged', () => {
    let value: SidebarOrderPreferenceValue = {
      pins: { issues: ['r4', 'r1', 'r3'] }, briefingTopLevelIds: null, projectOrder: [], categories: {},
      sorts: { issues: { pinned: 'priority:asc', rest: 'priority:desc' } },
    };
    const order: SidebarOrder = { value, ready: true, notice: null, patch: (update) => { value = update(value); }, reload: async () => {} };
    pinsOf(order, 'issues').reorder(['r1', 'r3', 'r4'], ['r3', 'r1', 'r4']);
    expect(value.pins.issues).toEqual(['r3', 'r1', 'r4']);
    expect(value.sorts.issues).toEqual({ rest: 'priority:desc' });
  });

  it('reads a sort the declaration no longer offers, or Manual outside Pinned, as no choice', () => {
    expect(readSidebarViewOrder(declaration, {
      pinned: 'manual', rest: 'manual', 'project:alpha': 'retired:asc', 'project:beta': 'priority:asc',
      view: 'retired:desc', 'groups:project': 'sideways',
    })).toEqual({ view: null, sections: { pinned: 'manual', 'project:beta': 'priority:asc' }, groups: {} });
  });

  it('lets a choice on the Projects header reorder every project, including one that had its own', () => {
    const stored = withSidebarOrderChoice(
      { 'grouping:project': 'priority:asc', 'project:beta': 'priority:asc', rest: 'priority:asc' },
      'grouping:project',
      'priority:desc',
    );
    expect(ordered(stored, 'natural', 'project')).toEqual({
      'project:alpha': ['r2', 'r1'], 'project:beta': ['r4', 'r3'], rest: ['r5', 'r6'],
    });
  });

  it('lets the view Sort reorder every section but Pinned, and keep the order of the groups', () => {
    const stored = withSidebarOrderChoice(
      { 'grouping:project': 'priority:asc', 'project:beta': 'priority:asc', rest: 'priority:asc', pinned: 'priority:asc', 'groups:project': 'name:desc' },
      'view',
      'priority:desc',
    );
    expect(stored).toEqual({ pinned: 'priority:asc', 'groups:project': 'name:desc', view: 'priority:desc' });
    expect(ordered(stored, 'priority:desc', 'project')).toEqual({
      'project:alpha': ['r2', 'r1'], 'project:beta': ['r4', 'r3'], rest: ['r6', 'r5'],
    });
  });

  it('orders the group nodes by name either way, and by the project order under Manual', () => {
    const groupKeys = (groupOrder: 'name:asc' | 'name:desc' | null) => sidebarRowSections(arrangeSidebarItems({
      rows, getId: (row) => row.id, pinnedIds: [], groupBy: 'project', projects: (row) => row.projects,
      projectOrder: ['gamma', 'alpha', 'beta'], projectLabel: (id) => id.toUpperCase(), groupOrder,
    })).map((section) => section.key);
    expect(groupKeys('name:asc')).toEqual(['project:alpha', 'project:beta', 'project:gamma', 'rest']);
    expect(groupKeys('name:desc')).toEqual(['project:gamma', 'project:beta', 'project:alpha', 'rest']);
    expect(groupKeys(null)).toEqual(['project:gamma', 'project:alpha', 'project:beta', 'rest']);
  });

  it('keeps the projects in the order shown, with the move applied, when one is dragged while sorted by name', () => {
    let value: SidebarOrderPreferenceValue = {
      pins: {}, briefingTopLevelIds: null, projectOrder: ['gamma', 'alpha', 'beta'], categories: {},
      sorts: { issues: { 'groups:project': 'name:asc' } },
    };
    const order: SidebarOrder = { value, ready: true, notice: null, patch: (update) => { value = update(value); }, reload: async () => {} };
    reorderProjects(order, 'issues', ['alpha', 'beta', 'gamma'], ['beta', 'alpha', 'gamma']);
    expect(value.sorts.issues).toEqual({});
    expect(sidebarRowSections(arrangeSidebarItems({
      rows, getId: (row) => row.id, pinnedIds: [], groupBy: 'project', projects: (row) => row.projects,
      projectOrder: value.projectOrder, projectLabel: (id) => id,
    })).map((section) => section.key)).toEqual(['project:beta', 'project:alpha', 'project:gamma', 'rest']);
  });
});
