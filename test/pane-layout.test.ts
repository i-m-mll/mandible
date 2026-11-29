import { describe, expect, it } from 'vitest';
import { activateTab, continuePaneKeys, moveTab, resolvePaneLayout, SINGLE_PANE, type PaneLayout } from '../ui/src/pane-layout';
import { appRightSidebarStorageKey, loadAppRightSidebarState } from '../ui/src/right-sidebar-state';

const tabs = (...ids: string[]) => ids.map(id => ({ id }));
const shown = (layout: PaneLayout, registered: readonly { id: string; empty?: boolean }[]) =>
  resolvePaneLayout(layout, registered).panes.map(pane => ({ tabs: pane.tabs, shown: pane.shown }));

describe('resolvePaneLayout', () => {
  it('places unplaced tabs at the end of the upper pane and shows the first', () => {
    expect(shown(SINGLE_PANE, tabs('issues', 'agents'))).toEqual([{ tabs: ['issues', 'agents'], shown: 'issues' }]);
    const stored: PaneLayout = { panes: [{ tabs: ['agents'], active: 'agents' }, { tabs: ['issues'], active: null }], split: 0.5 };
    expect(shown(stored, tabs('issues', 'agents', 'preview'))).toEqual([
      { tabs: ['agents', 'preview'], shown: 'agents' },
      { tabs: ['issues'], shown: 'issues' },
    ]);
  });

  it('keeps an unregistered tab in the stored layout so it returns to its place', () => {
    const stored: PaneLayout = { panes: [{ tabs: ['a', 'gone', 'b'], active: 'gone' }], split: 0.5 };
    const without = resolvePaneLayout(stored, tabs('a', 'b'));
    expect(without.panes).toEqual([{ index: 0, tabs: ['a', 'b'], shown: 'a' }]);
    expect(without.placed).toBe(stored);
    expect(shown(without.placed, tabs('b', 'gone', 'a'))).toEqual([{ tabs: ['a', 'gone', 'b'], shown: 'gone' }]);
  });

  it('hides a pane whose tabs are all unregistered', () => {
    const stored: PaneLayout = { panes: [{ tabs: ['entity:x'], active: null }, { tabs: ['issues'], active: 'issues' }], split: 0.3 };
    expect(resolvePaneLayout(stored, tabs('issues')).panes).toEqual([{ index: 1, tabs: ['issues'], shown: 'issues' }]);
  });

  it('shows the first non-empty tab while the active one is empty, without forgetting the choice', () => {
    const stored = activateTab(SINGLE_PANE, 'preview');
    const registered = [{ id: 'issues', empty: true }, { id: 'agents' }, { id: 'preview', empty: true }];
    const resolved = resolvePaneLayout(stored, registered);
    expect(resolved.panes[0]!.shown).toBe('agents');
    expect(shown(resolved.placed, tabs('issues', 'agents', 'preview'))[0]!.shown).toBe('preview');
    expect(shown(stored, registered.map(tab => ({ ...tab, empty: true })))[0]!.shown).toBeNull();
  });
});

describe('pane layout intent', () => {
  it('activating an unplaced tab places it in the upper pane', () => {
    expect(activateTab(SINGLE_PANE, 'agents').panes).toEqual([{ tabs: ['agents'], active: 'agents' }]);
  });

  it('moves a tab to the lower pane and back, removing the pane it empties', () => {
    const base: PaneLayout = { panes: [{ tabs: ['issues', 'agents'], active: 'agents' }], split: 0.5 };
    const moved = moveTab(base, 'agents', 1);
    expect(moved.panes).toEqual([{ tabs: ['issues'], active: null }, { tabs: ['agents'], active: 'agents' }]);
    expect(moveTab(moved, 'agents', 0).panes).toEqual([{ tabs: ['issues', 'agents'], active: 'agents' }]);
    expect(moveTab(moved, 'issues', 1).panes).toEqual([{ tabs: ['agents', 'issues'], active: 'issues' }]);
  });
});

describe('pane keys', () => {
  const keysAfter = (from: PaneLayout, to: PaneLayout) => {
    const before = continuePaneKeys([], from.panes);
    return { before: before.map(pane => pane.key), after: continuePaneKeys(before, to.panes).map(pane => pane.key) };
  };

  it('keeps the remaining pane mounted when the upper pane collapses', () => {
    const two: PaneLayout = { panes: [{ tabs: ['issues'], active: 'issues' }, { tabs: ['agents'], active: 'agents' }], split: 0.5 };
    const { before, after } = keysAfter(two, moveTab(two, 'issues', 1));
    expect(after).toEqual([before[1]]);
  });

  it('keeps the upper pane mounted when a tab splits off below it', () => {
    const one: PaneLayout = { panes: [{ tabs: ['issues', 'agents'], active: 'issues' }], split: 0.5 };
    const { before, after } = keysAfter(one, moveTab(one, 'issues', 1));
    expect(after[0]).toBe(before[0]);
    expect(after[1]).not.toBe(before[0]);
  });
});

class MemoryStorage {
  readonly items = new Map<string, string>();
  getItem(key: string) { return this.items.get(key) ?? null; }
  setItem(key: string, value: string) { this.items.set(key, value); }
  removeItem(key: string) { this.items.delete(key); }
}

describe('right sidebar storage', () => {
  const fallback = { open: true, width: 420, layout: SINGLE_PANE };
  const bounds = { minWidth: 360, maxWidth: 720 };

  it('carries open and width over from the v1 value and removes it', () => {
    const storage = new MemoryStorage();
    storage.setItem('mandible_app_right_sidebar:chat:v1', JSON.stringify({ open: false, width: 512 }));
    const state = loadAppRightSidebarState(storage, 'chat', fallback, bounds);
    expect(state).toEqual({ open: false, width: 512, layout: SINGLE_PANE });
    expect(storage.getItem('mandible_app_right_sidebar:chat:v1')).toBeNull();
    expect(JSON.parse(storage.getItem(appRightSidebarStorageKey('chat'))!)).toEqual(state);
  });

  it('reads a stored layout back and replaces a malformed one with one pane', () => {
    const storage = new MemoryStorage();
    const layout: PaneLayout = { panes: [{ tabs: ['agents', 'issues'], active: 'issues' }], split: 0.5 };
    storage.setItem(appRightSidebarStorageKey('chat'), JSON.stringify({ open: true, width: 400, layout }));
    expect(loadAppRightSidebarState(storage, 'chat', fallback, bounds).layout).toEqual(layout);
    storage.setItem(appRightSidebarStorageKey('chat'), JSON.stringify({ open: true, width: 400, layout: { panes: 'x' } }));
    expect(loadAppRightSidebarState(storage, 'chat', fallback, bounds)).toEqual({ open: true, width: 400, layout: SINGLE_PANE });
  });
});
