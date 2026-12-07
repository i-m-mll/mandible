// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import type { RequestReviewProjection } from '../ui/src/api';
import { useRequestReview, type RequestReviewState } from '../ui/src/views/RequestReview';
import { act, cleanup, render, waitFor } from './helpers/dom';
import { establishTestClientAccess } from './helpers/local-client-access';

const id = '12345678-1234-4123-8123-123456789abc';
const comment = (annotation_event_id: string, quote: string) => ({
  annotation_event_id, document_binding_id: 'description', annotation_kind: 'comment', start_offset: 0, end_offset: quote.length,
  quote, body: `On ${quote}`, replacement_text: null, created_at: 1, source: { kind: 'request_description', text: quote },
  anchor: { status: 'preserved', start_offset: 0, end_offset: quote.length, quote }, origin_request_id: id,
  thread: { short_id: annotation_event_id, resolved: false, events: [] }, author: null,
});
const projection = {
  round: { id: 'round', owner: { kind: 'request_revision', request_id: id }, bindings: [] },
  versions: [], annotations: [comment('draft-1', 'Ship'), comment('sent-1', 'change')], drafts: [], editable_files: [],
  group_context: [], group_context_history: [], narrative: null, narrative_report: null, narrative_questions: [],
  active_answer_event_ids: [], active_annotation_event_ids: ['draft-1'], frozen_head: null, comparison_head: null,
  returned: null, status: 'pending', precondition: { expected_revision: 1, expected_custody_generation: 0 },
  proof_digest: null, review_candidate_blocker: null,
} as unknown as RequestReviewProjection;

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('edits a draft comment through one edit operation and leaves other comments uneditable', async () => {
  await establishTestClientAccess();
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') posts.push({ url: String(input), body: JSON.parse(String(init.body)) });
    const data = init?.method === 'POST' ? { annotation_event_id: 'draft-2' } : projection;
    return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
  }));
  let review!: RequestReviewState;
  function Probe() {
    review = useRequestReview(id, 'pending', 2, 1, true, { run: vi.fn() } as never, () => undefined);
    return null;
  }
  render(<Probe />);
  await waitFor(() => expect(review.threads).toHaveLength(2));
  const [draft, sent] = review.threads;
  expect(sent.onEdit).toBeUndefined();
  await act(() => draft.onEdit!('Ship it today.'));
  expect(posts).toEqual([{ url: expect.stringContaining(`/api/requests/${id}/review/annotations`), body: {
    expected_revision: 1, expected_custody_generation: 0, document_binding_id: 'description',
    mutation: { operation: 'edit', annotation_event_id: 'draft-1', body: 'Ship it today.' } } }]);
  expect(review.comments.selected).toBe('draft-2');
});
