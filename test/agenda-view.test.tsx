// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from './helpers/dom.js';
import { render } from './helpers/notice-test-render';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  annotateAgendaItem, answerAgendaItem, editAgendaRule, getAgendaItem, getAgendaItems, resolveEntityRoute, submitAgendaReview,
  type SessionOverview,
} from '../ui/src/api';
import { AgendaView } from '../ui/src/views/agenda';
import { SessionAgentList } from '../ui/src/session/SessionAgentList';
import { AgendaSequence, useAgendaReview, useAgendaSequenceFold } from '../ui/src/agenda/AgendaSequence';
import { agendaItems } from '../ui/src/agenda/agenda-items';
import { isOwnOverviewLink } from '../ui/src/session/session-overview-tabs';
import type { AgendaItemsListing, AgendaListedItem } from '../src/contracts';
import { agendaItemDirectives } from '../src/agenda/review';
import { stubBriefingEditorBounds } from './helpers/briefing-editor';
import { listedAgendaItem } from './helpers/agenda-items';

vi.mock('../ui/src/api', async (importOriginal) => ({
  ...await importOriginal<typeof import('../ui/src/api')>(),
  getAgendaItems: vi.fn(),
  getAgendaItem: vi.fn(),
  resolveEntityRoute: vi.fn(),
  getSessions: vi.fn(async () => []),
  getSessionOverview: vi.fn(() => new Promise(() => undefined)),
  listAgentDispatchProviders: vi.fn(async () => []),
  answerAgendaItem: vi.fn(async () => undefined),
  annotateAgendaItem: vi.fn(async () => 'comment-2'),
  editAgendaRule: vi.fn(async () => undefined),
  submitAgendaReview: vi.fn(async () => undefined),
}));

function overview(id: string): SessionOverview {
  return {
    status: 'resolved', as_of: 1,
    session: {
      id, title: `Session ${id}`, provider: 'codex', provider_session_id: id,
      conversation_id: null, liveness: 'stopped', task: null, agent: null, cwd: null, branch: null,
      started_at: null, ended_at: null, last_activity: null, process: null,
    },
    url: `http://localhost/agenda?session=${id.slice(0, 8)}`,
    agenda: null, items: [], approvals: [], reminders: [],
    children: { items: [], truncated: false, depth_limit: 4, count_limit: 100 },
    issues: { items: [] },
    forks: { items: [] },
  };
}

function item(ordinal: number, kind: AgendaListedItem['kind'], body = '', closed = false): AgendaListedItem {
  return listedAgendaItem({
    id: `item-${ordinal}`, short_id: `item-${ordinal}`, ordinal, kind, title: `Item ${ordinal}`, body, created_at: ordinal,
    position: closed ? 'closed' : kind === 'ask' ? 'your_move' : kind === 'wait' ? 'waiting' : kind === 'rule' ? 'rules' : 'notes',
    state: closed ? { status: 'closed', outcome: 'Settled', closed_at: 1, closed_by: { kind: 'user' } } : { status: 'open' },
  });
}

const listing = (items: AgendaListedItem[], closed_count = 0): AgendaItemsListing => ({ as_of: 1, items, closed_count });

/** An item sequence over `items`, as the Chat tab shows it. */
function Sequence({ items, closed = { count: null, loaded: true } }: { items: AgendaListedItem[]; closed?: { count: number | null; loaded: boolean } }): JSX.Element {
  const review = useAgendaReview('test', items);
  const fold = useAgendaSequenceFold();
  return <AgendaSequence items={agendaItems(listing(items), null)} review={review} fold={fold} closed={closed} actions={{ kind: 'heading', ruleTarget: { session: 'root' } }} session="root" />;
}

/** Serves `open` items, and `closed` ones to a read that asks for them, with their count. */
function serve(open: AgendaListedItem[], closed: AgendaListedItem[] = []): void {
  vi.mocked(getAgendaItems).mockImplementation(async (query) => (query.closed
    ? { as_of: 1, items: closed, closed_count: closed.length } : listing(open, closed.length)));
}

const sidebar = () => document.querySelector('.agenda-sidebar') as HTMLElement;
const closedReads = () => vi.mocked(getAgendaItems).mock.calls.filter(([query]) => query.closed).length;

/** The view's main area, apart from its sidebar. */
const main = () => document.querySelector('.agenda-main') as HTMLElement;
const group = (title: string) => within(main()).getByRole('region', { name: title });

beforeEach(() => {
  vi.mocked(resolveEntityRoute).mockImplementation(async (kind, ref) => ({ ref, kind, status: 'not_found' }) as never);
  vi.mocked(getAgendaItem).mockImplementation(async (id) => ({ item: item(1, 'note'), submissions: [], moves: [], versions: [] }) as never);
});

afterEach(() => { cleanup(); vi.resetAllMocks(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); window.localStorage.clear(); });

it('draws each row in the group of its position, the same in the sidebar and the main area', async () => {
  const orphaned = { ...item(4, 'ask'), position: 'orphaned' as const, holder: null };
  const unreceived = { ...item(5, 'wait'), position: 'not_received' as const };
  vi.mocked(getAgendaItems).mockResolvedValue(listing([item(1, 'ask'), item(2, 'wait'), item(3, 'rule'), orphaned, unreceived]));
  render(<AgendaView session={null} version={null} />);
  await waitFor(() => expect(main().querySelector('[data-agenda-item="item-1"]')).toBeTruthy());
  const placed = (title: string) => [...group(title).querySelectorAll<HTMLElement>('[data-agenda-item]')].map(row => row.dataset.agendaItem);
  expect(placed('Your move')).toEqual(['item-1']);
  expect(placed('Waiting')).toEqual(['item-2']);
  expect(placed('Rules')).toEqual(['item-3']);
  expect(placed('Orphaned')).toEqual(['item-4']);
  expect(placed('Not received')).toEqual(['item-5']);
  expect(within(sidebar()).getByText('Not received')).toBeTruthy();
});

it('shows no group without items, in either pane', async () => {
  serve([item(1, 'ask')]);
  render(<AgendaView session={null} version={null} />);
  await waitFor(() => expect(main().querySelector('[data-agenda-item="item-1"]')).toBeTruthy());
  for (const title of ['Rules', 'Notes', 'Closed']) {
    expect(within(main()).queryByRole('region', { name: title })).toBeNull();
    expect(within(sidebar()).queryByText(title)).toBeNull();
  }
});

it('shows a session\'s closed count on both folded Closed headings, and its closed items under the sidebar\'s once unfolded', async () => {
  serve([item(1, 'note')], [item(2, 'note', '', true), item(3, 'note', '', true), item(4, 'ask', '', true)]);
  render(<AgendaView session="2e0013db" version={null} />);
  await waitFor(() => expect(within(sidebar()).getByText('Item 1')).toBeTruthy());
  const sidebarClosed = within(sidebar()).getByRole('button', { name: /^Closed/ });
  expect(sidebarClosed.getAttribute('aria-expanded')).toBe('false');
  expect(sidebarClosed.textContent).toContain('3');
  expect(within(group('Closed')).getByRole('button', { name: /Closed/ }).textContent).toContain('3');
  expect(closedReads()).toBe(0);
  fireEvent.click(sidebarClosed);
  await waitFor(() => expect(within(sidebar()).getByText('Item 2')).toBeTruthy());
  expect(within(sidebar()).getByText('Item 4')).toBeTruthy();
});

it('loads closed items for a query that narrows beyond the session, so its counts cover them exactly', async () => {
  serve([item(1, 'note')], [{ ...item(2, 'note', '', true), title: 'Settled matter' }, item(3, 'note', '', true)]);
  render(<AgendaView session={null} version={null} />);
  await waitFor(() => expect(within(sidebar()).getByText('Item 1')).toBeTruthy());
  expect(within(group('Closed')).getByRole('button', { name: /Closed/ }).textContent).toContain('2');
  fireEvent.change(screen.getByLabelText('Search the agenda'), { target: { value: 'Settled' } });
  await waitFor(() => expect(closedReads()).toBeGreaterThan(0));
  await waitFor(() => expect(within(group('Closed')).getByRole('button', { name: /Closed/ }).textContent).toContain('1'));
  fireEvent.click(within(group('Closed')).getByRole('button', { name: /Closed/ }));
  expect(within(main()).getByText('Settled matter')).toBeTruthy();
  expect(within(main()).queryByText('Item 1')).toBeNull();
});

it('shows Send in the header row, disabled while nothing is unsent', async () => {
  serve([item(1, 'note')]);
  render(<AgendaView session={null} version={null} />);
  const send = await within(main()).findByRole('button', { name: 'Send' });
  expect(send.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(send);
  expect(submitAgendaReview).not.toHaveBeenCalled();
});

it('keeps the search and the selected item across a refetch', async () => {
  const first = item(1, 'ask');
  vi.mocked(getAgendaItems).mockResolvedValue(listing([first, item(2, 'note')]));
  vi.mocked(resolveEntityRoute).mockImplementation(async (kind, ref) => ({ ref, kind, status: 'resolved', entity: first }) as never);
  render(<AgendaView itemRef="item-1" session={null} version={null} />);
  await waitFor(() => expect(within(main()).getAllByText('Item 1').length).toBeGreaterThan(0));
  const search = screen.getByLabelText('Search the agenda') as HTMLInputElement;
  fireEvent.change(search, { target: { value: 'Item' } });
  const reads = vi.mocked(getAgendaItems).mock.calls.length;
  vi.mocked(getAgendaItems).mockResolvedValue(listing([first, item(2, 'note'), item(3, 'note')]));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await waitFor(() => expect(vi.mocked(getAgendaItems).mock.calls.length).toBeGreaterThan(reads));
  await waitFor(() => expect(screen.getAllByText('Item 3').length).toBeGreaterThan(0));
  expect(search.value).toBe('Item');
  expect(within(main()).getAllByText('Item 1').length).toBeGreaterThan(0);
  expect(within(main()).queryByText('Item 3')).toBeNull();
});

it('sends what is pending on every item shown, across sessions, in one submit', async () => {
  const a = { ...item(1, 'note'), review: { ...item(1, 'note').review, pending: [{ round_id: 'round-1', members: ['comment-1'] }] } };
  const b = {
    ...item(2, 'ask'), holder: { ...item(2, 'ask').holder!, session: { provider: 'codex' as const, provider_session_id: 'other-session' } },
    review: { ...item(2, 'ask').review, pending: [{ round_id: 'round-2', members: ['answer-2'] }] },
  };
  vi.mocked(getAgendaItems).mockResolvedValue(listing([a, b]));
  render(<AgendaView session={null} version={null} />);
  fireEvent.click(await within(main()).findByRole('button', { name: 'Send (2)' }));
  await waitFor(() => expect(submitAgendaReview).toHaveBeenCalledTimes(1));
  expect(vi.mocked(submitAgendaReview).mock.calls[0][0]).toEqual(expect.arrayContaining([
    { round_id: 'round-1', members: ['comment-1'] }, { round_id: 'round-2', members: ['answer-2'] },
  ]));
  expect(vi.mocked(submitAgendaReview).mock.calls[0][0]).toHaveLength(2);
});

it('offers a rule\'s edit to the user, and its confirmation only for a rule an agent quoted', async () => {
  const quoted = { ...item(1, 'rule'), body: 'Quoted body' };
  const own = { ...item(2, 'rule'), author: { kind: 'user' as const } };
  render(<Sequence items={[quoted, own, item(3, 'note')]} />);
  const row = (id: string) => document.querySelector(`[data-agenda-item="${id}"]`) as HTMLElement;
  expect(within(row('item-1')).getByRole('button', { name: 'Edit rule' })).toBeTruthy();
  expect(within(row('item-2')).getByRole('button', { name: 'Edit rule' })).toBeTruthy();
  expect(within(row('item-2')).queryByRole('button', { name: 'Confirm rule' })).toBeNull();
  expect(within(row('item-3')).queryByRole('button', { name: /rule/ })).toBeNull();
  fireEvent.click(within(row('item-1')).getByRole('button', { name: 'Confirm rule' }));
  await waitFor(() => expect(editAgendaRule).toHaveBeenCalledWith('item-1', { title: 'Item 1', body: 'Quoted body' }));
});

it('folds closed items at first, and keeps fold state across a reload', () => {
  const items = [item(1, 'ask'), item(2, 'note', 'Keep in mind'), item(3, 'ask', '', true)];
  const view = render(<Sequence items={items} />);
  const closed = screen.getByRole('button', { name: /Closed/ });
  expect(document.querySelector('[data-agenda-item="item-3"]')).toBeNull();
  fireEvent.click(closed);
  fireEvent.click(screen.getByRole('button', { name: /Item 2/ }));
  view.unmount();
  render(<Sequence items={items} />);
  expect(document.querySelector('[data-agenda-item="item-3"]')).toBeTruthy();
  expect(screen.getByRole('button', { name: /Item 2/ }).getAttribute('aria-expanded')).toBe('true');
});

it('lists each descendant directly under its parent, indented one level per generation', () => {
  const session = overview('root').session;
  const child = (id: string, parent_id: string, depth: number) => ({ ...session, id, parent_id, depth, task: null, model: null });
  const { container } = render(<SessionAgentList
    provider="codex"
    descendants={[child('a', 'root', 1), child('b', 'root', 1), child('a1', 'a', 2), child('b1', 'b', 2), child('a1x', 'a1', 3)]}
    truncated={false}
    limits={{ depth: 5, count: 100 }}
    forks={[]}
  />);
  const rows = [...container.querySelectorAll<HTMLElement>('[data-session-id]')];
  expect(rows.map((row) => row.dataset.sessionId)).toEqual(['a', 'a1', 'a1x', 'b', 'b1']);
  expect(rows.map((row) => row.style.getPropertyValue('--session-list-depth'))).toEqual(['0', '1', '2', '0', '1']);
});

it('lists forks under their own group, opening a fork in place, and shows no group without forks', () => {
  const onOpen = vi.fn();
  const props = { provider: 'codex', descendants: [], truncated: false, limits: { depth: 5, count: 100 }, onOpenConversation: onOpen };
  const view = render(<SessionAgentList {...props}
    forks={[{ id: 'fork-row', title: 'Forked thread', started_at: '2026-10-01T10:00:00Z', provider: 'codex' }]} />);
  expect(screen.getByText('Forks')).toBeTruthy();
  fireEvent.click(screen.getByText('Forked thread'));
  expect(onOpen).toHaveBeenCalledWith('fork-row');
  view.rerender(<SessionAgentList {...props} forks={[]} />);
  expect(screen.queryByText('Forks')).toBeNull();
});

it('recognizes a link to the session\'s own agenda, in its short or full form, and no other', () => {
  const value = overview('0123456789abcdef');
  const own = (href: string) => isOwnOverviewLink(new URL(href), value, 'http://localhost');
  expect(own('http://localhost/agenda?session=01234567')).toBe(true);
  expect(own('http://localhost/agenda?session=0123456789abcdef&agent_session=x')).toBe(true);
  expect(own('http://localhost/agenda?session=fedcba98')).toBe(false);
  expect(own('http://localhost/agenda?session=0123')).toBe(false);
  expect(own('http://elsewhere/agenda?session=01234567')).toBe(false);
  expect(own('http://localhost/issue/01234567')).toBe(false);
});

it('answers an open ask item\'s field against its current round, and sends what is pending across items', async () => {
  const body = 'Which way?\n\n:::spec-item{key="way" type="single_choice" required="true"}\nPick one.\n::option[Left]{key="left"}\n::option[Right]{key="right"}\n:::\n';
  const ask = { ...item(1, 'ask', body), round_id: 'round-1', directives: [] as AgendaListedItem['directives'] };
  ask.directives = agendaItemDirectives(ask);
  const noted = { ...item(2, 'note', 'Keep in mind') };
  noted.review = { ...noted.review, pending: [{ round_id: 'round-2', members: ['comment-1'] }] };
  render(<Sequence items={[ask, noted]} />);
  fireEvent.click(screen.getByRole('button', { name: /Item 1/ }));
  const choices = await screen.findAllByRole('radio');
  expect(choices.map((choice) => (choice as HTMLInputElement).value)).toEqual(['left', 'right']);
  fireEvent.click(choices[1]);
  await waitFor(() => expect(answerAgendaItem).toHaveBeenCalledWith('item-1', { round_id: 'round-1', key: 'way',
    mutation: { operation: 'set', expected_response_event_id: null, value: { option_key: 'right' } } }));
  fireEvent.click(screen.getByRole('button', { name: 'Send (1)' }));
  await waitFor(() => expect(submitAgendaReview).toHaveBeenCalledWith([{ round_id: 'round-2', members: ['comment-1'] }]));
});

it('retracts a field\'s answer when its selected choice is clicked again', async () => {
  const body = ':::spec-item{key="way" type="single_choice" required="true"}\nPick one.\n::option[Left]{key="left"}\n::option[Right]{key="right"}\n:::\n';
  const ask = { ...item(1, 'ask', body), round_id: 'round-1', directives: [] as AgendaListedItem['directives'] };
  ask.directives = agendaItemDirectives(ask);
  ask.review = { ...ask.review, answers: [{ key: 'way', response_event_id: 'answer-1', value: { option_key: 'right' }, sent: false }] };
  render(<Sequence items={[ask]} />);
  fireEvent.click(screen.getByRole('button', { name: /Item 1/ }));
  const choices = await screen.findAllByRole('radio');
  fireEvent.click(choices[1]);
  await waitFor(() => expect(answerAgendaItem).toHaveBeenCalledWith('item-1', { round_id: 'round-1', key: 'way',
    mutation: { operation: 'retract', expected_response_event_id: 'answer-1' } }));
});

it('draws a closed item\'s answer fields read-only', async () => {
  const body = ':::spec-item{key="go" type="verdict" required="true"}\nGo?\n:::\n';
  const ask = { ...item(1, 'ask', body, true), directives: [] as AgendaListedItem['directives'] };
  ask.directives = agendaItemDirectives(ask);
  render(<Sequence items={[ask]} />);
  fireEvent.click(screen.getByRole('button', { name: /Closed/ }));
  fireEvent.click(screen.getByRole('button', { name: /Item 1/ }));
  expect((await screen.findByRole('button', { name: 'Keep' }) as HTMLButtonElement).disabled).toBe(true);
});

it('edits a draft comment and leaves a sent one uneditable', async () => {
  stubBriefingEditorBounds();
  const note = { ...item(1, 'note', 'Deploys pause Friday afternoon.'), round_id: 'round-2' };
  const comment = (id: string, sent: boolean, quote: string) => {
    const start = `# Item 1\n\n${note.body}`.indexOf(quote);
    return { annotation_event_id: id, kind: 'comment' as const, quote, body: `On ${quote}`, replacement_text: null,
      created_at: 1, sent, start_offset: start, end_offset: start + quote.length };
  };
  note.review = { ...note.review, annotations: [comment('comment-1', false, 'Friday'), comment('sent-1', true, 'afternoon')] };
  render(<Sequence items={[note]} />);
  fireEvent.click(screen.getByRole('button', { name: /Item 1/ }));
  const card = async (body: string) => (await screen.findAllByText(body))[0].closest('article') as HTMLElement;
  expect(within(await card('On afternoon')).queryByRole('button', { name: 'Edit', exact: true })).toBeNull();
  fireEvent.click(within(await card('On Friday')).getByRole('button', { name: 'Edit', exact: true }));
  const composer = await screen.findByRole('textbox', { name: 'Add a comment…' });
  fireEvent.input(composer, { target: { value: 'Thursday too?' } });
  fireEvent.keyDown(composer, { key: 'Enter' });
  await waitFor(() => expect(annotateAgendaItem).toHaveBeenCalledWith('item-1',
    { round_id: 'round-2', mutation: { operation: 'edit', annotation_event_id: 'comment-1', body: 'Thursday too?' } }));
});

it('reports the session its route filters to and its visibility to the daemon, and again when either changes', async () => {
  class Socket extends EventTarget {
    static readonly OPEN = 1;
    static opened: Socket[] = [];
    readyState = 0;
    readonly sent: unknown[] = [];
    constructor(readonly url: string) { super(); Socket.opened.push(this); }
    send(text: string) { this.sent.push(JSON.parse(text)); }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe() { this.callback([{ isIntersecting: true }]); }
    disconnect() {}
  });
  let visibility: DocumentVisibilityState = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  vi.mocked(getAgendaItems).mockResolvedValue(listing([item(1, 'ask')]));
  try {
    const view = render(<AgendaView session="abcd1234" version={null} />);
    await waitFor(() => expect(Socket.opened).toHaveLength(1));
    const socket = Socket.opened[0];
    expect(socket.url).toBe(`ws://${window.location.host}/api/agenda/presence`);
    act(() => { socket.readyState = 1; socket.dispatchEvent(new Event('open')); });
    expect(socket.sent).toEqual([{ sessions: ['abcd1234'], visible: true }]);

    view.rerender(<AgendaView session="ef567890" version={null} />);
    await waitFor(() => expect(socket.sent.at(-1)).toEqual({ sessions: ['ef567890'], visible: true }));
    act(() => { visibility = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); });
    expect(socket.sent.at(-1)).toEqual({ sessions: ['ef567890'], visible: false });

    // Without a session filter the page shows no one session's agenda, and closes its report.
    view.rerender(<AgendaView session={null} version={null} />);
    await waitFor(() => expect(socket.readyState).toBe(3));
    expect(Socket.opened).toHaveLength(1);
  } finally {
    delete (document as { visibilityState?: unknown }).visibilityState;
  }
});
