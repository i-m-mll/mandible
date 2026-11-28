// @vitest-environment jsdom
import { stubBriefingEditorBounds } from './helpers/briefing-editor';
import { installStorage, operatorSessionResponse } from './helpers/briefing-preview-fixtures';
import { queryClient } from '../ui/src/query/client';
import { createHash } from 'node:crypto';

import { cleanup, fireEvent, render, screen, waitFor, within } from './helpers/dom.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PRODUCTION_EFFECTS } from '../src/security/effect-policy';
import { AppShellProvider } from '../ui/src/app-shell';
import { __resetBrowserSessionForTests, ensureClientAccess } from '../ui/src/client-auth-token';
import { clearApiGetCache, type InstanceInfo } from '../ui/src/api';
import { BriefingDocumentRenderer } from '../ui/src/views/feedback/BriefingDocumentRenderer';

const ROUND_ONE = '11111111-1111-4111-8111-111111111111';
const ROUND_TWO = '22222222-2222-4222-8222-222222222222';
const SET_ID = 'submission-round-one';
const CARRIED_ID = 'annotation-round-one';
const SOURCE = 'Later findings\n';
const INSTANCE: InstanceInfo = {
  role: 'main', db_path: '/tmp/mandible.db', db_path_source: 'default',
  allowed_effects: PRODUCTION_EFFECTS, writable_roots: ['/tmp'], preview_root: null,
  instance_id: 'production', installation_id: 'test', public_origin: 'https://app.mandible.localhost:19420', backend_generation: 'test',
  source_db_path: null, source_db_path_source: null,
};

/** Round two of a Briefing whose round one has a submitted set; round two carries that set's comment. */
function roundTwo() {
  return {
    briefing: { id: 'briefing-1', briefing_key: 'review', title: 'Review', latest_round_id: ROUND_TWO, round_count: 2, created_at: 1, updated_at: 2 },
    rounds: [
      { id: ROUND_ONE, ordinal: 1, artifact_version_id: 'artifact-version:one', created_at: 1, origin: null },
      { id: ROUND_TWO, ordinal: 2, artifact_version_id: 'artifact-version:two', created_at: 2, origin: null },
    ],
    selected_round: {
      id: ROUND_TWO, ordinal: 2, artifact_version_id: 'artifact-version:two', previous_round_id: ROUND_ONE,
      profile: 'mandible-briefing.v3', binding_digest: 'binding', created_at: 2,
      document: {
        artifact_version_id: 'artifact-version:two', content_hash: createHash('sha256').update(SOURCE).digest('hex'),
        previous_round_id: ROUND_ONE, profile: 'mandible-briefing.v3', source: SOURCE,
      },
      binding: { status: 'valid' }, items: [], answers: [], annotations: [],
      carried_annotations: [{
        annotation_event_id: CARRIED_ID, annotation_kind: 'comment', start_offset: 0, end_offset: 5, quote: 'Later',
        body: 'Carried remark', replacement_text: null, created_at: 1, source_round_id: ROUND_ONE, source_round_ordinal: 1,
        anchor: { status: 'preserved', start_offset: 0, end_offset: 5, quote: 'Later' },
        actor: { slug: 'human', display_name: 'Human' },
      }],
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
  it('lists an earlier round\'s set, marks its carried comment, and opens the set in its round', async () => {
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

    fireEvent.click(screen.getByRole('button', { name: 'Comments (1)' }));
    await waitFor(() => expect(screen.getAllByText('Carried remark').length).toBeGreaterThan(0));
    const drawer = screen.getByRole('dialog', { name: 'Comments' });
    expect(within(drawer).getByText('Round 1')).toBeTruthy();

    fireEvent.click(set);
    await waitFor(() => expect(onRoundChange).toHaveBeenCalledWith(ROUND_ONE, SET_ID));
  });
});
