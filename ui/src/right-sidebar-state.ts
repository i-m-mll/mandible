import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MAX_PANES, normalizePaneLayout, SINGLE_PANE, type PaneLayout } from './pane-layout';

export const APP_RIGHT_SIDEBAR_DEFAULT_MIN_WIDTH = 300;
export const APP_RIGHT_SIDEBAR_DEFAULT_MAX_WIDTH = 720;

export type AppRightSidebarState = {
  open: boolean;
  width: number;
  layout: PaneLayout;
  /** The pane that last held one of the view's entity tabs, where the next one opens. */
  entityPane: number;
};
type LayoutFields = 'layout' | 'entityPane';
type Bounds = { minWidth: number; maxWidth: number };
type StateStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export const appRightSidebarStorageKey = (scope: string) => `mandible_app_right_sidebar:${scope}:v2`;
const legacyStorageKey = (scope: string) => `mandible_app_right_sidebar:${scope}:v1`;

function normalize(value: unknown, fallback: AppRightSidebarState, { minWidth, maxWidth }: Bounds): AppRightSidebarState {
  const record = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return {
    open: typeof record.open === 'boolean' ? record.open : fallback.open,
    width: typeof record.width === 'number' && Number.isFinite(record.width)
      ? Math.max(minWidth, Math.min(maxWidth, Math.trunc(record.width)))
      : fallback.width,
    layout: 'layout' in record ? normalizePaneLayout(record.layout) : fallback.layout,
    entityPane: Number.isInteger(record.entityPane) && (record.entityPane as number) >= 0 && (record.entityPane as number) < MAX_PANES
      ? record.entityPane as number
      : fallback.entityPane,
  };
}

function parse(text: string | null): unknown {
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * Reads a scope's stored state and writes it back in the current form. A scope with no current value takes its `v1`
 * value (open and width; the layout starts as one pane), or else whatever `migrate` recovers from older keys; the
 * keys it migrated from are then removed. A failed write leaves them in place so the next read can migrate again.
 */
export function loadAppRightSidebarState(storage: StateStorage, scope: string, fallback: AppRightSidebarState, bounds: Bounds, options: {
  migrate?: () => Partial<Omit<AppRightSidebarState, LayoutFields>> | null;
  removeKeys?: readonly string[];
} = {}): AppRightSidebarState {
  const current = storage.getItem(appRightSidebarStorageKey(scope));
  const legacy = current === null ? storage.getItem(legacyStorageKey(scope)) : null;
  let candidate: unknown = parse(current ?? legacy);
  if (current === null && legacy === null) {
    try { candidate = options.migrate?.() ?? null; } catch { candidate = null; }
  }
  const value = normalize(candidate, fallback, bounds);
  try {
    storage.setItem(appRightSidebarStorageKey(scope), JSON.stringify(value));
    storage.removeItem(legacyStorageKey(scope));
    options.removeKeys?.forEach(key => storage.removeItem(key));
  } catch {
    // Storage failure must not reset the in-memory state or discard migration keys.
  }
  return value;
}

function browserStorage(): StateStorage | null {
  if (typeof window === 'undefined' || typeof window.localStorage?.getItem !== 'function') return null;
  return window.localStorage;
}

export function useAppRightSidebarState(
  scope: string,
  fallback: Omit<AppRightSidebarState, LayoutFields> & { layout?: PaneLayout } = { open: true, width: 360 },
  options: { minWidth?: number; maxWidth?: number; migrate?: () => Partial<Omit<AppRightSidebarState, LayoutFields>> | null; removeKeys?: readonly string[] } = {},
): [AppRightSidebarState, (patch: Partial<AppRightSidebarState>) => void] {
  const minWidth = options.minWidth ?? APP_RIGHT_SIDEBAR_DEFAULT_MIN_WIDTH;
  const maxWidth = options.maxWidth ?? APP_RIGHT_SIDEBAR_DEFAULT_MAX_WIDTH;
  const fullFallback: AppRightSidebarState = { layout: SINGLE_PANE, entityPane: 0, ...fallback };
  const inputsRef = useRef({ fallback: fullFallback, migrate: options.migrate, removeKeys: options.removeKeys });
  inputsRef.current = { fallback: fullFallback, migrate: options.migrate, removeKeys: options.removeKeys };
  const loadedScopesRef = useRef(new Set<string>());
  const read = useCallback((): AppRightSidebarState => {
    const { fallback: base, migrate, removeKeys } = inputsRef.current;
    const storage = browserStorage();
    if (!storage) return base;
    try {
      if (loadedScopesRef.current.has(scope)) {
        return normalize(parse(storage.getItem(appRightSidebarStorageKey(scope))), base, { minWidth, maxWidth });
      }
      loadedScopesRef.current.add(scope);
      return loadAppRightSidebarState(storage, scope, base, { minWidth, maxWidth }, { migrate, removeKeys });
    } catch {
      return base;
    }
  }, [maxWidth, minWidth, scope]);
  const [stored, setStored] = useState<{ scope: string; value: AppRightSidebarState }>(() => ({ scope, value: read() }));
  const state = useMemo(() => stored.scope === scope ? stored.value : read(), [read, scope, stored]);
  useEffect(() => {
    if (stored.scope !== scope) setStored({ scope, value: state });
  }, [scope, state, stored.scope]);
  useEffect(() => {
    if (stored.scope !== scope) return;
    try {
      browserStorage()?.setItem(appRightSidebarStorageKey(scope), JSON.stringify(state));
    } catch {
      // Browser-local persistence can be unavailable while in-memory intent remains valid.
    }
  }, [scope, state, stored.scope]);
  const update = useCallback((patch: Partial<AppRightSidebarState>) => {
    setStored((current) => {
      const value = current.scope === scope ? current.value : read();
      return { scope, value: normalize({ ...value, ...patch }, value, { minWidth, maxWidth }) };
    });
  }, [maxWidth, minWidth, read, scope]);
  return [state, update];
}
