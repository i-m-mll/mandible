// @vitest-environment jsdom
// User categories in a view's sidebar: made and filled from a row's menu, saved in the per-user sidebar order, and
// shown empty only while nothing narrows the rows.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from './helpers/dom.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as api from '../ui/src/api';
import { __resetBrowserSessionForTests } from '../ui/src/client-auth-token';
import { SidebarArrangedList, useSidebarArrangement } from '../ui/src/components/shared/SidebarArrangement';
import { useSidebarFold } from '../ui/src/components/shared/sidebar-fold';
import { SidebarItemRow } from '../ui/src/components/shared/SidebarItemRow';
import type { EntityDeclaration } from '../ui/src/types/entity-metadata';

type Row = { id: string };

const DECLARATION: EntityDeclaration<Row> = {
  entity: 'task',
  fields: [],
  search: (row) => [row.id],
  naturalOrder: 'Order',
  defaultSort: 'natural',
};

function Harness({ rows, filtered }: { rows: Row[]; filtered: boolean }) {
  const fold = useSidebarFold('tasks', false);
  const arrangement = useSidebarArrangement<Row>({
    view: 'tasks',
    declaration: DECLARATION,
    rows,
    getId: (row) => row.id,
    projectLabel: (id) => id,
    rowLabel: (row) => row.id.toUpperCase(),
    searching: false,
    filtered,
  });
  return (
    <SidebarArrangedList
      ariaLabel="Tasks"
      selectedId={null}
      arrangement={arrangement}
      fold={fold}
      renderRow={(row, place) => (
        <SidebarItemRow
          key={place.key}
          label={row.id.toUpperCase()}
          selectionLabel={`Select ${row.id}`}
          onSelect={() => undefined}
          actions={place.actions()}
        />
      )}
    />
  );
}

afterEach(() => {
  cleanup();
  __resetBrowserSessionForTests();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

/** The rows of the tree section headed `label`, by their selection labels, or null when it is not shown. */
function section(label: string): string[] | null {
  const rows = screen.getAllByRole('treeitem');
  const start = rows.findIndex((row) => row.getAttribute('aria-level') === '1' && within(row).queryByRole('button', { name: label }));
  if (start < 0) return null;
  const end = rows.findIndex((row, index) => index > start && row.getAttribute('aria-level') === '1');
  return rows.slice(start + 1, end < 0 ? undefined : end).map((row) => row.querySelector('.sidebar-item-row__select')!.getAttribute('aria-label')!);
}

async function choose(menu: string, item: string) {
  fireEvent.click(screen.getByRole('button', { name: menu }));
  fireEvent.click(await screen.findByRole('menuitem', { name: item }));
}

describe('sidebar categories', () => {
  it('saves a category made from a row, and keeps it as an empty drop target until a filter hides it', async () => {
    vi.spyOn(api, 'getSidebarOrderPreference').mockResolvedValue({
      version: 1, key: 'sidebar_order', revision: 3,
      value: { pins: { tasks: ['a'] }, briefingTopLevelIds: null, projectOrder: [], categories: {}, sorts: {} },
    });
    const update = vi.spyOn(api, 'updateSidebarOrderPreference')
      .mockImplementation(async (value, revision) => ({ version: 1, key: 'sidebar_order', value, revision: revision + 1 }));
    vi.spyOn(window, 'prompt').mockReturnValue(' Later ');
    const rows = [{ id: 'a' }, { id: 'b' }];
    const view = render(<Harness rows={rows} filtered={false} />);
    await screen.findByRole('button', { name: 'Unpin A' });

    await choose('Actions for A', 'Move to new category…');
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    const saved = update.mock.calls[0][0];
    expect(saved.pins.tasks).toEqual([]);
    expect(saved.categories.tasks).toEqual([{ id: expect.any(String), label: 'Later', itemIds: ['a'] }]);
    expect(section('Later')).toEqual(['Select a']);

    await choose('Actions for A', 'Remove from Later');
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1][0].categories.tasks).toEqual([{ id: saved.categories.tasks![0].id, label: 'Later', itemIds: [] }]);
    expect(section('Later')).toEqual([]);

    act(() => view.rerender(<Harness rows={rows} filtered />));
    expect(section('Later')).toBeNull();

    await choose('Actions for B', 'Move B to Later');
    await waitFor(() => expect(section('Later')).toEqual(['Select b']));
    act(() => view.rerender(<Harness rows={[{ id: 'a' }]} filtered />));
    expect(section('Later')).toBeNull();
  });
});
