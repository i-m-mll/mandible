import { createContext, useContext } from 'react';

/** The app-wide setting for how many rows a sidebar grouping shows, and how many Show more adds. */
export const SIDEBAR_GROUP_LIMIT_SETTING = 'sidebar.group_limit';
export const SIDEBAR_GROUP_LIMIT_DEFAULT = 5;
export const SIDEBAR_GROUP_LIMIT_MIN = 1;
export const SIDEBAR_GROUP_LIMIT_MAX = 50;

export function normalizeSidebarGroupLimit(value: unknown): number {
  const text = String(value ?? '').trim();
  const parsed = typeof value === 'number' ? value : /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isFinite(parsed)) return SIDEBAR_GROUP_LIMIT_DEFAULT;
  return Math.min(SIDEBAR_GROUP_LIMIT_MAX, Math.max(SIDEBAR_GROUP_LIMIT_MIN, Math.trunc(parsed)));
}

export const SidebarGroupLimitContext = createContext(SIDEBAR_GROUP_LIMIT_DEFAULT);

export function useSidebarGroupLimit(): number {
  return useContext(SidebarGroupLimitContext);
}
