import { useCallback, useSyncExternalStore } from 'react';
import type { ViewTab } from './routing';

/** Which views' sidebars the user hid. Browser state per view, never part of the URL, so history does not replay it. */
export const HIDDEN_VIEW_SIDEBARS_STORAGE_KEY = 'mandible.view-sidebar.hidden:v1';
const STORAGE_KEY = HIDDEN_VIEW_SIDEBARS_STORAGE_KEY;
const NONE: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
let memory: string | null = null;
let snapshot: { raw: string | null; hidden: ReadonlySet<string> } = { raw: null, hidden: NONE };

function raw(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return memory;
  }
}

function current(): ReadonlySet<string> {
  const stored = raw();
  if (stored === snapshot.raw) return snapshot.hidden;
  let hidden = NONE;
  try {
    const value: unknown = JSON.parse(stored ?? '[]');
    if (Array.isArray(value)) hidden = new Set(value.filter((tab): tab is string => typeof tab === 'string'));
  } catch {
    hidden = NONE;
  }
  snapshot = { raw: stored, hidden };
  return hidden;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const sync = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY) listener();
  };
  window.addEventListener('storage', sync);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', sync);
  };
}

export function setViewSidebarHidden(tab: ViewTab, hidden: boolean): void {
  const next = new Set(current());
  if (hidden) next.add(tab);
  else next.delete(tab);
  memory = JSON.stringify([...next]);
  try {
    window.localStorage.setItem(STORAGE_KEY, memory);
  } catch {
    // The in-memory choice stays in effect when browser storage is unavailable.
  }
  for (const listener of listeners) listener();
}

/** The views whose sidebar is hidden, and a setter. */
export function useHiddenViewSidebars(): [ReadonlySet<string>, (tab: ViewTab, hidden: boolean) => void] {
  const hidden = useSyncExternalStore(subscribe, current, () => NONE);
  return [hidden, useCallback(setViewSidebarHidden, [])];
}
