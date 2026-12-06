// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { selectBriefingEditorText, stubBriefingEditorBounds } from './helpers/briefing-editor';
import { installStorage, operatorSessionResponse } from './helpers/briefing-preview-fixtures';
import { cleanup, fireEvent, render, screen, waitFor, within } from './helpers/dom.js';
import { PRODUCTION_EFFECTS } from '../src/security/effect-policy';
import { clearApiGetCache, type InstanceInfo } from '../ui/src/api';
import { AppShellProvider } from '../ui/src/app-shell';
import { __resetBrowserSessionForTests, ensureClientAccess } from '../ui/src/client-auth-token';
import { queryClient } from '../ui/src/query/client';
import { BriefingDocumentRenderer } from '../ui/src/views/feedback/BriefingDocumentRenderer';

const INSTANCE: InstanceInfo = {
  role: 'main', db_path: '/tmp/mandible.db', db_path_source: 'default',
  allowed_effects: PRODUCTION_EFFECTS, writable_roots: ['/tmp'], preview_root: null,
  instance_id: 'production', installation_id: 'test', public_origin: 'https://app.mandible.localhost:19420', backend_generation: 'test',
  source_db_path: null, source_db_path_source: null,
};
const OLD_ROUND = '11111111-1111-4111-8111-111111111111';
const NEW_ROUND = '22222222-2222-4222-8222-222222222222';
const SHOWN = { commit: 'c'.repeat(40), blob: 'b'.repeat(40) };
const text = '# Checklist\n\nTell the support team.\n';
const textHash = createHash('sha256').update(text).digest('hex');
const shownDocument = { content_hash: textHash, source: text, utf8_bom: false, comparison_base: null };
const summary = (id: string, ordinal: number) => ({ id, ordinal, artifact_version_id: `version-${ordinal}`, created_at: ordinal, origin: null });

/** The briefing before the first write: its only round holds older text, and Current is unrecorded. */
const unrecorded = {
  briefing: { id: 'briefing-1', title: 'Checklist', latest_round_id: OLD_ROUND },
  current: { ...SHOWN, round_id: null },
  rounds: [summary(OLD_ROUND, 1)],
  selected_round: null,
  selected_current: { ...SHOWN, document: shownDocument },
};

/** The briefing after the write: the new round holds Current and carries the annotation. */
const recorded = {
  briefing: { id: 'briefing-1', title: 'Checklist', latest_round_id: NEW_ROUND },
  current: { ...SHOWN, round_id: NEW_ROUND },
  rounds: [summary(NEW_ROUND, 2), summary(OLD_ROUND, 1)],
  selected_current: null,
  selected_round: {
    id: NEW_ROUND, ordinal: 2, artifact_version_id: 'version-2', binding_digest: 'binding', created_at: 2,
    document: { ...shownDocument, artifact_version_id: 'version-2', previous_round_id: OLD_ROUND, profile: 'mandible-briefing.v3' },
    binding: { status: 'valid' }, items: [], answers: [], latest_submission: null, latest_frozen_membership: null,
    annotations: [{ annotation_event_id: 'annotation-1', annotation_kind: 'suggest_replacement', start_offset: text.indexOf('support'),
      end_offset: text.indexOf('support') + 'support'.length, quote: 'support', body: null, replacement_text: 'release',
      resolved: false, created_at: 3 }],
    submission_overlays: [], selected_submission_overlay: null,
  },
};

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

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

const options = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Round occurrence' }));
  const listed = within(screen.getByRole('listbox')).getAllByRole('option');
  fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
  return listed.map(option => option.getAttribute('aria-selected') === 'true');
};

it('shows an unrecorded Current without writing, and records it on the first annotation', async () => {
  let roundRecorded = false;
  const writes: Array<{ url: string; body: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/api/client-auth/whoami') return json({ authenticated: true, user: { id: 'human', kind: 'human' } });
    if (method === 'GET' && url === '/api/briefings/briefing-1') return json(roundRecorded ? recorded : unrecorded);
    if (method !== 'POST') throw new Error(`unexpected ${method} ${url}`);
    writes.push({ url, body: JSON.parse(String(init?.body)) });
    if (url === '/api/briefings/briefing-1/current/round') {
      roundRecorded = true;
      return json({ briefing_id: 'briefing-1', round_id: NEW_ROUND, artifact_version_id: 'version-2', outcome: 'round_added' }, 201);
    }
    if (url === `/api/briefings/briefing-1/rounds/${NEW_ROUND}/annotations`) return json({ annotation_event_ids: ['annotation-1'] });
    throw new Error(`unexpected ${method} ${url}`);
  }));

  render(<AppShellProvider value={{ noticeHost: null, active: true, rightSidebar: null,
    registerRightSidebar: () => () => undefined, registerInitialRouteLoad: () => undefined, setViewSidebarWidth: () => undefined }}>
    <BriefingDocumentRenderer briefingId="briefing-1" roundId={null} instance={INSTANCE} />
  </AppShellProvider>);

  const suggest = await screen.findByRole('button', { name: 'Suggest edits' });
  expect(options()).toEqual([true, false]);
  expect(screen.getByRole('button', { name: 'Round occurrence' }).textContent).toContain('Current');
  expect(writes).toEqual([]);

  await waitFor(() => expect((suggest as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(suggest);
  const editor = selectBriefingEditorText(screen.getByLabelText('Pinned briefing document'), 'support');
  await waitFor(() => expect(editor.state.readOnly).toBe(false));
  editor.dispatch(editor.state.replaceSelection('release'));

  await waitFor(() => expect(writes.map(write => write.url)).toEqual([
    '/api/briefings/briefing-1/current/round',
    `/api/briefings/briefing-1/rounds/${NEW_ROUND}/annotations`,
  ]));
  expect(writes[0]!.body).toEqual(SHOWN);
  await waitFor(() => expect(options()).toEqual([true, false]));
  expect(screen.getByRole('button', { name: 'Round occurrence' }).textContent).toContain('v2/2');
});
