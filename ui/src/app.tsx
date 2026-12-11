import './annotation/notesShield';
import { IntegrationIntroduction } from './components/AgentIntegrations';
import { SESSION_OPEN_TARGET_SETTING, SessionOpenTargetContext, sessionOpenTarget } from './session-open-target';
import { Icon, type IconName } from './components/icons/Icon';
import { AppHoverTips, appTip } from './components/shared/AppHoverTips';
import { command, CommandRegistryProvider, RegisteredCommands, unless, useShortcutOverrides, type CatalogueCommand } from './commands';
import { VIEW_TITLES } from './view-titles';
import { NativeTopBarBand } from './components/NativeTopBarBand';
import { useAppHistory } from './hooks/useAppHistory';
import { AppFrame } from './app-frame';
import { useChromeAppearancePreview } from './hooks/useChromeAppearancePreview';
import type { ChromeAppearanceTheme } from './chrome-appearance';
import { useNativeWindowPresentation } from './native-window-presentation';
import { browserResourceKeys, refreshBrowserResources } from './query/browserResources';
import { invalidateActivityTargets } from './query/activityTargets';
import { isWorkUnitEvent } from './query/boardIssueInvalidation';
import { TAG_UPDATED_SSE, tagEventKinds } from './query/tags';
import { BRIEFING_EVENT_VALUES, DASHBOARD_BADGE_COUNTS, DOMAIN_EVENTS } from '../../src/contracts';
import { createRoot } from 'react-dom/client';
import { applyActivityForm } from '@window-shell/browser/activity';
import { ActivityIndicator } from '@window-shell/react/indicators';
import { type ReactNode, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type PointerEvent as ReactPointerEvent, type KeyboardEvent as ReactKeyboardEvent, type CSSProperties } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';

import {
  approveRequest, type ShownRequestApproval,
  startProviderChat,
  getRequestHistory,
  refreshRequestQueue,
  getConsoleSessions,
  getDashboardBadges,
  getAppThemePreference,
  setDesktopWindowTheme,
  getIssueRepos,
  getRepoBranches,
  getSettings,
  getUserAppRailOrderSetting,
  getUserSetting,
  getRepos,
  invalidateDashboardCaches,
  normalizeInstanceInfo,
  sameInstanceInfo,
  loadOperationCatalog,
  triggerRepoScan,
  rejectRequest,
  retryRequest,
  scanIssues,
  updateAppThemePreference,
  updateSetting,
  updateUserAppRailOrderSetting,
  updateUserSetting,
  canEditUserPreferences,
  canPerformOperation,
  type UserAppearanceSettingKey,
  type InstanceInfo,
  type DashboardBadgeCounts,
} from './api';
import { readBootInstanceInfo } from './boot-instance';
import { usePreviewInteraction } from './preview-interaction';
import {
  AppearanceSettingsContext,
  DEFAULT_APPEARANCE_SETTINGS,
  APPEARANCE_SETTING_KEYS,
  appearanceCssVariables,
  appearanceSettingValue,
  reconcileAppearanceSettings,
  withAppearanceSetting,
} from './appearance-settings';
import type { SSEPayload, SseConnectionState } from './sse-client';
import { acquireSharedSse, shouldSkipFallbackPoll } from './sse-shared';
import {
  ensureClientAccess,
  getClientAccessState,
  retryClientAccess,
  subscribeClientAccessState,
} from './client-auth-token';
import { DetailPaneNotice } from './components/shared/DetailPaneNotice';
import { PreviewAppearanceTools } from './components/preview/PreviewAppearanceTools';
import { useDashboardConnection, useDashboardStartupFrame } from './hooks/useDashboardConnection';
import { installTauriDeepLinkHandler } from './deep-links';
import {
  currentRoute,
  navigateTo,
  replaceRoute,
  routeFromUrl,
  shortRouteId,
  spacesRoute,
  type SpacesRouteTarget,
  type Route,
  type ViewTab,
  viewHref,
} from './routing';
import { useHiddenViewSidebars } from './view-sidebar-visibility';
import { moveRetiredViewState } from './retired-view-state';
import { appPath, VIEW_TABS } from '../../src/app-routes';
import { replaceRequestRoute } from './views/request-review-navigation';
import { RouteNotFound } from './components/shared/EntityRouteState';
import {
  AppShellProvider,
  APP_RAIL_WIDTHS,
  AppRightSidebarSurface,
  overlayDrawer,
  resolveAppFrameGeometry,
  rightSidebarEmptiness,
  type AppRightSidebarDescriptor,
  type AppShellContextValue,
} from './app-shell';
import { useAppRightSidebarState } from './right-sidebar-state';

import {
  REQUEST_AUTO_RETURN_TO_OVERVIEW_SETTING,
  REQUEST_AUTO_SHOW_CONSOLE_SETTING,
  REQUEST_RETAIN_FINALIZED_SELECTION_SETTING,
  enabledSetting,
} from './request-preferences';
import type { MandibleRequest } from './views/request';
import type { IssueRepoSummary } from './views/issues';
import type { RepoBranch, Repo } from './views/projects/projects-model';
import type { GraphNodeType } from './views/graph';
import {
  appReducer,
  requestEventRequiresProjectionRefresh,
  initialState,
  loadCachedState,
  saveCachedState,
  selectBadgeCounts,
  parseRequestOutputEvent,
  parseRequestResolvedId,
} from './state';
import { createRequestOutputCoalescer } from './request-output-coalescer';
import { createRequestProjectionRefresh } from './request-projection-refresh';
import type { BugRef, ConsoleSessionPayload } from './state';
import {
  normalizeAppThemeMode,
  normalizeTerminalThemeId,
  resolveAppThemeMode,
  resolveTerminalTheme,
} from './theme';
import {
  readInitialViewSidebarWidths,
  viewSidebarGeometryForRoute,
  type ViewSidebarWidths,
} from './view-sidebar-geometry';

import {
  adoptAgentSessionFromLocation,
  getAgentPageBinding,
  subscribeAgentPageBinding,
  withAgentSession,
} from './agent-page-binding';
import { normalizeSidebarGroupLimit, SIDEBAR_GROUP_LIMIT_SETTING, SidebarGroupLimitContext } from './components/shared/sidebar-group-settings';
import { queryClient } from './query/client';
import { applyConversationSse } from './query/conversationSse';
import { AgentationHost } from './annotation/AgentationHost';
import { startInterfaceNotes } from './annotation/interfaceNotesStore';
import { AgentationToggleButton } from './annotation/AgentationToggleButton';
import { setToolbarVisible, useToolbarVisible } from './annotation/toolbarView';
import { InterfaceNotesMenu } from './annotation/InterfaceNotesMenu';
import { mandibleNotesMenuPorts } from './annotation/mandibleNotes';
import type { ConversationAppendPayload } from './query/conversationData';
import {
  APP_RAIL_ORDER_SETTING_KEY,
  DEFAULT_APP_RAIL_ORDER,
  moveAppRailItem,
  parseAppRailOrderSetting,
  readAppRailPreviewOrder,
  clearAppRailPreviewOrder,
  reconcileAppRailOrder,
  serializeAppRailOrderSetting,
  hasExplicitStartupDestination,
  startupRailDestination,
  writeAppRailPreviewOrder,
  type AppRailGroup,
  type AppRailOrderPreference,
} from './app-rail-order';

import '@xterm/xterm/css/xterm.css';
import '@xyflow/react/dist/style.css';
import './components/spaces/AddToSpace.css';
import './views/filters/issue-predicate-filter.css';
import './views/spaces/renderers.css';
import './views/spaces/space-board.css';
import './views/spaces/SpaceCanvas.css';
import './views/spaces/space-collection.css';
import './views/spaces/SpaceExportDialog.css';
import './views/spaces/SpaceItemPicker.css';
import './views/spaces/SpaceSeedDialog.css';
import './views/spaces/SpacesSidebar.css';
import './views/spaces/SpacesViewShell.css';
import { savedSpacesSelection, writeSpacesLastView } from './views/spaces/last-view';
import './views/spaces/SpaceTypeIndicator.css';
import './views/tasks.css';
import './style.css';

const LAST_SEEN_COMMIT_KEY = 'mandible-last-seen-commit';
const THEME_COLOR_BY_RESOLVED_THEME = {
  dark: '#181818',
  light: '#FFFFFF',
} as const;
type RenderableTab = ViewTab;
type RouteInitialDataContext = {
  settings: Record<string, string>;
  instanceInfo: InstanceInfo | null;
  sidebarGroupLimit: number;
  agentBinding: string | null;
};
type RouteInitialDataWarmer = (
  params: Record<string, string>,
  context: RouteInitialDataContext,
) => Promise<void>;
type RouteDataLoadOptions = { background?: boolean; route?: Route };

async function warmRouteModule(
  module: { warmInitialData: RouteInitialDataWarmer },
  params: Record<string, string>,
  context: RouteInitialDataContext,
): Promise<void> {
  await module.warmInitialData(params, context);
}

const RENDERABLE_TABS: RenderableTab[] = [
  'overview',
  'requests',
  'artifacts',
  'projects',
  'issues',
  'settings',
  'notifications',
  'console',
  'logs',
  'graph',
  'timeline',
  'spaces',
  'briefing',
  'tasks',
];

const loadRequestQueueView = () =>
  import('./views/request').then((module) => ({ default: module.RequestQueueView }));
const loadArtifactsView = () =>
  import('./views/artifacts').then((module) => ({ default: module.ArtifactsView }));
const loadNotificationsView = () =>
  import('./views/notifications').then((module) => ({ default: module.NotificationsView }));
const loadIssuesView = () =>
  import('./views/issues').then((module) => ({ default: module.IssuesView }));
const loadConversationsView = () =>
  import('./views/conversations').then((module) => ({ default: module.ConversationsView }));
const loadSettingsView = () =>
  import('./views/settings').then((module) => ({ default: module.SettingsView }));
const loadProjectsView = () =>
  import('./views/projects/ProjectsView').then((module) => ({ default: module.ProjectsView }));
const loadLogsView = () =>
  import('./views/logs').then((module) => ({ default: module.LogsView }));
const loadGraphView = () =>
  import('./views/graph').then((module) => ({ default: module.GraphView }));
const loadTimelineView = () =>
  import('./views/timeline').then((module) => ({ default: module.TimelineView }));
const loadSpacesTab = () =>
  import('./views/spaces/SpacesTab').then((module) => ({ default: module.SpacesTab }));
const loadSessionOverviewView = () =>
  import('./views/session-overview').then((module) => ({ default: module.SessionOverviewView }));
const loadBriefingView = () =>
  import('./views/briefing').then((module) => ({ default: module.BriefingView }));
const loadTasksView = () =>
  import('./views/tasks').then((module) => ({ default: module.TasksView }));

const LazyRequestQueueView = lazy(loadRequestQueueView);
const LazyArtifactsView = lazy(loadArtifactsView);
const LazyNotificationsView = lazy(loadNotificationsView);
const LazyIssuesView = lazy(loadIssuesView);
const LazyConversationsView = lazy(loadConversationsView);
const LazySettingsView = lazy(loadSettingsView);
const LazyProjectsView = lazy(loadProjectsView);
const LazyLogsView = lazy(loadLogsView);
const LazyGraphView = lazy(loadGraphView);
const LazyTimelineView = lazy(loadTimelineView);
const LazySpacesTab = lazy(loadSpacesTab);
const LazySessionOverviewView = lazy(loadSessionOverviewView);
const LazyBriefingView = lazy(loadBriefingView);
const LazyTasksView = lazy(loadTasksView);

const ROUTE_CHUNK_LOADERS: Partial<Record<RenderableTab, () => Promise<unknown>>> = {
  requests: loadRequestQueueView,
  artifacts: loadArtifactsView,
  notifications: loadNotificationsView,
  issues: loadIssuesView,
  console: loadConversationsView,
  settings: loadSettingsView,
  projects: loadProjectsView,
  logs: loadLogsView,
  graph: loadGraphView,
  timeline: loadTimelineView,
  spaces: loadSpacesTab,
  overview: loadSessionOverviewView,
  briefing: loadBriefingView,
  tasks: loadTasksView,
};

const ROUTE_INITIAL_DATA_WARMERS: Partial<Record<RenderableTab, RouteInitialDataWarmer>> = {
  artifacts: async (params, context) => warmRouteModule(await import('./views/artifacts'), params, context),
  graph: async (params, context) => warmRouteModule(await import('./views/graph'), params, context),
  briefing: async (params, context) => warmRouteModule(await import('./views/briefing'), params, context),
  logs: async (params, context) => warmRouteModule(await import('./views/logs'), params, context),
  notifications: async (params, context) => warmRouteModule(await import('./views/notifications'), params, context),
  overview: async (params, context) => warmRouteModule(await import('./views/session-overview'), params, context),
  tasks: async (params, context) => warmRouteModule(await import('./views/tasks'), params, context),
  spaces: async (params, context) => warmRouteModule(await import('./views/spaces/SpacesTab'), params, context),
  timeline: async (params, context) => warmRouteModule(await import('./views/timeline'), params, context),
  issues: async (params, context) => warmRouteModule(await import('./views/issues'), params, context),
  console: async (params, context) => warmRouteModule(await import('./views/conversations'), params, context),
};

type IdleRouteWindow = Window & {
  requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
  cancelIdleCallback?: (handle: number) => void;
};

function scheduleRouteWarmup(callback: () => void): () => void {
  const idleWindow = window as IdleRouteWindow;
  if (idleWindow.requestIdleCallback) {
    const handle = idleWindow.requestIdleCallback(callback, { timeout: 1_500 });
    return () => idleWindow.cancelIdleCallback?.(handle);
  }
  const handle = window.setTimeout(callback, 150);
  return () => window.clearTimeout(handle);
}

const INACTIVE_APP_SHELL_CONTEXT: AppShellContextValue = {
  rightSidebar: null,
  registerRightSidebar: () => () => undefined,
  updateRightSidebar: () => undefined,
  registerInitialRouteLoad: () => undefined,
  setViewSidebarWidth: () => undefined,
  // Keep keep-alive route sidebars in controlled mode while hidden so they
  // cannot republish a stale local hook value over the active route's storage.
  viewSidebarLayout: { open: false, size: 0, min: 0, max: 0, presentation: 'dock' },
  active: false,
};


function getLastSeenCommit(): string | null {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    return window.localStorage.getItem(LAST_SEEN_COMMIT_KEY);
  } catch {
    return null;
  }
}

function setLastSeenCommit(hash: string): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(LAST_SEEN_COMMIT_KEY, hash);
  } catch {
    return;
  }
}

function applyRootAppTheme(mode: ReturnType<typeof normalizeAppThemeMode>, prefersDark: boolean, settings: Record<string, string>): ChromeAppearanceTheme {
  const resolvedTheme = resolveAppThemeMode(mode, prefersDark);
  const terminalThemeId = normalizeTerminalThemeId(
    settings[resolvedTheme === 'dark' ? 'terminal_theme_dark' : 'terminal_theme_light'],
  );
  const terminalTheme = resolveTerminalTheme(resolvedTheme, terminalThemeId);
  const root = document.documentElement;
  root.dataset.themeMode = mode;
  root.dataset.theme = resolvedTheme;
  root.dataset.terminalTheme = terminalThemeId;
  root.style.setProperty('--terminal-bg', terminalTheme.background);
  root.style.setProperty('--terminal-fg', terminalTheme.foreground);
  root.style.setProperty('--terminal-cursor', terminalTheme.cursor);
  root.style.setProperty('--terminal-selection-bg', terminalTheme.selectionBackground);
  const metaThemeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (metaThemeColor) {
    metaThemeColor.content = THEME_COLOR_BY_RESOLVED_THEME[resolvedTheme];
  }
  return resolvedTheme;
}

/** The host app-theme preference the daemon stamped on the served page. */
function stampedAppThemeMode(): ReturnType<typeof normalizeAppThemeMode> | null {
  if (typeof document === 'undefined') return null;
  const stamped = document.documentElement.dataset.themeMode;
  return stamped === undefined ? null : normalizeAppThemeMode(stamped);
}

function updateRootAppTheme(settings: Record<string, string>, previewTheme?: ChromeAppearanceTheme, onResolved?: (theme: ChromeAppearanceTheme) => void): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => undefined;
  }
  const mode = previewTheme ?? normalizeAppThemeMode(settings.app_theme);
  void setDesktopWindowTheme(mode === 'system' ? null : mode).catch((error) => {
    console.error('Failed to update native window theme:', error);
  });
  const query = window.matchMedia('(prefers-color-scheme: dark)');
  const apply = () => onResolved?.(applyRootAppTheme(mode, query.matches, settings));
  apply();
  if (mode !== 'system') {
    return () => undefined;
  }
  query.addEventListener('change', apply);
  return () => query.removeEventListener('change', apply);
}

type NavItem = {
  tab: ViewTab;
  label: string;
  title: string;
  badge?: number;
  /** What the badge counts, given its count. */
  badgeLabel?: (count: number) => string;
  badgeClass?: string;
  icon: IconName;
};

type AppRailPreviewOrder = string[];

type AppRailDrag = {
  itemId: string;
  pointerId: number;
  startX: number;
  startY: number;
  active: boolean;
  overId: string;
  originOrder: AppRailPreviewOrder;
  order: AppRailPreviewOrder;
};

const APP_RAIL_DRAG_THRESHOLD_PX = 6;

// Tabs that use the shared resize-rail layout (<ViewSidebar>). Issue e29a8c5.
const RESIZE_RAIL_TABS = new Set<ViewTab | null>([
  'requests',
  'artifacts',
  'briefing',
  'console',
  'graph',
  'issues',
  'notifications',
  'spaces',
  'tasks',
  'timeline',
  'projects',
]);

function isRenderableTab(tab: ViewTab | null): tab is RenderableTab {
  return RENDERABLE_TABS.includes(tab as RenderableTab);
}

function routeForTab(
  tab: RenderableTab,
  activeRoute: Route,
  snapshots: Partial<Record<RenderableTab, Route>>,
): Route {
  return activeRoute.tab === tab
    ? activeRoute
    : snapshots[tab] ?? { path: { kind: 'view', tab }, tab, entity: null, params: {} };
}

function App(): JSX.Element {
  const agentationVisible = useToolbarVisible();
  const [clientAccess, setClientAccess] = useState(getClientAccessState);
  const [accessEverReady, setAccessEverReady] = useState(clientAccess.phase === 'ready');
  const accessReady = clientAccess.phase === 'ready';
  const interactionFailure = usePreviewInteraction();
  const { connection, monitor: daemonMonitor, observedOutage, outageIndicator } = useDashboardConnection();
  const daemonReady = connection.phase === 'ready';
  const daemonUnavailable = connection.phase === 'outage';
  const daemonHealth = daemonReady ? connection.health : null;
  useDashboardStartupFrame(daemonReady && (accessReady || clientAccess.phase === 'failed'), daemonHealth?.startup_epoch, observedOutage);
  useEffect(() => (accessReady ? startInterfaceNotes() : undefined), [accessReady]);
  useEffect(() => {
    const unsubscribe = subscribeClientAccessState((next) => {
      setClientAccess(next);
      if (next.phase === 'ready') setAccessEverReady(true);
    });
    void ensureClientAccess();
    const retry = () => {
      if (document.visibilityState !== 'visible') return;
      if (getClientAccessState().phase === 'failed') void retryClientAccess();
    };
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', retry);
    return () => {
      unsubscribe();
      window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', retry);
    };
  }, []);
  const [state, dispatch] = useReducer(appReducer, undefined, () => ({
    ...initialState,
    ...loadCachedState(),
  }));
  const navigation = useAppHistory();
  const route = useMemo(() => {
    const url = new URL(navigation.href);
    return routeFromUrl(new URL(withAgentSession(`${url.pathname}${url.search}`, getAgentPageBinding()), url));
  }, [navigation.href, navigation.revision]);
  const [startupDestinationPending, setStartupDestinationPending] = useState(() =>
    typeof window !== 'undefined' && !hasExplicitStartupDestination(window.location.pathname));
  const [startupSettingsReady, setStartupSettingsReady] = useState(false);
  const [hostAppTheme, setHostAppTheme] = useState<'system' | 'light' | 'dark' | null>(stampedAppThemeMode);
  const hostAppThemeRevisionRef = useRef(0);
  const [railDrag, setRailDrag] = useState<AppRailDrag | null>(null);
  const railDragRef = useRef<AppRailDrag | null>(null);
  const [pendingRailOrder, setPendingRailOrder] = useState<AppRailPreviewOrder | null>(null);
  const [railOrderReady, setRailOrderReady] = useState(false);
  const [railOrderLoadError, setRailOrderLoadError] = useState<string | null>(null);
  const [railOrderSetting, setRailOrderSetting] = useState<string | undefined>(undefined);
  const [previewRailOrder, setPreviewRailOrder] = useState<AppRailOrderPreference | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      return readAppRailPreviewOrder(window.localStorage);
    } catch {
      return null;
    }
  });
  const railMutationRef = useRef(0);
  const railMutationPendingRef = useRef(false);
  const previewOrderMigrationRef = useRef(false);
  const railRequestRef = useRef(0);
  const railRevisionRef = useRef(0);
  const [appearance, setAppearance] = useState(DEFAULT_APPEARANCE_SETTINGS);
  const [appearanceReady, setAppearanceReady] = useState(false);
  const [appearanceError, setAppearanceError] = useState<string | null>(null);
  const appearanceRevisionRef = useRef<Record<UserAppearanceSettingKey, number>>({
    chat_stream_max_width_px: 0,
    ui_font_face: 0,
    ui_font_size: 0,
    detail_font_face: 0,
    detail_font_size: 0,
  });
  const [railAnnouncement, setRailAnnouncement] = useState('');
  const railNavRef = useRef<HTMLElement | null>(null);
  const railRouteRef = useRef(route.tab);
  const suppressedRailClickRef = useRef<{ itemId: string; until: number } | null>(null);
  const [viewSidebarWidths, setViewSidebarWidths] = useState<ViewSidebarWidths>(
    readInitialViewSidebarWidths,
  );
  const [hiddenViewSidebars, setViewSidebarHidden] = useHiddenViewSidebars();
  const [fallbackNoticeHost, setFallbackNoticeHost] = useState<HTMLElement | null>(null);
  const [mainNoticeHosts, setMainNoticeHosts] = useState<Array<{ id: number; host: HTMLElement }>>([]);
  const noticeHostRegistrationSequence = useRef(0);
  const registerMainNoticeHost = useCallback((host: HTMLElement) => {
    const id = ++noticeHostRegistrationSequence.current;
    setMainNoticeHosts((current) => [...current, { id, host }]);
    return () => setMainNoticeHosts((current) => current.filter((registration) => registration.id !== id));
  }, []);
  const noticeHost = mainNoticeHosts[0]?.host ?? fallbackNoticeHost;
  const [noticeHeight, setNoticeHeight] = useState(0);
  useLayoutEffect(() => {
    if (!fallbackNoticeHost || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => setNoticeHeight(fallbackNoticeHost.getBoundingClientRect().height));
    observer.observe(fallbackNoticeHost);
    return () => observer.disconnect();
  }, [fallbackNoticeHost]);
  const [visitedTabs, setVisitedTabs] = useState<Set<RenderableTab>>(() => {
    const initial = typeof window === 'undefined' ? null : currentRoute();
    return new Set<RenderableTab>(initial && isRenderableTab(initial.tab) ? [initial.tab] : []);
  });
  const [tabRouteSnapshots, setTabRouteSnapshots] = useState<Partial<Record<RenderableTab, Route>>>(() => {
    const initial = typeof window === 'undefined' ? null : currentRoute();
    return initial && isRenderableTab(initial.tab) ? { [initial.tab]: initial } : {};
  });
  const settingsReturnPathRef = useRef<string | null>(null);
  const [rebuildFailure, setRebuildFailure] = useState<string | null>(null);
  const [instanceInfo, setInstanceInfo] = useState<InstanceInfo | null>(() => readBootInstanceInfo());
  const healthFailure = daemonHealth?.rebuild_failure?.message;
  useEffect(() => {
    if (healthFailure) setRebuildFailure(healthFailure);
  }, [healthFailure]);
  const catalogEpoch = useRef<string | undefined>(undefined);
  const daemonEpoch = daemonHealth?.startup_epoch;
  useLayoutEffect(() => {
    const normalized = normalizeInstanceInfo(daemonHealth?.instance);
    if (!accessReady || !normalized) return;
    const refresh = daemonEpoch !== undefined && catalogEpoch.current !== undefined && catalogEpoch.current !== daemonEpoch;
    catalogEpoch.current = daemonEpoch;
    const controller = new AbortController();
    const loading = loadOperationCatalog(normalized, { refresh, signal: controller.signal });
    if (refresh) setInstanceInfo({ ...normalized });
    void loading.catch(error => {
      if (!controller.signal.aborted) console.error('Operation catalog unavailable', error);
      return false;
    }).then(loaded => {
      if (!controller.signal.aborted) {
        setInstanceInfo(current => loaded || !sameInstanceInfo(current, normalized) ? normalized : current);
      }
    });
    return () => controller.abort();
  }, [accessReady, daemonEpoch, daemonHealth?.instance]);
  const [agentPageBinding, setAgentPageBinding] = useState<string | null>(() => getAgentPageBinding());
  useEffect(() => subscribeAgentPageBinding(setAgentPageBinding), []);
  const [registeredRightSidebar, setRegisteredRightSidebar] = useState<AppRightSidebarDescriptor | null>(null);
  const [fallbackRightSidebarState, updateFallbackRightSidebarState] = useAppRightSidebarState(
    'app',
    { open: false, width: 360 },
  );
  const rightSidebarOwnerRef = useRef<string | null>(null);
  const [viewportWidth, setViewportWidth] = useState(() => (
    typeof window === 'undefined' ? 1280 : window.innerWidth
  ));
  const [navigationWidth, setNavigationWidth] = useState(0);
  const [leftWidthPreview, setLeftWidthPreview] = useState<number | null>(null);
  const [rightWidthPreview, setRightWidthPreview] = useState<number | null>(null);
  const [revealedRightSidebar, setRevealedRightSidebar] = useState<string | null>(null);
  const rightSidebarToggleRef = useRef<HTMLButtonElement>(null);
  const { liquidGlassRegular } = useNativeWindowPresentation();
  const [frameHeaderHost, setFrameHeaderHost] = useState<HTMLDivElement | null>(null);
  const [rightSidebarHeaderHost, setRightSidebarHeaderHost] = useState<HTMLDivElement | null>(null);
  const [frameHeaderOwners, setFrameHeaderOwners] = useState(0);
  const registerFrameHeader = useCallback(() => {
    setFrameHeaderOwners(count => count + 1);
    return () => setFrameHeaderOwners(count => count - 1);
  }, []);
  const [dashboardBadges, setDashboardBadges] = useState<DashboardBadgeCounts | null>(null);
  const lastDashboardSseAtRef = useRef(0);
  // Current shared-SSE connection state, updated from onState, so the fallback
  // poll can gate on connection health rather than last-event receipt.
  const sseStateRef = useRef<SseConnectionState>('idle');
  const [sseWireError, setSseWireError] = useState<string | null>(null);
  // Latest values for the SSE reconnect-resync closure, so the shared-SSE
  // effect need not re-run (and re-register handlers) on every route change.
  const routeTabRef = useRef(route.tab);
  routeTabRef.current = route.tab;
  const routeRef = useRef(route);
  routeRef.current = route;
  const tabRouteSnapshotsRef = useRef(tabRouteSnapshots);
  tabRouteSnapshotsRef.current = tabRouteSnapshots;
  const routeInitialDataContextRef = useRef<RouteInitialDataContext>({
    settings: state.settings,
    instanceInfo,
    sidebarGroupLimit: normalizeSidebarGroupLimit(state.settings[SIDEBAR_GROUP_LIMIT_SETTING]),
    agentBinding: agentPageBinding,
  });
  routeInitialDataContextRef.current = {
    settings: state.settings,
    instanceInfo,
    sidebarGroupLimit: normalizeSidebarGroupLimit(state.settings[SIDEBAR_GROUP_LIMIT_SETTING]),
    agentBinding: agentPageBinding,
  };
  const routeWarmupSettingsLoadRef = useRef<Promise<void>>(Promise.resolve());
  const activeRouteDataLoadRef = useRef<Promise<void>>(Promise.resolve());
  const requestProjectionRefreshRef = useRef<ReturnType<typeof createRequestProjectionRefresh<MandibleRequest>> | null>(null);
  if (!requestProjectionRefreshRef.current) {
    requestProjectionRefreshRef.current = createRequestProjectionRefresh<MandibleRequest>(
      refreshRequestQueue,
      (queue) => dispatch({ type: 'setRequestQueue', queue }),
    );
  }
  const activeRouteInitialLoadsRef = useRef(new Set<Promise<unknown>>());
  // The startup warmup is one pass per page load; an interrupted pass resumes at this tab.
  const startupRouteWarmupNextIndexRef = useRef(0);
  const loadVisibleRouteDataRef = useRef<(
    tab: Route['tab'],
    options?: RouteDataLoadOptions,
  ) => Promise<void>>(() => Promise.resolve());

  const registerRightSidebar = useCallback((ownerId: string) => {
    rightSidebarOwnerRef.current = ownerId;
    return () => {
      if (rightSidebarOwnerRef.current !== ownerId) return;
      rightSidebarOwnerRef.current = null;
      setRegisteredRightSidebar((current) => (current?.id === ownerId ? null : current));
    };
  }, []);
  const updateRightSidebar = useCallback((ownerId: string, descriptor: AppRightSidebarDescriptor) => {
    if (rightSidebarOwnerRef.current !== ownerId) return;
    setRegisteredRightSidebar((current) => current === descriptor ? current : descriptor);
  }, []);
  const registerInitialRouteLoad = useCallback((promise: Promise<unknown>) => {
    const pending = activeRouteInitialLoadsRef.current;
    if (pending.has(promise)) return;
    pending.add(promise);
    void promise.then(
      () => pending.delete(promise),
      () => pending.delete(promise),
    );
  }, []);
  const fallbackRightSidebar = useMemo<AppRightSidebarDescriptor>(() => ({
    id: 'app-preview',
    ariaLabel: 'Preview',
    tabs: [{ id: 'preview', label: 'Preview', icon: 'preview', empty: true }],
    layout: fallbackRightSidebarState.layout,
    onLayoutChange: (layout) => updateFallbackRightSidebarState({ layout }),
    open: fallbackRightSidebarState.open,
    width: fallbackRightSidebarState.width,
    onOpenChange: (open) => updateFallbackRightSidebarState({ open }),
    onWidthChange: (width) => updateFallbackRightSidebarState({ width }),
  }), [fallbackRightSidebarState, updateFallbackRightSidebarState]);
  const rightSidebar = registeredRightSidebar ?? fallbackRightSidebar;
  const viewSidebarGeometry = viewSidebarGeometryForRoute(route.tab);
  const persistedViewSidebarWidth = viewSidebarGeometry
    ? viewSidebarWidths[route.tab as keyof ViewSidebarWidths] ?? viewSidebarGeometry.defaultWidth
    : null;
  const frameRailWidth = APP_RAIL_WIDTHS[state.settings.header_display_mode === 'both' ? 'both' : 'icons'];
  const rightSidebarAvailable = route.tab !== 'settings';
  const settledRightSidebarEmpty = useRef(false);
  const rightSidebarEmpty = rightSidebarEmptiness(rightSidebar) ?? settledRightSidebarEmpty.current;
  settledRightSidebarEmpty.current = rightSidebarEmpty;
  const rightSidebarShown = rightSidebar.open && !rightSidebarEmpty;
  const viewSidebarAvailable = Boolean(viewSidebarGeometry);
  const viewSidebarHidden = route.tab !== null && hiddenViewSidebars.has(route.tab);
  const docked = useMemo(() => resolveAppFrameGeometry({
    viewportWidth,
    railWidth: frameRailWidth,
    navigationWidth,
    viewSidebar: viewSidebarGeometry ? {
      open: !viewSidebarHidden,
      width: leftWidthPreview ?? persistedViewSidebarWidth ?? viewSidebarGeometry.defaultWidth,
      minWidth: viewSidebarGeometry.minWidth,
    } : null,
    rightSidebar: rightSidebarAvailable ? { ...rightSidebar, open: rightSidebarShown, width: rightWidthPreview ?? rightSidebar.width } : null,
  }), [viewportWidth, frameRailWidth, navigationWidth, viewSidebarGeometry, viewSidebarHidden, leftWidthPreview,
    persistedViewSidebarWidth, rightSidebarAvailable, rightSidebar, rightSidebarShown, rightWidthPreview]);
  const overlayRight = revealedRightSidebar === rightSidebar.id;
  const viewSidebarLayout = docked.left;
  const rightSidebarLayout = overlayRight && rightSidebarAvailable && rightSidebarShown && !docked.right.open
    ? overlayDrawer(rightSidebar.width, viewportWidth - frameRailWidth)
    : docked.right;
  const viewSidebarOpen = viewSidebarLayout.open;
  const rightSidebarOpen = rightSidebarLayout.open;

  useLayoutEffect(() => {
    const update = () => setViewportWidth(window.innerWidth);
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  useEffect(() => {
    if (revealedRightSidebar && !(overlayRight && rightSidebarLayout.presentation === 'overlay')) setRevealedRightSidebar(null);
  }, [revealedRightSidebar, overlayRight, rightSidebarLayout.presentation]);

  const setRightSidebarOpen = useCallback((open: boolean) => {
    if (overlayRight && !open) {
      setRevealedRightSidebar(null);
      return;
    }
    if (open && !docked.right.open) setRevealedRightSidebar(rightSidebar.id);
    if (rightSidebar.open !== open) rightSidebar.onOpenChange(open);
  }, [overlayRight, docked.right.open, rightSidebar]);
  const setViewSidebarWidth = useCallback((width: number | null) => {
    if (width === null || !viewSidebarGeometry) return;
    const tab = route.tab as keyof ViewSidebarWidths;
    setViewSidebarWidths((current) => (
      current[tab] === width ? current : { ...current, [tab]: width }
    ));
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      localStorage.setItem(viewSidebarGeometry.storageKey, String(width));
    }
  }, [route.tab, viewSidebarGeometry]);

  const appShellContext = useMemo<AppShellContextValue>(() => ({
    rightSidebar,
    registerRightSidebar,
    updateRightSidebar,
    registerInitialRouteLoad,
    setRightSidebarOpen,
    setViewSidebarWidth,
    viewSidebarLayout: viewSidebarAvailable ? viewSidebarLayout : undefined,
    previewViewSidebarWidth: setLeftWidthPreview,
    active: true,
    noticeHost,
    frameHeaderHost,
    registerFrameHeader,
    registerMainNoticeHost,
  }), [frameHeaderHost, registerFrameHeader, noticeHost, registerMainNoticeHost, registerInitialRouteLoad, rightSidebar, registerRightSidebar, setRightSidebarOpen, setViewSidebarWidth, updateRightSidebar, viewSidebarAvailable, viewSidebarLayout]);

  const effectiveSettings = useMemo(() => (
    hostAppTheme === null ? state.settings : { ...state.settings, app_theme: hostAppTheme }
  ), [hostAppTheme, state.settings]);

  const [resolvedTheme, setResolvedTheme] = useState<ChromeAppearanceTheme>(() => document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');
  const chromeAppearancePreview = useChromeAppearancePreview(instanceInfo, resolvedTheme, liquidGlassRegular);
  useEffect(() => updateRootAppTheme(effectiveSettings, chromeAppearancePreview.themeOverride, setResolvedTheme), [effectiveSettings, chromeAppearancePreview.themeOverride]);

  useEffect(() => {
    let active = true;
    const load = () => {
      void getAppThemePreference().then((preference) => {
        if (!active) return;
        hostAppThemeRevisionRef.current = preference.revision;
        setHostAppTheme(preference.value ?? normalizeAppThemeMode(state.settings.app_theme));
      }).catch(() => undefined);
    };
    load();
    window.addEventListener('focus', load);
    return () => {
      active = false;
      window.removeEventListener('focus', load);
    };
  }, []);

  useEffect(() => {
    const tab = route.tab;
    if (!isRenderableTab(tab)) return;
    setVisitedTabs((current) => {
      if (current.has(tab)) return current;
      const next = new Set(current);
      next.add(tab);
      return next;
    });
    setTabRouteSnapshots((current) => ({ ...current, [tab]: route }));
  }, [route]);

  const navigate = useCallback((path: string) => {
    if (typeof window === 'undefined') {
      return;
    }
    navigateTo(path);
    setStartupDestinationPending(false);
  }, []);

  const navigateToSettings = useCallback(() => {
    if (typeof window !== 'undefined' && currentRoute().tab !== 'settings') {
      settingsReturnPathRef.current = `${window.location.pathname}${window.location.search}`;
    }
    navigate(viewHref('settings'));
  }, [navigate]);


  const handleSettingsClose = useCallback(() => {
    navigate(settingsReturnPathRef.current ?? viewHref('console'));
  }, [navigate]);

  // Spaces home navigation: open a typed-primary Space, or preserve an explicit
  // legacy renderer override when supplied by a deep link / compatibility affordance.
  const navigateToSpace = useCallback(
    (target: SpacesRouteTarget) => {
      if (typeof window === 'undefined') return;
      if (currentRoute().tab !== 'spaces') return;
      navigate(spacesRoute(target));
    },
    [navigate],
  );

  useEffect(() => {
    if (startupDestinationPending) return;
    if (route.tab !== 'spaces') return;
    const { project, space } = route.params;
    if (space) {
      writeSpacesLastView({ projectId: project || null, spaceId: space });
    }
  }, [route, startupDestinationPending]);

  useEffect(() => {
    const handleChange = () => {
      const href = `${window.location.pathname}${window.location.search}`;
      if (withAgentSession(href, getAgentPageBinding()) !== href) {
        replaceRoute(href, window.history.state, false);
      }
      if (hasExplicitStartupDestination(window.location.pathname)) setStartupDestinationPending(false);
    };
    handleChange();
  }, [navigation.revision]);

  const cancelRailInteraction = useCallback((announce = false) => {
    railDragRef.current = null;
    suppressedRailClickRef.current = null;
    setRailDrag(null);
    if (announce) setRailAnnouncement('Navigation reorder cancelled.');
  }, []);

  useEffect(() => {
    if (railRouteRef.current === route.tab) return;
    railRouteRef.current = route.tab;
    cancelRailInteraction(false);
  }, [route.tab, cancelRailInteraction]);

  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !railDragRef.current) return;
      event.preventDefault();
      cancelRailInteraction(true);
    };
    window.addEventListener('keydown', handleEscape);
    return () => {
      window.removeEventListener('keydown', handleEscape);
      railDragRef.current = null;
      suppressedRailClickRef.current = null;
    };
  }, [cancelRailInteraction]);

  useEffect(() => {
    let disposed = false;
    let removeListener: (() => void) | undefined;

    installTauriDeepLinkHandler(navigate)
      .then((cleanup) => {
        if (disposed) {
          cleanup();
          return;
        }
        removeListener = cleanup;
      })
      .catch((error) => {
        console.error('Failed to initialize Mandible deep links:', error);
      });

    return () => {
      disposed = true;
      removeListener?.();
    };
  }, [navigate]);

  useEffect(() => {
    if (typeof window === 'undefined' || route.tab === 'settings') {
      return;
    }
    settingsReturnPathRef.current = `${window.location.pathname}${window.location.search}`;
  }, [route]);

  // The daemon pushes `dashboard:badges` on every change; this GET resyncs only
  // on mount and SSE reconnect. A push that lands while it is in flight is newer.
  const dashboardBadgePushesRef = useRef(0);
  const loadDashboardBadges = useCallback(async () => {
    const pushesAtStart = dashboardBadgePushesRef.current;
    try {
      const counts = await getDashboardBadges();
      if (dashboardBadgePushesRef.current === pushesAtStart) setDashboardBadges(counts);
    } catch {
      // Cached full-view state remains a usable fallback when the aggregate is unavailable.
    }
  }, []);

  const loadRepoData = useCallback(async (
    includeBranches: boolean,
    options: RouteDataLoadOptions = {},
  ) => {
    const repos = await getRepos<Repo>();
    dispatch({ type: 'setRepos', repos });
    if (!includeBranches) return;
    const loadRepoBranches = async (repo: Repo) => {
      const repoId = repo.id;
      if (!repoId) return;
      const branches = await getRepoBranches<RepoBranch>(repoId);
      dispatch({ type: 'setRepoBranches', repoId, branches });
    };
    if (!options.background) {
      await Promise.all(repos.map(loadRepoBranches));
      return;
    }
    if (options.route?.tab !== 'projects') return;
    const requestedRepo = options.route.params.repo;
    const selectedRepo = repos.find((repo) => repo.id === requestedRepo)
      ?? repos.find((repo) => repo.id === 'mandible' || repo.name === 'mandible')
      ?? repos[0];
    if (selectedRepo) await loadRepoBranches(selectedRepo);
  }, []);

  const refreshRequestProjection = useCallback(async (signal?: AbortSignal): Promise<void> => {
    if (!accessReady) return;
    await requestProjectionRefreshRef.current!.refresh(signal);
  }, [accessReady]);

  const loadVisibleRouteData = useCallback(async (
    tab: Route['tab'],
    options: RouteDataLoadOptions = {},
  ) => {
    if (!accessReady) return;
    try {
      switch (tab) {
        case 'requests':
          await Promise.all([
            refreshRequestProjection(),
            getRequestHistory<MandibleRequest>(200).then((history) => dispatch({ type: 'setRequestHistory', history })),
            loadRepoData(!options.background, options),
          ]);
          return;
        case 'console':
          await Promise.all([
            getConsoleSessions<ConsoleSessionPayload>().then((sessions) => dispatch({
              type: 'setConsoleSessions',
              sessions: sessions.map((session) => ({ pinned: false, unread_count: 0, ...session })),
            })),
            loadRepoData(false),
          ]);
          return;
        case 'issues':
          await getIssueRepos<IssueRepoSummary>()
            .then((repos) => {
              if (repos.length > 0) dispatch({ type: 'setIssueRepos', repos });
            });
          return;
        case 'settings':
          // Startup already reads settings for the whole app.
          if (options.background) return;
          dispatch({ type: 'setSettingsLoadError', error: null });
          await getSettings().then((settings) => dispatch({ type: 'setSettings', settings }));
          return;
        case 'projects':
          await loadRepoData(true, options);
          return;
        case 'timeline':
          await loadRepoData(false);
          return;
        default:
          return;
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (tab === 'settings') dispatch({ type: 'setSettingsLoadError', error: message });
      if (options.background) throw error;
    }
  }, [accessReady, loadRepoData, refreshRequestProjection]);
  loadVisibleRouteDataRef.current = loadVisibleRouteData;

  const refreshRailOrder = useCallback(async (): Promise<void> => {
    if (!instanceInfo || !canEditUserPreferences(instanceInfo)) return;
    const legacyPreviewOrder = instanceInfo.role === 'preview'
      && instanceInfo.allowed_effects.includes('preferences:instance')
      && !instanceInfo.allowed_effects.includes('maintenance:shared')
      ? readAppRailPreviewOrder(window.localStorage)
      : null;
    if (legacyPreviewOrder && previewOrderMigrationRef.current) return;
    if (legacyPreviewOrder) previewOrderMigrationRef.current = true;
    const request = railRequestRef.current + 1;
    railRequestRef.current = request;
    const mutationAtStart = railMutationRef.current;
    setRailOrderReady(false);
    setRailOrderLoadError(null);
    try {
      let setting = await getUserAppRailOrderSetting();
      if (legacyPreviewOrder) {
        if (railRequestRef.current !== request || railMutationRef.current !== mutationAtStart) return;
        setting = await updateUserAppRailOrderSetting(serializeAppRailOrderSetting(legacyPreviewOrder));
        clearAppRailPreviewOrder(window.localStorage);
        setPreviewRailOrder(null);
      }
      if (
        railRequestRef.current !== request
        || railMutationRef.current !== mutationAtStart
        || setting.revision < railRevisionRef.current
      ) return;
      railRevisionRef.current = setting.revision;
      setRailOrderSetting(setting.value ?? undefined);
      setRailOrderReady(true);
    } catch (error) {
      if (railRequestRef.current === request) {
        setRailOrderReady(false);
        setRailOrderLoadError(error instanceof Error ? error.message : 'Navigation preferences could not be loaded.');
      }
    } finally {
      if (legacyPreviewOrder) previewOrderMigrationRef.current = false;
    }
  }, [instanceInfo?.allowed_effects, instanceInfo?.role]);

  const refreshAppearance = useCallback(async (): Promise<void> => {
    if (!instanceInfo || !canEditUserPreferences(instanceInfo)) return;
    try {
      const snapshots = await Promise.all(APPEARANCE_SETTING_KEYS.map(getUserSetting));
      const revisions = appearanceRevisionRef.current;
      appearanceRevisionRef.current = reconcileAppearanceSettings(DEFAULT_APPEARANCE_SETTINGS, revisions, snapshots).revisions;
      setAppearance((current) => reconcileAppearanceSettings(current, revisions, snapshots).settings);
      setAppearanceReady(true);
      setAppearanceError(null);
    } catch {
      setAppearanceError('Appearance preferences could not be loaded.');
    }
  }, [instanceInfo?.allowed_effects]);

  const shortcutPreferences = useShortcutOverrides(
    Boolean(instanceInfo && canEditUserPreferences(instanceInfo)),
  );

  useEffect(() => {
    if (instanceInfo && canEditUserPreferences(instanceInfo)) void refreshAppearance();
    if (instanceInfo && !canEditUserPreferences(instanceInfo)) {
      setAppearance(DEFAULT_APPEARANCE_SETTINGS);
      setAppearanceReady(true);
    }
  }, [instanceInfo?.allowed_effects, refreshAppearance]);

  const handleAppearanceSave = useCallback(async (
    key: UserAppearanceSettingKey,
    value: string,
  ): Promise<void> => {
    if (!canEditUserPreferences(instanceInfo)) {
      throw new Error('Appearance settings are unavailable in this instance');
    }
    const previousValue = appearanceSettingValue(appearance, key);
    const revisionAtStart = appearanceRevisionRef.current[key];
    setAppearance((current) => withAppearanceSetting(current, key, value));
    try {
      const snapshot = await updateUserSetting(key, value);
      if (snapshot.revision >= appearanceRevisionRef.current[key]) {
        appearanceRevisionRef.current[key] = snapshot.revision;
        setAppearance((current) => withAppearanceSetting(current, key, snapshot.value));
      }
    } catch (error) {
      if (appearanceRevisionRef.current[key] === revisionAtStart) {
        setAppearance((current) => withAppearanceSetting(current, key, previousValue));
      }
      throw error;
    }
  }, [instanceInfo?.allowed_effects, appearance]);

  useEffect(() => {
    if (!accessReady) return;
    if (instanceInfo && !canEditUserPreferences(instanceInfo)) {
      railRequestRef.current += 1;
      railMutationRef.current += 1;
      railMutationPendingRef.current = false;
      railRevisionRef.current = 0;
      setPendingRailOrder(null);
      setRailOrderSetting(undefined);
      setRailOrderReady(true);
      setRailOrderLoadError(null);
      return;
    }
    if (canEditUserPreferences(instanceInfo)) {
      void refreshRailOrder();
      return;
    }
    railRequestRef.current += 1;
    railMutationRef.current += 1;
    railMutationPendingRef.current = false;
    setPendingRailOrder(null);
    setRailOrderReady(false);
  }, [accessReady, instanceInfo?.allowed_effects, instanceInfo?.role, refreshRailOrder]);

  useEffect(() => {
    const reconcileVisibleRailOrder = () => {
      if (document.visibilityState === 'visible') { void refreshRailOrder(); void refreshAppearance(); }
    };
    document.addEventListener('visibilitychange', reconcileVisibleRailOrder);
    return () => document.removeEventListener('visibilitychange', reconcileVisibleRailOrder);
  }, [refreshRailOrder, refreshAppearance]);

  useEffect(() => {
    if (!accessReady) return;
    // Start the visible view request before the small global aggregate.
    const activeLoad = loadVisibleRouteData(route.tab);
    activeRouteDataLoadRef.current = activeLoad;
    void activeLoad;
    const settingsLoad = getSettings()
      .then((settings) => {
        routeInitialDataContextRef.current = {
          ...routeInitialDataContextRef.current,
          settings,
          sidebarGroupLimit: normalizeSidebarGroupLimit(settings[SIDEBAR_GROUP_LIMIT_SETTING]),
        };
        dispatch({ type: 'setSettings', settings });
        setStartupSettingsReady(true);
      })
      .catch(() => setStartupSettingsReady(true));
    routeWarmupSettingsLoadRef.current = settingsLoad;
  }, [accessReady, route.tab, loadVisibleRouteData]);

  useEffect(() => {
    if (accessReady) void loadDashboardBadges();
  }, [accessReady, loadDashboardBadges]);

  // Warm once the daemon has finished its startup work, so the warmup never meets its cold caches.
  const routeWarmupAllowed = accessReady && daemonHealth?.warm === true;
  useEffect(() => {
    if (!routeWarmupAllowed) return undefined;
    let active = true;
    let cancelScheduled: () => void = () => undefined;
    const tabs = RENDERABLE_TABS.filter((tab) => Boolean(ROUTE_CHUNK_LOADERS[tab]));
    if (startupRouteWarmupNextIndexRef.current >= tabs.length) return undefined;

    const scheduleNext = () => {
      cancelScheduled = scheduleRouteWarmup(() => {
        void (async () => {
          while (active) {
            const pendingActiveLoad = activeRouteDataLoadRef.current;
            await pendingActiveLoad.catch(() => undefined);
            await Promise.resolve();
            const pendingRouteReads = [...activeRouteInitialLoadsRef.current];
            if (pendingRouteReads.length > 0) {
              await Promise.allSettled(pendingRouteReads);
              continue;
            }
            if (pendingActiveLoad === activeRouteDataLoadRef.current) break;
          }
          if (!active) return;

          const tab = tabs[startupRouteWarmupNextIndexRef.current];
          if (!tab) return;
          startupRouteWarmupNextIndexRef.current += 1;
          if (tab !== routeTabRef.current) {
            const tabRoute = routeForTab(tab, routeRef.current, tabRouteSnapshotsRef.current);
            try {
              if (tab === 'issues' || tab === 'console') {
                while (active) {
                  const settingsLoad = routeWarmupSettingsLoadRef.current;
                  await settingsLoad.catch(() => undefined);
                  if (settingsLoad === routeWarmupSettingsLoadRef.current) break;
                }
              }
              if (!active || tab === routeTabRef.current) {
                if (active) scheduleNext();
                return;
              }
              await ROUTE_CHUNK_LOADERS[tab]?.();
              if (active && tab !== routeTabRef.current) {
                await loadVisibleRouteDataRef.current(tab, { background: true, route: tabRoute });
              }
              if (active && tab !== routeTabRef.current) {
                await ROUTE_INITIAL_DATA_WARMERS[tab]?.(tabRoute.params, routeInitialDataContextRef.current);
              }
            } catch (error) {
              // Speculative reads never surface as route notices. Keep one console
              // diagnostic so a failed warmup can still be distinguished from a hit.
              console.warn(`Initial ${tab} route warmup failed`, error);
            }
          }
          if (active) scheduleNext();
        })();
      });
    };

    scheduleNext();
    return () => {
      active = false;
      cancelScheduled();
    };
  }, [routeWarmupAllowed]);

  // SSE real-time updates: register handlers FIRST, then connect, so no
  // events arrive before we are ready to dispatch them.
  useEffect(() => {
    if (!accessReady) return;
    const client = acquireSharedSse();
    // Coalesced issues-list refetch while the issues tab is active.
    let issuesRefreshTimer: number | null = null;
    const scheduleIssuesRefresh = () => {
      if (issuesRefreshTimer !== null) return;
      issuesRefreshTimer = window.setTimeout(() => {
        issuesRefreshTimer = null;
        void loadVisibleRouteDataRef.current('issues');
      }, 1000);
    };
    let requestProjectionRefreshTimer: number | null = null;
    const scheduleRequestProjectionRefresh = () => {
      if (routeTabRef.current !== 'requests' || requestProjectionRefreshTimer !== null) return;
      requestProjectionRefreshTimer = window.setTimeout(() => {
        requestProjectionRefreshTimer = null;
        void loadVisibleRouteDataRef.current('requests');
      }, 50);
    };
    const handler = (payload: SSEPayload) => {
      lastDashboardSseAtRef.current = Date.now();
      if (requestEventRequiresProjectionRefresh(payload.type)) requestProjectionRefreshRef.current!.notePush();
      dispatch({ type: 'sse', payload });
      if (requestEventRequiresProjectionRefresh(payload.type)) {
        scheduleRequestProjectionRefresh();
      }
    };
    const briefingHandler = () => {
      lastDashboardSseAtRef.current = Date.now();
    };
    const dashboardBadgesHandler = (payload: SSEPayload) => {
      lastDashboardSseAtRef.current = Date.now();
      const counts = DASHBOARD_BADGE_COUNTS.safeParse(payload.data);
      if (!counts.success) return;
      dashboardBadgePushesRef.current += 1;
      setDashboardBadges(counts.data);
    };
    const managedReminderHandler = (payload: SSEPayload) => {
      handler(payload);
      window.dispatchEvent(new CustomEvent('managed-reminder:sse', {
        detail: { type: payload.type },
      }));
    };
    const taskCommandHandler = (payload: SSEPayload) => {
      handler(payload);
      const data = typeof payload.data === 'object' && payload.data !== null
        ? payload.data
        : payload;
      window.dispatchEvent(new CustomEvent('task-command:sse', {
        detail: { type: payload.type, data },
      }));
    };
    // Heartbeat: liveness signal only — bump freshness, never cache-invalidate,
    // badge-fetch, or dispatch.
    const heartbeatHandler = () => {
      lastDashboardSseAtRef.current = Date.now();
    };
    const ledgerHandler = () => {
      lastDashboardSseAtRef.current = Date.now();
      if (routeTabRef.current === "issues") scheduleIssuesRefresh();
    };
    const tagHandler = (payload: SSEPayload) => {
      lastDashboardSseAtRef.current = Date.now();
      const kinds = tagEventKinds(payload.data);
      if (kinds.includes('issue')) ledgerHandler();
      if (kinds.includes('request')) scheduleRequestProjectionRefresh();
      if (kinds.includes('reminder')) window.dispatchEvent(new CustomEvent('managed-reminder:sse', { detail: { type: payload.type } }));
    };
    const ledgerEventHandler = (payload: SSEPayload) => {
      if (isWorkUnitEvent(payload.type, payload.data)) ledgerHandler();
    };
    // Coalesce streamed request output: buffer chunks and flush one batched
    // dispatch per frame instead of re-rendering the whole app per chunk. Badge
    // counts do not change on output, so this path skips the per-chunk badge
    // fetch and dashboard-cache invalidation entirely.
    const outputCoalescer = createRequestOutputCoalescer((requestId, chunk) =>
      dispatch({ type: 'requestOutput', requestId, chunk }),
    );
    const requestOutputHandler = (payload: SSEPayload) => {
      lastDashboardSseAtRef.current = Date.now();
      const { requestId, text } = parseRequestOutputEvent(payload);
      if (requestId && text) {
        outputCoalescer.push(requestId, text);
      }
    };
    const requestResolvedHandler = (payload: SSEPayload) => {
      // Terminal flush: drain this request's buffered output before applying the
      // resolution so the final chunk is never dropped or delivered late.
      const requestId = parseRequestResolvedId(payload);
      if (requestId) {
        outputCoalescer.flush(requestId);
      }
      handler(payload);
    };
    const conversationHandler = (payload: SSEPayload) => {
      handler(payload);
      const data = typeof payload.data === 'object' && payload.data !== null ? payload.data : payload;
      if (payload.type === 'conversation:new' || payload.type === 'conversation:updated') {
        applyConversationSse(
          queryClient,
          payload.type as 'conversation:new' | 'conversation:updated',
          data as ConversationAppendPayload,
        );
      }
    };
    const userSettingHandler = (payload: SSEPayload) => {
      lastDashboardSseAtRef.current = Date.now();
      const data = typeof payload.data === 'object' && payload.data !== null
        ? payload.data as Record<string, unknown>
        : null;
      if (data?.version !== 1 || !Number.isSafeInteger(data.revision)) return;
      if (data.key === APP_RAIL_ORDER_SETTING_KEY) {
        if ((data.revision as number) > railRevisionRef.current) void refreshRailOrder();
        return;
      }
      if (data.key === 'shortcut_overrides') {
        shortcutPreferences.refresh(data.revision as number);
        return;
      }
      if (
        APPEARANCE_SETTING_KEYS.includes(data.key as UserAppearanceSettingKey)
        && (data.revision as number) > appearanceRevisionRef.current[data.key as UserAppearanceSettingKey]
      ) void refreshAppearance();
    };
    const daemonHandler = (payload: SSEPayload) => {
      const data = payload.data && typeof payload.data === 'object' ? payload.data : null;
      const record = data as Record<string, unknown> | null;
      const commitHash = typeof record?.commit_hash === 'string' ? record.commit_hash : '';
      if (!commitHash) {
        return;
      }
      if (getLastSeenCommit() === commitHash) {
        return;
      }
      setLastSeenCommit(commitHash);
      const commitSummary =
        typeof record?.commit_summary === 'string' ? record.commit_summary : '';
      const commitDate = typeof record?.commit_date === 'string' ? record.commit_date : '';
      const recentRequests = Array.isArray(record?.recent_requests)
        ? (record.recent_requests as Array<{ id: string; title: string }>)
        : [];
      const rawIssueRefs = Array.isArray(record?.issue_refs)
        ? record.issue_refs
        : (Array.isArray(record?.bug_refs) ? record.bug_refs : []);
      const rawBugRefs = rawIssueRefs;
      const bugRefs: BugRef[] = rawBugRefs
        .map((ref: unknown) => {
          if (ref && typeof ref === 'object' && 'repo_id' in ref && 'issue_id' in ref) {
            return ref as BugRef;
          }
          // Backwards compat: bare string IDs (no deep link possible)
          return null;
        })
        .filter((ref: BugRef | null): ref is BugRef => ref !== null);
      dispatch({
        type: 'setDaemonReload',
        reload: {
          hash: commitHash,
          summary: commitSummary,
          date: commitDate,
          recentRequests,
          bugRefs,
        },
      });
    };
    // SSE handler for console stream events — dispatches a CustomEvent so TerminalPane
    // components can subscribe per-session without needing to go through global state.
    // Bug: b949700 — console rich view SSE bridge; fix: f2e6a46
    const consoleStreamHandler = (payload: SSEPayload) => {
      // Bug: f2e6a46 — payload.data contains { console_session_id, event }; spread that, not payload.
      // The SSE broadcast wraps data in a 'data' field: { type, data: {...}, timestamp }.
      const data = typeof payload.data === 'object' && payload.data !== null ? payload.data : payload;
      window.dispatchEvent(
        new CustomEvent('console:stream_event', { detail: data }),
      );
    };

    const consolePermissionHandler = (payload: SSEPayload) => {
      const data = typeof payload.data === 'object' && payload.data !== null ? payload.data : payload;
      window.dispatchEvent(
        new CustomEvent(payload.type, { detail: data }),
      );
    };

    const consoleTelemetryHandler = (payload: SSEPayload) => {
      const data = typeof payload.data === 'object' && payload.data !== null ? payload.data : payload;
      window.dispatchEvent(
        new CustomEvent('console:telemetry', { detail: data }),
      );
    };

    // Bug: b5abaea — forward push SSE events to window so ProjectsView can subscribe
    const pushEventHandler = (payload: SSEPayload) => {
      const data = typeof payload.data === 'object' && payload.data !== null ? payload.data : payload;
      window.dispatchEvent(
        new CustomEvent('repos:push', { detail: { type: payload.type, data } }),
      );
    };

    const shuttingDownHandler = (payload: SSEPayload) => {
      const data = payload.data as { request_id?: string; startup_epoch?: string } | undefined;
      if (data?.request_id) daemonMonitor.current?.shuttingDown(data.request_id, data.startup_epoch);
    };

    // Issue a09b4d2 — the merge landed but Mandible did not update.
    const rebuildFailedHandler = (payload: SSEPayload) => {
      setRebuildFailure((payload.data as { message: string }).message);
    };

    const unsubscribes = [
      client.on('session:registered', handler),
      client.on('session:updated', handler),
      client.on('session:ended', handler),
      client.on('request:new', handler),
      client.on('request:updated', handler),
      client.on('request:output', requestOutputHandler),
      // Issue 75f52ac — request:merged flips the row early (perceived-latency fix);
      // it reuses the resolved handler (terminal output flush + row dispatch).
      client.on('request:merged', requestResolvedHandler),
      client.on('request:resolved', requestResolvedHandler),
      client.on('request:finalized', handler),
      client.on('request:lifecycle', handler),
      client.on(DOMAIN_EVENTS.REQUEST_REVIEW_UPDATED, (payload) => {
        window.dispatchEvent(new CustomEvent(DOMAIN_EVENTS.REQUEST_REVIEW_UPDATED, { detail: payload.data }));
      }),
      client.on('request:approval_phase', (payload) => {
        window.dispatchEvent(new CustomEvent('request:approval_phase', { detail: payload.data }));
      }),
      client.on('repos:branch:updated', handler),
      client.on('repos:scan:completed', (payload) => {
        handler(payload);
        window.dispatchEvent(new CustomEvent('repos:scan:completed'));
      }),
      client.on('conversation:new', conversationHandler),
      client.on('conversation:updated', conversationHandler),
      client.on('user-setting:updated', userSettingHandler),
      ...BRIEFING_EVENT_VALUES.map((type) => client.on(type, briefingHandler)),
      client.on('managed-reminders.changed', managedReminderHandler),
      client.on('managed-reminders.occurred', managedReminderHandler),
      client.on('tasks.commands.changed', taskCommandHandler),
      client.on('heartbeat', heartbeatHandler),
      client.on('dashboard:badges', dashboardBadgesHandler),
      client.on('ledger:issue:created', ledgerHandler),
      client.on('ledger:issue:updated', ledgerHandler),
      client.on('ledger:issue:closed', ledgerHandler),
      client.on('ledger:issue:reopened', ledgerHandler),
      client.on('ledger:comment:created', ledgerHandler),
      client.on('ledger:comment:updated', ledgerHandler),
      client.on('ledger:comment:deleted', ledgerHandler),
      client.on(TAG_UPDATED_SSE, tagHandler),
      client.on('ledger:work_unit:linked', ledgerHandler),
      client.on('ledger:relationship:upserted', ledgerHandler),
      client.on('ledger:relationship:deleted', ledgerHandler),
      client.on('ledger:relationship:added', ledgerHandler),
      client.on('ledger:relationship:removed', ledgerHandler),
      client.on('ledger:event:created', ledgerEventHandler),
      client.on('daemon:reloaded', daemonHandler),
      client.on('console:session:created', handler),
      client.on('console:session:updated', handler),
      client.on('console:session:ended', handler),
      client.on('console:session:exit', handler),
      client.on('console:session:started', handler),
      client.on('console:session:stopped', handler),
      client.on('console:session:deleted', handler),
      client.on('console:stream_event', consoleStreamHandler),
      client.on('console:telemetry', consoleTelemetryHandler),
      client.on('console:permission:request', consolePermissionHandler),
      client.on('console:permission:cleared', consolePermissionHandler),
      client.on('mandible:shutting-down', shuttingDownHandler),
      client.on('mandible:rebuild-failed', rebuildFailedHandler),
      // Bug: b5abaea — push/sync SSE events forwarded to window for ProjectsView
      client.on('push:started', pushEventHandler),
      client.on('push:repo:progress', pushEventHandler),
      client.on('push:repo:complete', pushEventHandler),
      client.on('push:complete', pushEventHandler),
      client.on('push:error', pushEventHandler),
      client.on('push:auth:pending', pushEventHandler),
      client.on('push:auth:complete', pushEventHandler),
    ];

    // Reconnect resync: the server has no event replay, so a reconnect after a
    // dropped stream (e.g. a daemon self-merge restart) may have missed events.
    // On a real reconnect, bust the API cache and refetch the visible route plus
    // badges so the dashboard converges on current state.
    const offState = client.onState((state, { reconnected, error }) => {
      sseStateRef.current = state;
      setSseWireError(error ?? null);
      if (state === 'open' || (state === 'down' && !error)) daemonMonitor.current?.transport(state);
      if (!reconnected) return;
      // Events may have been missed while disconnected: no cached read is fresh any more.
      invalidateDashboardCaches();
      invalidateActivityTargets(queryClient);
      lastDashboardSseAtRef.current = Date.now();
      void loadVisibleRouteDataRef.current(routeTabRef.current);
      void loadDashboardBadges();
      void refreshRailOrder();
      void refreshAppearance();
      void refreshBrowserResources(queryClient, [browserResourceKeys.briefings]);
    });

    // Connect AFTER all handlers are registered
    client.connect();

    return () => {
      if (issuesRefreshTimer !== null) window.clearTimeout(issuesRefreshTimer);
      if (requestProjectionRefreshTimer !== null) window.clearTimeout(requestProjectionRefreshTimer);
      unsubscribes.forEach((unsubscribe) => unsubscribe());
      offState();
      outputCoalescer.dispose();
      client.close();
    };
  }, [accessReady, daemonMonitor, loadDashboardBadges, refreshRailOrder, refreshAppearance, shortcutPreferences.refresh]);

  // Fallback polling: periodically fetch fresh data so the UI stays current
  // even if the SSE connection drops events or disconnects silently.
  useEffect(() => {
    if (!accessReady || daemonUnavailable) return;
    const POLL_INTERVAL = 10_000;
    // Freshness is now connection health, not last-event receipt: while the
    // shared SSE socket is open and a server heartbeat arrived within the last
    // three 15 s intervals, the live stream is authoritative and the heavy
    // fallback fetch is skipped. A dropped/closed socket re-enables the poll.
    const SSE_FRESH_FOR = 45_000;
    const timer = window.setInterval(() => {
      if (shouldSkipFallbackPoll(sseStateRef.current, lastDashboardSseAtRef.current, Date.now(), SSE_FRESH_FOR)) {
        return;
      }
      // Without a live stream no event invalidates cached reads, so the poll reads the network.
      invalidateDashboardCaches();
      invalidateActivityTargets(queryClient);
      void loadVisibleRouteData(route.tab);
      void refreshRailOrder();
      void refreshAppearance();
    }, POLL_INTERVAL);

    return () => window.clearInterval(timer);
  }, [accessReady, daemonUnavailable, route.tab, loadVisibleRouteData, refreshRailOrder, refreshAppearance]);

  // Persist cacheable state to localStorage for stale-while-revalidate on next load.
  // Bug: 099fa86 — eliminate blank flash when refreshing the page
  useEffect(() => {
    const timer = window.setTimeout(() => {
      saveCachedState(state);
    }, 500);
    return () => window.clearTimeout(timer);
  }, [
    state.requestQueue,
    state.requestHistory,
    state.selectedRequestId,
    state.repos,
    state.repoBranches,
    state.issueRepos,
    state.consoleSessions,
    state.settings,
  ]);

  const badges = useMemo(() => ({
    ...selectBadgeCounts(state),
    ...(dashboardBadges ?? {}),
  }), [dashboardBadges, state]);
  const headerDisplayMode = (state.settings.header_display_mode ?? 'icons') as 'text' | 'icons' | 'both';
  const railDisplayMode = headerDisplayMode === 'both' ? 'both' : 'icons';

  // Bug: 72384c5 — flatten work branches into name lists for stale-entry detection in request view
  const requestBranchesByRepo = useMemo(() => {
    const result: Record<string, string[]> = {};
    for (const [repoId, branches] of Object.entries(state.repoBranches)) {
      result[repoId] = branches.map((b) => b.branch);
    }
    return result;
  }, [state.repoBranches]);
  const handleToastDismiss = () => dispatch({ type: 'setDaemonReload', reload: null });
  const handleSelectRequest = (id: string | null) => dispatch({ type: 'setSelectedRequestId', id });
  const handleNavigateRequest = (id: string | null) => {
    if (routeRef.current.tab === 'requests') replaceRequestRoute(id);
  };

  useEffect(() => {
    if (!state.daemonReload) {
      return;
    }
    const timer = window.setTimeout(() => {
      dispatch({ type: 'setDaemonReload', reload: null });
    }, 10_000);
    return () => window.clearTimeout(timer);
  }, [state.daemonReload?.hash]);

  const handleApprove = async (requestId: string, proof: ShownRequestApproval | undefined, signal: AbortSignal) => {
    const shown = state.requestQueue.find((request) => request.id === requestId);
    const status = await approveRequest(requestId, proof ? proof.revision : shown?.lifecycle_revision ?? null, proof?.review, signal);
    if (status) {
      requestProjectionRefreshRef.current!.notePush();
      dispatch({ type: 'requestAccepted', requestId, status });
    }
  };

  const handleReject = async (requestId: string, reason?: string) => {
    await rejectRequest(requestId, reason);
    requestProjectionRefreshRef.current!.notePush();
    dispatch({ type: 'requestResolved', requestId, status: 'rejected' });
  };

  const handleRetry = async (requestId: string) => {
    try {
      await retryRequest(requestId);
      requestProjectionRefreshRef.current!.notePush();
      dispatch({ type: 'requestResolved', requestId, status: 'pending' });
    } catch {
      return;
    }
  };

  // Bug: 2c826ca — allow editing request fields from the dashboard
  const handleRescan = async () => {
    try {
      // Trigger a full scan on the server before fetching results
      await triggerRepoScan();
      const repos = await getRepos<Repo>();
      dispatch({ type: 'setRepos', repos });
      await Promise.all(
        repos.map(async (repo) => {
          const repoId = repo.id;
          if (!repoId) {
            return;
          }
          const branches = await getRepoBranches<RepoBranch>(repoId);
          dispatch({ type: 'setRepoBranches', repoId, branches });
        }),
      );
    } catch {
      return;
    }
  };

  const handleIssueRescan = async () => {
    try {
      const repos = await scanIssues<IssueRepoSummary>();
      dispatch({ type: 'setIssueRepos', repos });
    } catch {
      return;
    }
  };

  const saveAppTheme = async (value: string) => {
    const theme = normalizeAppThemeMode(value);
    const previous = hostAppTheme ?? normalizeAppThemeMode(state.settings.app_theme);
    setHostAppTheme(theme);
    try {
      let saved;
      try {
        saved = await updateAppThemePreference(theme, hostAppThemeRevisionRef.current);
      } catch {
        const current = await getAppThemePreference();
        hostAppThemeRevisionRef.current = current.revision;
        saved = await updateAppThemePreference(theme, current.revision);
      }
      hostAppThemeRevisionRef.current = saved.revision;
      setHostAppTheme(saved.value ?? theme);
      dispatch({ type: 'updateSetting', key: 'app_theme', value: theme });
    } catch (error) {
      setHostAppTheme(previous);
      throw error;
    }
  };

  const handleSettingsSave = async (key: string, value: string) => {
    if (key === 'app_theme') {
      await saveAppTheme(value);
      return;
    }
    await updateSetting(key, value);
    dispatch({ type: 'updateSetting', key, value });
  };

  // ── Console handlers ── Bug: b949700
  const handleConsoleSelectSession = (sessionId: string) => {
    dispatch({ type: 'setConsoleActiveSessionId', sessionId });
  };

  const handleNewConversation = async ({
    idempotency_key,
    provider,
    placement,
  }: {
    idempotency_key: string;
    provider: 'codex' | 'claude_code';
    placement: { kind: 'projectless' } | { kind: 'project'; project_id: string; checkout_id: string };
  }, signal?: AbortSignal) => {
      const result = await startProviderChat(idempotency_key, provider, placement, { signal });
      if (!result.conversation_id) throw new Error('The server created a chat without a conversation ID.');
      return result;
  };

  const handleGraphNavigate = useCallback((type: GraphNodeType, id: string, repoId?: string) => {
    switch (type) {
      case 'issue': {
        // id is the full graph node ID "issue:<repo_id>:<issue_human_id>"; extract parts
        const parts = id.split(':');
        const humanId = parts[2] ?? id;
        const resolvedRepoId = repoId ?? parts[1];
        navigate(appPath({ kind: 'entity', entity: 'issue', ref: resolvedRepoId ? `${resolvedRepoId}/${humanId}` : humanId }));
        break;
      }
      case 'session':
        navigate(viewHref('console', { session: id.replace(/^session:/, '') }));
        break;
      case 'request':
        navigate(appPath({ kind: 'entity', entity: 'request', ref: shortRouteId(id.replace(/^request:/, '')) }));
        break;
      case 'artifact':
      case 'report':
        navigate(appPath({ kind: 'entity', entity: 'artifact', ref: id }));
        break;
      default:
        break;
    }
  }, [navigate]);

  // Issue 037fa85 — first conditional nav item: the Session Overview shortcut
  // appears when a page-local agent_session binding was delivered, or once the
  // view has been opened in this tab (it is otherwise reached only by links).
  const sessionOverviewNavItem: NavItem = {
    tab: 'overview',
    label: 'Session',
    title: VIEW_TITLES.overview,
    badge: badges.agenda,
    badgeLabel: (count) => `${count} waiting on you`,
    icon: 'sessionOverview',
  };
  const showSessionOverviewNav = agentPageBinding !== null || visitedTabs.has('overview');

  const primaryNavItems: NavItem[] = [
    ...(showSessionOverviewNav ? [sessionOverviewNavItem] : []),
    {
      tab: 'console',
      label: 'Chat',
      title: VIEW_TITLES.console,
      badge: badges.console,
      icon: 'chat',
    },
    {
      tab: 'timeline',
      label: 'Timeline',
      title: VIEW_TITLES.timeline,
      icon: 'timeline',
    },
    {
      tab: 'requests',
      label: VIEW_TITLES.requests,
      title: VIEW_TITLES.requests,
      badge: badges.request,
      badgeLabel: (count) => `${count} waiting for approval`,
      badgeClass: 'tab-badge--request',
      icon: 'request',
    },
    {
      tab: 'issues',
      label: 'Issues',
      title: VIEW_TITLES.issues,
      icon: 'issues',
    },
    {
      tab: 'artifacts',
      label: 'Artifacts',
      title: VIEW_TITLES.artifacts,
      icon: 'artifacts',
    },
    {
      tab: 'spaces',
      label: 'Spaces',
      title: VIEW_TITLES.spaces,
      icon: 'spaces',
    },
    {
      tab: 'briefing',
      label: 'Briefing',
      title: VIEW_TITLES.briefing,
      icon: 'briefing',
    },
    {
      tab: 'notifications',
      label: 'Notifications',
      title: VIEW_TITLES.notifications,
      badge: badges.notifications,
      icon: 'notifications',
    },
  ];

  const remainingUpperNavItems: NavItem[] = [
    {
      tab: 'projects',
      label: 'Projects',
      title: VIEW_TITLES.projects,
      badge: badges.projects,
      icon: 'projects',
    },
    {
      tab: 'graph',
      label: 'Graph',
      title: VIEW_TITLES.graph,
      icon: 'graph',
    },
    {
      tab: 'tasks',
      label: 'Tasks',
      title: VIEW_TITLES.tasks,
      badge: badges.tasks,
      badgeClass: 'tab-badge--tasks-attention',
      icon: 'tasks',
    },
  ];
  const previewMutationsRejected = Boolean(instanceInfo && instanceInfo.allowed_effects?.includes('maintenance:shared') !== true);
  const railOrderPreference = previewMutationsRejected && instanceInfo?.role === 'preview' && previewRailOrder
    ? previewRailOrder
    : parseAppRailOrderSetting(railOrderSetting);

  const experimentalTabs = new Set<ViewTab>(['timeline', 'graph', 'spaces']);
  const canonicalRailItems = [...primaryNavItems, ...remainingUpperNavItems];
  const canonicalPrimaryRailItems = canonicalRailItems.filter((item) => !experimentalTabs.has(item.tab));
  const experimentalOrder: ViewTab[] = ['timeline', 'graph', 'spaces'];
  const canonicalExperimentalRailItems = experimentalOrder
    .map((tab) => canonicalRailItems.find((item) => item.tab === tab))
    .filter((item): item is NavItem => Boolean(item));
  const persistedRailOrder: AppRailPreviewOrder = reconcileAppRailOrder(
    canonicalPrimaryRailItems.map((item) => item.tab),
    railOrderPreference.groups.primary,
  ).concat(reconcileAppRailOrder(
    canonicalExperimentalRailItems.map((item) => item.tab),
    railOrderPreference.groups.secondary,
  ));
  // Pointer movement previews only the insertion marker. Keeping DOM order
  // stable until pointerup preserves native pointer capture and link identity.
  const visibleRailOrder = pendingRailOrder ?? persistedRailOrder;
  const orderedRailItems = (experimental: boolean): NavItem[] => {
    const byId = new Map(canonicalRailItems.map((item) => [item.tab, item]));
    return visibleRailOrder
      .map((id) => byId.get(id as ViewTab))
      .filter((item): item is NavItem => Boolean(item) && experimentalTabs.has(item!.tab) === experimental);
  };

  useEffect(() => {
    if (!startupDestinationPending || !railOrderReady || !startupSettingsReady) return;
    if (hasExplicitStartupDestination(window.location.pathname)) {
      setStartupDestinationPending(false);
      return;
    }
    const destination = startupRailDestination(
      window.location.pathname,
      orderedRailItems(false).map((item) => item.tab),
      orderedRailItems(true).map((item) => item.tab),
      state.settings.show_experimental_features !== 'false',
    );
    if (destination) {
      replaceRoute(`${destination}${window.location.search}`);
      setStartupDestinationPending(false);
    }
  }, [startupDestinationPending, railOrderReady, startupSettingsReady, railOrderSetting, previewRailOrder, state.settings.show_experimental_features, agentPageBinding]);

  const focusRailItem = (itemId: string) => {
    window.setTimeout(() => {
      const target = Array.from(railNavRef.current?.querySelectorAll<HTMLAnchorElement>('[data-rail-item]') ?? [])
        .find((item) => item.dataset.railItem === itemId);
      target?.focus();
    }, 0);
  };

  const persistRailOrder = async (
    order: AppRailPreviewOrder,
    successMessage: string,
    focusItemId?: string,
  ) => {
    if (!railOrderReady || railMutationPendingRef.current) return;
    const capability = instanceInfo
      ? canEditUserPreferences(instanceInfo) || instanceInfo.role === 'preview'
      : null;
    if (capability !== true) {
      setRailAnnouncement('Navigation order is unavailable. The previous order has been retained.');
      return;
    }
    const preference: AppRailOrderPreference = {
      version: DEFAULT_APP_RAIL_ORDER.version,
      groups: {
        primary: order.filter((id) => !experimentalTabs.has(id as ViewTab)),
        secondary: order.filter((id) => experimentalTabs.has(id as ViewTab)),
      },
    };
    const value = serializeAppRailOrderSetting(preference);
    const mutation = railMutationRef.current + 1;
    railMutationRef.current = mutation;
    railMutationPendingRef.current = true;
    setPendingRailOrder(order);
    if (previewMutationsRejected && !canEditUserPreferences(instanceInfo)) {
      let stored = false;
      try {
        stored = writeAppRailPreviewOrder(window.localStorage, preference);
      } catch {
        stored = false;
      }
      if (railMutationRef.current !== mutation) return;
      railMutationPendingRef.current = false;
      setPendingRailOrder(null);
      if (!stored) {
        setRailAnnouncement('Navigation order was not saved. The previous order has been restored.');
        if (focusItemId) focusRailItem(focusItemId);
        return;
      }
      setPreviewRailOrder(preference);
      setRailAnnouncement(successMessage);
      if (focusItemId) focusRailItem(focusItemId);
      return;
    }
    try {
      const result = await updateUserAppRailOrderSetting(value);
      if (railMutationRef.current !== mutation) return;
      railMutationPendingRef.current = false;
      setPendingRailOrder(null);
      setRailOrderReady(true);
      if (result.revision < railRevisionRef.current) {
        setRailAnnouncement('Navigation order was updated in another instance.');
      } else {
        railRevisionRef.current = result.revision;
        setRailOrderSetting(result.value ?? undefined);
        if (instanceInfo?.role === 'preview'
            && instanceInfo.allowed_effects.includes('preferences:instance')
            && !instanceInfo.allowed_effects.includes('maintenance:shared')) {
          clearAppRailPreviewOrder(window.localStorage);
          setPreviewRailOrder(null);
        }
        setRailAnnouncement(successMessage);
      }
      if (focusItemId) focusRailItem(focusItemId);
    } catch {
      if (railMutationRef.current !== mutation) return;
      railMutationPendingRef.current = false;
      setPendingRailOrder(null);
      setRailAnnouncement('Navigation order was not saved. The previous order has been restored.');
      if (focusItemId) focusRailItem(focusItemId);
    }
  };

  const beginRailPointer = (
    event: ReactPointerEvent<HTMLAnchorElement>,
    itemId: string,
  ) => {
    if (
      !railOrderReady
      || railMutationPendingRef.current
      || event.button !== 0
      || event.metaKey
      || event.ctrlKey
      || event.shiftKey
      || event.altKey
    ) return;

    const originOrder: AppRailPreviewOrder = [...visibleRailOrder];
    const candidate: AppRailDrag = {
      itemId,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      active: false,
      overId: itemId,
      originOrder,
      order: originOrder,
    };
    railDragRef.current = candidate;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const moveRailPointer = (event: ReactPointerEvent<HTMLAnchorElement>) => {
    const current = railDragRef.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const distance = Math.hypot(event.clientX - current.startX, event.clientY - current.startY);
    if (!current.active && distance < APP_RAIL_DRAG_THRESHOLD_PX) return;

    event.preventDefault();
    const groupElement = event.currentTarget.closest<HTMLElement>('.app-rail__group');
    const rows = Array.from(groupElement?.querySelectorAll<HTMLAnchorElement>('[data-rail-item]') ?? []);
    let target = rows.find((row) => event.clientY < row.getBoundingClientRect().top + row.getBoundingClientRect().height / 2);
    target ??= rows.at(-1);
    const targetId = target?.dataset.railItem ?? current.overId;
    // Pointer capture keeps dispatching move frames to the dragged link while
    // the DOM remains in its persisted order. Derive every preview from the
    // immutable pointerdown snapshot so repeated or revisited targets are
    // idempotent instead of toggling the already-moved preview.
    const nextOrder = moveAppRailItem(
      current.originOrder,
      current.itemId,
      targetId,
    );
    const next: AppRailDrag = {
      ...current,
      active: true,
      overId: targetId,
      order: nextOrder,
    };
    railDragRef.current = next;
    setRailDrag(next);
  };

  const finishRailPointer = (event: ReactPointerEvent<HTMLAnchorElement>) => {
    const current = railDragRef.current;
    if (!current || current.pointerId !== event.pointerId) return;
    railDragRef.current = null;
    setRailDrag(null);
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    if (!current.active) return;

    void persistRailOrder(
      current.order,
      `${event.currentTarget.getAttribute('aria-label') ?? current.itemId} moved to position ${current.order.indexOf(current.itemId) + 1} of ${current.order.length}.`,
    );
    suppressedRailClickRef.current = { itemId: current.itemId, until: Date.now() + 500 };
  };

  const cancelRailPointer = (event: ReactPointerEvent<HTMLAnchorElement>) => {
    const current = railDragRef.current;
    if (!current || current.pointerId !== event.pointerId) return;
    railDragRef.current = null;
    setRailDrag(null);
  };

  const handleRailItemKeyDown = (
    event: ReactKeyboardEvent<HTMLAnchorElement>,
    item: NavItem,
  ) => {
    const directCommand = (
      event.ctrlKey
      && event.shiftKey
      && !event.altKey
      && !event.metaKey
      && (event.key === 'ArrowUp' || event.key === 'ArrowDown')
    );
    if (!directCommand || !railOrderReady || railMutationPendingRef.current) return;

    event.preventDefault();
    const itemIsExperimental = experimentalTabs.has(item.tab);
    const ids = visibleRailOrder.filter((id) => experimentalTabs.has(id as ViewTab) === itemIsExperimental);
    const index = ids.indexOf(item.tab);
    const targetIndex = Math.max(0, Math.min(ids.length - 1, index + (event.key === 'ArrowUp' ? -1 : 1)));
    if (index === targetIndex) {
      setRailAnnouncement(`${item.title} is already at position ${index + 1} of ${ids.length}.`);
      return;
    }
    const nextGroupIds = moveAppRailItem(ids, item.tab, ids[targetIndex]);
    const otherIds = visibleRailOrder.filter((id) => experimentalTabs.has(id as ViewTab) !== itemIsExperimental);
    const nextIds = itemIsExperimental ? [...otherIds, ...nextGroupIds] : [...nextGroupIds, ...otherIds];
    void persistRailOrder(
      nextIds,
      `${item.title} moved to position ${targetIndex + 1} of ${ids.length}.`,
      item.tab,
    );
  };

  const renderRailItem = (item: NavItem, reorderable = false, group: AppRailGroup = 'primary'): JSX.Element => {
    const active = !startupDestinationPending && route.tab === item.tab;
    const dragging = railDrag?.active && railDrag.itemId === item.tab;
    const dropTarget = railDrag?.active && railDrag.overId === item.tab;
    return (
      <a
        key={item.tab}
        href={withAgentSession(viewHref(item.tab), agentPageBinding)}
        className={`app-rail__item${active ? ' app-rail__item--active' : ''}${dragging ? ' app-rail__item--dragging' : ''}${dropTarget ? ' app-rail__item--drop-target' : ''}`}
        aria-current={active ? 'page' : undefined}
        {...appTip(railDisplayMode !== 'both' ? item.label : undefined, 'right')}
        aria-label={item.title}
        aria-describedby={reorderable ? 'app-rail-reorder-instructions app-rail-reorder-status' : undefined}
        aria-keyshortcuts={reorderable ? 'Control+Shift+ArrowUp Control+Shift+ArrowDown' : undefined}
        data-rail-item={reorderable ? item.tab : undefined}
        data-rail-group={reorderable ? group : undefined}
        draggable={reorderable ? false : undefined}
        onPointerDown={reorderable ? (event) => beginRailPointer(event, item.tab) : undefined}
        onPointerMove={reorderable ? moveRailPointer : undefined}
        onPointerUp={reorderable ? finishRailPointer : undefined}
        onPointerCancel={reorderable ? cancelRailPointer : undefined}
        onLostPointerCapture={reorderable ? cancelRailPointer : undefined}
        onKeyDown={reorderable ? (event) => handleRailItemKeyDown(event, item) : undefined}
        onClick={(event) => {
          const suppressed = suppressedRailClickRef.current;
          if (suppressed?.itemId === item.tab && Date.now() <= suppressed.until) {
            suppressedRailClickRef.current = null;
            event.preventDefault();
            return;
          }
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
            return;
          }
          event.preventDefault();
          if (item.tab === 'settings') {
            navigateToSettings();
          } else {
            navigate(viewHref(item.tab));
          }
        }}
      >
        <span className="app-rail__icon">
          <Icon name={item.icon} size={18} />
        </span>
        {railDisplayMode === 'both' && <span className="app-rail__label">{item.label}</span>}

        {item.badge ? (
          <span className={`tab-badge app-rail__badge${item.badgeClass ? ` ${item.badgeClass}` : ''}`}
            {...(item.badgeLabel ? { 'aria-label': item.badgeLabel(item.badge), ...appTip(item.badgeLabel(item.badge), 'right') } : {})}>
            {item.badge}
          </span>
        ) : null}
      </a>
    );
  };

  const toggleViewSidebar = () => {
    if (route.tab) setViewSidebarHidden(route.tab, viewSidebarOpen);
  };
  const appThemeMode = normalizeAppThemeMode(effectiveSettings.app_theme);
  const goToView = (tab: ViewTab) => tab === 'settings' ? navigateToSettings() : navigate(viewHref(tab));
  const showExperimental = state.settings.show_experimental_features !== 'false';
  const historyCommands = {
    back: command('history.back', { ...unless(!navigation.canBack && 'No earlier page'), run: navigation.back }),
    forward: command('history.forward', { ...unless(!navigation.canForward && 'No later page'), run: navigation.forward }),
  } satisfies Record<string, CatalogueCommand>;
  const sidebarCommands = {
    view: command('sidebar.view', {
      display: viewSidebarOpen, ...unless(!viewSidebarAvailable && 'This view has no sidebar'), run: () => toggleViewSidebar(),
    }),
    right: command('sidebar.right', {
      display: { open: rightSidebarOpen, name: rightSidebar.ariaLabel },
      ...unless((!rightSidebarAvailable && 'Settings has no right sidebar') || (rightSidebarEmpty && 'Nothing to show')), run: () => setRightSidebarOpen(!rightSidebarOpen),
    }),
  } satisfies Record<string, CatalogueCommand>;
  const themeCommands = (['system', 'light', 'dark'] as const).map((mode) => command(`theme.${mode}`, {
    ...unless(mode === appThemeMode && 'Already in use'), run: () => { void saveAppTheme(mode); },
  }));
  const windowCommands: CatalogueCommand[] = [
    ...VIEW_TABS.map((tab) => command(`view.${tab}`, {
      ...unless(experimentalTabs.has(tab) && !showExperimental && 'Experimental features are off'),
      run: () => goToView(tab),
    })),
    historyCommands.back, historyCommands.forward, sidebarCommands.view, sidebarCommands.right, ...themeCommands,
  ];
  const renderTabPanel = (tab: RenderableTab, children: ReactNode): JSX.Element | null => {
    if (startupDestinationPending || !accessEverReady || !visitedTabs.has(tab)) return null;
    const active = route.tab === tab;
    return (
      <AppShellProvider key={tab} value={active ? appShellContext : INACTIVE_APP_SHELL_CONTEXT}>
        <section
          className={`app-tab-panel app-tab-panel--${tab}`}
          hidden={!active}
          aria-hidden={active ? undefined : 'true'}
          aria-busy={!accessReady}
          inert={!accessReady}
          data-tab={tab}
        >
          <Suspense fallback={null}>
            {children}
          </Suspense>
        </section>
      </AppShellProvider>
    );
  };

  const renderAppShell = (children: ReactNode): JSX.Element => (
    <CommandRegistryProvider shortcuts={shortcutPreferences} suspended={daemonUnavailable}>
      <AppShellProvider value={appShellContext}>
      <RegisteredCommands commands={windowCommands} />
      <div
        className={`app-shell app-shell--rail-${railDisplayMode}${viewSidebarOpen ? ' app-shell--view-sidebar-open' : ''}${instanceInfo?.role === 'preview' ? ' app-shell--preview' : ''}`}
        data-right-drawer={rightSidebarLayout.presentation}
        inert={daemonUnavailable}
        style={{
          '--app-rail-width': `${frameRailWidth}px`,
          '--app-view-sidebar-width': `${docked.left.size}px`,
          '--app-right-sidebar-width': `${docked.right.size}px`,
          '--app-right-sidebar-effective-width': `${rightSidebarLayout.size}px`,
          ...appearanceCssVariables(appearance),
        } as CSSProperties}
      >
        <AppearanceSettingsContext.Provider value={{ ready: appearanceReady, error: appearanceError, retry: refreshAppearance }}><div className="app-shell__workspace">{children}</div></AppearanceSettingsContext.Provider>
        <AppHoverTips />
        <PreviewAppearanceTools instance={instanceInfo} controller={chromeAppearancePreview.controller} />
      </div>
      {daemonUnavailable && <NativeTopBarBand />}
      {outageIndicator && <div className="daemon-outage-indicator" role="status" aria-label="Restarting Mandible"><ActivityIndicator /></div>}
      </AppShellProvider>
    </CommandRegistryProvider>
  );

  return renderAppShell(
    <>
      {startupSettingsReady && instanceInfo?.role === 'main' && canPerformOperation(instanceInfo, 'PUT', '/api/settings/integrations') && (
        <IntegrationIntroduction settings={state.settings} onSave={handleSettingsSave} />
      )}
      {rebuildFailure && (
        // Issue 54a0b88 — report a failed self-update without taking over the view.
        <DetailPaneNotice severity="error" source="self-update" actions={
          <button
            type="button"
            className="daemon-toast__dismiss"
            onClick={() => setRebuildFailure(null)}
            aria-label="Dismiss update failure"
          >
            <Icon name="dismiss" />
          </button>
        }>
          {rebuildFailure}
        </DetailPaneNotice>
      )}
      {state.daemonReload && (
        <div className="daemon-toast" role="status" aria-live="polite">
          <span>Daemon reloaded</span>
          {state.daemonReload.bugRefs && state.daemonReload.bugRefs.length > 0 ? (
            <a
              href={
                state.daemonReload.bugRefs.length === 1
                  ? appPath({ kind: 'entity', entity: 'issue', ref: `${state.daemonReload.bugRefs[0].repo_id}/${state.daemonReload.bugRefs[0].issue_id}` })
                  : viewHref('issues')
              }
              className="daemon-toast__link"
            >
              {state.daemonReload.bugRefs.length === 1
                ? 'See issue'
                : `See ${state.daemonReload.bugRefs.length} issues`}
            </a>
          ) : (
            <span className="daemon-toast__hash">
              {state.daemonReload.hash.slice(0, 8)}
            </span>
          )}
          <button
            type="button"
            className="daemon-toast__dismiss"
            onClick={handleToastDismiss}
            aria-label="Dismiss daemon reload notification"
          >
            <Icon name="dismiss" />
            </button>
        </div>
      )}
      <SessionOpenTargetContext.Provider value={sessionOpenTarget(state.settings[SESSION_OPEN_TARGET_SETTING])}>
      <SidebarGroupLimitContext.Provider value={normalizeSidebarGroupLimit(state.settings[SIDEBAR_GROUP_LIMIT_SETTING])}>
        <AppFrame
          commands={{ ...historyCommands, viewSidebar: sidebarCommands.view, rightSidebar: sidebarCommands.right }}
          chromeAppearance={chromeAppearancePreview.controller?.themes}
          layoutClassName={`app-layout--route-${route.tab}`}
          headerHostRef={setFrameHeaderHost}
          rightHeaderHostRef={setRightSidebarHeaderHost}
          hasMainHeader={frameHeaderOwners > 0}
          viewSidebarAvailable={viewSidebarAvailable}
          viewSidebarOpen={viewSidebarOpen}
          rightSidebarAvailable={rightSidebarAvailable}
          rightSidebarOpen={rightSidebarOpen}
          rightToggleRef={rightSidebarToggleRef}
          onNavigationWidthChange={setNavigationWidth}
          rail={(
          <aside className="shell-frame__rail app-rail" data-app-surface="chrome" data-tauri-drag-region>
              <nav
                ref={railNavRef}
                className="app-rail__nav shell-scroll-rail"
                data-axis="y"
                aria-label="Main navigation"
              >
                <div className="app-rail__group" data-rail-group="upper">
                  {orderedRailItems(false).map((item) => renderRailItem(item, true, 'primary'))}
                </div>
                {state.settings.show_experimental_features !== 'false' ? (
                  <div className="app-rail__experimental" aria-label="Experimental features">
                    <div className="app-rail__experimental-header" title="Experimental features">
                      <Icon name="experimental" />
                    </div>
                    <div className="app-rail__group" data-rail-group="experimental">
                      {orderedRailItems(true).map((item) => renderRailItem(item, true, 'secondary'))}
                    </div>
                  </div>
                ) : null}
                <span id="app-rail-reorder-instructions" className="sr-only">
                  To reorder, press Control Shift Up Arrow or Control Shift Down Arrow. Enter opens the destination normally.
                </span>
                <span id="app-rail-reorder-status" className="sr-only" role="status" aria-live="polite">
                  {railAnnouncement}
                </span>
              </nav>
              <nav className="app-rail__footer" aria-label="Settings">
                <AgentationToggleButton
                  visible={agentationVisible}
                  expandedRail={railDisplayMode === 'both'}
                  onToggle={() => setToolbarVisible(!agentationVisible)}
                />
                {renderRailItem({
                  tab: 'settings',
                  label: 'Settings',
                  title: 'Settings',
                  icon: 'settings',
                })}
              </nav>
          </aside>
          )}
        >
        <main
          className={`app-content${route.tab === 'console' ? ' app-content--console' : ''}${route.tab === 'graph' ? ' app-content--graph' : ''}${route.tab === 'timeline' ? ' app-content--timeline' : ''}${route.tab === 'spaces' ? ' app-content--spaces' : ''}${RESIZE_RAIL_TABS.has(route.tab) ? ' app-content--view-sidebar' : ''}`}
          data-app-surface="main"
          style={{ '--app-operational-notice-height': `${mainNoticeHosts.length > 0 ? 0 : noticeHeight}px` } as CSSProperties}
        >
        <div
          id="app-operational-notices"
          className="app-operational-notices"
          data-testid="app-operational-notices"
          data-app-operational-notice-fallback
          ref={setFallbackNoticeHost}
        />
        {sseWireError ? (
          <DetailPaneNotice severity="error" source="live-update-wire" title="Live updates need attention"
            actions={<button type="button" onClick={() => window.location.reload()}>Reload</button>}>
            {sseWireError}
          </DetailPaneNotice>
        ) : null}
        {clientAccess.phase === 'failed' ? (
          <DetailPaneNotice
            severity="error"
            source="local-access"
            title="Mandible connection unavailable"
            actions={<button type="button" onClick={() => { void retryClientAccess(); }}>Retry</button>}
          >
            {clientAccess.failure}
          </DetailPaneNotice>
        ) : null}
        {interactionFailure ? (
          <DetailPaneNotice severity="error" source="preview-interaction" title="Preview use could not be recorded">
            {interactionFailure}
          </DetailPaneNotice>
        ) : null}
        {startupDestinationPending && railOrderLoadError ? (
          <DetailPaneNotice
            severity="error"
            source="startup-navigation"
            title="Navigation preferences could not be loaded"
            actions={<button type="button" onClick={() => { void refreshRailOrder(); }}>Retry</button>}
          >
            {railOrderLoadError}
          </DetailPaneNotice>
        ) : null}
        {renderTabPanel('requests', (() => {
          const tabRoute = routeForTab('requests', route, tabRouteSnapshots);
          return (
            <LazyRequestQueueView
              queue={state.requestQueue}
              historyQueue={state.requestHistory}
              outputs={state.requestOutputs}
              branchesByRepo={requestBranchesByRepo}
              selectedRequestId={state.selectedRequestId}
              entityRef={tabRoute.entity?.ref ?? null}
              reviewRouteParams={tabRoute.params}
              reviewRouteActive={route.tab === 'requests'}
              sidebarHidden={hiddenViewSidebars.has('requests')}
              daemonReady={daemonReady}
              instance={instanceInfo}
              onSelectedRequestChange={handleSelectRequest}
              onNavigateRequest={handleNavigateRequest}
              onApprove={handleApprove}
              onReject={handleReject}
              onRetry={handleRetry}
              autoShowConsoleOnApproval={enabledSetting(state.settings, REQUEST_AUTO_SHOW_CONSOLE_SETTING)}
              autoReturnToAbstractOnSuccess={enabledSetting(state.settings, REQUEST_AUTO_RETURN_TO_OVERVIEW_SETTING)}
              retainFinalizedSelection={enabledSetting(state.settings, REQUEST_RETAIN_FINALIZED_SELECTION_SETTING)}
              onRefreshRequestProjection={refreshRequestProjection}
            />
          );
        })())}
        {renderTabPanel('projects', (
          (() => {
            const tabRoute = routeForTab('projects', route, tabRouteSnapshots);
            return (
              <LazyProjectsView
                repos={state.repos}
                branchesByRepo={state.repoBranches}
                onRescan={handleRescan}
                instance={instanceInfo}
                params={tabRoute.params}
                sidebarHidden={hiddenViewSidebars.has('projects')}
              />
            );
          })()
        ))}
        {renderTabPanel('issues', (() => {
          const tabRoute = routeForTab('issues', route, tabRouteSnapshots);
          return (
            <LazyIssuesView
              repos={state.issueRepos}
              onRescan={handleIssueRescan}
              entityRef={tabRoute.entity?.ref ?? null}
              initialCommentId={tabRoute.params.comment}
              defaultFilter={state.settings['issues.default_filter']}
              sidebarHidden={hiddenViewSidebars.has('issues')}
            />
          );
        })())}
        {renderTabPanel('artifacts', (() => {
          const tabRoute = routeForTab('artifacts', route, tabRouteSnapshots);
          return (
            <LazyArtifactsView
              entityRef={tabRoute.entity?.ref ?? null}
              initialRole={tabRoute.params.role}
              sidebarHidden={hiddenViewSidebars.has('artifacts')}
            />
          );
        })())}
        {renderTabPanel('notifications', (() => {
          const tabRoute = routeForTab('notifications', route, tabRouteSnapshots);
          return (
            <LazyNotificationsView
              instance={instanceInfo}
              unread={dashboardBadges?.notifications ?? 0}
              sidebarHidden={hiddenViewSidebars.has('notifications')}
              initialNotificationId={tabRoute.params.notification ?? null}
            />
          );
        })())}
        {renderTabPanel('console', (() => {
          const tabRoute = routeForTab('console', route, tabRouteSnapshots);
          return (
            <LazyConversationsView
              consoleSessions={state.consoleSessions}
              initialConversationId={tabRoute.params.conversation ?? null}
              initialSessionId={tabRoute.params.session ?? null}
              routeParams={tabRoute.params}
              sidebarHidden={hiddenViewSidebars.has('console')}
              chatEntityLinkAction={state.settings.chat_entity_link_action === 'open' ? 'open' : 'preview'}
              onSelectSession={handleConsoleSelectSession}
              onNewConversation={handleNewConversation}
            />
          );
        })())}
        {renderTabPanel('settings', (
          <LazySettingsView
            settings={effectiveSettings}
            onSave={handleSettingsSave}
            loadError={state.settingsLoadError}
            onRefresh={() => void loadVisibleRouteData('settings')}
            appearance={appearance}
            onAppearanceSave={handleAppearanceSave}
            onClose={handleSettingsClose}
            instance={instanceInfo}
          />
        ))}
        {renderTabPanel('logs', <LazyLogsView />)}
        {renderTabPanel('graph', (() => {
          const tabRoute = routeForTab('graph', route, tabRouteSnapshots);
          return (
            <LazyGraphView
              onNavigate={handleGraphNavigate}
              initialMode={tabRoute.params.mode}
              initialFocus={tabRoute.params.focus}
              sidebarHidden={hiddenViewSidebars.has('graph')}
            />
          );
        })())}
        {renderTabPanel('timeline', (() => {
          const tabRoute = routeForTab('timeline', route, tabRouteSnapshots);
          return (
            <LazyTimelineView
              repos={state.repos}
              params={tabRoute.params}
              sidebarHidden={hiddenViewSidebars.has('timeline')}
            />
          );
        })())}
        {renderTabPanel('overview', (() => {
          const tabRoute = routeForTab('overview', route, tabRouteSnapshots);
          return (
            <LazySessionOverviewView
              itemRef={tabRoute.entity?.kind === 'agenda-item' ? tabRoute.entity.ref : null}
              initialSessionId={tabRoute.params.session ?? null}
              shownTab={tabRoute.params.show ?? null}
              agentBinding={agentPageBinding}
            />
          );
        })())}
        {renderTabPanel('briefing', (() => {
          const tabRoute = routeForTab('briefing', route, tabRouteSnapshots);
          return (
            <LazyBriefingView
              instance={instanceInfo}
              entityRef={tabRoute.entity?.ref ?? null}
              initialGroupKey={tabRoute.params.group ?? null}
              initialRequestRef={tabRoute.params.request ?? null}
              initialRoundId={tabRoute.params.round ?? null}
              sidebarHidden={hiddenViewSidebars.has('briefing')}
            />
          );
        })())}
        {renderTabPanel('tasks', (() => {
          const tabRoute = routeForTab('tasks', route, tabRouteSnapshots);
          return (
            <LazyTasksView
              sidebarHidden={hiddenViewSidebars.has('tasks')}
              initialTaskKey={tabRoute.params.task ?? null}
            />
          );
        })())}
        {renderTabPanel('spaces', (() => {
          const tabRoute = routeForTab('spaces', route, tabRouteSnapshots);
          return (
            <LazySpacesTab
              projectId={tabRoute.params.project ?? ''}
              spaceId={tabRoute.params.space ?? null}
              savedSelection={savedSpacesSelection(tabRoute.params)}
              renderer={tabRoute.params.renderer}
              sidebarHidden={hiddenViewSidebars.has('spaces')}
              instance={instanceInfo}
              onNavigate={navigateToSpace}
            />
          );
        })())}
        {route.path.kind === 'not_found' && accessEverReady ? <RouteNotFound path={route.path.path} /> : null}
        </main>
          {rightSidebar ? (
            <AppRightSidebarSurface
              descriptor={rightSidebar}
              closeFocusRef={rightSidebarToggleRef}
              onOpenChange={setRightSidebarOpen}
              layout={rightSidebarLayout}
              headerHost={rightSidebarHeaderHost}
              onPreviewWidth={setRightWidthPreview}
            />
          ) : null}
        </AppFrame>
        <InterfaceNotesMenu ports={mandibleNotesMenuPorts} />
      </SidebarGroupLimitContext.Provider>
      </SessionOpenTargetContext.Provider>
      {agentationVisible && <AgentationHost appName="Mandible" />}
    </>
  );
}

const mountNode = typeof document !== 'undefined' ? document.getElementById('app') : null;
if (mountNode) {
  // Adopt the page-local binding before the first route parse. The parameter
  // deliberately remains in the query and is preserved through navigation.
  adoptAgentSessionFromLocation();
  try {
    moveRetiredViewState(window.localStorage, window.sessionStorage);
  } catch {
    // Without browser storage there is no stored view state to move.
  }
  applyActivityForm();
  // Resolve the stamped theme before the first render, so no element is first
  // styled with the other theme's tokens.
  applyRootAppTheme(stampedAppThemeMode() ?? 'system', window.matchMedia('(prefers-color-scheme: dark)').matches, {});
  const initialRoute = currentRoute();
  if (isRenderableTab(initialRoute.tab)) {
    void ROUTE_CHUNK_LOADERS[initialRoute.tab]?.();
  }
  // Mount only once the stylesheet applies: an app rendered against user-agent
  // styles starts its CSS transitions from them when the sheet arrives.
  const mount = () => createRoot(mountNode).render(<QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>);
  const sheet = document.getElementById('mandible-dashboard-css') as HTMLLinkElement | null;
  if (!sheet || sheet.media === 'all') mount();
  else sheet.addEventListener('load', mount, { once: true });
}

export { App };
