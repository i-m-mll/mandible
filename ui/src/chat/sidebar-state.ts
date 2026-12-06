import { useCallback, useSyncExternalStore } from 'react';
import { MAX_PANES, normalizePaneLayout, type PaneLayout, type StoredPane } from '../pane-layout';
import type { ChatPreviewTarget } from './ChatEntityLinkBoundary';

/** A previewed entity beside one conversation. A tab that is not `kept` is the transient one the next preview replaces. */
export type EntityTab = { id: string; target: ChatPreviewTarget; kept: boolean; pane: number };

/** One conversation's entity tabs, in order, and the entity tab active in each pane, if any. */
export type ConversationEntityTabs = { tabs: readonly EntityTab[]; active: readonly (string | null)[] };

export const NO_ENTITY_TABS: ConversationEntityTabs = { tabs: [], active: [] };

const PREFIX = 'entity:';

export function isEntityTabId(id: string): boolean {
  return id.startsWith(PREFIX);
}

export function entityTabId(target: ChatPreviewTarget): string {
  return target.kind === 'issue'
    ? `${PREFIX}issue:${target.repoId ? `${target.repoId}/` : ''}${target.ref}`
    : `${PREFIX}${target.ref}`;
}

/**
 * Inserts each of `unplaced` into `tabs` before the first tab that follows it in `statics`, so a static tab the stored
 * layout does not place yet takes its default position among the others.
 */
function placeStatics(tabs: readonly string[], unplaced: readonly string[], statics: readonly string[]): string[] {
  const placed = [...tabs];
  for (const id of unplaced) {
    const later = new Set(statics.slice(statics.indexOf(id) + 1));
    const at = placed.findIndex(tab => later.has(tab));
    placed.splice(at < 0 ? placed.length : at, 0, id);
  }
  return placed;
}

/**
 * The layout the right area shows: the view's static tabs, each pane followed by its entity tabs. A static tab the
 * stored layout does not place yet joins the upper pane's static tabs at its default position.
 */
export function composeLayout(layout: PaneLayout, entity: ConversationEntityTabs, statics: readonly string[]): PaneLayout {
  const placed = new Set(layout.panes.flatMap(pane => pane.tabs));
  const unplaced = statics.filter(id => !placed.has(id));
  const count = Math.min(MAX_PANES, Math.max(layout.panes.length, ...entity.tabs.map(tab => tab.pane + 1)));
  const panes = Array.from({ length: count }, (_, index): StoredPane => {
    const own = entity.tabs.filter(tab => tab.pane === index).map(tab => tab.id);
    const stored = layout.panes[index];
    const active = entity.active[index] ?? null;
    return {
      tabs: [...index === 0 ? placeStatics(stored?.tabs ?? [], unplaced, statics) : stored?.tabs ?? [], ...own],
      active: active !== null && own.includes(active) ? active : stored?.active ?? null,
    };
  });
  return { ...layout, panes };
}

export type ChatTabsState = { layout: PaneLayout; entity: ConversationEntityTabs; entityPane: number };

/**
 * Splits a composed layout back into the view's static layout and the conversation's entity tabs. Entity tabs absent
 * from `composed` are closed. A pane whose shown tab is an entity tab keeps its last static choice. The pane used for
 * entity tabs follows the entity tab that changed pane, if one did.
 */
export function splitLayout(composed: PaneLayout, previous: ChatTabsState): ChatTabsState {
  const records = new Map(previous.entity.tabs.map(tab => [tab.id, tab]));
  const previousActive = previous.layout.panes.map(pane => pane.active);
  const tabs: EntityTab[] = [];
  const panes = composed.panes.map((pane, index): StoredPane => {
    const statics = pane.tabs.filter(id => !records.has(id));
    pane.tabs.forEach(id => {
      const record = records.get(id);
      if (record) tabs.push({ ...record, pane: index });
    });
    const active = pane.active !== null && statics.includes(pane.active)
      ? pane.active
      : previousActive.find(id => id !== null && statics.includes(id)) ?? null;
    return { tabs: statics, active };
  });
  const active = composed.panes.map(pane => pane.active !== null && records.has(pane.active) ? pane.active : null);
  const moved = tabs.find(tab => records.get(tab.id)!.pane !== tab.pane);
  const entityPane = moved ? moved.pane : Math.max(0, Math.min(previous.entityPane, panes.length - 1));
  return { layout: { ...composed, panes }, entity: { tabs, active }, entityPane };
}

function setActive(active: readonly (string | null)[], pane: number, id: string | null): (string | null)[] {
  const next = [...active];
  while (next.length <= pane) next.push(null);
  next[pane] = id;
  return next;
}

/**
 * Shows `target`: in its own tab if it has one, otherwise in the transient tab, which it replaces in place, otherwise in
 * a new transient tab at the end of pane `pane`. The tab becomes its pane's active tab.
 */
export function previewEntity(entity: ConversationEntityTabs, target: ChatPreviewTarget, pane: number): ConversationEntityTabs {
  const id = entityTabId(target);
  const own = entity.tabs.find(tab => tab.id === id);
  if (own) {
    return {
      tabs: own.kept ? entity.tabs : entity.tabs.map(tab => tab.id === id ? { ...tab, target } : tab),
      active: setActive(entity.active, own.pane, id),
    };
  }
  const transient = entity.tabs.find(tab => !tab.kept);
  if (transient) {
    return {
      tabs: entity.tabs.map(tab => tab === transient ? { id, target, kept: false, pane: tab.pane } : tab),
      active: setActive(entity.active.map(value => value === transient.id ? null : value), transient.pane, id),
    };
  }
  return {
    tabs: [...entity.tabs, { id, target, kept: false, pane }],
    active: setActive(entity.active, pane, id),
  };
}

export function keepEntityTab(entity: ConversationEntityTabs, id: string): ConversationEntityTabs {
  return { ...entity, tabs: entity.tabs.map(tab => tab.id === id ? { ...tab, kept: true } : tab) };
}

/** Removes `id` from a composed layout. When it was its pane's active tab, the tab before it, or else after it, becomes active. */
export function closeTab(layout: PaneLayout, id: string): PaneLayout {
  const panes = layout.panes.map((pane): StoredPane => {
    const at = pane.tabs.indexOf(id);
    if (at < 0) return pane;
    const tabs = pane.tabs.filter(tab => tab !== id);
    return { tabs, active: pane.active === id ? tabs[Math.max(0, at - 1)] ?? null : pane.active };
  });
  return { ...layout, panes: panes.filter(pane => pane.tabs.length > 0) };
}

/** Whether a chat's right sidebar is open, and how its static tabs are arranged. */
export type ChatSidebarView = { open: boolean; layout: PaneLayout; entityPane: number };

/**
 * One chat's right sidebar. `view` is null until the user changes the sidebar in that chat; the chat then shows the
 * most recent choice made in any chat.
 */
export type ChatSidebarRecord = { view: ChatSidebarView | null; entity: ConversationEntityTabs };

export const NO_CHAT_SIDEBAR_RECORD: ChatSidebarRecord = { view: null, entity: NO_ENTITY_TABS };

const STORAGE_KEY = 'mandible_chat_right_sidebar:v1';
const ENTITY_TABS_STORAGE_KEY = 'mandible_chat_entity_tabs:v1';
/** How many chats keep their right sidebar; the least recently changed are dropped. */
export const CHAT_SIDEBAR_RECORDS = 200;

type Stored = Record<string, { tabs: EntityTab[]; active: (string | null)[]; view?: ChatSidebarView; used_at: number }>;

function readTarget(value: unknown): ChatPreviewTarget | null {
  if (!value || typeof value !== 'object') return null;
  const { kind, ref, href, label, repoId, comment } = value as Record<string, unknown>;
  if (typeof ref !== 'string' || typeof href !== 'string' || typeof label !== 'string') return null;
  if (kind === 'artifact') return { kind, ref, href, label };
  if (kind !== 'issue') return null;
  return {
    kind, ref, href, label,
    ...typeof repoId === 'string' && { repoId },
    ...typeof comment === 'string' && { comment },
  };
}

function readEntityTabs(record: Record<string, unknown>): ConversationEntityTabs {
  if (!Array.isArray(record.tabs)) return NO_ENTITY_TABS;
  const seen = new Set<string>();
  const tabs = record.tabs.flatMap((tab: unknown): EntityTab[] => {
    if (!tab || typeof tab !== 'object') return [];
    const { target: rawTarget, kept, pane } = tab as Record<string, unknown>;
    const target = readTarget(rawTarget);
    if (!target || typeof kept !== 'boolean' || !Number.isInteger(pane) || (pane as number) < 0 || (pane as number) >= MAX_PANES) return [];
    const id = entityTabId(target);
    if (seen.has(id)) return [];
    seen.add(id);
    return [{ id, target, kept, pane: pane as number }];
  });
  const transient = tabs.filter(tab => !tab.kept);
  const kept = transient.length > 1 ? tabs.filter(tab => tab.kept || tab === transient[0]) : tabs;
  const ids = new Set(kept.map(tab => tab.id));
  const active = Array.isArray(record.active)
    ? record.active.slice(0, MAX_PANES).map(id => typeof id === 'string' && ids.has(id) ? id : null)
    : [];
  return kept.length === 0 ? NO_ENTITY_TABS : { tabs: kept, active };
}

function readView(value: unknown): ChatSidebarView | null {
  if (!value || typeof value !== 'object') return null;
  const { open, layout, entityPane } = value as Record<string, unknown>;
  if (typeof open !== 'boolean') return null;
  const pane = Number.isInteger(entityPane) && (entityPane as number) >= 0 && (entityPane as number) < MAX_PANES ? entityPane as number : 0;
  return { open, layout: normalizePaneLayout(layout), entityPane: pane };
}

/** Reads one chat's stored entry; anything malformed is dropped rather than repaired. */
export function readChatSidebarRecord(value: unknown): ChatSidebarRecord {
  if (!value || typeof value !== 'object') return NO_CHAT_SIDEBAR_RECORD;
  const record = value as Record<string, unknown>;
  const view = readView(record.view);
  const entity = readEntityTabs(record);
  return view === null && entity === NO_ENTITY_TABS ? NO_CHAT_SIDEBAR_RECORD : { view, entity };
}

type StateStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function browserStorage(): StateStorage | null {
  if (typeof window === 'undefined' || typeof window.localStorage?.getItem !== 'function') return null;
  return window.localStorage;
}

/** The stored records; before the first write, the entity tabs stored by chats under their former key. */
function readStored(storage: StateStorage | null): Stored {
  try {
    const value: unknown = JSON.parse(storage?.getItem(STORAGE_KEY) ?? storage?.getItem(ENTITY_TABS_STORAGE_KEY) ?? 'null');
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Stored : {};
  } catch {
    return {};
  }
}

/** Writes one chat's record, keeping the `CHAT_SIDEBAR_RECORDS` most recently changed chats. */
export function writeChatSidebarRecord(storage: StateStorage, conversationId: string, value: ChatSidebarRecord, now: number): void {
  const stored = readStored(storage);
  delete stored[conversationId];
  if (value.view !== null || value.entity.tabs.length > 0) {
    stored[conversationId] = {
      tabs: [...value.entity.tabs], active: [...value.entity.active], ...value.view && { view: value.view }, used_at: now,
    };
  }
  const kept = Object.entries(stored)
    .sort(([, a], [, b]) => (b.used_at ?? 0) - (a.used_at ?? 0))
    .slice(0, CHAT_SIDEBAR_RECORDS);
  storage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
  storage.removeItem(ENTITY_TABS_STORAGE_KEY);
}

const memory = new Map<string, ChatSidebarRecord>();
const listeners = new Set<() => void>();

function snapshot(conversationId: string): ChatSidebarRecord {
  let value = memory.get(conversationId);
  if (!value) {
    value = readChatSidebarRecord(readStored(browserStorage())[conversationId]);
    memory.set(conversationId, value);
  }
  return value;
}

export function __resetChatSidebarForTests(): void {
  memory.clear();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A chat's right sidebar record, kept in browser-local storage. */
export function useChatSidebarRecord(conversationId: string): [ChatSidebarRecord, (value: ChatSidebarRecord) => void] {
  const value = useSyncExternalStore(subscribe, () => snapshot(conversationId));
  const update = useCallback((next: ChatSidebarRecord) => {
    memory.set(conversationId, next);
    try {
      const storage = browserStorage();
      if (storage) writeChatSidebarRecord(storage, conversationId, next, Date.now());
    } catch {
      // Browser-local persistence can be unavailable while in-memory intent remains valid.
    }
    listeners.forEach(listener => listener());
  }, [conversationId]);
  return [value, update];
}
