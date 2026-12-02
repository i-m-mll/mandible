import { useRef } from 'react';
import type { DiffFileIdentity } from '../components/diff-file-identity';
import { navigateTo, replaceRoute, routeWithParams, shortRouteId } from '../routing';
import { rememberEntityRoute } from '../query/entityRoute';
import { DEFAULT_REQUEST_CHANGE_BREAKDOWN_VIEW_STATE, normalizeRequestChangeBreakdownViewState, type RequestChangeBreakdownViewState } from './request-change-breakdown-state';

const REQUEST_REVIEW_VIEWS = ['info', 'console', 'breakdown', 'diff'] as const;
export type RequestReviewView = typeof REQUEST_REVIEW_VIEWS[number];
export type RequestBreakdownSnapshot = {
  requestId: string;
  breakdown: RequestChangeBreakdownViewState;
  outerOffset: number;
  itemOffsets: Record<string, number>;
};

type ReviewHistory = { version: 2; entryId: string; breakdown?: RequestBreakdownSnapshot };
const HISTORY_KEY = 'mandibleRequestReview';
const REQUEST_REVIEW_SELECTORS = ['view', 'diff_old', 'diff_new'] as const;

/** Replace the current Requests route with the request the view selected, or with the bare view. */
export function replaceRequestRoute(id: string | null): void {
  if (id) rememberEntityRoute('request', shortRouteId(id), { id });
  replaceRoute(routeWithParams(
    id ? { kind: 'entity', entity: 'request', ref: shortRouteId(id) } : { kind: 'view', tab: 'requests' },
    {},
    REQUEST_REVIEW_SELECTORS,
  ));
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function offset(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function reviewHistory(): (ReviewHistory & { legacyBreakdown: boolean }) | null {
  const stored = record(record(window.history.state)[HISTORY_KEY]);
  if ((stored.version !== 1 && stored.version !== 2) || typeof stored.entryId !== 'string') return null;
  const snapshot = record(stored.version === 1 ? stored.info : stored.breakdown);
  return {
    version: 2, entryId: stored.entryId, legacyBreakdown: stored.version === 1 && typeof snapshot.requestId === 'string',
    ...(typeof snapshot.requestId === 'string' ? { breakdown: {
      requestId: snapshot.requestId,
      breakdown: normalizeRequestChangeBreakdownViewState(snapshot.breakdown, DEFAULT_REQUEST_CHANGE_BREAKDOWN_VIEW_STATE),
      outerOffset: offset(snapshot.outerOffset),
      itemOffsets: Object.fromEntries(Object.entries(record(snapshot.itemOffsets))
        .filter(([key]) => key.startsWith(`request-breakdown-scroll:${snapshot.requestId}:`))
        .map(([key, value]) => [key, offset(value)])),
    } } : {}),
  };
}

function historyState(review: ReviewHistory): Record<string, unknown> {
  return { ...record(window.history.state), [HISTORY_KEY]: review };
}

export function requestReviewHref(requestId: string, view: RequestReviewView, file?: DiffFileIdentity): string {
  return routeWithParams({ kind: 'entity', entity: 'request', ref: shortRouteId(requestId) }, {
    view, diff_old: file?.oldPath ?? null, diff_new: file?.newPath ?? null,
  }, REQUEST_REVIEW_SELECTORS);
}

export function navigateRequestFile(requestId: string, file: DiffFileIdentity, breakdown: RequestBreakdownSnapshot): void {
  rememberEntityRoute('request', shortRouteId(requestId), { id: requestId });
  const origin = reviewHistory();
  replaceRoute(requestReviewHref(requestId, 'breakdown'), historyState({ version: 2, entryId: origin?.entryId ?? crypto.randomUUID(), breakdown }));
  navigateTo(requestReviewHref(requestId, 'diff', file), historyState({ version: 2, entryId: crypto.randomUUID() }));
}

export function navigateRequestReviewView(requestId: string, view: RequestReviewView, file?: DiffFileIdentity): void {
  rememberEntityRoute('request', shortRouteId(requestId), { id: requestId });
  navigateTo(requestReviewHref(requestId, view, file), historyState({ version: 2, entryId: crypto.randomUUID() }));
}

export type RequestReviewNavigation = {
  view?: RequestReviewView;
  file?: DiffFileIdentity;
  token: string;
  breakdown?: RequestBreakdownSnapshot;
};

/** The app router supplies activations; refetches and context-only URL patches do not reapply them. */
export function useRequestReviewNavigation(params: Record<string, string>, active: boolean): RequestReviewNavigation {
  const stored = !active || typeof window === 'undefined' ? null : reviewHistory();
  const canonicalView = REQUEST_REVIEW_VIEWS.find(view => view === params.view);
  const view = canonicalView === 'info' && stored?.legacyBreakdown ? 'breakdown' : canonicalView;
  const file = view === 'diff' && (params.diff_old || params.diff_new)
    ? { oldPath: params.diff_old || null, newPath: params.diff_new || null } : undefined;
  const key = JSON.stringify([stored?.entryId, view, file?.oldPath, file?.newPath]);
  const activation = useRef({ key, active, generation: 0, breakdown: stored?.breakdown });
  const result = useRef<RequestReviewNavigation>({ view, file, token: `${key}:0`, breakdown: view === 'breakdown' ? stored?.breakdown : undefined });
  if (!active) {
    activation.current.active = false;
    return result.current;
  }
  if (active && (!activation.current.active || activation.current.key !== key)) {
    activation.current.generation += 1;
    activation.current.breakdown = stored?.breakdown;
  }
  activation.current.key = key;
  activation.current.active = active;
  result.current = { view, file, token: `${key}:${activation.current.generation}`, breakdown: view === 'breakdown' ? activation.current.breakdown : undefined };
  return result.current;
}
