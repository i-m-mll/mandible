import { describe, expect, it } from 'vitest';
import {
  closeTab, composeLayout, ENTITY_TAB_CONVERSATIONS, keepEntityTab, NO_ENTITY_TABS, previewEntity,
  readConversationEntityTabs, splitLayout, writeConversationEntityTabs, type ChatTabsState,
} from '../ui/src/chat/entity-tabs-state';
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

describe('entity tab storage', () => {
  const memoryStorage = () => {
    const values = new Map<string, string>();
    return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
  };
  const read = (storage: ReturnType<typeof memoryStorage>, id: string) =>
    readConversationEntityTabs(JSON.parse(storage.getItem('mandible_chat_entity_tabs:v1') ?? '{}')[id]);

  it('keeps the most recently changed conversations', () => {
    const storage = memoryStorage();
    const tabs = preview(start, 'aaa').entity;
    for (let index = 0; index <= ENTITY_TAB_CONVERSATIONS; index += 1) writeConversationEntityTabs(storage, `c${index}`, tabs, index);
    expect(read(storage, 'c0')).toBe(NO_ENTITY_TABS);
    expect(read(storage, `c${ENTITY_TAB_CONVERSATIONS}`)).toEqual(tabs);
    expect(read(storage, 'c1')).toEqual(tabs);
  });

  it('drops malformed tabs and keeps one transient tab', () => {
    const value = readConversationEntityTabs({
      tabs: [
        { target: issue('aaa'), kept: false, pane: 0 },
        { target: issue('bbb'), kept: false, pane: 0 },
        { target: { kind: 'auth', ref: 'x', href: '', label: '' }, kept: true, pane: 0 },
        { target: issue('ccc'), kept: true, pane: 5 },
      ],
      active: ['entity:issue:bbb'],
    });
    expect(value).toEqual({ tabs: [{ id: 'entity:issue:aaa', target: issue('aaa'), kept: false, pane: 0 }], active: [null] });
  });
});
