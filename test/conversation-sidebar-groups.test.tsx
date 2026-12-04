// @vitest-environment jsdom
import { installReadingBrowserFixture } from './helpers/reading-browser-fixture';
import { installReadingPresentationFixture } from './helpers/reading-presentation-fixture';
import { mockChatViewport, mockManagedSettings, mockConversationMetadataTransport } from './helpers/conversation-ui-transport';
import { establishTestClientAccess } from './helpers/local-client-access';
import { cleanup, fireEvent, render, renderHook, act, screen, waitFor, within, advanceTimers } from './helpers/dom.js';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as api from '../ui/src/api.js';
import type {
  CanonicalProject,
  ConversationControlSnapshot,
  ConversationPositionWindow,
  ConversationSpawnReceipt,
  ConversationSidebarConversation,
  ConversationSidebarGroup,
  InstanceInfo,
} from '../ui/src/api.js';
import { ConversationsView, getConversationTitle } from '../ui/src/views/conversations.js';
import { __resetSharedSseForTests } from '../ui/src/sse-shared.js';
import type { ConsoleSession } from '../ui/src/state.js';
import { queryClient } from '../ui/src/query/client.js';
import { applyConversationSse } from '../ui/src/query/conversationSse.js';
import { AppShellProvider, useAppShell } from '../ui/src/app-shell.js';
import { SidebarGroupLimitContext } from '../ui/src/components/shared/sidebar-group-settings.js';
import type { ReactNode } from 'react';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Set<(event: MessageEvent) => void>();
  constructor(public url: string) { FakeEventSource.instances.push(this); }
  addEventListener(type: string, listener: (event: MessageEvent) => void): void { if (type === 'message') this.listeners.add(listener); }
  removeEventListener(): void {}
  close(): void { this.readyState = 2; }
  emit(payload: Record<string, unknown>): void {
    const event = new MessageEvent('message', { data: JSON.stringify(payload) });
    for (const listener of this.listeners) listener(event);
  }
}

vi.mock('@xterm/xterm', () => ({ Terminal: class { options = {}; loadAddon(): void {} open(): void {} write(): void {} writeln(): void {} clear(): void {} focus(): void {} dispose(): void {} } }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit(): void {} dispose(): void {} } }));

function deliverSse(...event: Parameters<typeof applyConversationSse> extends [unknown, ...infer Rest] ? Rest : never): void {
  act(() => applyConversationSse(queryClient, ...event));
}

const readingSources = new Map<string, ConversationPositionWindow>();
let disposeReadingBrowser: (() => void) | undefined;

beforeEach(async () => {
  await establishTestClientAccess();
  readingSources.clear();
  window.history.replaceState(null, '', '/');
  mockChatViewport();
  mockManagedSettings();
  mockConversationMetadataTransport();
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, writable: true, value: () => {} });
  vi.spyOn(HTMLElement.prototype, 'scrollTo').mockImplementation(() => {});
  queryClient.clear();
  window.sessionStorage.clear();
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  });
  const rows = new Map<string, string>();
  const storage = {
    get length() { return rows.size; },
    clear: () => rows.clear(),
    getItem: (key: string) => rows.get(key) ?? null,
    key: (index: number) => [...rows.keys()][index] ?? null,
    removeItem: (key: string) => rows.delete(key),
    setItem: (key: string, value: string) => rows.set(key, String(value)),
  } as Storage;
  Object.defineProperty(window, 'localStorage', { value: storage, configurable: true });
  vi.spyOn(api, 'listCanonicalProjects').mockResolvedValue([]);
  vi.spyOn(api, 'getSidebarOrderPreference').mockResolvedValue({
    version: 1, key: 'sidebar_order', value: { pins: {}, briefingTopLevelIds: null, projectOrder: [], categories: {}, sorts: {} }, revision: 0,
  });
  vi.spyOn(api, 'updateSidebarOrderPreference').mockImplementation(async (value, revision) => ({
    version: 1, key: 'sidebar_order', value, revision: revision + 1,
  }));
  disposeReadingBrowser = installReadingBrowserFixture();
  installReadingPresentationFixture(id => readingSources.get(id));
  vi.spyOn(api, 'getConversationWindow').mockImplementation(async id => {
    const source = emptyReadingSource(conversation(id, `Chat ${id}`));
    readingSources.set(id, source);
    return source;
  });
  vi.spyOn(api, 'getConversationControl').mockImplementation(async id => ({
    conversation_id: id, provider: 'codex', provider_session_id: `session-${id}`, provider_mode: null, provider_capabilities: null,
    revision: 1, ownership: { kind: 'none', generation: 0 }, controller: { kind: 'stopped', at: 1 }, turn: { kind: 'none' },
    capability: { kind: 'unavailable', revision: 1, reason: 'subagent' }, updated_at: 1,
  }));
});

afterEach(() => {
  cleanup();
  disposeReadingBrowser?.();
  disposeReadingBrowser = undefined;
  window.localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  __resetSharedSseForTests();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

function conversation(id: string, title: string, starred = false): ConversationSidebarConversation {
  return {
    id, source: 'codex', source_path: `/tmp/${id}.jsonl`, title, summary: null,
    started_at: '2026-08-18T12:00:00.000Z', ended_at: null, block_count: 2,
    session_id: `session-${id}`, project_path: null, cwd: null, branch: null,
    model: null, cli_version: null, is_sidechain: false, agent_id: null, starred,
    tags: [], notes: null, parent_conversation_id: null, children_count: 0,
    canonical_project_id: null, canonical_project_key: null,
  };
}

function emptyReadingSource(value: ConversationSidebarConversation): ConversationPositionWindow {
  return { conversation: { ...value, block_count: 0 }, body_source: 'source', source_version_id: 'empty-source',
    position_space_id: 'empty-space', publication_revision: 1, reading_context: { positions: [], speaker_runs: [] },
    blocks: [], children: [], parent: null, forked_from: null, revision: 0, total: 0,
    target: { kind: 'initial', requested_value: null, position: null, block_id: null, turn_id: null },
    window: { start_position: null, end_position: null, has_before: false, has_after: false, after_count: 0, limit: 160 } };
}

const pinnedOne = conversation('pin-1', 'Pinned one', true);
const pinnedTwo = conversation('pin-2', 'Pinned two', true);
const projectOne = conversation('project-1', 'Project one');

function spawnReceipt(
  id: string,
  provider: 'codex' | 'claude_code',
  placement: { kind: 'projectless' } | { kind: 'project'; project_id: string; checkout_id: string },
  state: 'starting' | 'ready' = 'starting',
): ConversationSpawnReceipt {
  return {
    schema: 'mandible-conversation-spawn-receipt@3',
    reservation_id: id,
    request: {
      schema: 'mandible-conversation-spawn-request@3',
      idempotency_key: id,
      provider,
      placement,
    },
    state,
    attempt_count: 1,
    native_session_id: state === 'ready' ? `controller-${id}` : null,
    provider_session_id: state === 'ready' ? `provider-${id}` : null,
    provider_receipt: null,
    error: null,
    created_at: 1,
    updated_at: state === 'ready' ? 2 : 1,
  };
}

const canonicalProjects: CanonicalProject[] = [
  {
    id: 'prj-mandible', project_key: 'mandible', display_name: 'Mandible',
    checkouts: [
      { id: 'checkout-mandible', project_id: 'prj-mandible', work_repo_id: 'mandible', root: '/repos/mandible', name: 'Primary', default_branch: 'main', remote_url: '' },
      { id: 'checkout-mandible-alt', project_id: 'prj-mandible', work_repo_id: 'mandible-alt', root: '/repos/mandible-alt', name: 'Alternate', default_branch: 'main', remote_url: '' },
    ],
  },
  {
    id: 'prj-feedbax', project_key: 'feedbax', display_name: 'Feedbax',
    checkouts: [{ id: 'checkout-feedbax', project_id: 'prj-feedbax', work_repo_id: 'feedbax', root: '/repos/feedbax', name: 'Feedbax', default_branch: 'main', remote_url: '' }],
  },
];

/** The label of the section header a sidebar row sits under, or null for a row under none. */
function sectionOf(element: HTMLElement): string | null {
  const row = element.closest<HTMLElement>('[role="treeitem"]')!;
  const level = Number(row.getAttribute('aria-level'));
  const rows = [...document.querySelectorAll<HTMLElement>('[role="treeitem"]')];
  for (let index = rows.indexOf(row) - 1; index >= 0; index -= 1) {
    const candidate = rows[index];
    if (candidate.classList.contains('sidebar-tree__row--section') && Number(candidate.getAttribute('aria-level')) < level) {
      return candidate.textContent?.trim() ?? '';
    }
  }
  return null;
}

function group(overrides: Partial<ConversationSidebarGroup> & Pick<ConversationSidebarGroup, 'key' | 'kind' | 'label'>): ConversationSidebarGroup {
  return { total: 0, conversations: [], next_cursor: null, ...(overrides.kind === 'pinned' ? {} : { sort: 'started_at:desc' as const }), ...overrides };
}

function renderView(
  consoleSessions: ConsoleSession[] = [],
  onNewConversation = vi.fn(),
  sidebarGroupLimit = 1,
): void {
  render(
    <QueryClientProvider client={queryClient}>
      <SidebarGroupLimitContext.Provider value={sidebarGroupLimit}>
        <ConversationsView
          consoleSessions={consoleSessions}
          initialConversationId={null}
          initialSessionId={null}
          onSelectSession={() => undefined}
          onNewConversation={onNewConversation}
        />
      </SidebarGroupLimitContext.Provider>
    </QueryClientProvider>,
  );
}

describe('conversation sidebar groups', () => {
  it('never exposes raw provider ids or machine envelopes as conversation titles', () => {
    expect(getConversationTitle(conversation('raw-id', '01a05d81-ba7c-7a63-b593-1e87e2bd8e3d <in'))).toBe('Codex chat');
    expect(getConversationTitle(conversation('envelope', '<codex_delegation>\n<source_thread_id>01a05d81</source_thread_id>'))).toBe('Codex chat');
    expect(getConversationTitle(conversation('normal', 'Feedbax remediation'))).toBe('Feedbax remediation');
  });

  it.each([
    ['codex', 'projectless', 'click'],
    ['claude_code', 'projectless', 'return'],
    ['codex', 'project', 'return'],
    ['claude_code', 'project', 'click'],
  ] as const)('keeps one accepted %s %s identity through readiness and its immediate first submit', async (provider, placementKind, submitKind) => {
    const settingsTransport = globalThis.fetch;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const sseFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/client-auth/whoami') {
        return new Response(JSON.stringify({ authenticated: true, session: {
          family_id: 'spawn-reconcile-test', audience: 'production', csrf_token: 'csrf',
          effect_ceiling: ['ledger:read'],
        } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (!String(input).includes('/api/events/subscribe')) return settingsTransport(input, init);
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          init?.signal?.addEventListener('abort', () => controller.close(), { once: true });
        },
      }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    });
    __resetSharedSseForTests(sseFetch as typeof fetch);
    vi.mocked(api.listCanonicalProjects).mockResolvedValue(canonicalProjects);
    const id = `10000000-0000-4000-8000-0000000000${provider === 'codex' ? '1' : '2'}${placementKind === 'project' ? '1' : '0'}`;
    vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue(id as `${string}-${string}-${string}-${string}-${string}`);
    const placement = placementKind === 'project'
      ? { kind: 'project' as const, project_id: 'prj-mandible', checkout_id: 'checkout-mandible' }
      : { kind: 'projectless' as const };
    vi.spyOn(api, 'getConversationSidebar').mockResolvedValue({
      limit: 5,
      groups: [group({
        key: placementKind === 'project' ? 'opaque:project:mandible' : 'opaque:chats',
        kind: placementKind === 'project' ? 'project' : 'chats',
        label: placementKind === 'project' ? 'Mandible' : 'Chats',
        ...(placementKind === 'project' ? {
          project_id: 'prj-mandible', project_key: 'mandible', total: 1,
          conversations: [{ ...projectOne, canonical_project_id: 'prj-mandible', canonical_project_key: 'mandible' }],
        } : {}),
      })],
    });
    vi.spyOn(api, 'getProviderChat').mockImplementation(() => new Promise(() => undefined));
    const readyControl: ConversationControlSnapshot = {
      conversation_id: id,
      provider,
      provider_session_id: `provider-${id}`,
      provider_mode: 'app-server-managed',
      provider_capabilities: null,
      revision: 1,
      ownership: {
        kind: 'mandible', generation: 1, controller_instance_id: `controller-${id}`,
        adapter_id: provider, provider_session_id: `provider-${id}`, last_authoritative_signal: 2,
      },
      controller: { kind: 'ready', since: 2 },
      turn: { kind: 'none' },
      capability: { kind: 'live-send', revision: 1, generation: 1 },
      updated_at: 2,
    };
    vi.spyOn(api, 'getConversationControl').mockResolvedValue(readyControl);
    vi.spyOn(api, 'getConversationLiveProjection').mockRejectedValue(new Error('No projection yet'));
    const scopedConversation = {
      ...conversation(id, ''),
      source: provider,
      session_id: `provider-${id}`,
      canonical_project_id: placementKind === 'project' ? 'prj-mandible' : null,
      canonical_project_key: placementKind === 'project' ? 'mandible' : null,
    };
    const emptySource = emptyReadingSource(scopedConversation);
    readingSources.set(id, emptySource);
    vi.spyOn(api, 'getConversationWindow').mockResolvedValue(emptySource);
    const submit = vi.spyOn(api, 'submitConversationControl').mockResolvedValue({
      kind: 'accepted', delivery_id: `delivery-${id}`, turn_id: `turn-${id}`, snapshot: readyControl,
    });
    const onNewConversation = vi.fn().mockResolvedValue({ conversation_id: id, spawn: spawnReceipt(id, provider, placement) });
    if (placementKind === 'project') window.localStorage.setItem('mandible.sidebar.fold:v1:console', JSON.stringify({ 'project:prj-mandible': true }));
    renderView([], onNewConversation, 5);

    const newChat = placementKind === 'project'
      ? await screen.findByRole('button', { name: 'New chat in Mandible' })
      : screen.getByRole('button', { name: 'New chat' });
    fireEvent.click(newChat);
    fireEvent.click(await screen.findByRole('button', { name: provider === 'codex' ? 'Start with Codex (OpenAI)' : 'Start with Claude' }));
    const row = await screen.findByRole('button', { name: provider === 'codex' ? 'Open conversation New Codex chat' : 'Open conversation New Claude chat' });
    expect(row.getAttribute('aria-current')).toBe('true');
    const composer = await screen.findByPlaceholderText('Message...') as HTMLTextAreaElement;
    expect(document.querySelectorAll('[data-chat-event]').length).toBe(0);
    fireEvent.input(composer, { target: { value: 'First message' } });
    if (submitKind === 'return') fireEvent.keyDown(composer, { key: 'Enter' });
    else fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('First message')).toBeTruthy();
    expect(submit).not.toHaveBeenCalled();

    await waitFor(() => expect(streamController).not.toBeNull());
    streamController?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
      type: 'conversation-spawn:updated', data: { spawn: spawnReceipt(id, provider, placement, 'ready') },
    })}\n\n`));
    expect(await screen.findByPlaceholderText('Message...')).toBe(composer);
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ conversation_id: id }),
      'First message',
      undefined,
      expect.any(Object),
      expect.any(String),
      [],
    );
    expect(composer.value).toBe('');

  });

  it('cannot manufacture a project group from a legacy directory label or path', async () => {
    vi.mocked(api.listCanonicalProjects).mockResolvedValue(canonicalProjects);
    const unresolved = {
      ...projectOne,
      title: '-Users-mll-Main-10-Projects-05-Utils-mandible',
      cwd: '/repos/mandible/packages/ui',
      project_path: '/repos/mandible',
      source_path: '/provider/-Users-mll-Main-10-Projects-05-Utils-mandible/project-1.jsonl',
    };
    vi.spyOn(api, 'getConversationSidebar').mockResolvedValue({
      limit: 1,
      groups: [group({ key: 'opaque:chats', kind: 'chats', label: 'Chats', total: 1, conversations: [unresolved] })],
    });
    renderView();
    const conversationRow = await screen.findByRole('button', {
      name: 'Open conversation Users-mll-Main-10-Projects-05-Utils-mandible',
    });
    expect(sectionOf(conversationRow)).toBeNull();
    expect(screen.queryByRole('button', { name: /^Mandible/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New chat in Mandible' })).toBeNull();
  });

  it('lists every chat under one Chats heading when grouped by none, and pages it', async () => {
    window.localStorage.setItem('mandible.sidebar.group-by:v1:chat', 'none');
    vi.mocked(api.getSidebarOrderPreference).mockResolvedValue({
      version: 1, key: 'sidebar_order', value: { pins: { chat: ['pin-1'] }, briefingTopLevelIds: null, projectOrder: [], categories: {}, sorts: {} }, revision: 1,
    });
    const aborted: string[] = [];
    vi.spyOn(api, 'getConversationSidebar').mockImplementation(async (params) => {
      params.signal?.addEventListener('abort', () => aborted.push(params.cursor ?? 'initial'));
      if (params.cursor === 'more') {
        return { limit: 1, groups: [group({ key: 'opaque:chats', kind: 'chats', label: 'Chats', total: 2, conversations: [projectOne], next_cursor: null })] };
      }
      const pinned = params.pinned_ids?.includes('pin-1')
        ? [group({ key: 'opaque:pinned', kind: 'pinned', label: 'Pinned', total: 1, conversations: [pinnedOne] })] : [];
      return { limit: 1, groups: [
        ...pinned,
        group({ key: 'opaque:chats', kind: 'chats', label: 'Chats', total: 2, conversations: [pinnedTwo], next_cursor: 'more' }),
      ] };
    });
    renderView();
    const row = await screen.findByRole('button', { name: 'Open conversation Pinned two' });
    expect(sectionOf(row)).toBe('Chats');
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(sectionOf(await screen.findByRole('button', { name: 'Open conversation Project one' }))).toBe('Chats');
    expect(aborted).toEqual([]);
  });

  it('shows a chat with several tags once in each tag group, and groups live chats by their owner', async () => {
    window.localStorage.setItem('mandible.sidebar.group-by:v1:chat', 'field:tag');
    const both = { ...conversation('both', 'Both tags'), tags: ['timeline', 'ui'] };
    const live = conversation('live', 'Live chat');
    vi.spyOn(api, 'getConversationSidebar').mockImplementation(async (params) => ({ limit: 5, groups: params.group_by === 'tag'
      ? [
        group({ key: 'field:tag:timeline', kind: 'field', label: 'timeline', total: 1, conversations: [both] }),
        group({ key: 'field:tag:ui', kind: 'field', label: 'ui', total: 1, conversations: [both] }),
        group({ key: 'rest', kind: 'chats', label: 'Chats', total: 1, conversations: [live] }),
      ]
      : [group({ key: 'rest', kind: 'chats', label: 'Chats', total: 2, conversations: [both, live] })] }));
    const session: ConsoleSession = {
      id: 'live-session', label: 'Live chat', agent_type: 'codex', interaction_mode: 'direct',
      pinned: false, status: 'running', is_operator: false, provider_session_id: 'session-live',
      owner: { id: 'user-1', display_name: 'Ada', kind: 'human' },
      unread_count: 0, created_at: 10, started_at: 10, stopped_at: null, backend_type: 'acp', transport_lane: 'acp',
    };
    renderView([session], vi.fn(), 5);

    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Open conversation Both tags' }).map(sectionOf)).toEqual(['timeline', 'ui']));
    expect(sectionOf(screen.getByRole('button', { name: 'Open conversation Live chat' }))).toBe('Ungrouped');

    cleanup();
    window.localStorage.setItem('mandible.sidebar.group-by:v1:chat', 'field:owner');
    renderView([session], vi.fn(), 5);
    expect(sectionOf(await screen.findByRole('button', { name: 'Open conversation Live chat' }))).toBe('Ada');
    expect(sectionOf(screen.getByRole('button', { name: 'Open conversation Both tags' }))).toBe('Ungrouped');
  });

  it('keeps Show more mounted and in place through a background refetch and a pending search, and still pages once', async () => {
    let hold: Promise<void> | null = null;
    vi.spyOn(api, 'getConversationSidebar').mockImplementation(async (params) => {
      if (params.cursor === 'more') {
        return { limit: 1, groups: [group({ key: 'opaque:chats', kind: 'chats', label: 'Chats', total: 2, conversations: [projectOne], next_cursor: null })] };
      }
      if (hold) await hold;
      return { limit: 1, groups: [group({ key: 'opaque:chats', kind: 'chats', label: 'Chats', total: 2, conversations: [pinnedTwo], next_cursor: 'more' })] };
    });
    renderView();
    await screen.findByRole('button', { name: 'Open conversation Pinned two' });
    const showMore = await screen.findByRole('button', { name: 'Show more' }) as HTMLButtonElement;
    await waitFor(() => expect(showMore.disabled).toBe(false));

    const lapses: string[] = [];
    let requireEnabled = true;
    const observe = () => {
      const current = screen.queryByRole('button', { name: 'Show more' }) as HTMLButtonElement | null;
      if (current !== showMore) lapses.push('replaced');
      else if (requireEnabled && current.disabled) lapses.push('disabled');
      if (screen.queryByText('No chats in this view')) lapses.push('empty');
    };
    const observer = new MutationObserver(observe);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });

    let release!: () => void;
    hold = new Promise<void>((resolve) => { release = resolve; });
    const calls = vi.mocked(api.getConversationSidebar).mock.calls.length;
    act(() => { void queryClient.invalidateQueries({ queryKey: ['chat', 'sidebar', 'initial'] }); });
    await waitFor(() => expect(vi.mocked(api.getConversationSidebar).mock.calls.length).toBeGreaterThan(calls));
    observe();
    await act(async () => { release(); await hold; });
    await waitFor(() => expect(queryClient.isFetching({ queryKey: ['chat', 'sidebar'] })).toBe(0));
    observe();

    requireEnabled = false;
    hold = new Promise<void>((resolve) => { release = resolve; });
    fireEvent.input(screen.getByRole('combobox', { name: 'Search chats' }), { target: { value: 'Pinned' } });
    await waitFor(() => expect(vi.mocked(api.getConversationSidebar)).toHaveBeenCalledWith(expect.objectContaining({ search: 'Pinned' })));
    observe();
    await act(async () => { release(); await hold; });
    hold = null;
    requireEnabled = true;
    await waitFor(() => expect(showMore.disabled).toBe(false));
    observer.disconnect();
    expect(lapses).toEqual([]);

    fireEvent.input(screen.getByRole('combobox', { name: 'Search chats' }), { target: { value: '' } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Show more' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await screen.findByRole('button', { name: 'Open conversation Project one' });
    expect(screen.getAllByRole('button', { name: /^Open conversation / }).map((row) => row.getAttribute('aria-label'))).toEqual([
      'Open conversation Pinned two', 'Open conversation Project one',
    ]);
  });

  it('pages a project in its own sort, starting over from its own first page, without touching the other groups', async () => {
    vi.mocked(api.listCanonicalProjects).mockResolvedValue(canonicalProjects);
    vi.mocked(api.getSidebarOrderPreference).mockResolvedValue({
      version: 1, key: 'sidebar_order', revision: 1,
      value: { pins: {}, briefingTopLevelIds: null, projectOrder: [], categories: {}, sorts: { chat: { 'project:prj-mandible': 'blocks:desc' } } },
    });
    window.localStorage.setItem('mandible.sidebar.fold:v1:console', JSON.stringify({ 'project:prj-mandible': true }));
    const inProject = (id: string, title: string, blocks: number) => ({
      ...conversation(id, title), block_count: blocks, canonical_project_id: 'prj-mandible', canonical_project_key: 'mandible',
    });
    const project = (sort: 'started_at:desc' | 'block_count:desc', rows: ConversationSidebarConversation[], next_cursor: string | null) => group({
      key: 'project:prj-mandible', kind: 'project', label: 'Mandible', project_id: 'prj-mandible', project_key: 'mandible',
      total: 2, sort, conversations: rows, next_cursor,
    });
    const requests: Array<Parameters<typeof api.getConversationSidebar>[0]> = [];
    vi.spyOn(api, 'getConversationSidebar').mockImplementation(async (params) => {
      requests.push(params);
      if (params.cursor === 'blocks-more') return { limit: 1, groups: [project('block_count:desc', [inProject('low', 'Fewest blocks', 1)], null)] };
      if (params.group_key) return { limit: 1, groups: [project('block_count:desc', [inProject('high', 'Most blocks', 9)], 'blocks-more')] };
      return { limit: 1, groups: [
        project('started_at:desc', [inProject('low', 'Fewest blocks', 1)], 'started-more'),
        group({ key: 'rest', kind: 'chats', label: 'Chats', total: 1, conversations: [pinnedOne] }),
      ] };
    });
    renderView();
    await screen.findByRole('button', { name: 'Open conversation Most blocks' });
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await screen.findByRole('button', { name: 'Open conversation Fewest blocks' });
    expect(requests.filter((request) => !request.group_key)).toHaveLength(1);
    expect(requests.filter((request) => request.group_key).map((request) => [request.group_key, request.cursor, request.group_sorts])).toEqual([
      ['project:prj-mandible', undefined, { 'project:prj-mandible': 'block_count:desc' }],
      ['project:prj-mandible', 'blocks-more', { 'project:prj-mandible': 'block_count:desc' }],
    ]);
  });

  it('keeps the focus on the Pin button as its row moves into and out of Pinned', async () => {
    vi.spyOn(api, 'getConversationSidebar').mockImplementation(async (params) => {
      const pinned = params.pinned_ids?.includes(projectOne.id);
      return { limit: 5, groups: [pinned
        ? group({ key: 'pinned', kind: 'pinned', label: 'Pinned', total: 1, conversations: [projectOne] })
        : group({ key: 'rest', kind: 'chats', label: 'Chats', total: 1, conversations: [projectOne] })] };
    });
    renderView([], vi.fn(), 5);
    const pin = await screen.findByRole('button', { name: 'Pin Project one' });
    await waitFor(() => expect((pin as HTMLButtonElement).disabled).toBe(false));
    pin.focus();
    fireEvent.click(pin);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Unpin Project one' })));
    fireEvent.click(document.activeElement!);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Pin Project one' })));
  });

  it('refetches membership-changing SSE updates', async () => {
    FakeEventSource.instances = [];
    __resetSharedSseForTests(FakeEventSource as unknown as typeof EventSource);
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.mocked(api.listCanonicalProjects).mockResolvedValue(canonicalProjects);
    const canonicalRow = {
      ...projectOne,
      canonical_project_id: 'prj-mandible',
      canonical_project_key: 'mandible',
    };
    const requests: Array<Parameters<typeof api.getConversationSidebar>[0]> = [];
    vi.spyOn(api, 'getConversationSidebar').mockImplementation(async (params) => {
      requests.push(params);
      return {
        limit: 1,
        groups: [group({
          key: 'opaque:project:mandible', kind: 'project', label: 'Mandible',
          project_id: 'prj-mandible', project_key: 'mandible', total: 1,
          conversations: [canonicalRow],
        })],
      };
    });
    window.localStorage.setItem('mandible.sidebar.fold:v1:console', JSON.stringify({ 'project:prj-mandible': true }));
    renderView();
    await screen.findByRole('button', { name: 'Open conversation Project one' });
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    const priorRequestCount = requests.length;

    deliverSse('conversation:updated', {
      id: canonicalRow.id,
      block_count: canonicalRow.block_count,
      canonical_project_id: null,
    });
    await waitFor(() => expect(requests.length).toBeGreaterThan(priorRequestCount));
  });

  it('replays each current per-key target during filter reconciliation without losing selection', async () => {
    vi.mocked(api.listCanonicalProjects).mockResolvedValue(canonicalProjects);
    const request = vi.spyOn(api, 'getConversationSidebar').mockImplementation(async (params) => {
      if (params.group_key === 'opaque:chats') {
        return { limit: 1, groups: [group({ key: 'opaque:chats', kind: 'chats', label: 'Chats', total: 2, conversations: [pinnedTwo], next_cursor: null })] };
      }
      return { limit: 1, groups: [group({ key: 'opaque:chats', kind: 'chats', label: 'Chats', total: 2, conversations: [pinnedOne], next_cursor: 'pin-cursor' })] };
    });
    renderView();
    const first = await screen.findByRole('button', { name: 'Open conversation Pinned one' });
    await waitFor(() => expect(first.getAttribute('aria-current')).toBe('true'));
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open conversation Pinned two' })).toBeTruthy());
    fireEvent.input(screen.getByRole('combobox', { name: 'Search chats' }), { target: { value: 'Pinned' } });
    await waitFor(() => expect(request).toHaveBeenCalledWith(expect.objectContaining({
      group_key: 'opaque:chats', cursor: 'pin-cursor', search: 'Pinned', limit: 1,
    })));
    expect(screen.getByRole('button', { name: 'Open conversation Pinned one' }).getAttribute('aria-current')).toBe('true');
    expect(screen.getByRole('button', { name: 'Open conversation Pinned two' })).toBeTruthy();
  });

  it('patches a known visible row from SSE without resetting its expanded quota', async () => {
    FakeEventSource.instances = [];
    __resetSharedSseForTests(FakeEventSource as unknown as typeof EventSource);
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.spyOn(api, 'getConversationSidebar').mockImplementation(async (params) => {
      if (params.group_key) {
        return { limit: 1, groups: [group({ key: 'opaque:chats', kind: 'chats', label: 'Chats', total: 2, conversations: [pinnedTwo], next_cursor: null })] };
      }
      return { limit: 1, groups: [group({ key: 'opaque:chats', kind: 'chats', label: 'Chats', total: 2, conversations: [pinnedOne], next_cursor: 'pin-cursor' })] };
    });
    renderView();
    await screen.findByRole('button', { name: 'Open conversation Pinned one' });
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await screen.findByRole('button', { name: 'Open conversation Pinned two' });

    deliverSse('conversation:updated', {
      id: pinnedOne.id,
      title: 'Pinned renamed',
      block_count: 3,
    });
    await screen.findByRole('button', { name: 'Open conversation Pinned renamed' });
    expect(screen.getByRole('button', { name: 'Open conversation Pinned two' })).toBeTruthy();
  });

  it('keeps reservation-backed provisional rows in their canonical group through indexed reconciliation', async () => {
    FakeEventSource.instances = [];
    __resetSharedSseForTests(FakeEventSource as unknown as typeof EventSource);
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.mocked(api.listCanonicalProjects).mockResolvedValue(canonicalProjects);
    let indexed = false;
    const indexedConversation = {
      ...conversation('indexed-reserved', 'Reserved chat'),
      session_id: 'provider-reserved',
      canonical_project_id: 'prj-mandible',
      canonical_project_key: 'mandible',
    };
    vi.spyOn(api, 'getConversationSidebar').mockImplementation(async () => ({
      limit: 5,
      groups: [
        group({
          key: 'opaque:project:mandible', kind: 'project', label: 'Mandible',
          project_id: 'prj-mandible', project_key: 'mandible',
          total: indexed ? 1 : 0,
          conversations: indexed ? [indexedConversation] : [],
        }),
        group({ key: 'opaque:chats', kind: 'chats', label: 'Chats' }),
      ],
    }));
    const sessions: ConsoleSession[] = [
      {
        id: 'reservation-scoped', label: 'Reserved chat', agent_type: 'codex', interaction_mode: 'direct',
        pinned: false, status: 'running', is_operator: false, provider_session_id: 'provider-reserved',
        canonical_project_id: 'prj-mandible', canonical_checkout_id: 'checkout-mandible',
        unread_count: 0, created_at: 10, started_at: 10, stopped_at: null,
        backend_type: 'acp', transport_lane: 'acp',
      },
      {
        id: 'reservation-unscoped', label: 'Unscoped chat', agent_type: 'codex', interaction_mode: 'direct',
        pinned: false, status: 'running', is_operator: false, provider_session_id: null,
        canonical_project_id: null, canonical_checkout_id: null,
        unread_count: 0, created_at: 9, started_at: 9, stopped_at: null,
        backend_type: 'acp', transport_lane: 'acp',
      },
    ];
    window.localStorage.setItem('mandible.sidebar.fold:v1:console', JSON.stringify({ 'project:prj-mandible': true }));
    renderView(sessions, vi.fn(), 5);

    const provisionalRow = await screen.findByRole('button', { name: 'Open session Reserved chat' });
    expect(sectionOf(provisionalRow)).toBe('Mandible');
    expect(sectionOf(screen.getByRole('button', { name: 'Open session Unscoped chat' }))).toBe('Ungrouped');
    expect(screen.getAllByRole('button', { name: /^Open (session|conversation) Reserved chat$/ })).toHaveLength(1);
    await waitFor(() => expect(provisionalRow.getAttribute('aria-current')).toBe('true'));

    indexed = true;
    deliverSse('conversation:new', { id: indexedConversation.id });

    const indexedRow = await screen.findByRole('button', { name: 'Open conversation Reserved chat' });
    expect(sectionOf(indexedRow)).toBe('Mandible');
    expect(indexedRow.getAttribute('aria-current')).toBe('true');
    expect(screen.getAllByRole('button', { name: 'Open conversation Reserved chat' })).toHaveLength(1);
    await waitFor(() => expect(window.location.search).toContain('conversation=indexed-reserved'));
    expect(sectionOf(screen.getByRole('button', { name: 'Open session Unscoped chat' }))).toBe('Ungrouped');
  });
});

describe('Chat sidebar liveness follows the active view', () => {
  function Shell({ active, children }: { active: boolean; children: ReactNode }): JSX.Element {
    const parent = useAppShell();
    return <AppShellProvider value={{ ...parent, active }}>{children}</AppShellProvider>;
  }

  function renderShell(active: boolean): (active: boolean) => void {
    const view = (shown: boolean) => (
      <QueryClientProvider client={queryClient}>
        <Shell active={shown}>
          <SidebarGroupLimitContext.Provider value={5}>
          <ConversationsView
            consoleSessions={[]}
            initialConversationId={null}
            initialSessionId={null}
            onSelectSession={() => undefined}
            onNewConversation={vi.fn()}
          />
          </SidebarGroupLimitContext.Provider>
        </Shell>
      </QueryClientProvider>
    );
    const rendered = render(view(active));
    return (shown) => rendered.rerender(view(shown));
  }

  function mockSidebar(): { calls: () => number } {
    const request = vi.spyOn(api, 'getConversationSidebar').mockImplementation(async () => ({
      limit: 5,
      groups: [
        group({ key: 'pinned', kind: 'pinned', label: 'Pinned', total: 2, conversations: [pinnedTwo, pinnedOne] }),
        group({ key: 'opaque:chats', kind: 'chats', label: 'Chats', total: 1, conversations: [projectOne] }),
      ],
    }));
    return { calls: () => request.mock.calls.length };
  }

  const unlisted = (index: number) => ({ id: `unlisted-${index}`, block_count: index + 1 });

  it('makes no sidebar requests while hidden and refreshes exactly once on activation, keeping order and selection', async () => {
    vi.useFakeTimers();
    const sidebar = mockSidebar();
    const setActive = renderShell(true);
    await advanceTimers(350);
    const pinnedRows = () => screen.getAllByRole('button', { name: /^Open conversation Pinned/ });
    const order = pinnedRows().map((row) => row.getAttribute('aria-label'));
    const selected = screen.getByRole('button', { name: 'Open conversation Project one' });
    fireEvent.click(selected);
    await advanceTimers(350);
    expect(selected.getAttribute('aria-current')).toBe('true');
    const before = sidebar.calls();

    setActive(false);
    for (let index = 0; index < 600; index += 1) {
      deliverSse(index % 100 === 0 ? 'conversation:new' : 'conversation:updated', unlisted(index));
      await advanceTimers(1_000);
    }
    expect(sidebar.calls()).toBe(before);

    setActive(true);
    await advanceTimers(5_000);
    expect(sidebar.calls()).toBe(before + 1);
    expect(pinnedRows().map((row) => row.getAttribute('aria-label'))).toEqual(order);
    expect(screen.getByRole('button', { name: 'Open conversation Project one' })).toBe(selected);
    expect(selected.getAttribute('aria-current')).toBe('true');
  });

  it('patches appends first and coalesces the remaining refetches to one per second while visible', async () => {
    vi.useFakeTimers();
    const sidebar = mockSidebar();
    renderShell(true);
    await advanceTimers(350);
    const before = sidebar.calls();

    for (let index = 0; index < 100; index += 1) {
      deliverSse('conversation:updated', {
        id: `old-${index}`, block_count: 40, append: { from_position: 39, blocks: [] },
      });
      deliverSse('conversation:updated', { id: pinnedOne.id, block_count: 3 + index });
      await advanceTimers(50);
    }
    expect(sidebar.calls()).toBe(before);

    for (let index = 0; index < 100; index += 1) {
      deliverSse('conversation:updated', unlisted(index));
      await advanceTimers(50);
    }
    await advanceTimers(1_000);
    const refetches = sidebar.calls() - before;
    expect(refetches).toBeGreaterThan(0);
    expect(refetches).toBeLessThanOrEqual(6);
  });

  it('refetches again when a change lands while its list is already fetching', async () => {
    vi.useFakeTimers();
    let release: (() => void) | null = null;
    const sidebar = mockSidebar();
    const respond = vi.mocked(api.getConversationSidebar).getMockImplementation()!;
    renderShell(true);
    await advanceTimers(350);
    const before = sidebar.calls();
    vi.mocked(api.getConversationSidebar).mockImplementationOnce(async (params) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return respond(params);
    });

    deliverSse('conversation:updated', unlisted(0));
    await advanceTimers(1_000);
    expect(sidebar.calls()).toBe(before + 1);
    deliverSse('conversation:updated', unlisted(1));
    release!();
    await advanceTimers(2_000);
    expect(sidebar.calls()).toBe(before + 2);
  });
});
