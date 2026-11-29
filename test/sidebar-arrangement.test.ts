import { describe, expect, it } from 'vitest';

import type { SidebarCategory } from '../ui/src/api';
import {
  arrangeSidebarItems,
  placeInSidebarCategory,
  sidebarRowSections,
  sidebarSectionLabel,
  type SidebarGroupBy,
} from '../ui/src/components/shared/sidebar-arrangement';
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
