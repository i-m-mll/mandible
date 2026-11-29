import type { ViewTab } from '../../src/app-routes';

export type ViewSidebarGeometry = {
  storageKey: string;
  /** A key this route's width was once stored under, moved to `storageKey` on first read. */
  retiredStorageKey?: string;
  defaultWidth: number;
  minWidth: number;
};

/**
 * One geometry source for the shared shell and every route-owned ViewSidebar.
 * Storage keys and defaults preserve each route's existing persisted state.
 */
export const VIEW_SIDEBAR_GEOMETRY = {
  auth: { storageKey: 'sidebar-width:auth', defaultWidth: 320, minWidth: 190 },
  artifacts: { storageKey: 'sidebar-width:artifacts', defaultWidth: 320, minWidth: 240 },
  briefing: { storageKey: 'sidebar-width:briefing', defaultWidth: 360, minWidth: 230 },
  console: { storageKey: 'sidebar-width:conversations', defaultWidth: 320, minWidth: 190 },
  graph: { storageKey: 'mandible_graph_sidebar_width:v1', defaultWidth: 320, minWidth: 260 },
  issues: { storageKey: 'sidebar-width:issues', defaultWidth: 420, minWidth: 280 },
  spaces: { storageKey: 'sidebar-width:spaces', defaultWidth: 300, minWidth: 220 },
  tasks: { storageKey: 'sidebar-width:tasks', defaultWidth: 340, minWidth: 240 },
  notifications: { storageKey: 'sidebar-width:notifications', defaultWidth: 340, minWidth: 240 },
  timeline: { storageKey: 'mandible_timeline_sidebar_width:v1', defaultWidth: 320, minWidth: 260 },
  projects: { storageKey: 'sidebar-width:projects', retiredStorageKey: 'sidebar-width:work', defaultWidth: 340, minWidth: 280 },
} as const satisfies Partial<Record<ViewTab, ViewSidebarGeometry>>;

export type ViewSidebarRoute = keyof typeof VIEW_SIDEBAR_GEOMETRY;

export type ViewSidebarWidths = Partial<Record<ViewSidebarRoute, number>>;

export function viewSidebarGeometryForRoute(tab: ViewTab | null): ViewSidebarGeometry | null {
  return tab !== null && tab in VIEW_SIDEBAR_GEOMETRY
    ? VIEW_SIDEBAR_GEOMETRY[tab as ViewSidebarRoute]
    : null;
}

function carryOverStoredWidth(from: string, to: string): void {
  const retired = localStorage.getItem(from);
  if (retired === null) return;
  if (localStorage.getItem(to) === null) localStorage.setItem(to, retired);
  localStorage.removeItem(from);
}

export function readInitialViewSidebarWidth(
  geometry: ViewSidebarGeometry,
): number {
  if (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function') {
    if (geometry.retiredStorageKey) carryOverStoredWidth(geometry.retiredStorageKey, geometry.storageKey);
    const stored = localStorage.getItem(geometry.storageKey);
    if (stored) {
      const parsed = parseInt(stored, 10);
      if (!Number.isNaN(parsed) && parsed >= geometry.minWidth) return parsed;
    }
  }
  return geometry.defaultWidth;
}

/**
 * Read every route's browser-local width once for the shared shell boundary.
 * Keeping the values keyed by route preserves independent persisted widths
 * while making the active route's value the sole physical layout input.
 */
export function readInitialViewSidebarWidths(): ViewSidebarWidths {
  return Object.fromEntries(
    Object.entries(VIEW_SIDEBAR_GEOMETRY).map(([route, geometry]) => [
      route,
      readInitialViewSidebarWidth(geometry),
    ]),
  ) as ViewSidebarWidths;
}
