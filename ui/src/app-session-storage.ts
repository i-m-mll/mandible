import { getWindowHost } from './api';

export type AppSessionStore = {
  get(id: string): string | null;
  /** False when storage is unavailable; the caller keeps working without it. */
  set(id: string, value: string): boolean;
  remove(id: string): void;
};

const markerKey = (prefix: string) => `mandible:app-session-marker:${prefix}`;

function sessionStorageFor(prefix: string): Storage {
  const store = window.sessionStorage;
  const host = getWindowHost();
  if (host.kind === 'browser') return store;
  if (store.getItem(markerKey(prefix)) !== host.sessionId) {
    // Native WebKit may restore session storage after relaunch; the app session is the process lifetime.
    for (const name of Object.keys(store)) if (name.startsWith(prefix)) store.removeItem(name);
    store.setItem(markerKey(prefix), host.sessionId);
  }
  return store;
}

/** Values under `prefix` that last one app session: until the desktop app quits or the browser tab closes. */
export function appSessionStore(prefix: string): AppSessionStore {
  return {
    get(id) {
      try { return sessionStorageFor(prefix).getItem(prefix + id); } catch { return null; }
    },
    set(id, value) {
      try { sessionStorageFor(prefix).setItem(prefix + id, value); return true; } catch { return false; }
    },
    remove(id) {
      try { sessionStorageFor(prefix).removeItem(prefix + id); } catch { /* Nothing stored to remove. */ }
    },
  };
}
