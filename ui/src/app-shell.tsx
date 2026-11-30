import { fitPanes, type PaneLayout as DrawerSize } from '@window-shell/browser/layout';
import { commandControl, type MandibleCommand, type RegistryCommand } from './commands';
import { Icon } from './components/icons/Icon';
import { ResizeSeparator } from './components/shared/ResizeSeparator';
import { createPortal } from 'react-dom';
import { createContext, type ReactNode, type Ref, type RefObject, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { CommandMenuItems } from './components/shared/CommandMenuItems';
import { DetailPaneMenuTrigger } from './components/shared/DetailPaneMenuTrigger';
import { useAnchoredMenu } from './hooks/useAnchoredMenu';
import { createCoalescedRefresh, type CoalescedRefresh, type RefreshRun } from './lib/coalesced-refresh';
import { TabLine, type TabLineSummary } from './components/shared/TabLine';
import {
  activateTab, continuePaneKeys, MIN_PANE_HEIGHT, moveTab, resolvePaneLayout, type KeyedPane, type PaneLayout, type ResolvedPane,
} from './pane-layout';
import type { IconName } from './components/icons/Icon';
import { APP_RIGHT_SIDEBAR_DEFAULT_MIN_WIDTH, APP_RIGHT_SIDEBAR_DEFAULT_MAX_WIDTH } from './right-sidebar-state';

/** `stacked`: the view sidebar spans the content area above the main area and takes no width from it. */
export type DrawerLayout = DrawerSize & { presentation: 'dock' | 'overlay' | 'stacked' };

export const APP_RAIL_WIDTHS = { icons: 44.8, both: 208 } as const;

export const CHAT_DETAIL_PREVIEW_MIN_WIDTH = 360;

/**
 * A tab of a right area. A tab with nothing to show is `empty`: it stays on its pane's tab line, muted. A `pending` tab
 * shows its content while it learns whether it has anything to show.
 */
export type AppRightSidebarTab = {
  /** Stable within the view. */
  id: string;
  /** Accessible name and hover tip. */
  label: string;
  icon: IconName;
  /** Short text shown beside the icon, such as an entity's short ref. */
  text?: string;
  /** A replaceable tab; its text is set in italics. */
  transient?: boolean;
  /** `detail`: the content owns vertical scrolling and its own header stays anchored. */
  scrollOwner?: 'sidebar' | 'detail';
  /** Commands for this tab's menu, after the shell's own move command. */
  commands?: readonly RegistryCommand[];
  /** Present on closable tabs. */
  onClose?(): void;
} & (
  | { empty: true }
  | { empty?: false; pending?: boolean; summary?: TabLineSummary; content: ReactNode }
);

/** A view's right area. The view owns the state; the shell reports intent through the callbacks. */
export type AppRightSidebarDescriptor = {
  id: string;
  ariaLabel: string;
  open: boolean;
  width: number;
  minWidth?: number;
  maxWidth?: number;
  onOpenChange(open: boolean): void;
  onWidthChange(width: number): void;
  tabs: readonly AppRightSidebarTab[];
  layout: PaneLayout;
  onLayoutChange(layout: PaneLayout): void;
};

/** Whether a right area has anything to show: `null` while no tab has content and some tab is still pending. */
export function rightSidebarEmptiness(descriptor: AppRightSidebarDescriptor): boolean | null {
  if (descriptor.tabs.some(tab => !tab.empty && !tab.pending)) return false;
  return descriptor.tabs.some(tab => !tab.empty) ? null : true;
}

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

export function AppShellProvider({ value, children }: { value: AppShellContextValue; children: ReactNode }): JSX.Element {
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
  children?: ReactNode;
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


type DrawerIntent = { open: boolean; width: number; minWidth?: number; maxWidth?: number };

/**
 * The narrowest main area. Beside a docked view sidebar the main area yields width down to this, then the sidebar down
 * to its minimum; below that the sidebar stacks above the main area. At this width an issue's three-item metadata line
 * has just wrapped to three lines.
 */
export const MAIN_MINIMUM_WIDTH = 202;
const stackedDrawer: DrawerLayout = { open: true, size: 0, min: 0, max: 0, presentation: 'stacked' };

export function resolveAppFrameGeometry({ viewportWidth, railWidth, navigationWidth, viewSidebar, rightSidebar }: {
  viewportWidth: number;
  railWidth: number;
  navigationWidth: number;
  viewSidebar: DrawerIntent | null;
  rightSidebar: DrawerIntent | null;
}): { left: DrawerLayout; right: DrawerLayout } {
  const width = Math.max(0, viewportWidth - railWidth);
  const navigationOverhang = Math.max(0, navigationWidth - railWidth);
  const fit = (left: DrawerIntent | null) => fitPanes(
    width, Math.max(MAIN_MINIMUM_WIDTH, navigationOverhang), [
      {
        open: left?.open ?? false,
        preferredSize: left?.width ?? 0,
        minSize: Math.max(left?.minWidth ?? 0, navigationOverhang),
        maxSize: Math.floor(viewportWidth * 0.5),
      },
      {
        open: rightSidebar?.open ?? false,
        preferredSize: rightSidebar?.width ?? 0,
        minSize: rightSidebar?.minWidth ?? APP_RIGHT_SIDEBAR_DEFAULT_MIN_WIDTH,
        maxSize: Math.min(rightSidebar?.maxWidth ?? APP_RIGHT_SIDEBAR_DEFAULT_MAX_WIDTH, Math.floor(viewportWidth * 0.6)),
      },
    ],
  ).panes as [DrawerSize, DrawerSize];
  const dock = (pane: DrawerSize): DrawerLayout => ({ ...pane, presentation: 'dock' });
  const [left, right] = fit(viewSidebar);
  if (viewSidebar?.open && !left.open) return { left: stackedDrawer, right: dock(fit(null)[1]) };
  return { left: dock(left), right: dock(right) };
}

export function overlayDrawer(preferred: number, available: number): DrawerLayout {
  const size = Math.max(0, Math.min(preferred, available));
  return { open: size > 0, size, min: size, max: size, presentation: 'overlay' };
}

export function AppRightSidebarToggleButton({
  command,
  buttonRef,
  open,
  className = '',
}: {
  command: MandibleCommand;
  buttonRef?: Ref<HTMLButtonElement>;
  open: boolean;
  className?: string;
}): JSX.Element {
  return (
    <button
      ref={buttonRef}
      type="button"
      className={`app-right-sidebar-toggle${className ? ` ${className}` : ''}`}
      aria-controls="app-right-sidebar"
      aria-pressed={open}
      {...commandControl(command)}
    >
      <Icon name="rightSidebar" size={18} />
    </button>
  );
}

/** A view with one tab that can be neither closed nor moved shows no tab line; its content has its own header. */
function hasTabLine(tabs: readonly AppRightSidebarTab[]): boolean {
  return tabs.length > 1 || tabs.some(tab => tab.onClose);
}

type TabMenu = { tab: string; anchor: HTMLElement; focus: HTMLElement; placement: 'bottom-start' | 'bottom-end' };

function AppRightSidebarPane({ descriptor, pane, tabLine, tabLineHost, move, onActivate }: {
  descriptor: AppRightSidebarDescriptor;
  pane: ResolvedPane;
  tabLine: boolean;
  /** Where the tab line renders when it is not at the top of the pane: the top bar, for the upper pane. */
  tabLineHost: HTMLElement | null;
  /** The move command's target pane, or null when the pane's tabs cannot move. */
  move: { toPane: 0 | 1; title: string; run(id: string): void } | null;
  onActivate(id: string): void;
}): JSX.Element {
  const byId = new Map(descriptor.tabs.map(tab => [tab.id, tab]));
  const tabs = pane.tabs.map(id => byId.get(id)!);
  const detailOwnsScroll = pane.shown !== null && byId.get(pane.shown)!.scrollOwner === 'detail';
  const [menu, setMenu] = useState<TabMenu | null>(null);
  const anchorRef = useRef<HTMLElement | null>(null);
  const focusRef = useRef<HTMLElement | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  anchorRef.current = menu?.anchor ?? null;
  focusRef.current = menu?.focus ?? null;
  const close = () => setMenu(null);
  const style = useAnchoredMenu({ open: menu !== null, anchorRef, menuRef, focusRef, onDismiss: close, placement: menu?.placement });
  const shownMenu = menu !== null && style?.visibility === 'visible' ? menu : null;
  useEffect(() => {
    if (shownMenu) menuRef.current?.querySelector<HTMLButtonElement>('[role^="menuitem"]')?.focus();
  }, [shownMenu]);
  const commandsFor = (id: string): MandibleCommand[] => [
    ...(move ? [{ id: `pane.move:${id}`, title: move.title, enabled: true as const, run: () => move.run(id) }] : []),
    ...(byId.get(id)?.commands ?? []),
  ];
  const menuTab = menu && pane.tabs.includes(menu.tab) ? menu.tab : null;
  const menuCommands = menuTab ? commandsFor(menuTab) : [];
  const active = pane.shown;
  const trailing = tabLine && active !== null && commandsFor(active).length > 0 ? (
    <DetailPaneMenuTrigger buttonRef={triggerRef} label={`${byId.get(active)!.label} actions`} title="More"
      expanded={menuTab !== null && menu?.anchor === triggerRef.current}
      onClick={() => setMenu(current => current ? null : { tab: active, anchor: triggerRef.current!, focus: triggerRef.current!, placement: 'bottom-end' })} />
  ) : null;
  const tabLineElement = (
    <TabLine ariaLabel={descriptor.ariaLabel} tabs={tabs} active={pane.shown} onActivate={onActivate}
      edge="bottom" idPrefix="app-right-sidebar" className={tabLineHost ? undefined : 'app-right-sidebar__tab-line'} trailing={trailing}
      onTabMenu={(id, item) => {
        if (commandsFor(id).length === 0) return false;
        setMenu({ tab: id, anchor: item, focus: item.querySelector<HTMLElement>('[role="tab"]') ?? item, placement: 'bottom-start' });
        return true;
      }} />
  );
  return (
    <div className={`app-right-sidebar__pane${detailOwnsScroll ? ' app-right-sidebar__pane--detail-scroll' : ''}`}>
      {tabLine && (tabLineHost ? createPortal(tabLineElement, tabLineHost) : tabLineElement)}
      {menuTab && (
        <div ref={menuRef} className="detail-pane-menu app-anchored-menu" role="menu" popover="manual"
          aria-label={`${byId.get(menuTab)!.label} actions`} style={style}>
          <CommandMenuItems commands={menuCommands} onClose={() => { close(); menu!.focus.focus({ preventScroll: true }); }} />
        </div>
      )}
      <div className="app-right-sidebar__body">
        {tabs.map(tab => tab.empty ? null : (
          <div key={tab.id} className="app-right-sidebar__panel" hidden={pane.shown !== tab.id}
            {...(tabLine ? { id: `app-right-sidebar-panel-${tab.id}`, role: 'tabpanel', 'aria-labelledby': `app-right-sidebar-tab-${tab.id}` } : {})}>
            {tab.content}
          </div>
        ))}
      </div>
    </div>
  );
}

/** The upper pane's height while two panes share `height`, as a separator layout. */
function upperPaneSize(height: number, split: number): DrawerSize {
  const { panes: [upper] } = fitPanes(height, MIN_PANE_HEIGHT, [
    { open: true, preferredSize: Math.round(split * height), minSize: MIN_PANE_HEIGHT },
  ]);
  return upper!;
}

/** Keys the shown panes so that a pane continuing an earlier one keeps its mounted content. */
function usePaneKeys(panes: readonly ResolvedPane[]): readonly KeyedPane[] {
  const previous = useRef<readonly KeyedPane[]>([]);
  const keyed = continuePaneKeys(previous.current, panes);
  useLayoutEffect(() => { previous.current = keyed; });
  return keyed;
}

export function AppRightSidebarSurface({
  descriptor,
  closeFocusRef,
  onOpenChange,
  layout,
  headerHost,
  onPreviewWidth,
}: {
  descriptor: AppRightSidebarDescriptor;
  onOpenChange(open: boolean): void;
  layout: DrawerLayout;
  /** The top bar's host for the upper pane's tab line. */
  headerHost: HTMLElement | null;
  onPreviewWidth(width: number | null): void;
  closeFocusRef?: RefObject<HTMLButtonElement | null>;
}): JSX.Element {
  const resolved = resolvePaneLayout(descriptor.layout, descriptor.tabs);
  const tabLine = hasTabLine(descriptor.tabs);
  const keys = usePaneKeys(resolved.panes);
  const asideRef = useRef<HTMLElement>(null);
  const [height, setHeight] = useState(0);
  const [previewUpper, setPreviewUpper] = useState<number | null>(null);
  const stacked = resolved.panes.length === 2;
  useLayoutEffect(() => {
    if (!stacked) return undefined;
    const aside = asideRef.current!;
    const measure = () => setHeight(aside.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(aside);
    return () => observer.disconnect();
  }, [stacked]);
  const change = (next: PaneLayout) => {
    if (next !== descriptor.layout) descriptor.onLayoutChange(next);
  };
  const activate = (id: string) => change(activateTab(resolved.placed, id));
  const movedTab = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id = movedTab.current;
    movedTab.current = null;
    if (id) document.getElementById(`app-right-sidebar-tab-${id}`)?.focus({ preventScroll: true });
  });
  const single = resolved.panes.length === 1 && resolved.panes[0]!.tabs.length === 1;
  const moveFor = (pane: ResolvedPane) => {
    if (single) return null;
    const toPane: 0 | 1 = pane.index === 0 ? 1 : 0;
    return {
      toPane,
      title: toPane === 1 ? 'Move to lower pane' : 'Move to upper pane',
      run: (id: string) => {
        movedTab.current = id;
        change(moveTab(resolved.placed, id, toPane));
      },
    };
  };
  const fitted = stacked && height > 0 ? upperPaneSize(height, resolved.split) : null;
  const upper = fitted?.open ? fitted : null;
  const upperSize = upper ? previewUpper ?? upper.size : undefined;
  const rows = !stacked ? undefined
    : upperSize === undefined ? `minmax(0, ${resolved.split}fr) minmax(0, ${1 - resolved.split}fr)`
    : `${upperSize}px minmax(0, 1fr)`;
  return (
    <aside
      ref={asideRef}
      id="app-right-sidebar"
      className={`app-right-sidebar app-right-sidebar--${layout.presentation}${stacked ? ' app-right-sidebar--stacked' : ''}`}
      aria-label={descriptor.ariaLabel}
      hidden={!layout.open}
      data-presentation={layout.presentation}
      style={{
        ...(upperSize !== undefined && { '--app-right-sidebar-split': `${upperSize}px` }),
        gridTemplateRows: rows,
      } as CSSProperties}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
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
      {resolved.panes.map((pane, position) => (
        <AppRightSidebarPane key={keys[position]!.key} descriptor={descriptor} pane={pane} tabLine={tabLine}
          tabLineHost={position === 0 ? headerHost : null} move={moveFor(pane)} onActivate={activate} />
      ))}
      {upper && upperSize !== undefined ? (
        <ResizeSeparator className="app-right-sidebar__split" label={`Resize ${descriptor.ariaLabel} panes`}
          controls="app-right-sidebar" axis="y" direction={1} layout={{ ...upper, size: upperSize }}
          onPreview={setPreviewUpper}
          onResize={(size) => change({ ...resolved.placed, split: size / height })} />
      ) : null}
    </aside>
  );
}
