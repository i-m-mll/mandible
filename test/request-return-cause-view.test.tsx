// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../ui/src/app';
import { RequestQueueView, type MandibleRequest } from '../ui/src/views/request';
import { act, fireEvent, screen, waitFor } from './helpers/dom';
import { render, mainInstance, stubRailSettingsFetch } from './helpers/ui-workspace-fixture';
import { jsonFixture } from './helpers/strict-ui-fixture';
import { __resetSharedSseForTests } from '../ui/src/sse-shared';
import { queryClient } from '../ui/src/query/client';
import { rememberEntityRoute } from '../ui/src/query/entityRoute';
import type { RequestReviewProjection } from '../ui/src/api';

const id = '12345678-1234-4123-8123-123456789abc';
const successorId = 'abcdef01-1234-4123-8123-123456789abc';
const from = 'aaaaaaaaaaaa1111111111111111111111111111';
const to = 'bbbbbbbbbbbb2222222222222222222222222222';
const request = (fields: Partial<MandibleRequest>): MandibleRequest => ({
  id, type: 'merge', title: 'Ship the change', repo: 'mandible', head_branch: 'feature/change', base_branch: 'main',
  status: 'pending', created_at: 1, updated_at: 2, actions: [], change_report: null,
  commit_message: 'Ship the change.', output: '', spec_content: '', diff_summary: '', ...fields,
});
const reviewFixtures = [
  { name: 'request actions', method: 'GET' as const, path: `/api/requests/${id}/actions`, respond: () => jsonFixture([]) },
  { name: 'request briefing groups', method: 'GET' as const, path: `/api/requests/${id}/briefing-groups`, respond: () => jsonFixture({ briefing_groups: [] }) },
  { name: 'request review', method: 'GET' as const, path: `/api/requests/${id}/review`, respond: () => jsonFixture({
    round: { id: 'round', owner: { kind: 'request_revision', request_id: id }, bindings: [] },
    versions: [], annotations: [], drafts: [], editable_files: [],
    narrative: null, narrative_report: null, narrative_questions: [],
    active_answer_event_ids: [], active_annotation_event_ids: [], frozen_head: null, comparison_head: null,
    returned: null, status: 'pending', precondition: { expected_revision: 1, expected_custody_generation: 0 },
    proof_digest: null, review_candidate_blocker: null,
  } satisfies RequestReviewProjection) },
];

class FixtureStream {
  static instances: FixtureStream[] = [];
  listeners = new Map<string, Set<EventListener>>();
  constructor(_url: string) { FixtureStream.instances.push(this); }
  addEventListener(type: string, listener: EventListener) {
    const listeners = this.listeners.get(type) ?? new Set(); listeners.add(listener); this.listeners.set(type, listeners);
  }
  close() {}
  emit(payload: unknown) { for (const listener of this.listeners.get('message') ?? []) listener(new MessageEvent('message', { data: JSON.stringify(payload) })); }
}

const headerState = () => document.querySelector<HTMLElement>('.detail-pane-header__state')!;

beforeEach(() => {
  queryClient.clear(); FixtureStream.instances = [];
  __resetSharedSseForTests(FixtureStream);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => queryClient.clear());

it('turns an open pending request into Returned with the head move as its tip when the lifecycle event arrives', async () => {
  let current = request({});
  stubRailSettingsFetch(undefined, false, [
    { name: 'request queue', method: 'GET', path: '/api/requests/queue', respond: () => jsonFixture([current]) },
    { name: 'request history', method: 'GET', path: '/api/requests/history', respond: () => jsonFixture([]) },
    ...reviewFixtures,
    { name: 'resolve route', method: 'GET', path: '/api/refs/resolve', respond: () => jsonFixture({ resolution: { kind: 'request', ref: id.slice(0, 8), status: 'resolved', entity: { id } } }) },
  ]);
  window.__MANDIBLE_BOOTSTRAP__ = { instance: mainInstance };
  window.history.replaceState(null, '', `/request/${id.slice(0, 8)}?view=info`);
  const view = render(<App />);
  await screen.findByRole('heading', { name: 'Ship the change' });
  await waitFor(() => expect(FixtureStream.instances).toHaveLength(1));
  expect(headerState().textContent).not.toContain('Returned');

  current = request({ status: 'returned', updated_at: 3, return_cause: { kind: 'head_moved', from_sha: from, to_sha: to } });
  act(() => FixtureStream.instances[0].emit({ type: 'request:lifecycle', data: { request_id: id, lifecycle: 'returned' } }));
  const tip = `Branch moved from ${from.slice(0, 12)} to ${to.slice(0, 12)}`;
  await waitFor(() => expect(headerState().getAttribute('data-app-tip')).toBe(tip));
  expect(headerState().textContent).toContain('Returned');
  expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  view.unmount();
});

it('names a deleted branch, keeps a review return without a cause tip, and links a superseded request to its successor', () => {
  const props = { historyQueue: [], outputs: {}, selectedRequestId: id, entityRef: id.slice(0, 8), daemonReady: true, instance: mainInstance,
    onApprove: vi.fn(), onReject: vi.fn(), onRetry: vi.fn(), onSelectedRequestChange: vi.fn() };
  stubRailSettingsFetch(undefined, false, reviewFixtures);
  rememberEntityRoute('request', id.slice(0, 8), { id });
  const view = render(<RequestQueueView {...props} queue={[request({ status: 'returned', return_cause: { kind: 'head_moved', from_sha: from, to_sha: null } })]} />);
  expect(headerState().getAttribute('data-app-tip')).toBe(`Branch deleted at ${from.slice(0, 12)}`);

  view.rerender(<RequestQueueView {...props} queue={[request({ status: 'returned', return_cause: { kind: 'review_submission', review_submission_id: 'submission' } })]} />);
  expect(headerState().textContent).toContain('Returned');
  expect(headerState().getAttribute('data-app-tip')).toBeNull();

  const successor = request({ id: successorId, short_id: 'abcdef01', title: 'Ship the change again' });
  view.rerender(<RequestQueueView {...props} queue={[
    request({ status: 'superseded', superseded_by_request_id: successorId, return_cause: { kind: 'head_moved', from_sha: from, to_sha: to } }),
    successor,
  ]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Superseded by request:abcdef01' }));
  expect(props.onSelectedRequestChange).toHaveBeenLastCalledWith(successorId);
  view.unmount();
});
