import { useSyncExternalStore } from 'react';

import {
  ApiError,
  getSidebarOrderPreference,
  isApiErrorStatus,
  updateSidebarOrderPreference,
  type SidebarOrderPreference,
  type SidebarOrderPreferenceValue,
} from '../api';
import { subscribeClientAccessState } from '../client-auth-token';

const EMPTY_SIDEBAR_ORDER: SidebarOrderPreferenceValue = {
  pins: {},
  briefingTopLevelIds: null,
  projectOrder: [],
  categories: {}, sorts: {},
};

/** A change to the sidebar order, applied to the latest value, so writes from different views never undo each other. */
export type SidebarOrderUpdate = (current: SidebarOrderPreferenceValue) => SidebarOrderPreferenceValue;

type Snapshot = { value: SidebarOrderPreferenceValue; ready: boolean; notice: string | null };

export type SidebarOrder = Snapshot & {
  patch(update: SidebarOrderUpdate): void;
  reload(): Promise<void>;
};

/**
 * One per-user sidebar order shared by every mounted view. The store loads when its first view mounts and is
 * discarded when its last one unmounts.
 */
function createSidebarOrderStore() {
  let snapshot: Snapshot = { value: EMPTY_SIDEBAR_ORDER, ready: false, notice: null };
  const listeners = new Set<() => void>();
  let revision = 0;
  let durable = EMPTY_SIDEBAR_ORDER;
  let queue = Promise.resolve();
  let request = 0;
  let intent = 0;
  let requestEpoch = 0;
  let pendingWrites = 0;
  let firstLoad = true;
  let stop: (() => void) | null = null;

  const set = (next: Partial<Snapshot>) => {
    snapshot = { ...snapshot, ...next };
    listeners.forEach((listener) => listener());
  };

  const load = async () => {
    const current = ++request;
    const currentIntent = intent;
    const epoch = requestEpoch;
    const warm = firstLoad;
    firstLoad = false;
    const show = (preference: SidebarOrderPreference) => {
      if (current !== request || currentIntent !== intent || epoch !== requestEpoch
          || pendingWrites > 0 || preference.revision < revision) return;
      revision = preference.revision;
      durable = preference.value;
      set({ value: preference.value, ready: true, notice: null });
    };
    try {
      show(await getSidebarOrderPreference({ warm, onCached: warm ? show : undefined }));
    } catch (error) {
      if (current !== request || epoch !== requestEpoch || pendingWrites > 0) return;
      if (error instanceof ApiError && error.code === 'local_access_unavailable') {
        set({ ready: false, notice: null });
        return;
      }
      set({
        ready: false,
        notice: isApiErrorStatus(error, 401) || isApiErrorStatus(error, 403)
          ? 'Sidebar order is unavailable until local access recovers.'
          : 'Sidebar order is unavailable. It will retry when Mandible reconnects.',
      });
    }
  };

  const start = () => {
    void load();
    const refresh = () => { if (document.visibilityState === 'visible') void load(); };
    const unsubscribe = subscribeClientAccessState((state) => {
      requestEpoch += 1;
      request += 1;
      if (state.phase === 'ready') {
        void queue.finally(() => load());
        return;
      }
      // Recovery is not a reset. Retain both the last confirmed server order
      // and any optimistic intent until the pending write settles.
      set({ ready: false, notice: null });
    });
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      unsubscribe();
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  };

  const reset = () => {
    snapshot = { value: EMPTY_SIDEBAR_ORDER, ready: false, notice: null };
    revision = 0;
    durable = EMPTY_SIDEBAR_ORDER;
    queue = Promise.resolve();
    request += 1;
    firstLoad = true;
  };

  const patch = (update: SidebarOrderUpdate) => {
    if (!snapshot.ready) return;
    intent += 1;
    pendingWrites += 1;
    const epoch = requestEpoch;
    set({ value: update(snapshot.value) });
    queue = queue.catch(() => undefined).then(async () => {
      try {
        let base = durable;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (epoch !== requestEpoch) return;
          try {
            const saved = await updateSidebarOrderPreference(update(base), revision);
            if (epoch !== requestEpoch) return;
            revision = saved.revision;
            durable = saved.value;
            set({ value: pendingWrites > 1 ? snapshot.value : saved.value, ready: true, notice: null });
            return;
          } catch (error) {
            if (!isApiErrorStatus(error, 409) || attempt > 0) {
              if (epoch !== requestEpoch) return;
              set({
                value: durable,
                notice: error instanceof ApiError && error.code === 'local_access_unavailable'
                  ? null : 'Sidebar order was not saved. Reload to recover the durable order.',
              });
              return;
            }
            try {
              const current = await getSidebarOrderPreference();
              if (epoch !== requestEpoch) return;
              revision = current.revision;
              durable = current.value;
              base = current.value;
              set({ value: update(current.value) });
            } catch {
              if (epoch !== requestEpoch) return;
              set({ value: durable, notice: 'Sidebar order conflict recovery failed. Reload to retry.' });
              return;
            }
          }
        }
      } finally {
        pendingWrites -= 1;
      }
    });
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) stop = start();
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        stop?.();
        stop = null;
        reset();
      };
    },
    snapshot: () => snapshot,
    patch,
    reload: load,
  };
}

const store = createSidebarOrderStore();

export function useSidebarOrderPreference(): SidebarOrder {
  const current = useSyncExternalStore(store.subscribe, store.snapshot);
  return { ...current, patch: store.patch, reload: store.reload };
}
