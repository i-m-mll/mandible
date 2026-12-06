import { describe, expect, it } from 'vitest';
import {
  CHAT_SIDEBAR_RECORDS, closeTab, composeLayout, keepEntityTab, NO_CHAT_SIDEBAR_RECORD, NO_ENTITY_TABS, previewEntity,
  readChatSidebarRecord, splitLayout, writeChatSidebarRecord, type ChatTabsState,
} from '../ui/src/chat/sidebar-state';
import { activateTab, moveTab, resolvePaneLayout, type PaneLayout } from '../ui/src/pane-layout';

const issue = (ref: string) => ({ kind: 'issue' as const, ref, href: `/issue/${ref}`, label: `issue:${ref}` });
const STATICS = ['issues', 'agents'];
const statics: PaneLayout = { panes: [{ tabs: ['issues', 'agents'], active: 'agents' }], split: 0.5 };
const start: ChatTabsState = { layout: statics, entity: NO_ENTITY_TABS, entityPane: 0 };

/** What the user sees: each pane's tabs and its shown tab. */
function seen(state: ChatTabsState) {
  const composed = composeLayout(state.layout, state.entity, STATICS);
  const registered = composed.panes.flatMap(pane => pane.tabs).filter(id => id === 'issues' || id === 'agents' || state.entity.tabs.some(tab => tab.id === id));
  return resolvePaneLayout(composed, registered.map(id => ({ id }))).panes.map(pane => ({ tabs: pane.tabs, shown: pane.shown }));
}

function preview(state: ChatTabsState, ref: string): ChatTabsState {
  const entity = previewEntity(state.entity, issue(ref), state.entityPane);
  return splitLayout(composeLayout(state.layout, entity, STATICS), { ...state, entity });
}

function change(state: ChatTabsState, intent: (composed: PaneLayout) => PaneLayout): ChatTabsState {
  return splitLayout(intent(composeLayout(state.layout, state.entity, STATICS)), state);
}

describe('entity tabs', () => {
  it('replaces the transient tab in place, and opens beside it once it is kept', () => {
    const one = preview(start, 'aaa');
    expect(seen(one)).toEqual([{ tabs: ['issues', 'agents', 'entity:issue:aaa'], shown: 'entity:issue:aaa' }]);
    const replaced = preview(change(one, layout => activateTab(layout, 'issues')), 'bbb');
    expect(seen(replaced)).toEqual([{ tabs: ['issues', 'agents', 'entity:issue:bbb'], shown: 'entity:issue:bbb' }]);
    const kept = { ...replaced, entity: keepEntityTab(replaced.entity, 'entity:issue:bbb') };
    const beside = preview(kept, 'ccc');
    expect(seen(beside)).toEqual([{ tabs: ['issues', 'agents', 'entity:issue:bbb', 'entity:issue:ccc'], shown: 'entity:issue:ccc' }]);
    expect(beside.entity.tabs.map(tab => tab.kept)).toEqual([true, false]);
  });

  it('activates a kept tab instead of opening its entity again', () => {
    const kept = preview(start, 'aaa');
    const both = preview({ ...kept, entity: keepEntityTab(kept.entity, 'entity:issue:aaa') }, 'bbb');
    const again = preview(both, 'aaa');
    expect(seen(again)).toEqual([{ tabs: ['issues', 'agents', 'entity:issue:aaa', 'entity:issue:bbb'], shown: 'entity:issue:aaa' }]);
  });

  it('activates the previous tab when the active tab closes, and restores the static choice once none remain', () => {
    let state = preview(start, 'aaa');
    state = preview({ ...state, entity: keepEntityTab(state.entity, 'entity:issue:aaa') }, 'bbb');
    state = change(state, layout => closeTab(layout, 'entity:issue:bbb'));
    expect(seen(state)).toEqual([{ tabs: ['issues', 'agents', 'entity:issue:aaa'], shown: 'entity:issue:aaa' }]);
    state = change(state, layout => closeTab(layout, 'entity:issue:aaa'));
    expect(seen(state)).toEqual([{ tabs: ['issues', 'agents'], shown: 'agents' }]);
    expect(state.entity.tabs).toEqual([]);
  });

  it('places static tabs the stored layout has not placed before entity tabs', () => {
    expect(seen(preview({ ...start, layout: { panes: [{ tabs: [], active: null }], split: 0.5 } }, 'aaa'))).toEqual([
      { tabs: ['issues', 'agents', 'entity:issue:aaa'], shown: 'entity:issue:aaa' },
    ]);
  });

  it('places a static tab the stored layout lacks at its default position among the stored ones', () => {
    const stored: PaneLayout = { panes: [{ tabs: ['agents', 'issues'], active: 'issues' }], split: 0.5 };
    expect(composeLayout(stored, NO_ENTITY_TABS, ['overview', 'issues', 'agents']).panes[0]!.tabs).toEqual(['overview', 'agents', 'issues']);
    const split: PaneLayout = { panes: [{ tabs: ['issues'], active: null }, { tabs: ['agents'], active: null }], split: 0.5 };
    expect(composeLayout(split, NO_ENTITY_TABS, ['issues', 'agents', 'later']).panes.map(pane => pane.tabs)).toEqual([['issues', 'later'], ['agents']]);
  });

  it('opens the next entity tab in the pane an entity tab last moved to, and a conversation without one keeps one pane', () => {
    const moved = change(preview(start, 'aaa'), layout => moveTab(layout, 'entity:issue:aaa', 1));
    expect(moved.entityPane).toBe(1);
    expect(seen(moved)).toEqual([
      { tabs: ['issues', 'agents'], shown: 'agents' },
      { tabs: ['entity:issue:aaa'], shown: 'entity:issue:aaa' },
    ]);
    const other = { ...moved, entity: NO_ENTITY_TABS };
    expect(seen(other)).toEqual([{ tabs: ['issues', 'agents'], shown: 'agents' }]);
    expect(seen(preview(other, 'bbb'))).toEqual([
      { tabs: ['issues', 'agents'], shown: 'agents' },
      { tabs: ['entity:issue:bbb'], shown: 'entity:issue:bbb' },
    ]);
  });
});

describe('chat sidebar storage', () => {
  const memoryStorage = (initial: Record<string, string> = {}) => {
    const values = new Map(Object.entries(initial));
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
  };
  const read = (storage: ReturnType<typeof memoryStorage>, id: string) =>
    readChatSidebarRecord(JSON.parse(storage.getItem('mandible_chat_right_sidebar:v1') ?? '{}')[id]);
  const view = { open: false, layout: statics, entityPane: 0 };

  it('keeps the most recently changed chats', () => {
    const storage = memoryStorage();
    const record = { view, entity: preview(start, 'aaa').entity };
    for (let index = 0; index <= CHAT_SIDEBAR_RECORDS; index += 1) writeChatSidebarRecord(storage, `c${index}`, record, index);
    expect(read(storage, 'c0')).toBe(NO_CHAT_SIDEBAR_RECORD);
    expect(read(storage, `c${CHAT_SIDEBAR_RECORDS}`)).toEqual(record);
    expect(read(storage, 'c1')).toEqual(record);
  });

  it('keeps a chat\'s closed sidebar without entity tabs, and the entity tabs chats kept before the sidebar was', () => {
    const tabs = preview(start, 'aaa').entity;
    const storage = memoryStorage({ 'mandible_chat_entity_tabs:v1': JSON.stringify({ old: { tabs: tabs.tabs, active: tabs.active, used_at: 1 } }) });
    writeChatSidebarRecord(storage, 'new', { view, entity: NO_ENTITY_TABS }, 2);
    expect(read(storage, 'new')).toEqual({ view, entity: NO_ENTITY_TABS });
    expect(read(storage, 'old')).toEqual({ view: null, entity: tabs });
  });

  it('drops malformed tabs and keeps one transient tab', () => {
    const value = readChatSidebarRecord({
      tabs: [
        { target: issue('aaa'), kept: false, pane: 0 },
        { target: issue('bbb'), kept: false, pane: 0 },
        { target: { kind: 'request', ref: 'x', href: '', label: '' }, kept: true, pane: 0 },
        { target: issue('ccc'), kept: true, pane: 5 },
      ],
      active: ['entity:issue:bbb'],
    });
    expect(value.entity).toEqual({ tabs: [{ id: 'entity:issue:aaa', target: issue('aaa'), kept: false, pane: 0 }], active: [null] });
  });
});
