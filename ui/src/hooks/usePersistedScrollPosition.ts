import { type RefObject, useLayoutEffect, useMemo, useRef } from 'react';
import { readPersistedViewState, writePersistedViewState } from './usePersistedViewState';
import { appSessionStore } from '../app-session-storage';

function normalizeOffset(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** How long a saved position lasts: across restarts, or for one app session. */
export type ScrollLifetime = 'durable' | 'app-session';

const sessionPositions = appSessionStore('mandible:scroll:');
const positionStore = {
  durable: {
    read: (key: string) => readPersistedViewState(key, normalizeOffset, 0),
    write: (key: string, offset: number) => { writePersistedViewState(key, offset); },
  },
  'app-session': {
    read: (key: string) => normalizeOffset(Number(sessionPositions.get(key) ?? 0)),
    write: (key: string, offset: number) => { sessionPositions.set(key, String(offset)); },
  },
} satisfies Record<ScrollLifetime, { read(key: string): number; write(key: string, offset: number): void }>;

export type ScrollRestoration = {
  initialPosition?: number;
  target?: { token: string; resolve: () => number | null };
};

/**
 * Preserve one scroll owner's position, or resolve an explicit destination after hydration.
 * The position is restored again whenever the owner is shown after being hidden, which discards its offset.
 * A null key persists nothing, for an owner whose identity is not known yet.
 */
export function usePersistedScrollPosition(
  ref: RefObject<HTMLElement | null>,
  storageKey: string | null,
  restoration?: ScrollRestoration,
  lifetime: ScrollLifetime = 'durable',
): Readonly<{ current: boolean; resolveTarget(): void }> {
  const restoring = useRef(false);
  const resolveTarget = useRef(() => {});
  const restorationRef = useRef(restoration);
  restorationRef.current = restoration;
  const targetToken = restoration?.target?.token;
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || storageKey === null) return;
    const positions = positionStore[lifetime];
    const hidden = () => node.clientHeight === 0;
    let position = restorationRef.current?.initialPosition ?? positions.read(storageKey);
    let pending: number | null = position;
    let targetPending = targetToken !== undefined;
    restoring.current = true;
    let applied = node.scrollTop;
    let resize: ResizeObserver | undefined;
    let mutations: MutationObserver | undefined;
    const stopRestoring = () => {
      resize?.disconnect();
      mutations?.disconnect();
      resize = undefined;
      mutations = undefined;
    };
    const save = (offset: number) => {
      position = normalizeOffset(offset);
      positions.write(storageKey, position);
    };
    const restore = () => {
      if (pending === null) return;
      if (targetPending) {
        const target = restorationRef.current?.target;
        if (!target || target.token !== targetToken) return;
        const offset = target.resolve();
        if (offset === null) return;
        targetPending = false;
        pending = normalizeOffset(offset);
      }
      node.scrollTop = Math.min(pending, Math.max(0, node.scrollHeight - node.clientHeight));
      applied = node.scrollTop;
      if (Math.abs(applied - pending) < 1) {
        save(applied);
        pending = null;
        restoring.current = false;
        stopRestoring();
      }
    };
    const observeContent = () => {
      restore();
      if (pending === null || !resize) return;
      resize.observe(node);
      for (const child of node.children) resize.observe(child);
    };
    const startRestoring = () => {
      restore();
      if (pending === null || resize) return;
      resize = new ResizeObserver(observeContent);
      mutations = new MutationObserver(observeContent);
      mutations.observe(node, { subtree: true, childList: true, characterData: true, attributes: true });
      observeContent();
    };
    let wasHidden = hidden();
    const visibility = new ResizeObserver(() => {
      const nowHidden = hidden();
      if (wasHidden && !nowHidden && pending === null) {
        pending = position;
        restoring.current = true;
        startRestoring();
      }
      wasHidden = nowHidden;
    });
    visibility.observe(node);
    const onScroll = () => {
      if (node.scrollTop === applied || hidden()) return;
      pending = null;
      restoring.current = false;
      stopRestoring();
      applied = node.scrollTop;
      save(applied);
    };
    const onIntent = () => {
      if (pending === null) return;
      pending = null;
      restoring.current = false;
      stopRestoring();
      save(node.scrollTop);
    };
    const onKey = (event: KeyboardEvent) => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) onIntent();
    };
    const flush = () => {
      if (pending === null && !hidden()) save(node.scrollTop);
    };
    resolveTarget.current = restore;
    startRestoring();
    node.addEventListener('scroll', onScroll, { passive: true });
    node.addEventListener('wheel', onIntent, { passive: true });
    node.addEventListener('touchstart', onIntent, { passive: true });
    node.addEventListener('pointerdown', onIntent, { passive: true });
    node.addEventListener('keydown', onKey);
    node.addEventListener('load', observeContent, true);
    window.addEventListener('pagehide', flush);
    return () => {
      resolveTarget.current = () => {};
      restoring.current = false;
      stopRestoring();
      visibility.disconnect();
      node.removeEventListener('scroll', onScroll);
      node.removeEventListener('wheel', onIntent);
      node.removeEventListener('touchstart', onIntent);
      node.removeEventListener('pointerdown', onIntent);
      node.removeEventListener('keydown', onKey);
      node.removeEventListener('load', observeContent, true);
      window.removeEventListener('pagehide', flush);
      positions.write(storageKey, position);
    };
  }, [ref, storageKey, targetToken, lifetime]);
  return useMemo(() => ({ get current() { return restoring.current; }, resolveTarget: () => resolveTarget.current() }), []);
}
