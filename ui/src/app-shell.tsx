import { fitPanes, type PaneLayout } from '@window-shell/browser/layout';
import { Icon } from './components/icons/Icon';
import { appTip } from './components/shared/AppHoverTips';
import { ResizeSeparator } from './components/shared/ResizeSeparator';
import { createContext, type ComponentChildren, type Ref, type RefObject } from 'preact';
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { createCoalescedRefresh, type CoalescedRefresh, type RefreshRun } from './lib/coalesced-refresh';
import { IconTabList } from './components/shared/IconTabList';
import { APP_RIGHT_SIDEBAR_DEFAULT_MIN_WIDTH, APP_RIGHT_SIDEBAR_DEFAULT_MAX_WIDTH } from './right-sidebar-state';

type AppRightSidebarCommon = {
  id: string;
  ariaLabel: string;
  open: boolean;
  width: number;
  minWidth?: number;
  maxWidth?: number;
  onOpenChange(open: boolean): void;
  onWidthChange(width: number): void;
};

export type DrawerLayout = PaneLayout & { presentation: 'dock' | 'overlay' };

export const APP_RAIL_WIDTHS = { icons: 44.8, both: 208 } as const;

export const CHAT_DETAIL_PREVIEW_MIN_WIDTH = 360;

export type AppRightSidebarDescriptor = AppRightSidebarCommon & (
  | { kind: 'panel'; title: string; icon?: ComponentChildren; content: ComponentChildren }
  | {
      kind: 'tabs';
      tabs: readonly {
        id: string;
        label: string;
        tooltip: string;
        icon: ComponentChildren;
        content: ComponentChildren;
        /** Detail content owns vertical scrolling; tabs and nested header remain anchored. */
        scrollOwner?: 'sidebar' | 'detail';
      }[];
      activeTab: string;
      onActiveTabChange(tab: string): void;
    }
);

export type AppShellContextValue = {
  rightSidebar: AppRightSidebarDescriptor | null;
  registerRightSidebar(ownerId: string): () => void;
  updateRightSidebar(ownerId: string, descriptor: AppRightSidebarDescriptor): void;
  registerInitialRouteLoad(promise: Promise<unknown>): void;
  setRightSidebarOpen?(open: boolean): void;
  setViewSidebarWidth(width: number | null): void;
  viewSidebarLayout?: DrawerLayout;
  previewViewSidebarWidth?(width: number | null): void;
  active: boolean;
  frameHeaderHost?: HTMLElement | null;
  registerFrameHeader?(): () => void;
  /** The sole app-owned location for operational notices. */
  noticeHost?: HTMLElement | null;
  /** Register an active main detail pane as the operational notice outlet. */
  registerMainNoticeHost?(host: HTMLElement): () => void;
};

const noopContext: AppShellContextValue = {
  rightSidebar: null,
  registerRightSidebar: () => () => undefined,
  updateRightSidebar: () => undefined,
  registerInitialRouteLoad: () => undefined,
  setRightSidebarOpen: () => undefined,
  setViewSidebarWidth: () => undefined,
  active: true,
};

const AppShellContext = createContext<AppShellContextValue>(noopContext);
const noopUpdateRightSidebar = () => undefined;

export function AppShellProvider({ value, children }: { value: AppShellContextValue; children: ComponentChildren }): JSX.Element {
  const parent = useContext(AppShellContext);
  return <AppShellContext.Provider value={{
    ...value,
    frameHeaderHost: value.frameHeaderHost === undefined ? parent.frameHeaderHost : value.frameHeaderHost,
    noticeHost: value.noticeHost === undefined ? parent.noticeHost : value.noticeHost,
    registerMainNoticeHost: value.registerMainNoticeHost ?? parent.registerMainNoticeHost,
  }}>{children}</AppShellContext.Provider>;
}

export function useAppShell(): AppShellContextValue {
  return useContext(AppShellContext);
}

function documentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

/**
 * True while this view is active: its tab is the current route and the document is visible.
 * A view holds live data (polling, SSE-driven refetches, on-demand loads) only while active,
 * and reloads each time it becomes active again (see `useRouteLoad`).
 */
export function useViewActive(): boolean {
  const { active } = useAppShell();
  const [visible, setVisible] = useState(documentVisible);
  useEffect(() => {
    const update = () => setVisible(documentVisible());
    update();
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return active && visible;
}

/**
 * Register this mounted view's one bounded initial read with the app warmup barrier.
 * For reads that are already gated on `useViewActive`, such as an enabled query's function;
 * a view's own load effect uses `useRouteLoad`, which registers through this.
 * The barrier entry settles with the read, or earlier when the view stops being the active
 * route or unmounts, or when the returned release is called, so a read that was abandoned
 * or hangs never holds the barrier.
 */
export function useRegisterInitialRouteLoad(): (promise: Promise<unknown>) => () => void {
  const { active, registerInitialRouteLoad } = useAppShell();
  const activeRef = useRef(active);
  const registerInitialRouteLoadRef = useRef(registerInitialRouteLoad);
  activeRef.current = active;
  registerInitialRouteLoadRef.current = registerInitialRouteLoad;
  const registered = useRef(false);
  const release = useRef<() => void>(() => undefined);
  useLayoutEffect(() => (active ? () => release.current() : undefined), [active]);
  return useCallback((promise: Promise<unknown>) => {
    if (!activeRef.current || registered.current) return () => undefined;
    registered.current = true;
    const entry = new Promise<void>((resolve) => {
      release.current = resolve;
      promise.then(() => resolve(), () => resolve());
    });
    registerInitialRouteLoadRef.current(entry);
    return release.current;
  }, []);
}

/**
 * A view's load effect, run only while the view is active (`useViewActive`): when it becomes
 * active (on mount, or later if mounted inactive) and when `deps` change while it is active.
 * Becoming inactive runs the load's cleanup, so its requests are abandoned; a `deps` change
 * while inactive waits for activation. `register` hands the load's promise to the app warmup
 * barrier, which stops waiting for it when the cleanup runs.
 */
export function useRouteLoad(
  load: (register: (promise: Promise<unknown>) => void) => void | (() => void),
  deps: readonly unknown[],
): void {
  const active = useViewActive();
  const register = useRegisterInitialRouteLoad();
  const loadRef = useRef(load);
  loadRef.current = load;
  useLayoutEffect(() => {
    if (!active) return undefined;
    const releases: Array<() => void> = [];
    const cleanup = loadRef.current((promise) => { releases.push(register(promise)); });
    return () => {
      cleanup?.();
      for (const release of releases) release();
    };
  }, [active, ...deps]);
}

/**
 * A live view's load, run through one coalesced refresh (`createCoalescedRefresh`) while the
 * view is active (`useViewActive`). It loads at once when the view becomes active and when
 * `deps` change while it is active, aborting a load in flight. Every `intervalMs` (when
 * given) and on each call of the returned signal it requests a refresh: requests coalesce
 * into at most one in flight and one pending, started at least `LIVE_REFRESH_MIN_INTERVAL_MS`
 * apart, so a signal during a load becomes the trailing refresh. `load` receives the run's
 * AbortSignal; it is aborted when the view becomes inactive, when the load is superseded, or
 * past the run deadline, whose `RefreshDeadlineError` `load` shows as a failed load (see
 * `refreshAbandoned`). Signals while inactive are dropped, because activation loads anyway.
 * The first load is registered with the app warmup barrier.
 */
export function useLiveLoad(load: RefreshRun, deps: readonly unknown[], intervalMs?: number): () => void {
  const active = useViewActive();
  const register = useRegisterInitialRouteLoad();
  const loadRef = useRef(load);
  loadRef.current = load;
  const scheduler = useRef<CoalescedRefresh | null>(null);
  useLayoutEffect(() => {
    if (!active) return undefined;
    const current = createCoalescedRefresh((signal) => loadRef.current(signal));
    scheduler.current = current;
    return () => {
      current.stop();
      if (scheduler.current === current) scheduler.current = null;
    };
  }, [active]);
  useLayoutEffect(() => {
    if (active && scheduler.current) register(scheduler.current.restart());
  }, [active, ...deps]);
  useEffect(() => {
    if (!active || intervalMs === undefined) return undefined;
    const timer = window.setInterval(() => scheduler.current?.request(), intervalMs);
    return () => window.clearInterval(timer);
  }, [active, intervalMs]);
  return useCallback(() => scheduler.current?.request(), []);
}

/** One structural target for the shared DetailPaneNotice portal. */
export function AppOperationalNoticeOutlet({
  className = 'app-operational-notice-slot',
  detailPaneSlot = false,
  registerAsMain,
  testId,
  children,
}: {
  className?: string;
  detailPaneSlot?: boolean;
  /** Main-view registration is explicit so embedded surfaces cannot claim it by default. */
  registerAsMain: boolean;
  testId?: string;
  children?: ComponentChildren;
}): JSX.Element {
  const { active, registerMainNoticeHost } = useAppShell();
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [registeredAsMain, setRegisteredAsMain] = useState(false);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const setHostNode = useCallback((node: HTMLDivElement | null) => {
    if (hostRef.current === node) return;
    hostRef.current = node;
    setHost(node);
  }, []);

  useLayoutEffect(() => {
    if (!active || !registerAsMain || !host || !registerMainNoticeHost) {
      setRegisteredAsMain(false);
      return undefined;
    }
    const ownerShell = host.closest('.detail-pane-shell');
    const nestedInDetailPane = Boolean(ownerShell?.parentElement?.closest('.detail-pane-shell'));
    const forbiddenSurface = host.closest('#app-right-sidebar, .view-sidebar, [hidden]');
    if (nestedInDetailPane || forbiddenSurface) {
      setRegisteredAsMain(false);
      return undefined;
    }
    const unregister = registerMainNoticeHost(host);
    setRegisteredAsMain(true);
    return unregister;
  }, [active, host, registerAsMain, registerMainNoticeHost]);

  return (
    <div
      className={className}
      data-app-operational-notice-outlet={active && registeredAsMain ? 'main' : undefined}
      data-detail-pane-slot={detailPaneSlot ? 'notice' : undefined}
      data-testid={testId}
      ref={setHostNode}
    >
      {children}
    </div>
  );
}

export function useRegisterAppRightSidebar(descriptor: AppRightSidebarDescriptor | null): void {
  const { active, registerRightSidebar, updateRightSidebar: updateSidebar } = useAppShell();
  const updateRightSidebar = updateSidebar ?? noopUpdateRightSidebar;
  const descriptorRef = useRef(descriptor);
  descriptorRef.current = descriptor;
  const ownerId = descriptor?.id ?? null;
  useLayoutEffect(() => {
    if (!active || !ownerId) return undefined;
    const unregister = registerRightSidebar(ownerId);
    const current = descriptorRef.current;
    if (current?.id === ownerId) updateRightSidebar(ownerId, current);
    return unregister;
  }, [active, ownerId, registerRightSidebar, updateRightSidebar]);
  useLayoutEffect(() => {
    if (!active || !descriptor) return;
    updateRightSidebar(descriptor.id, descriptor);
  }, [active, descriptor, updateRightSidebar]);
}

const MAIN_MINIMUM_WIDTH = 202;
const closedDrawer: PaneLayout = { open: false, size: 0, min: 0, max: 0 };

type DrawerIntent = { open: boolean; width: number; minWidth?: number; maxWidth?: number };

export function resolveAppFrameGeometry({ viewportWidth, railWidth, navigationWidth, viewSidebar, rightSidebar }: {
  viewportWidth: number;
  railWidth: number;
  navigationWidth: number;
  viewSidebar: DrawerIntent | null;
  rightSidebar: DrawerIntent | null;
}): { left: DrawerLayout; right: DrawerLayout } {
  const width = Math.max(0, viewportWidth - railWidth);
  const navigationOverhang = Math.max(0, navigationWidth - railWidth);
  const { panes: [left = closedDrawer, right = closedDrawer] } = fitPanes(
    width, Math.max(MAIN_MINIMUM_WIDTH, navigationOverhang), [
      {
        open: viewSidebar?.open ?? false,
        preferredSize: viewSidebar?.width ?? 0,
        minSize: Math.max(viewSidebar?.minWidth ?? 0, navigationOverhang),
        maxSize: Math.floor(viewportWidth * 0.5),
      },
      {
        open: rightSidebar?.open ?? false,
        preferredSize: rightSidebar?.width ?? 0,
        minSize: rightSidebar?.minWidth ?? APP_RIGHT_SIDEBAR_DEFAULT_MIN_WIDTH,
        maxSize: Math.min(rightSidebar?.maxWidth ?? APP_RIGHT_SIDEBAR_DEFAULT_MAX_WIDTH, Math.floor(viewportWidth * 0.6)),
      },
    ],
  );
  return { left: { ...left, presentation: 'dock' }, right: { ...right, presentation: 'dock' } };
}

export function overlayDrawer(preferred: number, available: number): DrawerLayout {
  const size = Math.max(0, Math.min(preferred, available));
  return { open: size > 0, size, min: size, max: size, presentation: 'overlay' };
}

export function AppRightSidebarToggleButton({
  descriptor,
  buttonRef,
  open,
  onOpenChange,
  className = '',
}: {
  descriptor: AppRightSidebarDescriptor;
  buttonRef?: Ref<HTMLButtonElement>;
  open: boolean;
  onOpenChange(open: boolean): void;
  className?: string;
}): JSX.Element {
  const label = `${open ? 'Hide' : 'Show'} ${descriptor.ariaLabel}`;
  return (
    <button
      ref={buttonRef}
      type="button"
      className={`app-right-sidebar-toggle${className ? ` ${className}` : ''}`}
      aria-label={label}
      aria-controls="app-right-sidebar"
      aria-pressed={open}
      {...appTip(label)}
      onClick={() => onOpenChange(!open)}
    >
      <Icon name="rightSidebar" size={18} />
    </button>
  );
}

export function AppRightSidebarHeaderControls({ descriptor }: { descriptor: AppRightSidebarDescriptor }): JSX.Element {
  return <>
        {descriptor.kind === 'panel' ? (
          descriptor.icon ? (
            <span className="app-right-sidebar__panel-icon" aria-hidden="true" {...appTip(descriptor.title)}>
              {descriptor.icon}
            </span>
          ) : <h2>{descriptor.title}</h2>
        ) : (
          <IconTabList
            ariaLabel={descriptor.ariaLabel}
            tabs={descriptor.tabs}
            activeTab={descriptor.activeTab}
            onActiveTabChange={descriptor.onActiveTabChange}
            idPrefix="app-right-sidebar"
            className="app-right-sidebar__tabs"
            presentation="frame"
          />
        )}

  </>;
}

export function AppRightSidebarSurface({
  descriptor,
  closeFocusRef,
  onOpenChange,
  layout,
  onPreviewWidth,
}: {
  descriptor: AppRightSidebarDescriptor;
  onOpenChange(open: boolean): void;
  layout: DrawerLayout;
  onPreviewWidth(width: number | null): void;
  closeFocusRef?: RefObject<HTMLButtonElement>;
}): JSX.Element {
  const detailOwnsScroll = descriptor.kind === 'tabs'
    && descriptor.tabs.find(tab => tab.id === descriptor.activeTab)?.scrollOwner === 'detail';
  return (
    <aside
      id="app-right-sidebar"
      className={`app-right-sidebar app-right-sidebar--${layout.presentation}${detailOwnsScroll ? ' app-right-sidebar--detail-scroll' : ''}`}
      aria-label={descriptor.ariaLabel}
      hidden={!layout.open}
      data-presentation={layout.presentation}
      style={{ '--app-right-sidebar-effective-width': `${layout.size}px` } as JSX.CSSProperties}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        closeFocusRef?.current?.focus({ preventScroll: true });
        onOpenChange(false);
      }}
    >
      {layout.open && layout.presentation === 'dock' ? (
        <ResizeSeparator className="app-right-sidebar__resize" label={`Resize ${descriptor.ariaLabel}`}
          controls="app-right-sidebar" direction={-1} layout={layout}
          onPreview={onPreviewWidth} onResize={descriptor.onWidthChange} />
      ) : null}
      <div className="app-right-sidebar__body">
        {descriptor.kind === 'panel' ? descriptor.content : descriptor.tabs.map((tab) => (
          <div key={tab.id} id={`app-right-sidebar-panel-${tab.id}`} role="tabpanel" aria-labelledby={`app-right-sidebar-tab-${tab.id}`} hidden={descriptor.activeTab !== tab.id}>
            {tab.content}
          </div>
        ))}
      </div>
    </aside>
  );
}

export function ViewSidebarIcon({ open, size = 18 }: { open: boolean; size?: number }): JSX.Element {
  return <Icon name={open ? 'hideViewSidebar' : 'showViewSidebar'} size={size} />;
}
