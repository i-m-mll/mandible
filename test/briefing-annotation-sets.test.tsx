// @vitest-environment jsdom
import { stubBriefingEditorBounds } from './helpers/briefing-editor';
import { installStorage, operatorSessionResponse } from './helpers/briefing-preview-fixtures';
import { queryClient } from '../ui/src/query/client';
import { createHash } from 'node:crypto';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from './helpers/dom.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PRODUCTION_EFFECTS } from '../src/security/effect-policy';
import { AppShellProvider } from '../ui/src/app-shell';
import { __resetBrowserSessionForTests, ensureClientAccess } from '../ui/src/client-auth-token';
import { clearApiGetCache, type InstanceInfo } from '../ui/src/api';
import { BriefingDocumentRenderer } from '../ui/src/views/feedback/BriefingDocumentRenderer';

const ROUND_ONE = '11111111-1111-4111-8111-111111111111';
const ROUND_TWO = '22222222-2222-4222-8222-222222222222';
const ROUND_THREE = '33333333-3333-4333-8333-333333333333';
const SET_ID = 'submission-round-one';
const SOURCE = 'Later findings\n';
const INSTANCE: InstanceInfo = {
  role: 'main', db_path: '/tmp/mandible.db', db_path_source: 'default',
  allowed_effects: PRODUCTION_EFFECTS, writable_roots: ['/tmp'], preview_root: null,
  instance_id: 'production', installation_id: 'test', public_origin: 'https://app.mandible.localhost:19420', backend_generation: 'test',
  source_db_path: null, source_db_path_source: null,
};

/** Round two of a Briefing whose round one has a submitted set and, beside it, unsent annotations. */
function roundTwo() {
  return {
    briefing: { id: 'briefing-1', briefing_key: 'review', title: 'Review', latest_round_id: ROUND_TWO, round_count: 2, created_at: 1, updated_at: 2 },
    rounds: [
      { id: ROUND_ONE, ordinal: 1, artifact_version_id: 'artifact-version:one', created_at: 1, origin: null, unsent_annotations: true },
      { id: ROUND_TWO, ordinal: 2, artifact_version_id: 'artifact-version:two', created_at: 2, origin: null, unsent_annotations: false },
    ],
    selected_round: {
      id: ROUND_TWO, ordinal: 2, artifact_version_id: 'artifact-version:two', previous_round_id: ROUND_ONE,
      profile: 'mandible-briefing.v3', binding_digest: 'binding', created_at: 2,
      document: {
        artifact_version_id: 'artifact-version:two', content_hash: createHash('sha256').update(SOURCE).digest('hex'),
        previous_round_id: ROUND_ONE, profile: 'mandible-briefing.v3', source: SOURCE,
      },
      binding: { status: 'valid' }, items: [], answers: [], annotations: [],
      latest_submission: null, latest_frozen_membership: null,
      submission_overlays: [{
        id: SET_ID, ordinal: 1, round_id: ROUND_ONE, round_ordinal: 1, supersedes_submission_id: null,
        actor_user_id: 'human', actor: { slug: 'human', display_name: 'Human' }, created_at: 1, answer_count: 0, annotation_count: 1,
      }],
      selected_submission_overlay: null,
    },
  };
}

beforeEach(async () => {
  stubBriefingEditorBounds();
  queryClient.clear();
  installStorage();
  clearApiGetCache();
  __resetBrowserSessionForTests();
  await ensureClientAccess(async () => operatorSessionResponse());
});
afterEach(async () => {
  await queryClient.cancelQueries();
  cleanup(); queryClient.clear();
  __resetBrowserSessionForTests(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe('Briefing annotation sets', () => {
  it('shows none of an earlier round\'s annotations, marks its unsent ones, and opens its set in its round', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/client-auth/whoami') {
        return new Response(JSON.stringify({ authenticated: true, user: { id: 'human', kind: 'human' } }), { headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('/api/briefings/briefing-1')) return new Response(JSON.stringify(roundTwo()), { headers: { 'content-type': 'application/json' } });
      throw new Error(`unexpected ${url}`);
    }));
    const onRoundChange = vi.fn();
    render(<AppShellProvider value={{ noticeHost: null, active: true, rightSidebar: null,
      registerRightSidebar: () => () => undefined, registerInitialRouteLoad: () => undefined, setViewSidebarWidth: () => undefined }}>
      <BriefingDocumentRenderer briefingId="briefing-1" instance={INSTANCE} onRoundChange={onRoundChange} />
    </AppShellProvider>);

    const sets = await screen.findByRole('list', { name: 'Annotation sets' });
    const set = within(sets).getByRole('listitem', { name: 'Round 1 annotation set by Human' });

    expect(screen.getByRole('button', { name: 'Comments' })).toBeTruthy();
    expect(document.querySelector('[aria-description="Unsubmitted annotations on prior versions"]')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Round occurrence' }));
    const versions = await screen.findByRole('listbox', { name: 'Round occurrence' });
    const marked = within(versions).getAllByRole('option')
      .filter(option => option.querySelector('[aria-description="Unsubmitted annotations"]'))
      .map(option => option.textContent);
    expect(marked).toEqual([expect.stringMatching(/^v1/)]);
    fireEvent.keyDown(versions, { key: 'Escape' });

    fireEvent.click(set);
    await waitFor(() => expect(onRoundChange).toHaveBeenCalledWith(ROUND_ONE, SET_ID));
  });

  it('drops a set of the followed latest round when a new round is published, without asking for it in the new round', async () => {
    let latest = ROUND_TWO;
    const set = { id: 'submission-round-two', ordinal: 1, round_id: ROUND_TWO, round_ordinal: 2, supersedes_submission_id: null,
      actor_user_id: 'human', actor: { slug: 'human', display_name: 'Human' }, created_at: 3, answer_count: 0, annotation_count: 0 };
    const reads: string[] = [];
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/client-auth/whoami') return json({ authenticated: true, user: { id: 'human', kind: 'human' } });
      if (!url.startsWith('/api/briefings/briefing-1')) throw new Error(`unexpected ${url}`);
      reads.push(url);
      const params = new URL(url, 'http://localhost').searchParams;
      const shown = params.get('round') ?? latest;
      const submission = params.get('submission');
      if (submission && submission !== set.id) throw new Error(`unexpected set ${submission}`);
      if (submission && shown !== set.round_id) {
        return json({ error: 'submission overlay not found for selected round', code: 'submission_overlay_not_found' }, 404);
      }
      const detail = roundTwo();
      const rounds = [...detail.rounds, ...latest === ROUND_THREE
        ? [{ id: ROUND_THREE, ordinal: 3, artifact_version_id: 'artifact-version:three', created_at: 4, origin: null, unsent_annotations: false }] : []];
      const { ordinal, artifact_version_id } = rounds.find(round => round.id === shown)!;
      return json({
        ...detail,
        briefing: { ...detail.briefing, latest_round_id: latest, round_count: rounds.length },
        rounds,
        selected_round: {
          ...detail.selected_round, id: shown, ordinal, artifact_version_id, binding_digest: `binding-${shown}`,
          document: { ...detail.selected_round.document, artifact_version_id },
          submission_overlays: [set], selected_submission_overlay: submission ? { ...set, annotations: [], answers: [] } : null,
        },
      });
    }));
    render(<AppShellProvider value={{ noticeHost: null, active: true, rightSidebar: null,
      registerRightSidebar: () => () => undefined, registerInitialRouteLoad: () => undefined, setViewSidebarWidth: () => undefined }}>
      <BriefingDocumentRenderer briefingId="briefing-1" instance={INSTANCE} onRoundChange={vi.fn()} />
    </AppShellProvider>);

    const sets = await screen.findByRole('list', { name: 'Annotation sets' });
    fireEvent.click(within(sets).getByRole('listitem', { name: 'Round 2 annotation set by Human' }));
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Annotation sets' }))
      .getByRole('listitem', { name: 'Round 2 annotation set by Human' }).getAttribute('aria-pressed')).toBe('true'));

    latest = ROUND_THREE;
    const published = reads.length;
    await act(async () => { await queryClient.invalidateQueries(); });
    await waitFor(() => expect(reads.slice(published).some(url => !url.includes('submission='))).toBe(true));
    await waitFor(() => expect(screen.getByRole('listitem', { name: 'Round 2 annotation set by Human' }).getAttribute('aria-pressed')).toBe('false'));
    expect(screen.queryByText('Briefing needs attention')).toBeNull();
    expect(reads.filter(url => url.includes('submission=') && !url.includes('round='))).toEqual([]);
  });
});
