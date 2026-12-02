// @vitest-environment jsdom
import { cleanup, fireEvent, screen, within } from './helpers/dom.js';
import { render } from './helpers/notice-test-render';
import { useRef, useState } from 'react';
import { afterEach, expect, it } from 'vitest';

import type { MandibleRequest } from '../ui/src/api';
import { EntityFilterMenu, useEntityQuery } from '../ui/src/components/shared/EntityFilterMenu';
import { entityQueryModel, toggleFieldValue } from '../ui/src/query/entity-filter';
import { useAnchoredMenu } from '../ui/src/hooks/useAnchoredMenu';
import { APPROVAL_DECLARATION } from '../ui/src/types/entity-metadata';

afterEach(cleanup);

const branches = Array.from({ length: 20 }, (_, index) => `feature/lane-${String(index).padStart(2, '0')}`);
const rows = branches.map((branch, index) => ({ id: `r${index}`, status: 'pending', type: 'merge', head_branch: branch, project_ids: [] }) as unknown as MandibleRequest);

function Harness({ initial = '' }: { initial?: string }) {
  const [query, setQuery] = useState(initial);
  const state = useEntityQuery(APPROVAL_DECLARATION, query, rows);
  return <><output data-testid="query">{query}</output><EntityFilterMenu state={state} query={query} onQueryChange={setQuery} /></>;
}

const model = entityQueryModel(APPROVAL_DECLARATION);
const query = () => screen.getByTestId('query').textContent;

it('offers a many-valued field through a combobox that narrows, selects by keyboard, and writes the buttons\' query', () => {
  render(<Harness />);
  expect(within(screen.getByRole('group', { name: 'Kind' })).getByRole('button', { name: 'Merge' })).toBeTruthy();
  const input = screen.getByRole('combobox', { name: 'Branch' });
  expect(input.getAttribute('aria-expanded')).toBe('false');

  fireEvent.change(input, { target: { value: 'lane-1' } });
  expect(input.getAttribute('aria-expanded')).toBe('true');
  const listbox = screen.getByRole('listbox', { name: 'Branch' });
  expect(input.getAttribute('aria-controls')).toBe(listbox.id);
  expect(within(listbox).getAllByRole('option').map(option => option.textContent)).toEqual(branches.filter(branch => branch.includes('lane-1')));

  fireEvent.keyDown(input, { key: 'ArrowDown' });
  const active = document.getElementById(input.getAttribute('aria-activedescendant')!);
  expect(active?.textContent).toBe('feature/lane-11');
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(query()).toBe(toggleFieldValue(model, '', 'branch', 'feature/lane-11'));
  expect(screen.getByRole('button', { name: 'Remove feature/lane-11' })).toBeTruthy();

  fireEvent.keyDown(input, { key: 'Escape' });
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(document.activeElement).toBe(input);

  fireEvent.click(screen.getByRole('button', { name: 'Remove feature/lane-11' }));
  expect(query()).toBe('');
});

it('keeps a field with few values as buttons', () => {
  const few = rows.slice(0, 3);
  function Few() {
    const [value, setValue] = useState('');
    const state = useEntityQuery(APPROVAL_DECLARATION, value, few);
    return <EntityFilterMenu state={state} query={value} onQueryChange={setValue} />;
  }
  render(<Few />);
  expect(screen.queryByRole('combobox', { name: 'Branch' })).toBeNull();
  expect(within(screen.getByRole('group', { name: 'Branch' })).getAllByRole('button')).toHaveLength(3);
});

function FilterPanel() {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const style = useAnchoredMenu({ open, anchorRef, menuRef, onDismiss: () => setOpen(false) });
  return <><button ref={anchorRef} onClick={() => setOpen(true)}>Filters</button>{open && <div ref={menuRef} role="dialog" popover="manual" className="app-anchored-menu" style={style}>
    <Harness />
  </div>}</>;
}

it('closes the combobox listbox before the filter panel that contains it on Escape', () => {
  render(<FilterPanel />);
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  const input = screen.getByRole('combobox', { name: 'Branch' });
  input.focus();
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(screen.getByRole('listbox')).toBeTruthy();
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(screen.getByRole('dialog')).toBeTruthy();
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
});
