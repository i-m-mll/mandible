// @vitest-environment jsdom
// The issue's state pill opens its state changes: Close with a resolution while open, refused while children are open;
// Reopen and the resolving request while closed. The ellipsis no longer offers them.

import { afterEach, expect, it, vi } from 'vitest';
import { LedgerIssueDetail } from '../ui/src/components/ledger/IssueDetail';
import type { LedgerIssueDetailProjection, LedgerIssueDetailRelationship, LedgerIssueDetailRequest } from '../ui/src/api';
import { cleanup, fireEvent, render, screen } from './helpers/dom.js';

afterEach(cleanup);

function child(id: string, status: 'open' | 'closed'): LedgerIssueDetailRelationship {
  return {
    id: `rel-${id}`, direction: 'outgoing', relationship_type: 'parent_child', provenance: 'manual',
    link_type: 'parent_child', note: null, confidence: 'certain', metadata: {}, created_at: 1, updated_at: 1,
    related_issue: {
      id, display_id: id, project_id: 'project-1', project_ref: 'mandible', title: id, status,
      resolution: status === 'closed' ? 'delivered' : null, kind: 'feature', priority: 'normal', labels: [],
    },
  };
}

function resolvingRequest(): LedgerIssueDetailRequest {
  return {
    id: 'request-1', type: 'merge', title: 'Merge', status: 'completed', repo: null, base_branch: null, head_branch: null,
    created_at: 1, approved_at: 1, resolved_at: 1, skipped_at: null, exit_code: 0, error: null, requester: null,
    approver: null, execution_evidence: null, link_type: 'resolves', link_source: 'request', link_created_at: 1, metadata: {},
  };
}

function detail(overrides: Partial<LedgerIssueDetailProjection>): LedgerIssueDetailProjection {
  return {
    work_notes: '', work_notes_revision: null, worker_status: 'none',
    issue_branches: [], dependencies: [], dependency_warning: false, timeline_partial: false,
    id: 'issue-1', display_id: 'abc1234', detail_stage: 'full',
    project: {
      work_repo_id: null, project_key: 'mandible', id: 'project-1', display_name: 'Mandible', remote_identity: '',
      upstream_identity: '', repo_id: 'mandible', repo_name: 'mandible', repo_root: null, default_branch: 'main',
    },
    title: 'Issue', body: 'Body', status: 'open', resolution: null, kind: 'feature', priority: 'normal', source: 'mandible',
    author: { id: null, type: 'mandible_user', display: 'Mandible', legacy_display: 'Mandible', attribution: null },
    created_at: 1, updated_at: 1, closed_at: null, aliases: [], labels: [], comments: [], checkpoints: [], timeline: [],
    relationships: [], work_units: [], sessions: [], requests: [], associated_artifacts: [],
    ...overrides,
  };
}

const pill = (state: string) => screen.getByRole('button', { name: state });
const ellipsisItems = () => {
  fireEvent.click(screen.getByRole('button', { name: 'More' }));
  const names = screen.getAllByRole('menuitem').map((item) => item.getAttribute('aria-label') ?? item.textContent);
  fireEvent.click(screen.getByRole('button', { name: 'More' }));
  return names;
};

it('closes an open issue with the resolution chosen from the pill', () => {
  const onSetStatus = vi.fn(async () => undefined);
  render(<LedgerIssueDetail detail={detail({})} onSetStatus={onSetStatus} />);
  expect(ellipsisItems().filter((name) => /close|reopen/i.test(name ?? ''))).toEqual([]);
  fireEvent.click(pill('Open'));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Close' }));
  fireEvent.click(screen.getByRole('menuitem', { name: "Close as wontfix" }));
  expect(onSetStatus).toHaveBeenCalledWith('closed', 'wontfix');
  expect(screen.queryAllByRole('menu')).toEqual([]);
});

it('refuses Close while children are open, saying how many', () => {
  const onSetStatus = vi.fn(async () => undefined);
  render(<LedgerIssueDetail onSetStatus={onSetStatus}
    detail={detail({ relationships: [child('c1', 'open'), child('c2', 'closed'), child('c3', 'open')] })} />);
  fireEvent.click(pill('Open'));
  const close = screen.getByRole('menuitem', { name: 'Close' });
  expect(close.getAttribute('aria-disabled')).toBe('true');
  expect(close.getAttribute('aria-description')).toBe('2 children are open');
  fireEvent.click(close);
  expect(screen.queryByRole('menu', { name: 'Close' })).toBeNull();
  expect(onSetStatus).not.toHaveBeenCalled();
});

it('offers Reopen and the resolving request on a closed issue', () => {
  const onSetStatus = vi.fn(async () => undefined);
  const onOpenEntity = vi.fn();
  render(<LedgerIssueDetail onSetStatus={onSetStatus} onOpenEntity={onOpenEntity}
    detail={detail({ status: 'closed', resolution: 'delivered', closed_at: 2, requests: [resolvingRequest()] })} />);
  fireEvent.click(pill('Delivered'));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Open resolving request' }));
  expect(onOpenEntity).toHaveBeenCalledWith('request', 'request-1');
  fireEvent.click(pill('Delivered'));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Reopen issue' }));
  expect(onSetStatus).toHaveBeenCalledWith('open');
});
