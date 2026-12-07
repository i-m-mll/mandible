import { mockConversationMetadataTransport } from './helpers/conversation-ui-transport';
// @vitest-environment jsdom
import { establishTestClientAccess } from './helpers/local-client-access';
import { act, cleanup, fireEvent, render, screen, within, advanceTimers } from "./helpers/dom.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as api from "../ui/src/api.js";
import { ConversationsView } from "../ui/src/views/conversations.js";
import { queryClient } from '../ui/src/query/client';
import { __resetSharedSseForTests } from '../ui/src/sse-shared';
import { StrictUiFixture, finishUiFixtures, jsonFixture, PENDING_RESPONSE, type FixtureHandler } from './helpers/strict-ui-fixture';
import { AppShellProvider, useAppShell } from '../ui/src/app-shell';
import { SidebarGroupLimitContext } from '../ui/src/components/shared/sidebar-group-settings.js';
import type { ReactNode } from 'react';

vi.mock("@xterm/xterm", () => ({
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

vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit(): void {} dispose(): void {} } }));

let noticeHost: HTMLDivElement;
beforeEach(async () => {
  noticeHost = document.createElement('div');
  document.body.append(noticeHost);
  queryClient.clear();
  window.localStorage.clear();
  await establishTestClientAccess();
  mockConversationMetadataTransport();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(api, 'getConversationWindow').mockImplementation(() => new Promise(() => {}));
  vi.spyOn(api, 'getConversationControl').mockImplementation(() => new Promise(() => {}));
  vi.spyOn(api, 'getConversationLiveProjection').mockImplementation(() => new Promise(() => {}));
  vi.spyOn(api, 'listWorkflows').mockResolvedValue([]);
  vi.spyOn(api, "listCanonicalProjects").mockResolvedValue([]);
  vi.spyOn(api, "getSidebarOrderPreference").mockResolvedValue({
    version: 1, key: "sidebar_order", value: { pins: {}, briefingTopLevelIds: null, projectOrder: [], categories: {}, sorts: {} }, revision: 0,
  });
  vi.spyOn(api, "updateSidebarOrderPreference").mockImplementation(async (value, revision) => ({
    version: 1, key: "sidebar_order", value, revision: revision + 1,
  }));
});

afterEach(() => {
  cleanup();
  noticeHost.remove();
  queryClient.clear();
  __resetSharedSseForTests();
  finishUiFixtures();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const events: FixtureHandler = { name: 'idle events', method: 'POST', path: '/api/events/subscribe', respond: () => PENDING_RESPONSE };
const detail: FixtureHandler = { name: 'pending detail reads', method: 'GET', path: /^\/api\/(?!conversations\/sidebar$)/, respond: () => PENDING_RESPONSE };
function row(id: string): api.ConversationSidebarConversation {
  return {
    id, source: 'codex', source_path: `/tmp/${id}.jsonl`, title: id, summary: null,
    started_at: '2026-10-29T12:00:00.000Z', ended_at: null, block_count: 2,
    session_id: `session-${id}`, project_path: null, cwd: null, branch: null,
    model: null, cli_version: null, is_sidechain: false, agent_id: null, starred: false,
    tags: [], notes: null, parent_conversation_id: null, children_count: 0,
    canonical_project_id: null, canonical_project_key: null,
  };
}
function page(ids: string[], cursor: string | null = null, total = ids.length): api.ConversationSidebarResponse {
  return { limit: 1, groups: [{ key: 'chats', kind: 'chats', label: 'Chats', sort: 'started_at:desc', total,
    conversations: ids.map(row), next_cursor: cursor }] };
}
function view(active = true) {
  return <Shell active={active}><SidebarGroupLimitContext.Provider value={1}><ConversationsView consoleSessions={[]}
    initialConversationId={null} initialSessionId={null} onSelectSession={() => {}} onNewConversation={vi.fn()} />
  </SidebarGroupLimitContext.Provider></Shell>;
}
function Shell({ active, children }: { active: boolean; children: ReactNode }) {
  const parent = useAppShell();
  return <AppShellProvider value={{ ...parent, active, noticeHost }}>{children}</AppShellProvider>;
}
function sidebar() {
  return within(screen.getByRole('complementary', { name: 'Conversations' }));
}
async function tick(ms = 25) {
  await act(async () => {});
  await advanceTimers(ms);
  await act(async () => {});
}
function search(value: string) {
  fireEvent.input(screen.getByRole('combobox', { name: 'Search chats' }), { target: { value } });
}
function fullText() {
  fireEvent.click(screen.getByRole('button', { name: 'Search and filter options' }));
  fireEvent.click(screen.getByRole('button', { name: 'Full text' }));
}

describe('indexed full-text search in Chat', () => {
  it('replaces the prior rows with the matches, says what is unindexed, and pages by cursor, keeping scroll', async () => {
    vi.useFakeTimers();
    const fixture = new StrictUiFixture('indexed search', [events, detail, { method: 'GET', path: '/api/conversations/sidebar',
      name: 'sidebar', respond: ({ url }) => {
        if (!url.searchParams.has('search')) return jsonFixture(url.searchParams.has('cursor')
          ? page(['Prior page'], null, 2) : page(['Prior chat'], 'prior-next', 2));
        expect(url.searchParams.get('full_text')).toBe('true');
        if (url.searchParams.has('cursor')) {
          expect(url.searchParams.get('cursor')).toBe('match-next');
          return jsonFixture(page(['Second match'], null, 2));
        }
        return jsonFixture({ ...page(['First match'], 'match-next', 2), coverage: { eligible: 4, indexed: 3, unindexed: 1 } });
      } }]).install();
    render(view());
    await tick();
    expect(sidebar().getByText('Prior chat')).toBeTruthy();
    const body = screen.getByRole('tree', { name: 'Chats' });
    body.scrollTop = 37;
    fullText();
    search('needle absent from titles');
    await tick(400);
    expect(body.scrollTop).toBe(37);
    expect(sidebar().queryByText('Prior chat')).toBeNull();
    expect(sidebar().getByText('First match')).toBeTruthy();
    expect(within(noticeHost).getByText('1 of 4 chats are not searched yet.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await tick();
    expect(sidebar().getByText('Second match')).toBeTruthy();
    expect(fixture.requested.some(path => path.includes('search_id') || path.includes('snapshot_id'))).toBe(false);
  });
});

describe("conversation full-text UI request path", () => {
  it("turns the visible Full text toggle into the list API full_text contract", async () => {
    vi.useFakeTimers();
    const getConversationSidebar = vi.spyOn(api, "getConversationSidebar").mockResolvedValue({ groups: [], limit: 5 });
    render(<ConversationsView
      consoleSessions={[]}
      initialConversationId={null}
      initialSessionId={null}
      onSelectSession={() => {}}
      onNewConversation={() => {}}
    />);

    fireEvent.click(screen.getByRole("button", { name: "Search and filter options" }));
    fireEvent.click(screen.getByRole("button", { name: "Full text" }));
    fireEvent.input(screen.getByRole("combobox", { name: "Search chats" }), {
      target: { value: " body needle " },
    });
    await advanceTimers(350);

    expect(getConversationSidebar).toHaveBeenLastCalledWith(expect.objectContaining({
      search: "body needle",
      full_text: true,
    }));
  });
});
