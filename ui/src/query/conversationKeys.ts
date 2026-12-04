import type { ConversationWindowRequest } from '../api';
import type { ConversationSidebarSort } from '../../../src/conversations/sidebar-order';

type SidebarRequest = Parameters<typeof import('../api').getConversationSidebar>[0];

export type ConversationSidebarFilters = Omit<SidebarRequest, 'cursor' | 'group_key' | 'group_sorts' | 'signal' | 'onPending' | 'snapshot'>;

function ordered(values: string[] | undefined): string[] {
  return [...new Set(values ?? [])];
}

export function normalizeSidebarFilters(filters: ConversationSidebarFilters): ConversationSidebarFilters {
  return {
    lifecycle: filters.lifecycle,
    source: filters.source,
    starred: filters.starred,
    tags: filters.tags === undefined ? undefined : ordered(filters.tags),
    search: filters.search,
    full_text: filters.full_text,
    sort: filters.sort,
    min_blocks: filters.min_blocks,
    exclude_subagents: filters.exclude_subagents,
    group_by: filters.group_by,
    pinned_ids: filters.pinned_ids === undefined ? undefined : ordered(filters.pinned_ids),
    placed_ids: filters.placed_ids === undefined ? undefined : ordered(filters.placed_ids),
    limit: filters.limit,
  };
}

type ConversationWindowTarget = { expected_position_space_id?: string } & (
  | { kind: 'initial' | 'latest'; value: null; limit: number | null; view?: 'display' }
  | { kind: 'block' | 'turn'; value: string; limit: number | null; view?: 'display' }
  | { kind: 'position'; value: number; limit: number | null; view?: 'display' });

export function normalizeWindowTarget(request: ConversationWindowRequest = {}): ConversationWindowTarget {
  const limit = request.limit ?? null;
  const view = request.view;
  const expected_position_space_id = request.expected_position_space_id;
  if ('block' in request) return { kind: 'block', value: request.block, limit, view, expected_position_space_id };
  if ('turn' in request) return { kind: 'turn', value: request.turn, limit, view, expected_position_space_id };
  if ('position' in request) return { kind: 'position', value: request.position, limit, view, expected_position_space_id };
  return { kind: request.target ?? 'initial', value: null, limit, view, expected_position_space_id };
}

export function windowRequest(target: ConversationWindowTarget, signal?: AbortSignal): ConversationWindowRequest {
  const limit = target.limit ?? undefined;
  if (target.kind === 'block') return { block: target.value, limit, view: target.view, expected_position_space_id: target.expected_position_space_id, signal };
  if (target.kind === 'turn') return { turn: target.value, limit, view: target.view, expected_position_space_id: target.expected_position_space_id, signal };
  if (target.kind === 'position') return { position: target.value, limit, view: target.view, expected_position_space_id: target.expected_position_space_id, signal };
  return { target: target.kind, limit, view: target.view, expected_position_space_id: target.expected_position_space_id, signal };
}

export const conversationKeys = {
  all: ['chat'] as const,
  sidebars: () => ['chat', 'sidebar'] as const,
  sidebarInitial: (filters: ConversationSidebarFilters) => (
    ['chat', 'sidebar', 'initial', normalizeSidebarFilters(filters)] as const
  ),
  /** A page of one group in `sort`: its first page when `cursor` is null. */
  sidebarPage: (filters: ConversationSidebarFilters, group: string, sort: ConversationSidebarSort, cursor: string | null) => (
    ['chat', 'sidebar', 'page', normalizeSidebarFilters(filters), { group, sort, cursor }] as const
  ),
  conversations: () => ['chat', 'conversation'] as const,
  routeTargets: () => ['chat', 'route-target'] as const,
  routeTarget: (target: { type: 'conversation' | 'session'; id: string } | null) => ['chat', 'route-target', target] as const,
  bySession: (sessionId: string) => ['chat', 'conversation', 'session', sessionId] as const,
  conversation: (id: string) => ['chat', 'conversation', id] as const,
  aggregate: (id: string) => ['chat', 'conversation', id, 'aggregate'] as const,
  metadata: (id:string)=>['chat','conversation',id,'metadata'] as const,
  windows: (id: string) => ['chat', 'conversation', id, 'window'] as const,
  window: (id: string, target: ConversationWindowTarget) => (
    ['chat', 'conversation', id, 'window', target] as const
  ),
};
