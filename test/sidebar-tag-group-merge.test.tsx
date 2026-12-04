// @vitest-environment jsdom
// A sidebar grouped by Tag merges and renames a tag from its group header, and the view's state follows the tag.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from './helpers/dom.js';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import * as api from '../ui/src/api';
import { useEntityQuery } from '../ui/src/components/shared/EntityFilterMenu';
import { SidebarArrangedList, useSidebarArrangement } from '../ui/src/components/shared/SidebarArrangement';
import { useSidebarFold } from '../ui/src/components/shared/sidebar-fold';
import { SidebarItemRow } from '../ui/src/components/shared/SidebarItemRow';
import { queryClient } from '../ui/src/query/client';
import { tagField, type EntityDeclaration } from '../ui/src/types/entity-metadata';

type Row = { id: string; tags: string[] };

const DECLARATION: EntityDeclaration<Row> = {
  entity: 'task',
  fields: [tagField((row) => row.tags)],
  search: (row) => [row.id],
  naturalOrder: 'Order',
  defaultSort: 'natural',
  defaultGroupBy: 'field:tag',
};

function Harness({ rows }: { rows: Row[] }) {
  const [query, setQuery] = useState('tag:perf');
  useEntityQuery(DECLARATION, query, rows, undefined, setQuery);
  const fold = useSidebarFold('tasks', false);
  const arrangement = useSidebarArrangement<Row>({
    view: 'tasks', declaration: DECLARATION, rows, getId: (row) => row.id, projectLabel: (id) => id,
    rowLabel: (row) => row.id, searching: false, filtered: false,
  });
  return (
    <>
      <output data-testid="query">{query}</output>
      <SidebarArrangedList ariaLabel="Tasks" selectedId={null} arrangement={arrangement} fold={fold}
        renderRow={(row, place) => (
          <SidebarItemRow key={place.key} label={row.id} selectionLabel={`Select ${row.id}`} onSelect={() => undefined} actions={place.actions()} />
        )} />
    </>
  );
}

let aliases: { alias: string; tag: string }[];

beforeEach(() => {
  aliases = [];
  vi.spyOn(api, 'getSidebarOrderPreference').mockResolvedValue({
    version: 1, key: 'sidebar_order', revision: 1,
    value: { pins: {}, briefingTopLevelIds: null, projectOrder: [], categories: {}, sorts: {} },
  });
  vi.spyOn(api, 'getTagVocabulary').mockImplementation(async () => ({
    tags: [{ tag: 'perf', count: 2 }, { tag: 'ui', count: 1 }], aliases,
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  queryClient.clear();
  window.localStorage.clear();
});

async function openGroupCommand(group: string, command: string) {
  fireEvent.click(screen.getByRole('button', { name: `Actions for ${group}` }));
  fireEvent.click(await screen.findByRole('menuitem', { name: command }));
}

it('renames a tag group, keeping its fold state and moving the Tag filter to the new name', async () => {
  const merge = vi.spyOn(api, 'mergeTags').mockImplementation(async (from, into) => {
    aliases = [{ alias: from, tag: into }];
    return { from, into };
  });
  const view = render(<Harness rows={[{ id: 'a', tags: ['perf'] }, { id: 'b', tags: ['perf', 'ui'] }]} />);
  await screen.findByRole('button', { name: 'Select a' });
  fireEvent.click(screen.getByRole('button', { name: 'perf' }));
  expect(screen.queryByRole('button', { name: 'Select a' })).toBeNull();

  await openGroupCommand('perf', 'Rename perf');
  const input = await screen.findByRole('textbox', { name: 'Rename perf' });
  fireEvent.change(input, { target: { value: 'performance' } });
  fireEvent.submit(input.closest('form')!);
  await waitFor(() => expect(merge).toHaveBeenCalledWith('perf', 'performance'));

  act(() => view.rerender(<Harness rows={[{ id: 'a', tags: ['performance'] }, { id: 'b', tags: ['performance', 'ui'] }]} />));
  await waitFor(() => expect(screen.getByTestId('query').textContent).toBe('tag:performance'));
  expect(screen.getByRole('button', { name: 'performance' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Select a' })).toBeNull();
});

it('merges a tag group into a chosen existing tag', async () => {
  const merge = vi.spyOn(api, 'mergeTags').mockImplementation(async (from, into) => ({ from, into }));
  render(<Harness rows={[{ id: 'a', tags: ['perf'] }, { id: 'b', tags: ['ui'] }]} />);
  await screen.findByRole('button', { name: 'Select a' });

  await openGroupCommand('perf', 'Merge perf into');
  const choice = await screen.findByRole('combobox', { name: 'Merge perf into' });
  fireEvent.click(choice);
  const listbox = await screen.findByRole('listbox', { name: 'Merge perf into' });
  expect(within(listbox).queryByRole('option', { name: /perf/ })).toBeNull();
  fireEvent.click(within(listbox).getByRole('option', { name: /ui/ }));
  await waitFor(() => expect(merge).toHaveBeenCalledWith('perf', 'ui'));
});
