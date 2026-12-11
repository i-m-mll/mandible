// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from './helpers/dom.js';
import { render } from './helpers/notice-test-render';
import { afterEach, expect, it, vi } from 'vitest';
import { annotateAgendaItem, answerAgendaItem, ApiError, getSessionOverview, resolveEntityRoute, submitAgendaReview, type SessionOverview } from '../ui/src/api';
import { SessionOverviewView } from '../ui/src/views/session-overview';
import { SessionAgentList } from '../ui/src/session/SessionAgentList';
import { SessionOverviewList } from '../ui/src/session/SessionOverviewList';
import { isOwnOverviewLink } from '../ui/src/session/session-overview-tabs';
import type { AgendaItem } from '../src/contracts';
import { agendaItemDirectives } from '../src/agenda/review';
import { stubBriefingEditorBounds } from './helpers/briefing-editor';

vi.mock('../ui/src/api', async (importOriginal) => ({
  ...await importOriginal<typeof import('../ui/src/api')>(),
  getSessionOverview: vi.fn(),
  resolveEntityRoute: vi.fn(),
  getSessions: vi.fn(async () => []),
  answerAgendaItem: vi.fn(async () => undefined),
  annotateAgendaItem: vi.fn(async () => 'comment-2'),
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
    url: `http://localhost/overview?session=${id.slice(0, 8)}`,
    agenda: null, items: [], approvals: [], reminders: [],
    children: { items: [], truncated: false, depth_limit: 4, count_limit: 100 },
    issues: { items: [] },
    forks: { items: [] },
  };
}

function item(ordinal: number, kind: AgendaItem['kind'], body = '', closed = false): AgendaItem {
  return {
    id: `item-${ordinal}`, short_id: `item-${ordinal}`, agenda_id: 'agenda', ordinal, kind, title: `Item ${ordinal}`, body, directives: [], author: { kind: 'agent', agent_ref: 'agent:claude:s' },
    created_at: 1, updated_at: 1, pinned_at: null, round_id: 'r', latest_submission: null,
    review: { binding_id: 'r:0', annotations: [], answers: [], pending: [] },
    state: closed ? { status: 'closed', outcome: 'Settled', closed_at: 1, closed_by: { kind: 'user' } } : { status: 'open' },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => { cleanup(); vi.resetAllMocks(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); window.localStorage.clear(); });

it('keeps missing and failed replacement distinct from the previous resolved session', async () => {
  vi.mocked(getSessionOverview).mockImplementation(async (ref) => {
    if (ref === 'missing') throw new ApiError('missing', 404);
    if (ref === 'failed') throw new ApiError('lookup failed', 500);
    return overview(ref);
  });
  const view = render(<SessionOverviewView initialSessionId="A" agentBinding="bound" />);
  await screen.findByText('Session A');
  view.rerender(<SessionOverviewView initialSessionId="missing" agentBinding="bound" />);
  await screen.findByText('missing', { selector: 'code' });
  expect(screen.queryByText('Session A')).toBeNull();
  view.rerender(<SessionOverviewView initialSessionId="failed" agentBinding="bound" />);
  await screen.findByText('lookup failed');
  expect(screen.queryByText('Session A')).toBeNull();
});

it('hides prior detail during mounted replacement, ignores late results and retains same-target refresh content', async () => {
  const b = deferred<SessionOverview>();
  const cRefresh = deferred<SessionOverview>();
  let cReads = 0;
  vi.mocked(getSessionOverview).mockImplementation(async (ref) => {
    if (ref === 'B') return b.promise;
    if (ref === 'C' && cReads++ > 0) return cRefresh.promise;
    return overview(ref);
  });
  const view = render(<SessionOverviewView initialSessionId="A" agentBinding="bound" />);
  await screen.findByText('Session A');
  view.rerender(<SessionOverviewView initialSessionId="B" agentBinding="bound" />);
  expect(screen.queryByText('Session A')).toBeNull();
  await waitFor(() => expect(getSessionOverview).toHaveBeenCalledWith('B', expect.objectContaining({ signal: expect.any(AbortSignal) })));
  view.rerender(<SessionOverviewView initialSessionId="C" agentBinding="bound" />);
  await screen.findByText('Session C');
  await act(async () => b.resolve(overview('B')));
  expect(screen.queryByText('Session B')).toBeNull();
  expect(screen.getByText('Session C')).toBeTruthy();
  fireEvent(window, new Event('focus'));
  await waitFor(() => expect(cReads).toBe(2));
  expect(screen.getByText('Session C')).toBeTruthy();
  await act(async () => cRefresh.resolve(overview('C')));
  expect(getSessionOverview).not.toHaveBeenCalledWith('bound');
});

it('shows ambiguity for the current explicit target and preserves context on a deliberate candidate choice', async () => {
  vi.mocked(getSessionOverview).mockImplementation(async (ref) => ref === 'amb'
    ? { status: 'ambiguous', as_of: 1, truncated: false, candidates: [overview('candidate').session] }
    : overview(ref));
  window.history.replaceState(null, '', '/overview?session=amb&sidebar=hidden&agent_session=bound&sentinel=a%26b%2Bc');
  render(<SessionOverviewView initialSessionId="amb" agentBinding="bound" />);
  fireEvent.click(await screen.findByRole('button', { name: /candidate/ }));
  await screen.findByText('Session candidate');
  const params = new URLSearchParams(window.location.search);
  expect(params.get('session')).toBe('candidate');
  expect(params.get('sidebar')).toBe('hidden');
  expect(params.get('agent_session')).toBe('bound');
  expect(params.get('sentinel')).toBe('a&b+c');
});

it('opens an agenda item page as its holder\'s overview with the item unfolded', async () => {
  const items = [item(1, 'note', 'First body'), item(3, 'ask', 'Third body')];
  vi.mocked(resolveEntityRoute).mockImplementation(async (kind, ref) => ({
    ref, kind: 'agenda-item', status: 'resolved',
    entity: { ...items[1], holder: { provider: 'codex', provider_session_id: 'holder' } },
  }));
  vi.mocked(getSessionOverview).mockImplementation(async (ref) => ({ ...overview(ref), items }));
  const scrolled = vi.fn(function (this: Element) { return this; });
  Element.prototype.scrollIntoView = scrolled;
  render(<SessionOverviewView itemRef="item-3" initialSessionId={null} agentBinding="bound" />);
  await screen.findByText('Session holder');
  expect(resolveEntityRoute).toHaveBeenCalledWith('agenda-item', 'item-3', expect.anything());
  await waitFor(() => expect(screen.getByRole('button', { name: 'Item 3' }).getAttribute('aria-expanded')).toBe('true'));
  expect(screen.getByRole('button', { name: 'Item 1' }).getAttribute('aria-expanded')).toBe('false');
  await waitFor(() => expect(scrolled.mock.contexts.map((row) => (row as Element).getAttribute('data-overview-item'))).toEqual(['3']));
  delete (Element.prototype as Partial<Element>).scrollIntoView;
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

it('groups a request awaiting approval with open asks, folds closed items at first, and keeps fold state across a reload', () => {
  const value: SessionOverview = {
    ...overview('root'),
    approvals: [{ request_id: 'req-1', short_id: 'req1', type: 'merge', title: 'Land the change', created_at: 1, responsibility_session_id: 's' }],
    items: [item(1, 'ask'), item(2, 'note', 'Keep in mind'), item(3, 'ask', '', true)],
  };
  const view = render(<SessionOverviewList overview={value} />);
  const move = screen.getByRole('region', { name: 'Your move' });
  expect(move.querySelector('[data-request-id="req-1"]')).toBeTruthy();
  expect(move.querySelector('[data-overview-item="1"]')).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Notes' }).querySelector('[data-overview-item="2"]')).toBeTruthy();
  expect(document.querySelector('[data-overview-item="3"]')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Closed/ }));
  fireEvent.click(screen.getByRole('button', { name: /Item 2/ }));
  view.unmount();
  render(<SessionOverviewList overview={value} />);
  expect(document.querySelector('[data-overview-item="3"]')).toBeTruthy();
  expect(screen.getByRole('button', { name: /Item 2/ }).getAttribute('aria-expanded')).toBe('true');
});

it('recognizes a link to the session\'s own overview, in its short or full form, and no other', () => {
  const value = overview('0123456789abcdef');
  const own = (href: string) => isOwnOverviewLink(new URL(href), value, 'http://localhost');
  expect(own('http://localhost/overview?session=01234567')).toBe(true);
  expect(own('http://localhost/overview?session=0123456789abcdef&agent_session=x')).toBe(true);
  expect(own('http://localhost/overview?session=fedcba98')).toBe(false);
  expect(own('http://localhost/overview?session=0123')).toBe(false);
  expect(own('http://elsewhere/overview?session=01234567')).toBe(false);
  expect(own('http://localhost/issue/01234567')).toBe(false);
});

it('answers an open ask item\'s field against its current round, and sends what is pending across items', async () => {
  const body = 'Which way?\n\n:::spec-item{key="way" type="single_choice" required="true"}\nPick one.\n::option[Left]{key="left"}\n::option[Right]{key="right"}\n:::\n';
  const ask = { ...item(1, 'ask', body), round_id: 'round-1', directives: [] as AgendaItem['directives'] };
  ask.directives = agendaItemDirectives(ask);
  const noted = { ...item(2, 'note', 'Keep in mind') };
  noted.review = { ...noted.review, pending: [{ round_id: 'round-2', members: ['comment-1'] }] };
  render(<SessionOverviewList overview={{ ...overview('root'), items: [ask, noted] }} />);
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
  const ask = { ...item(1, 'ask', body), round_id: 'round-1', directives: [] as AgendaItem['directives'] };
  ask.directives = agendaItemDirectives(ask);
  ask.review = { ...ask.review, answers: [{ key: 'way', response_event_id: 'answer-1', value: { option_key: 'right' }, sent: false }] };
  render(<SessionOverviewList overview={{ ...overview('root'), items: [ask] }} />);
  fireEvent.click(screen.getByRole('button', { name: /Item 1/ }));
  const choices = await screen.findAllByRole('radio');
  fireEvent.click(choices[1]);
  await waitFor(() => expect(answerAgendaItem).toHaveBeenCalledWith('item-1', { round_id: 'round-1', key: 'way',
    mutation: { operation: 'retract', expected_response_event_id: 'answer-1' } }));
});

it('draws a closed item\'s answer fields read-only', async () => {
  const body = ':::spec-item{key="go" type="verdict" required="true"}\nGo?\n:::\n';
  const ask = { ...item(1, 'ask', body, true), directives: [] as AgendaItem['directives'] };
  ask.directives = agendaItemDirectives(ask);
  render(<SessionOverviewList overview={{ ...overview('root'), items: [ask] }} />);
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
  render(<SessionOverviewList overview={{ ...overview('root'), items: [note] }} />);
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
