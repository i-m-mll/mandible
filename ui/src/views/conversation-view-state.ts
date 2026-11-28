import { normalizeOrderedPinIds } from '../components/shared/orderedPins';
import { usePersistedViewState } from '../hooks/usePersistedViewState';
import type { CanonicalProject, CanonicalProjectCheckout } from '../api';

export const CHAT_VIEW_STATE_KEY = 'mandible.chat.viewState:v1';

type ChatViewState = {
  /** The sidebar's search query: free text and field tokens. */
  sidebarQuery: string;
  pinnedConversationIds: string[];
  previewPinOverrides: Record<string, boolean>;
  lastSelection: { type: 'conversation' | 'session'; id: string } | null;
};

export const DEFAULT_CHAT_VIEW_STATE: ChatViewState = {
  sidebarQuery: '',
  pinnedConversationIds: [],
  previewPinOverrides: {},
  lastSelection: null,
};

export function normalizeChatViewState(value: unknown): ChatViewState {
  const row = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const rawOverrides = row.previewPinOverrides
    && typeof row.previewPinOverrides === 'object'
    && !Array.isArray(row.previewPinOverrides)
    ? row.previewPinOverrides as Record<string, unknown>
    : {};
  const rawSelection = row.lastSelection
    && typeof row.lastSelection === 'object'
    && !Array.isArray(row.lastSelection)
    ? row.lastSelection as Record<string, unknown>
    : null;
  const lastSelection: ChatViewState['lastSelection'] = rawSelection
    && (rawSelection.type === 'conversation' || rawSelection.type === 'session')
    && typeof rawSelection.id === 'string'
    && rawSelection.id.trim()
    ? { type: rawSelection.type, id: rawSelection.id.trim() }
    : null;
  return {
    sidebarQuery: typeof row.sidebarQuery === 'string' ? row.sidebarQuery
      : row.conversationLifecycle === 'archived' ? 'lifecycle:archived' : '',
    pinnedConversationIds: normalizeOrderedPinIds(row.pinnedConversationIds),
    previewPinOverrides: Object.fromEntries(
      Object.entries(rawOverrides)
        .filter((entry): entry is [string, boolean] => Boolean(entry[0].trim()) && typeof entry[1] === 'boolean')
        .slice(0, 1000),
    ),
    lastSelection,
  };
}

function checkoutPreference(project: CanonicalProject, checkout: CanonicalProjectCheckout): number {
  let score = 0;
  if (checkout.work_repo_id === project.project_key) score += 8;
  if (checkout.default_branch) score += 4;
  if (!/(?:^|\/)worktrees\//.test(checkout.root) && !checkout.root.startsWith('/sessions/')) score += 2;
  if (checkout.name === project.project_key || checkout.name === project.display_name) score += 1;
  return score;
}

/**
 * A canonical project is one sidebar choice. Its checkout is launch context,
 * not project identity, so choose one stable checkout without exposing every
 * worktree as a separate project option.
 */
export function preferredProjectCheckout(
  project: CanonicalProject,
): CanonicalProjectCheckout | null {
  return [...project.checkouts].sort((left, right) => (
    checkoutPreference(project, right) - checkoutPreference(project, left)
    || left.root.localeCompare(right.root)
    || left.id.localeCompare(right.id)
  ))[0] ?? null;
}

export function useChatViewState() {
  return usePersistedViewState(
    CHAT_VIEW_STATE_KEY,
    normalizeChatViewState,
    DEFAULT_CHAT_VIEW_STATE,
  );
}
