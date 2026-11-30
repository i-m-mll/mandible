// @vitest-environment jsdom
/**
 * The Sessions tab lists each work unit with the sessions that held it. A session row opens the session where the
 * Sessions setting says; its hover action opens it in the other place.
 */
import { cleanup, fireEvent, render, screen, waitFor } from './helpers/dom.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LedgerIssueDetailProjection, LedgerIssueDetailSession, LedgerIssueDetailWorkUnit } from '../ui/src/api';

const opened = vi.hoisted(() => ({ external: [] as string[] }));
vi.mock('../ui/src/api', async (importOriginal) => ({
  ...await importOriginal<typeof import('../ui/src/api')>(),
  openConversationExternally: async (conversationId: string) => { opened.external.push(conversationId); },
}));

const { LedgerIssueDetail } = await import('../ui/src/components/ledger/IssueDetail');
const { SessionOpenTargetContext } = await import('../ui/src/session-open-target');

const session: LedgerIssueDetailSession = {
  id: 'provider-session-1', provider: 'codex', provider_session_id: 'provider-session-1', liveness: 'live',
  execution: null, conversation_id: 'conversation-1', title: 'Unify storage writers', agent: null, cwd: null,
  branch: null, started_at: null, ended_at: null, last_activity: null, process: null, owner: null,
  model: 'gpt-5', effort: 'high', task: null, has_conversation: true,
  external_navigation: { kind: 'codex-desktop-task', provider_session_id: 'provider-session-1', label: 'Open in Codex' },
};

const unit = (id: string, branch: string) => ({
  id, branch, state: 'open', kind: 'solo', repo_id: 'demo', parent_branch: null, collects: 0, session_ids: [session.id],
}) as unknown as LedgerIssueDetailWorkUnit;

function detail(): LedgerIssueDetailProjection {
  const author = { id: null, type: 'mandible_user' as const, display: 'Operator', legacy_display: 'Operator', attribution: null };
  return {
    associated_artifacts: [], detail_stage: 'full', work_notes: '', work_notes_revision: null, worker_status: 'none',
    issue_branches: [], dependencies: [], dependency_warning: false, timeline_partial: false, remainder: null,
    id: 'issue-1', display_id: 'abc1234',
    project: { work_repo_id: null, project_key: 'demo', id: 'project-1', display_name: 'Demo', remote_identity: '', upstream_identity: '',
      repo_id: 'demo', repo_name: 'demo', repo_root: null, default_branch: 'main' },
    title: 'Sessions', body: '', status: 'open', resolution: null, kind: 'bug', priority: 'high', source: 'mandible', author,
    created_at: 1, updated_at: 1, closed_at: null, aliases: [], labels: [], checkpoints: [], comments: [], timeline: [],
    relationships: [], work_units: [unit('wu-1', 'feature/one'), unit('wu-2', 'feature/two')], sessions: [session], auth_requests: [],
  };
}

function renderWith(target: 'Mandible chat' | 'Provider app', onOpenEntity: (type: string, id: string) => void): void {
  render(
    <SessionOpenTargetContext.Provider value={target}>
      <LedgerIssueDetail detail={detail()} onOpenEntity={onOpenEntity} />
    </SessionOpenTargetContext.Provider>,
  );
  fireEvent.click(screen.getByRole('tab', { name: 'Sessions' }));
}

describe('issue footer session rows', () => {
  afterEach(() => {
    cleanup();
    opened.external = [];
  });

  it('lists the session under each unit it held and counts it once', () => {
    renderWith('Mandible chat', () => {});
    expect(screen.getByRole('tab', { name: /Sessions/ }).textContent).toContain('1 live · 1');
    for (const branch of ['feature/one', 'feature/two']) {
      expect(screen.getByRole('region', { name: branch }).textContent).toContain('Unify storage writers');
    }
  });

  it('opens a session in Mandible on click and in its provider app from the hover action, by default', async () => {
    const entities: string[] = [];
    renderWith('Mandible chat', (type, id) => entities.push(`${type}:${id}`));
    fireEvent.click(screen.getAllByText('Unify storage writers')[0]!);
    expect(entities).toEqual(['conversation:provider-session-1']);
    fireEvent.click(screen.getAllByRole('button', { name: 'Open in Codex' })[0]!);
    await waitFor(() => expect(opened.external).toEqual(['conversation-1']));
  });

  it('swaps the two when the setting prefers the provider app', async () => {
    const entities: string[] = [];
    renderWith('Provider app', (type, id) => entities.push(`${type}:${id}`));
    fireEvent.click(screen.getAllByText('Unify storage writers')[0]!);
    await waitFor(() => expect(opened.external).toEqual(['conversation-1']));
    fireEvent.click(screen.getAllByRole('button', { name: 'Open in Mandible' })[0]!);
    expect(entities).toEqual(['conversation:provider-session-1']);
  });
});
