import { installReadingPresentationFixture } from './helpers/reading-presentation-fixture';
// @vitest-environment jsdom
import { mockChatViewport, mockManagedSettings, mockConversationMetadataTransport } from './helpers/conversation-ui-transport';
import { establishTestClientAccess } from './helpers/local-client-access';

import { cleanup, fireEvent, render, screen, waitFor, within } from './helpers/dom.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as api from '../ui/src/api.js';
import type {
  ConversationSidebarConversation,
  ConversationSidebarGroup,
} from '../ui/src/api.js';
import { CHAT_VIEW_STATE_KEY } from '../ui/src/views/conversation-view-state.js';
import { ConversationsView } from '../ui/src/views/conversations.js';
import { queryClient } from '../ui/src/query/client.js';

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    loadAddon(): void {}
    open(): void {}
    write(): void {}
    writeln(): void {}
    clear(): void {}
    focus(): void {}
    dispose(): void {}
  },
}));

vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit(): void {} dispose(): void {} } }));

const readingSources=new Map<string,api.ConversationPositionWindow>();
beforeEach(async () => {
  readingSources.clear();
  await establishTestClientAccess();
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} });
  mockChatViewport();
  vi.spyOn(api, 'resolveChatRouteTarget').mockImplementation(async (target) => ({ status: 'resolved', selection: target }));
  mockManagedSettings();
  mockConversationMetadataTransport();
  installReadingPresentationFixture(id=>readingSources.get(id));
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, writable: true, value: () => {} });
  vi.spyOn(HTMLElement.prototype, 'scrollTo').mockImplementation(() => {});
  queryClient.clear();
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
  vi.spyOn(api, 'getConversations').mockResolvedValue({ conversations: [], total: 0 });
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const conversation: ConversationSidebarConversation = {
  id: 'conv-row',
  source: 'codex',
  source_path: '/tmp/conversation.jsonl',
  title: 'A deliberately long conversation title for row truncation',
  summary: null,
  started_at: '2026-08-17T12:00:00.000Z',
  ended_at: null,
  block_count: 4,
  session_id: 'session-row',
  project_path: null,
  cwd: null,
  branch: null,
  model: null,
  cli_version: null,
  is_sidechain: false,
  agent_id: null,
  starred: false,
  tags: ['design', 'review'],
  notes: null,
  parent_conversation_id: null,
  children_count: 0,
  canonical_project_id: null,
  canonical_project_key: null,
};

const existingPinnedConversation: ConversationSidebarConversation = {
  ...conversation,
  id: 'conv-existing-pin',
  title: 'Existing pinned conversation',
  session_id: 'session-existing-pin',
  started_at: '2026-08-16T12:00:00.000Z',
};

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

function sidebarResponse(rows: ConversationSidebarConversation[], pinnedIds: readonly string[] = []) {
  const groups: ConversationSidebarGroup[] = [];
  const pinnedSet = new Set(pinnedIds);
  const pinned = rows.filter((row) => pinnedSet.has(row.id));
  const chats = rows.filter((row) => !pinnedSet.has(row.id));
  if (pinned.length > 0) {
    groups.push({ key: 'pinned', kind: 'pinned', label: 'Pinned', total: pinned.length, conversations: pinned, next_cursor: null });
  }
  if (chats.length > 0) {
    groups.push({ key: 'chats', kind: 'chats', label: 'Chats', total: chats.length, conversations: chats, next_cursor: null });
  }
  return { groups, limit: 5 };
}

function positionWindow(row: Conversation):api.ConversationPositionWindow {
  const payload:api.ConversationPositionWindow={conversation:{...row,block_count:0},body_source:'source',source_version_id:'empty-source',position_space_id:'empty-space',publication_revision:1,
    blocks:[],children:[],parent:null, forked_from: null,revision:0,total:0,reading_context:{positions:[],speaker_runs:[]},display_context:{version:1,fragments:[],activity_runs:[],aliases:[],owners:[]},
    target:{kind:'initial',requested_value:null,position:null,block_id:null,turn_id:null},window:{start_position:null,end_position:null,has_before:false,has_after:false,after_count:0,limit:160}};
  readingSources.set(row.id,payload);return payload;
}

describe('conversation sidebar labeled-item rows', () => {
  it('restores the last selected conversation when Chat is reopened without a deep link', async () => {
    const laterConversation = {
      ...conversation,
      id: 'conv-later-selection',
      title: 'The conversation I last viewed',
      session_id: 'session-later-selection',
    };
    const serverRows = [conversation, laterConversation];
    vi.spyOn(api, 'getConversationSidebar').mockResolvedValue(sidebarResponse(serverRows));
    vi.spyOn(api, 'getConversationWindow').mockImplementation(async (id) => (
      positionWindow(serverRows.find((row) => row.id === id) ?? conversation)
    ));
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([]);
    vi.spyOn(api, 'getSessionIssues').mockResolvedValue([]);

    const renderView = () => render(
      <ConversationsView
        consoleSessions={[]}
        initialConversationId={null}
        initialSessionId={null}
        onSelectSession={() => undefined}
        onNewConversation={() => undefined}
      />,
    );

    renderView();
    fireEvent.click(await screen.findByRole('button', { name: `Open conversation ${laterConversation.title}` }));
    await waitFor(() => expect(JSON.parse(window.localStorage.getItem(CHAT_VIEW_STATE_KEY) ?? '{}').lastSelection)
      .toEqual({ type: 'conversation', id: laterConversation.id }));

    cleanup();
    renderView();
    await waitFor(() => expect(screen.getByRole('button', { name: `Open conversation ${laterConversation.title}` })
      .getAttribute('aria-current')).toBe('true'));
  });

  it('shows Open externally only from a typed server capability and dispatches the exact conversation', async () => {
    const navigable: ConversationSidebarConversation = {
      ...conversation,
      external_navigation: {
        kind: 'codex-desktop-task',
        provider_session_id: 'existing-codex-task',
        label: 'Open in Codex',
      },
    };
    vi.spyOn(api, 'getConversationSidebar').mockResolvedValue(sidebarResponse([navigable]));
    vi.spyOn(api, 'getConversationWindow').mockResolvedValue(positionWindow(navigable));
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([]);
    vi.spyOn(api, 'getSessionIssues').mockResolvedValue([]);
    const openExternally = vi.spyOn(api, 'openConversationExternally').mockResolvedValue();

    render(
      <ConversationsView
        consoleSessions={[]}
        initialConversationId={null}
        initialSessionId={null}
        onSelectSession={() => undefined}
        onNewConversation={() => undefined}
      />,
    );

    await screen.findByRole('button', { name: `Open conversation ${navigable.title}` });
    fireEvent.click(screen.getByRole('button', { name: `Chat actions for ${navigable.title}` }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open externally' }));
    await waitFor(() => expect(openExternally).toHaveBeenCalledWith(navigable.id));

    cleanup();
    queryClient.clear();
    const unavailable = { ...conversation, id: 'without-capability', external_navigation: undefined };
    vi.mocked(api.getConversationSidebar).mockResolvedValue(sidebarResponse([unavailable]));
    render(
      <ConversationsView
        consoleSessions={[]}
        initialConversationId={null}
        initialSessionId={null}
        onSelectSession={() => undefined}
        onNewConversation={() => undefined}
      />,
    );
    await screen.findByRole('button', { name: `Open conversation ${unavailable.title}` });
    fireEvent.click(screen.getByRole('button', { name: `Chat actions for ${unavailable.title}` }));
    expect(screen.queryByRole('menuitem', { name: 'Open externally' })).toBeNull();
  });

  it('pins and unpins through the per-user pin list, keeping pin order, selection and the order after reload', async () => {
    const serverRows = [conversation, existingPinnedConversation];
    vi.spyOn(api, 'getConversationSidebar').mockImplementation(async (params) => sidebarResponse(serverRows, params.pinned_ids ?? []));
    vi.spyOn(api, 'getConversationWindow').mockImplementation(async (id) => (
      positionWindow(serverRows.find((row) => row.id === id) ?? conversation)
    ));
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([]);
    vi.spyOn(api, 'getSessionIssues').mockResolvedValue([]);
    const updateConversation = vi.spyOn(api, 'updateConversation');
    let savedSidebarOrder: api.SidebarOrderPreferenceValue = {
      pins: { chat: [existingPinnedConversation.id] }, briefingTopLevelIds: null, projectOrder: [], categories: {}, sorts: {},
    };
    let revision = 1;
    vi.mocked(api.getSidebarOrderPreference).mockImplementation(async () => ({
      version: 1, key: 'sidebar_order', value: savedSidebarOrder, revision,
    }));
    vi.mocked(api.updateSidebarOrderPreference).mockImplementation(async (value) => {
      savedSidebarOrder = value;
      revision += 1;
      return { version: 1, key: 'sidebar_order', value, revision };
    });
    const row = (title: string) => screen.getByRole('button', { name: `Open conversation ${title}` });
    const pinnedTitles = () => screen.getAllByRole('button', { name: /^Open conversation/ })
      .filter((element) => sectionOf(element) === 'Pinned')
      .map((element) => element.getAttribute('aria-label'));

    const renderView = () => render(
      <ConversationsView
        consoleSessions={[]}
        initialConversationId={conversation.id}
        initialSessionId={null}
        onSelectSession={() => undefined}
        onNewConversation={() => undefined}
      />,
    );

    renderView();
    fireEvent.click(await screen.findByRole('button', { name: `Open conversation ${conversation.title}` }));
    await waitFor(() => expect(row(conversation.title).getAttribute('aria-current')).toBe('true'));
    fireEvent.click(await screen.findByRole('button', { name: `Pin ${conversation.title}` }));

    await waitFor(() => expect(savedSidebarOrder.pins.chat).toEqual([existingPinnedConversation.id, conversation.id]));
    expect(updateConversation).not.toHaveBeenCalled();
    await waitFor(() => expect(pinnedTitles()).toEqual([
      `Open conversation ${existingPinnedConversation.title}`,
      `Open conversation ${conversation.title}`,
    ]));
    expect(row(conversation.title).getAttribute('aria-current')).toBe('true');

    cleanup();
    renderView();
    await screen.findByRole('button', { name: `Unpin ${conversation.title}` });
    expect(pinnedTitles()).toEqual([
      `Open conversation ${existingPinnedConversation.title}`,
      `Open conversation ${conversation.title}`,
    ]);

    fireEvent.click(screen.getByRole('button', { name: `Unpin ${conversation.title}` }));
    await screen.findByRole('button', { name: `Pin ${conversation.title}` });
    expect(sectionOf(row(conversation.title))).toBe('Ungrouped');
    expect(row(conversation.title).getAttribute('aria-current')).toBe('true');
    await waitFor(() => expect(savedSidebarOrder.pins.chat).toEqual([existingPinnedConversation.id]));
  });
});
