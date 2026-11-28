// @vitest-environment jsdom
// Shared sidebar behaviour: a reorder never loses hidden or new rows, the
// durable order preference survives rejected, concurrent and stale writes, and
// keyboard and find-shortcut ownership stays with the control the user is in.

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from './helpers/dom.js';
import { useState, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as api from '../ui/src/api';
import { __resetBrowserSessionForTests } from '../ui/src/client-auth-token';
import { CommandRegistryProvider } from '../ui/src/commands';
import { SidebarGroupNode } from '../ui/src/components/shared/SidebarGroupNode';
import { SidebarItemRow } from '../ui/src/components/shared/SidebarItemRow';
import { useHiddenViewSidebars } from '../ui/src/view-sidebar-visibility';
import { SidebarSearchFilterHeader } from '../ui/src/components/shared/SidebarSearchFilterHeader';
import { mergeSidebarSubsetOrder, reconcileSidebarOrder } from '../ui/src/components/shared/sidebar-order';
import { useSidebarListNavigation } from '../ui/src/hooks/useSidebarListNavigation';
import { useSidebarOrderPreference } from '../ui/src/hooks/useSidebarOrderPreference';
import { useSidebarReorder } from '../ui/src/hooks/useSidebarReorder';

afterEach(() => {
  cleanup();
  __resetBrowserSessionForTests();
  vi.restoreAllMocks();
});

function ReorderList() {
  const [ids, setIds] = useState(['a', 'b', 'c']);
  const reorder = useSidebarReorder({ ids, label: (id) => id.toUpperCase(), onCommit: setIds });
  return (
    <div data-testid="list" {...reorder.list}>
      {reorder.assistive}
      {ids.map((id) => (
        <SidebarItemRow
          key={id}
          label={id.toUpperCase()}
          selectionLabel={`Select ${id}`}
          onSelect={() => undefined}
          reorder={reorder.binding(id)}
        />
      ))}
    </div>
  );
}

function order(): string[] {
  return Array.from(screen.getByTestId('list').querySelectorAll<HTMLElement>('[data-sidebar-reorder-id]'))
    .map((row) => row.dataset.sidebarReorderId!);
}

function NavigableList() {
  const items = ['first', 'second', 'third'];
  const [selected, setSelected] = useState('first');
  const navigation = useSidebarListNavigation({
    items,
    getKey: (item) => item,
    selectedKey: selected,
    onSelect: setSelected,
  });
  return (
    <div>
      {items.map((item, index) => {
        const itemNavigation = navigation.getItemNavigationProps(item, index);
        return (
          <button
            key={item}
            ref={itemNavigation.ref}
            type="button"
            tabIndex={itemNavigation.tabIndex}
            aria-current={itemNavigation['aria-current']}
            onKeyDown={itemNavigation.onKeyDown}
          >
            {item}
          </button>
        );
      })}
    </div>
  );
}

function renderWithCommands(ui: JSX.Element) {
  return render(<CommandRegistryProvider overrides={{}}>{ui}</CommandRegistryProvider>);
}

function SearchHeader({ label, value = '' }: { label: string; value?: string }) {
  return (
    <SidebarSearchFilterHeader
      value={value}
      onValueChange={vi.fn()}
      placeholder={label}
      searchAriaLabel={label}
      clearAriaLabel={`Clear ${label}`}
    />
  );
}

function preference(value: api.SidebarOrderPreference['value'], revision: number): api.SidebarOrderPreference {
  return { version: 1, key: 'sidebar_order', value, revision };
}

describe('sidebar reorder', () => {
  it('reconciles newly available IDs and preserves hidden IDs while moving a visible subset', () => {
    expect(reconcileSidebarOrder(['a', 'b', 'c'], ['c', 'missing', 'a'])).toEqual(['c', 'a', 'b']);
    expect(mergeSidebarSubsetOrder(['a', 'hidden', 'b', 'c'], ['a', 'b', 'c'], ['c', 'a', 'b']))
      .toEqual(['c', 'hidden', 'a', 'b']);
  });

  it('moves with the keyboard while clamping the first and last positions', () => {
    render(<ReorderList />);
    const move = (id: string, key: string) =>
      fireEvent.keyDown(screen.getByRole('button', { name: `Select ${id}` }), { key, ctrlKey: true, shiftKey: true });
    move('a', 'ArrowUp');
    expect(order()).toEqual(['a', 'b', 'c']);
    move('a', 'ArrowDown');
    expect(order()).toEqual(['b', 'a', 'c']);
    move('c', 'ArrowDown');
    expect(order()).toEqual(['b', 'a', 'c']);
  });
});

describe('sidebar order preference', () => {
  const order = (change: Partial<api.SidebarOrderPreference['value']> = {}): api.SidebarOrderPreference['value'] => ({
    pins: {}, briefingTopLevelIds: null, projectOrder: [], categories: {}, ...change,
  });

  it('serializes optimistic writes from two views without losing either change', async () => {
    vi.spyOn(api, 'getSidebarOrderPreference')
      .mockResolvedValue(preference(order({ pins: { chat: ['old'] } }), 4));
    const update = vi.spyOn(api, 'updateSidebarOrderPreference')
      .mockImplementation(async (value, revision) => preference(value, revision + 1));
    const issues = renderHook(() => useSidebarOrderPreference());
    const spaces = renderHook(() => useSidebarOrderPreference());
    await waitFor(() => expect(issues.result.current.ready).toBe(true));

    act(() => issues.result.current.patch((current) => ({ ...current, pins: { ...current.pins, issues: ['issue-a'] } })));
    act(() => spaces.result.current.patch((current) => ({ ...current, projectOrder: ['prj-b', 'prj-a'] })));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));

    const both = order({ pins: { chat: ['old'], issues: ['issue-a'] }, projectOrder: ['prj-b', 'prj-a'] });
    expect(update.mock.calls.at(-1)).toEqual([both, 5]);
    expect(issues.result.current.value).toEqual(both);
    expect(spaces.result.current.value).toEqual(both);
  });

  it('reapplies a change to the newer order another session saved', async () => {
    const theirs = order({ projectOrder: ['prj-theirs'] });
    vi.spyOn(api, 'getSidebarOrderPreference')
      .mockResolvedValueOnce(preference(order(), 1))
      .mockResolvedValue(preference(theirs, 2));
    const update = vi.spyOn(api, 'updateSidebarOrderPreference')
      .mockRejectedValueOnce(new api.ApiError('conflict', 409))
      .mockImplementation(async (value, revision) => preference(value, revision + 1));
    const { result } = renderHook(() => useSidebarOrderPreference());
    await waitFor(() => expect(result.current.ready).toBe(true));

    act(() => result.current.patch((current) => ({ ...current, pins: { ...current.pins, spaces: ['space-a'] } })));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1]).toEqual([order({ pins: { spaces: ['space-a'] }, projectOrder: ['prj-theirs'] }), 2]);
  });

  it('rolls back a rejected write to the last durable value and exposes a failure', async () => {
    const durable = order({ pins: { chat: ['durable'] } });
    vi.spyOn(api, 'getSidebarOrderPreference').mockResolvedValue(preference(durable, 2));
    vi.spyOn(api, 'updateSidebarOrderPreference').mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useSidebarOrderPreference());
    await waitFor(() => expect(result.current.ready).toBe(true));

    act(() => result.current.patch((current) => ({ ...current, pins: { chat: ['optimistic'] } })));
    expect(result.current.value.pins.chat).toEqual(['optimistic']);
    await waitFor(() => expect(result.current.notice).not.toBeNull());
    expect(result.current.value).toEqual(durable);
  });

  it('does not let a focus refresh overwrite a newer in-flight write with an older snapshot', async () => {
    let resolveWrite!: (value: api.SidebarOrderPreference) => void;
    let resolveRefresh!: (value: api.SidebarOrderPreference) => void;
    const write = new Promise<api.SidebarOrderPreference>((resolve) => { resolveWrite = resolve; });
    const refresh = new Promise<api.SidebarOrderPreference>((resolve) => { resolveRefresh = resolve; });
    vi.spyOn(api, 'getSidebarOrderPreference')
      .mockResolvedValueOnce(preference(order({ pins: { chat: ['old'] } }), 4))
      .mockReturnValueOnce(refresh);
    const update = vi.spyOn(api, 'updateSidebarOrderPreference')
      .mockReturnValueOnce(write)
      .mockImplementation(async (value, revision) => preference(value, revision + 1));
    const { result } = renderHook(() => useSidebarOrderPreference());
    await waitFor(() => expect(result.current.ready).toBe(true));

    act(() => result.current.patch((current) => ({ ...current, pins: { chat: ['new'] } })));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    act(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(api.getSidebarOrderPreference).toHaveBeenCalledTimes(2));
    await act(async () => resolveWrite(preference(order({ pins: { chat: ['new'] } }), 5)));
    await act(async () => resolveRefresh(preference(order({ pins: { chat: ['old'] } }), 4)));

    expect(result.current.value.pins.chat).toEqual(['new']);
    act(() => result.current.patch((current) => ({ ...current, briefingTopLevelIds: ['group:one'] })));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1]?.[1]).toBe(5);
  });
});

describe('sidebar keyboard ownership', () => {
  it('owns arrow keys at list boundaries without changing selection', () => {
    render(<NavigableList />);
    const first = screen.getByRole('button', { name: 'first' });
    first.focus();
    const boundary = new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true });
    first.dispatchEvent(boundary);

    expect(boundary.defaultPrevented).toBe(true);
    expect(first.getAttribute('aria-current')).toBe('true');
    expect(document.activeElement).toBe(first);
  });

  it('captures the find shortcut for the view search, but not from an editable control', () => {
    renderWithCommands(
      <div>
        <textarea aria-label="Document editor" />
        <SearchHeader label="Search artifacts" value="artifact" />
      </div>,
    );
    const input = screen.getByRole('searchbox', { name: 'Search artifacts' }) as HTMLInputElement;
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 'artifact'.length]);

    const editor = screen.getByRole('textbox', { name: 'Document editor' });
    editor.focus();
    fireEvent.keyDown(editor, { key: 'f', ctrlKey: true });
    expect(document.activeElement).toBe(editor);
  });

  it('lets only a visible header own find, and leaves native find alone when none is visible', () => {
    const view = renderWithCommands(
      <div>
        <section hidden aria-hidden="true">
          <SearchHeader label="Search auth requests" />
        </section>
        <section>
          <SearchHeader label="Filter issues" />
        </section>
      </div>,
    );
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Filter issues' }));
    view.unmount();

    renderWithCommands(
      <section hidden aria-hidden="true">
        <SearchHeader label="Search artifacts" />
      </section>,
    );
    const event = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });
});

describe('sidebar visibility and derived nodes', () => {
  it('keeps a hidden sidebar per view across remounts without touching the URL or history', () => {
    window.localStorage.clear();
    const href = window.location.href;
    const entries = window.history.length;
    let view = renderHook(useHiddenViewSidebars);
    act(() => view.result.current[1]('issues', true));
    expect(view.result.current[0].has('issues')).toBe(true);
    expect(view.result.current[0].has('auth')).toBe(false);
    expect(window.location.href).toBe(href);
    expect(window.history.length).toBe(entries);
    view.unmount();
    view = renderHook(useHiddenViewSidebars);
    expect(view.result.current[0].has('issues')).toBe(true);
    act(() => view.result.current[1]('issues', false));
    expect(view.result.current[0].has('issues')).toBe(false);
  });

  it('shows a derived node only while it has a visible descendant', () => {
    const node = (id: string, children: ReactNode) => (
      <SidebarGroupNode id={id} label={id} derived presentation="nested" expanded onToggle={() => {}}>{children}</SidebarGroupNode>
    );
    render(<>
      {node('empty', [].map(() => null))}
      {node('outer', node('inner', null))}
      {node('filled', node('child', <span>leaf</span>))}
    </>);
    expect(screen.queryByRole('button', { name: 'empty' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'outer' })).toBeNull();
    expect(screen.getByRole('button', { name: 'filled' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'child' })).toBeTruthy();
  });
});
