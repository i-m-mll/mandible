import { describe, expect, it } from 'vitest';

import { arrangeSidebarItems, type SidebarGroupBy } from '../ui/src/components/shared/sidebar-arrangement';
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
  filter: true, group: true, sort: true, value: (row) => row.priority,
};

function arrange(groupBy: SidebarGroupBy, pinnedIds: string[] = [], projectOrder: string[] = []) {
  return arrangeSidebarItems({
    rows,
    getId: (row) => row.id,
    pinnedIds,
    groupBy,
    projects: (row) => row.projects,
    fields: [priority],
    projectOrder,
    projectLabel: (id) => id.toUpperCase(),
  }).map((section) => [section.key, section.rows.map((row) => row.id)]);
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

  it('lists everything unpinned in one run when not grouped', () => {
    expect(arrange('none', ['c'])).toEqual([
      ['pinned', ['c']],
      ['rest', ['a', 'b', 'd', 'e']],
    ]);
  });
});
