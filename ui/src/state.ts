import { servedBackendGeneration } from './boot-instance';
import type { MandibleRequest } from './views/request';
import type { IssueRepoSummary } from './views/issues';
import type { SessionIdentityMismatch } from './types/session';
import type { RepoBranch, Repo } from './views/projects/projects-model';
import type { SSEPayload } from './sse-client';
import { appendConsoleOutput, type ConsoleOutput, EMPTY_CONSOLE_OUTPUT } from './components/console/console-output';
import { approvalStatus } from './types/entity-metadata';

type BugRef = {
  repo_id: string;
  issue_id: string;
};

type DaemonReloadInfo = {
  hash: string;
  summary: string;
  date: string;
  recentRequests?: Array<{ id: string; title: string }>;
  bugRefs?: BugRef[];
};

export type { BugRef };

// Bug: b949700 — Console tab: PTY session management type
type ConsoleSession = {
  id: string;
  label: string;           // display name — use this, NOT 'name'
  agent_type: 'operator' | 'claude' | 'codex' | 'shell' | string;
  interaction_mode: 'inbox_only' | 'direct' | 'both';
  pinned: boolean;
  status: 'running' | 'stopped' | 'crashed';
  is_operator: boolean;
  provider_session_id: string | null;
  /** Reservation-backed canonical placement; never inferred from cwd. */
  canonical_project_id?: string | null;
  canonical_checkout_id?: string | null;
  owner_user_id?: string | null;
  owner?: {
    id: string;
    display_name: string;
    kind: 'human' | 'agent' | 'system' | 'external';
  } | null;
  command?: string;
  args?: string[];
  unread_count: number;
  created_at: number;
  started_at: number | null;
  stopped_at: number | null;
  backend_type: 'pty' | 'sdk' | 'spawn' | 'acp';
  transport_lane: 'sdk' | 'pty' | 'acp' | 'spawn';
  transport_badge?: {
    label: 'SDK' | 'PTY' | 'ACP' | 'Spawn';
    title: string;
  };
  // Issue 499c148 — set when this session's client token and its session
  // bindings resolve to different users.
  identity_mismatch?: SessionIdentityMismatch | null;
  allowed_tools?: string[] | null;
  mandible_session_id?: string | null;
  resume_at_message?: string | null;
  attention?: {
    session_id: string;
    kind: 'input_prompt' | 'running_output' | 'permission_menu' | 'hook_notification' | 'unknown';
    source: 'pty_screen' | 'pty_screen_fallback' | 'claude_hook';
    at: number;
    active: boolean;
    screen_excerpt: string;
    clear_conditions: string[];
    detail: {
      provider: ConsoleSession['agent_type'];
      confidence: 'high' | 'medium' | 'low';
      reason: string;
      matched?: string;
    };
    cleared_at?: number;
    cleared_by?:
      | 'screen_changed'
      | 'structured_stream_activity'
      | 'transcript_activity'
      | 'process_exit'
      | 'manual_clear';
  } | null;
  prompt_queue?: {
    pending_count: number;
    items: Array<{
      id: string;
      text: string;
      queued_at: number;
      blocked_by:
        | 'permission_menu'
        | 'hook_notification'
        | 'running_output'
        | 'unknown'
        | 'no_attention_state';
    }>;
    fallback_enabled: boolean;
    fallback_quiet_ms: number;
    last_flushed_at: number | null;
  } | null;
};

/**
 * `pinned` and `unread_count` are client-owned view state; the daemon never
 * sends them, so a fetched or freshly created session row may omit them.
 */
type ConsoleSessionPayload =
  Omit<ConsoleSession, 'pinned' | 'unread_count'>
  & Partial<Pick<ConsoleSession, 'pinned' | 'unread_count'>>;

export type { ConsoleSession, ConsoleSessionPayload };

type AppState = {
  requestQueue: MandibleRequest[];
  requestHistory: MandibleRequest[];
  selectedRequestId: string | null;
  repos: Repo[];
  repoBranches: Record<string, RepoBranch[]>;
  requestOutputs: Record<string, ConsoleOutput>;
  issueRepos: IssueRepoSummary[];
  daemonReload: DaemonReloadInfo | null;
  settings: Record<string, string>;
  settingsLoadError: string | null;
  consoleSessions: ConsoleSession[];
  consoleActiveSessionId: string | null;
  consoleUnreadBadge: number;
};

type Action =
  | { type: 'setRequestQueue'; queue: MandibleRequest[] }
  | { type: 'setRequestHistory'; history: MandibleRequest[] }
  | { type: 'setSelectedRequestId'; id: string | null }
  | { type: 'upsertRequest'; request: MandibleRequest }
  | { type: 'requestOutput'; requestId: string; chunk: string }
  | { type: 'requestAccepted'; requestId: string; status: 'approved' | 'executing' }
  | {
      type: 'requestResolved';
      requestId: string;
      status: string;
      resolved_at?: number;
      exit_code?: number | null;
      error?: string | null;
    }
  | { type: 'setRepos'; repos: Repo[] }
  | { type: 'setRepoBranches'; repoId: string; branches: RepoBranch[] }
  | { type: 'updateBranch'; repoId: string; branch: RepoBranch }
  | { type: 'setIssueRepos'; repos: IssueRepoSummary[] }
  | { type: 'setDaemonReload'; reload: DaemonReloadInfo | null }
  | { type: 'setSettings'; settings: Record<string, string> }
  | { type: 'setSettingsLoadError'; error: string | null }
  | { type: 'updateSetting'; key: string; value: string }
  | { type: 'setConsoleSessions'; sessions: ConsoleSession[] }
  | { type: 'upsertConsoleSession'; session: ConsoleSession }
  | { type: 'removeConsoleSession'; sessionId: string }
  | { type: 'setConsoleActiveSessionId'; sessionId: string | null }
  | { type: 'setConsoleUnreadBadge'; count: number }
  | { type: 'incrementConsoleUnread'; sessionId: string }
  | { type: 'clearConsoleUnread'; sessionId: string };

type AppAction = Action | { type: 'sse'; payload: SSEPayload };

export const REQUEST_PROJECTION_EVENTS: ReadonlySet<string> = new Set([
  'request:new',
  'request:updated',
  'request:merged',
  'request:resolved',
  'request:finalized',
  'request:lifecycle',
]);

export function requestEventRequiresProjectionRefresh(type: string): boolean {
  return REQUEST_PROJECTION_EVENTS.has(type);
}

const initialState: AppState = {
  requestQueue: [],
  requestHistory: [],
  selectedRequestId: null,
  repos: [],
  repoBranches: {},
  requestOutputs: {},
  issueRepos: [],
  daemonReload: null,
  settings: {},
  settingsLoadError: null,
  consoleSessions: [],
  consoleActiveSessionId: null,
  consoleUnreadBadge: 0,
};

function getRequestId(request: MandibleRequest): string {
  return request.id || request.request_id || '';
}

function getBranchName(branch: RepoBranch): string {
  return branch.branch;
}

function unwrapSseData(payload: SSEPayload): Record<string, unknown> | null {
  if (!payload.data || typeof payload.data !== 'object') {
    return null;
  }
  const data = payload.data as Record<string, unknown>;
  if (
    data.data &&
    typeof data.data === 'object' &&
    (typeof data.type === 'string' || typeof data.event === 'string')
  ) {
    return data.data as Record<string, unknown>;
  }
  return data;
}

function upsertById<T>(items: T[], getId: (item: T) => string, nextItem: T): T[] {
  const id = getId(nextItem);
  const index = items.findIndex((item) => getId(item) === id);
  if (index === -1) {
    return [nextItem, ...items];
  }
  const updated = items.slice();
  updated[index] = { ...updated[index], ...nextItem };
  return updated;
}

/**
 * Extract the request id and text from an `request:output` SSE payload.
 * Bug: f690657 — the payload shape is { type, data: { request_id, stream, text,
 * timestamp } }, so request_id and text are nested under `data`, not top-level.
 * Shared by the reducer and the app-level output coalescer so both agree on the
 * event shape.
 */
function parseRequestOutputEvent(payload: SSEPayload): { requestId: string; text: string } {
  const outputData =
    payload.data && typeof payload.data === 'object'
      ? (payload.data as Record<string, unknown>)
      : null;
  const requestId = String(outputData?.request_id ?? '');
  const text = String(outputData?.text ?? '');
  return { requestId, text };
}

/** Extract the request id from an `request:resolved` SSE payload ('' if absent). */
function parseRequestResolvedId(payload: SSEPayload): string {
  const rd = (payload.data && typeof payload.data === 'object' ? payload.data : {}) as Record<
    string,
    unknown
  >;
  const rId = rd.request_id;
  return rId ? String(rId) : '';
}

function appReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'sse':
      return applySSEEvent(state, action.payload);
    case 'setRequestQueue':
      return { ...state, requestQueue: action.queue };
    case 'setRequestHistory':
      return { ...state, requestHistory: action.history };
    case 'setSelectedRequestId':
      return { ...state, selectedRequestId: action.id };
    case 'upsertRequest': {
      const updated = upsertById(state.requestQueue, getRequestId, action.request);
      return { ...state, requestQueue: updated };
    }
    case 'requestOutput':
      return {
        ...state,
        requestOutputs: {
          ...state.requestOutputs,
          [action.requestId]: appendConsoleOutput(state.requestOutputs[action.requestId] ?? EMPTY_CONSOLE_OUTPUT, action.chunk),
        },
      };
    case 'requestAccepted': {
      const requestQueue = state.requestQueue.map(request =>
        getRequestId(request) === action.requestId && request.status === 'pending'
          ? { ...request, status: action.status }
          : request);
      return { ...state, requestQueue };
    }
    case 'requestResolved': {
      const updated = state.requestQueue.map((request) => {
        const id = getRequestId(request);
        if (id !== action.requestId) {
          return request;
        }
        return {
          ...request,
          status: action.status,
          ...(action.resolved_at != null ? { resolved_at: action.resolved_at } : {}),
          ...(action.exit_code !== undefined ? { exit_code: action.exit_code } : {}),
          ...(action.error !== undefined ? { error: action.error } : {}),
        };
      });
      return { ...state, requestQueue: updated };
    }
    case 'setRepos':
      return { ...state, repos: action.repos };
    case 'setRepoBranches':
      return {
        ...state,
        repoBranches: {
          ...state.repoBranches,
          [action.repoId]: action.branches,
        },
      };
    case 'updateBranch': {
      const repoBranches = state.repoBranches[action.repoId] || [];
      const updated = upsertById(repoBranches, getBranchName, action.branch);
      return {
        ...state,
        repoBranches: {
          ...state.repoBranches,
          [action.repoId]: updated,
        },
      };
    }
    case 'setIssueRepos':
      // Bug: a2c8d43 — guard against cold-cache API response overwriting valid
      // localStorage-restored data. If the incoming list is empty but state
      // already has repos (from loadCachedState), keep the cached data so the
      // Issues tab stays populated while the background scan finishes.
      if (action.repos.length === 0 && state.issueRepos.length > 0) return state;
      return { ...state, issueRepos: action.repos };
    case 'setDaemonReload':
      return { ...state, daemonReload: action.reload };
    case 'setSettings':
      return { ...state, settings: action.settings, settingsLoadError: null };
    case 'setSettingsLoadError':
      return { ...state, settingsLoadError: action.error };
    case 'updateSetting':
      return { ...state, settings: { ...state.settings, [action.key]: action.value } };
    case 'setConsoleSessions':
      return { ...state, consoleSessions: action.sessions };
    case 'upsertConsoleSession': {
      const getConsoleId = (s: ConsoleSession) => s.id;
      const updated = upsertById(state.consoleSessions, getConsoleId, action.session);
      return { ...state, consoleSessions: updated };
    }
    case 'removeConsoleSession': {
      const consoleSessions = state.consoleSessions.filter(
        (s) => s.id !== action.sessionId,
      );
      return { ...state, consoleSessions };
    }
    case 'setConsoleActiveSessionId':
      return { ...state, consoleActiveSessionId: action.sessionId };
    case 'setConsoleUnreadBadge':
      return { ...state, consoleUnreadBadge: action.count };
    case 'incrementConsoleUnread': {
      const consoleSessions = state.consoleSessions.map((s) =>
        s.id === action.sessionId
          ? { ...s, unread_count: s.unread_count + 1 }
          : s,
      );
      return {
        ...state,
        consoleSessions,
        consoleUnreadBadge: state.consoleUnreadBadge + 1,
      };
    }
    case 'clearConsoleUnread': {
      const consoleSessions = state.consoleSessions.map((s) =>
        s.id === action.sessionId ? { ...s, unread_count: 0 } : s,
      );
      const consoleUnreadBadge = consoleSessions.reduce(
        (total, s) => total + s.unread_count,
        0,
      );
      return { ...state, consoleSessions, consoleUnreadBadge };
    }
    default:
      return state;
  }
}

function selectBadgeCounts(state: AppState): {
  request: number;
  projects: number;
  console: number;
} {
  const requestQueue = Array.isArray(state.requestQueue) ? state.requestQueue : [];
  const repoBranches =
    state.repoBranches && typeof state.repoBranches === 'object'
      ? Object.values(state.repoBranches)
      : [];
  const consoleUnreadBadge =
    typeof state.consoleUnreadBadge === 'number' ? state.consoleUnreadBadge : 0;

  const requestBadge = requestQueue.filter((request) => {
    const status = approvalStatus(request);
    return status === 'pending' || status === 'needs_rebase';
  }).length;
  const projects = repoBranches.reduce((total, branches) => {
    if (!Array.isArray(branches)) {
      return total;
    }
    return total + branches.filter((branch) => branch.is_dirty).length;
  }, 0);
  const console = consoleUnreadBadge;
  return { request: requestBadge, projects, console };
}

function applySSEEvent(state: AppState, payload: SSEPayload): AppState {
  switch (payload.type) {
    case 'request:new':
    case 'request:updated':
      // Bug: f690657 — request:updated was not handled; server broadcasts it when
      // update() changes fields without a status transition. Treat it the same
      // as request:new (upsert) so the UI stays in sync with server state.
      if (payload.data && typeof payload.data === 'object') {
        const nested = payload.data as Record<string, unknown>;
        const req = (nested.request ?? nested) as MandibleRequest;
        if (req && typeof req === 'object') {
          return appReducer(state, { type: 'upsertRequest', request: req });
        }
      }
      return state;
    case 'request:output': {
      const { requestId: outputId, text: outputText } = parseRequestOutputEvent(payload);
      if (outputId && outputText) {
        return appReducer(state, {
          type: 'requestOutput',
          requestId: outputId,
          chunk: outputText,
        });
      }
      return state;
    }
    // Issue 75f52ac — request:merged is the early row-flip event, broadcast right
    // after the git merge succeeds and before the background finalizers run. Its
    // payload is the resolved shape minus action_outcomes, so it maps onto the
    // same requestResolved reducer action; a following request:resolved is a no-op-safe
    // reconciliation carrying the completed action_outcomes.
    case 'request:merged':
    case 'request:resolved': {
      const rd = (payload.data && typeof payload.data === 'object' ? payload.data : {}) as Record<string, unknown>;
      const rId = parseRequestResolvedId(payload) || undefined;
      const rStatus = rd.status ?? rd.decision;
      if (rId && rStatus) {
        const resolvedAt = typeof rd.resolved_at === 'number' ? rd.resolved_at : undefined;
        const exitCode = typeof rd.exit_code === 'number' ? rd.exit_code : undefined;
        const error =
          rd.error == null ? undefined : typeof rd.error === 'string' ? rd.error : String(rd.error);
        return appReducer(state, {
          type: 'requestResolved',
          requestId: String(rId),
          status: String(rStatus),
          resolved_at: resolvedAt,
          exit_code: exitCode,
          error,
        });
      }
      return state;
    }
    case 'repos:branch:updated': {
      const record = unwrapSseData(payload) as (RepoBranch & { repo_id?: unknown }) | null;
      if (typeof record?.repo_id !== 'string' || typeof record.branch !== 'string') return state;
      return appReducer(state, { type: 'updateBranch', repoId: record.repo_id, branch: record });
    }
    case 'console:session:created': {
      // Server sends { session: { id, label, ... } }; unwrapSseData returns that wrapper.
      // Extract the nested .session key so we don't cast { session: {...} } as ConsoleSession.
      const data = unwrapSseData(payload);
      const record = data as Record<string, unknown> | null;
      const session = ((record?.session as ConsoleSession) ?? record) as ConsoleSession | null;
      if (session?.id) {
        return appReducer(state, { type: 'upsertConsoleSession', session });
      }
      return state;
    }
    case 'console:session:updated': {
      const data = unwrapSseData(payload);
      const record = data as Record<string, unknown> | null;
      const session = ((record?.session as ConsoleSession) ?? record) as ConsoleSession | null;
      if (session?.id) {
        return appReducer(state, { type: 'upsertConsoleSession', session });
      }
      return state;
    }
    case 'console:attention': {
      const data = unwrapSseData(payload);
      const record = data as Record<string, unknown> | null;
      const sessionId = typeof record?.console_session_id === 'string' ? record.console_session_id : null;
      const existing = sessionId ? state.consoleSessions.find((s) => s.id === sessionId) : null;
      if (existing) {
        return appReducer(state, {
          type: 'upsertConsoleSession',
          session: {
            ...existing,
            attention: (record?.attention as ConsoleSession['attention']) ?? null,
          },
        });
      }
      return state;
    }
    case 'console:session:ended': {
      const data = unwrapSseData(payload);
      // Unwrap nested .session key if present (same pattern as created/updated)
      const record = data as Record<string, unknown> | null;
      const sessionData = ((record?.session as Record<string, unknown>) ?? record) as Record<string, unknown> | null;
      const sessionId = typeof sessionData?.id === 'string' ? sessionData.id : null;
      if (sessionId) {
        // Mark as stopped rather than removing, so the tab stays visible
        const existing = state.consoleSessions.find((s) => s.id === sessionId);
        if (existing) {
          return appReducer(state, {
            type: 'upsertConsoleSession',
            session: { ...existing, status: 'stopped' },
          });
        }
      }
      return state;
    }
    case 'console:session:exit': {
      const data = unwrapSseData(payload);
      const record = data as Record<string, unknown> | null;
      const sessionId = typeof record?.id === 'string' ? record.id : null;
      const exitStatus = typeof record?.status === 'string' ? record.status : 'crashed';
      if (sessionId) {
        const existing = state.consoleSessions.find((s) => s.id === sessionId);
        if (existing) {
          return appReducer(state, {
            type: 'upsertConsoleSession',
            session: { ...existing, status: exitStatus as ConsoleSession['status'] },
          });
        }
      }
      return state;
    }
    case 'console:session:started': {
      const data = unwrapSseData(payload);
      const record = data as Record<string, unknown> | null;
      const sessionId = typeof record?.id === 'string' ? record.id : null;
      if (sessionId) {
        const existing = state.consoleSessions.find((s) => s.id === sessionId);
        if (existing) {
          return appReducer(state, {
            type: 'upsertConsoleSession',
            session: { ...existing, status: 'running' },
          });
        }
      }
      return state;
    }
    case 'console:session:stopped': {
      const data = unwrapSseData(payload);
      const record = data as Record<string, unknown> | null;
      const sessionId = typeof record?.id === 'string' ? record.id : null;
      if (sessionId) {
        const existing = state.consoleSessions.find((s) => s.id === sessionId);
        if (existing) {
          return appReducer(state, {
            type: 'upsertConsoleSession',
            session: { ...existing, status: 'stopped' },
          });
        }
      }
      return state;
    }
    case 'console:session:deleted': {
      const data = unwrapSseData(payload);
      const record = data as Record<string, unknown> | null;
      const sessionId = typeof record?.id === 'string' ? record.id : null;
      if (sessionId) {
        return appReducer(state, { type: 'removeConsoleSession', sessionId });
      }
      return state;
    }
    default:
      return state;
  }
}

const CACHE_KEY = 'mandible_state_cache';
const CACHE_VERSION = 2;
const LEGACY_APP_RAIL_ORDER_KEY = 'app_rail_order';

function withoutLegacyAppRailOrder(settings: Record<string, string> | undefined): Record<string, string> {
  if (!settings) return {};
  const sanitized = { ...settings };
  delete sanitized[LEGACY_APP_RAIL_ORDER_KEY];
  return sanitized;
}

// Bug: 7136f0d — starredChats removed from cache (Chats tab removed, starring via History tab)
type CachedFields = Pick<
  AppState,
  'requestQueue' | 'requestHistory' | 'repos' | 'repoBranches' | 'issueRepos'
  | 'consoleSessions' | 'settings' | 'selectedRequestId'
>;

// Bug: 9860b1c, b794add — Filter stale resolved request items on cache load so they
// never appear on initial render before the fresh API fetch overwrites them.
const RECENT_RESOLVED_MS = 3_600_000; // 1 hour
const RECENT_HISTORY_MS = 86_400_000; // 24 hours

function loadCachedState(): Partial<AppState> {
  try {
    if (typeof window === 'undefined') return {};
    const raw = window.localStorage.getItem(CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as { v: number; generation?: unknown; state: Partial<AppState> };
    const generation = servedBackendGeneration();
    if (parsed.v !== CACHE_VERSION || parsed.generation !== generation) return {};
    const cached = parsed.state;
    // The authenticated user_settings row is the only writable-instance rail
    // authority. Quarantine legacy global/browser cache bytes on hydration.
    if (cached.settings) cached.settings = withoutLegacyAppRailOrder(cached.settings);
    const now = Date.now();

    // Filter requestQueue: drop dismissed/rejected/expired items whose resolved_at
    // is older than 1 hour so they do not flash on screen before the API fetch.
    if (Array.isArray(cached.requestQueue)) {
      cached.requestQueue = cached.requestQueue.filter((item) => {
        const status = ((item.status || item.state || '') as string).toLowerCase();
        const isResolved =
          status === 'dismissed' || status === 'withdrawn' || status === 'superseded' || status === 'returned' || status === 'rejected' || status === 'expired';
        if (!isResolved) return true;
        const resolvedAt =
          typeof item.resolved_at === 'number'
            ? item.resolved_at
            : typeof item.resolved_at === 'string'
              ? Number(item.resolved_at)
              : null;
        // Keep if within the recent window; drop if older or missing resolved_at
        return resolvedAt !== null && resolvedAt >= now - RECENT_RESOLVED_MS;
      });
    }

    // Filter requestHistory: drop items older than 24 hours to keep the cache lean.
    if (Array.isArray(cached.requestHistory)) {
      cached.requestHistory = cached.requestHistory.filter((item) => {
        const resolvedAt =
          typeof item.resolved_at === 'number'
            ? item.resolved_at
            : typeof item.resolved_at === 'string'
              ? Number(item.resolved_at)
              : null;
        if (resolvedAt === null) {
          // No resolved_at — fall back to created_at
          const createdAt =
            typeof item.created_at === 'number'
              ? item.created_at
              : typeof item.created_at === 'string'
                ? Number(item.created_at)
                : null;
          return createdAt !== null && createdAt >= now - RECENT_HISTORY_MS;
        }
        return resolvedAt >= now - RECENT_HISTORY_MS;
      });
    }

    return cached;
  } catch {
    return {};
  }
}

function saveCachedState(state: AppState): void {
  try {
    if (typeof window === 'undefined') return;
    const toCache: CachedFields = {
      requestQueue: state.requestQueue,
      requestHistory: state.requestHistory,
      selectedRequestId: state.selectedRequestId,
      repos: state.repos,
      repoBranches: state.repoBranches,
      issueRepos: state.issueRepos,
      consoleSessions: state.consoleSessions,
      settings: withoutLegacyAppRailOrder(state.settings),
    };
    window.localStorage.setItem(CACHE_KEY, JSON.stringify({ v: CACHE_VERSION, generation: servedBackendGeneration(), state: toCache }));
  } catch {
    // Ignore storage quota errors (private browsing, etc.)
  }
}
export {
  appReducer,
  applySSEEvent,
  initialState,
  loadCachedState,
  saveCachedState,
  selectBadgeCounts,
  parseRequestOutputEvent,
  parseRequestResolvedId,
};
