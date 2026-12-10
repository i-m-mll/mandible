// @vitest-environment jsdom
import { useLayoutEffect, useState } from 'react';
import * as ScrollPersistence from '../ui/src/hooks/usePersistedScrollPosition';
import { establishTestClientAccess } from './helpers/local-client-access';
// Bug: 645f8a8 — request view mutation gate. While the daemon is not ready
// (rebuilding / starting), the Approve button must be disabled and NO approval
// action may fire. Once ready, Approve works normally.
import { act, screen, cleanup, fireEvent, waitFor, within, advanceTimers } from './helpers/dom.js';
import { render } from './helpers/notice-test-render';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { requestMainInstance, bindRequestUiOperations } from './helpers/request-ui-fixture';
import { stubEventSource } from './helpers/ui-workspace-fixture';

import { RequestQueueView, type MandibleRequest } from '../ui/src/views/request';
import { appendConsoleOutput, consoleOutputFromText } from '../ui/src/components/console/console-output';
import { CollapsiblePanel, type CollapsiblePanelAvailability } from '../ui/src/components/shared/CollapsiblePanel';
import { usePersistedViewState } from '../ui/src/hooks/usePersistedViewState';
import { RequestChangeBreakdown } from '../ui/src/views/RequestChangeBreakdown';
import type { RequestChangeReport } from '../src/contracts';
import { ApiError, type RequestAction, type InstanceInfo } from '../ui/src/api';
import { __resetBrowserSessionForTests } from '../ui/src/client-auth-token';
import { rememberEntityRoute } from '../ui/src/query/entityRoute';

// jsdom in this build ships a localStorage stub whose setItem throws; install a
// working in-memory localStorage so the sidebar-width persistence round-trips.
function installMemoryLocalStorage(): void {
  const store = new Map<string, string>();
  const mem: Storage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: mem, configurable: true, writable: true });
}

const pendingRequest: MandibleRequest = {
  id: 'req-1',
  type: 'merge',
  title: 'Self-merge: feature/x',
  repo: 'mandible',
  head_branch: 'feature/x',
  base_branch: 'main',
  status: 'pending',
  command: 'mandible auth merge main',
  commit_message: 'Merge feature/x',
  created_at: 1,
  updated_at: 1,
  actions: [],
  requested_by_user_id: 'agent-1',
  requester_evidence_method: 'api_token',
  requester_credential_id: 'credential-1234567890',
  issue_references: ['issue-1'],
};

const deferredAction: RequestAction = {
  id: 'action-1',
  request_id: 'req-1',
  ordinal: 0,
  kind: 'comment_add',
  state: 'staged',
  target_issue_ref: 'issue-1',
  target_digest: null,
  payload: { body: 'Persist this expanded action detail.' },
  staged_at: 1,
  updated_at: 1,
  applied_at: null,
  outcome_detail: 'Expanded action detail',
};

const previewInstance: InstanceInfo = {
  ...requestMainInstance,
  role: 'preview',
  instance_id: 'request-ui-preview',
  backend_generation: 'request-ui-preview-1',
  allowed_effects: ['ledger:read', 'ledger:write', 'files:preview', 'preferences:instance'],
  operational_mutations: 'reject',
  operational_mutations_overridden: true,
  db_path: '/tmp/mandible-preview.db',
  db_path_source: 'iab-preview-copy',
  source_db_path: '/tmp/mandible-main.db',
  source_db_path_source: 'env',
};

function renderView(
  daemonReady: boolean,
  onApprove: (id: string) => void,
  instance?: InstanceInfo | null,
  selectedRequestId: string | null = 'req-1',
) {
  return render(
    <RequestQueueView
      queue={[pendingRequest]}
      historyQueue={[]}
      outputs={{}}
      selectedRequestId={selectedRequestId}
      daemonReady={daemonReady}
      instance={instance ?? requestMainInstance}
      onApprove={onApprove}
      onReject={() => undefined}
      onRetry={() => undefined}
      onDismiss={() => undefined}
    />,
  );
}

beforeEach(async () => {
  await establishTestClientAccess();
  bindRequestUiOperations();
  bindRequestUiOperations(previewInstance);
  installMemoryLocalStorage();
  Element.prototype.scrollIntoView = vi.fn();
  // Keep the auto-approve status / action probes hermetic and offline.
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('no network in test'))));
});

afterEach(() => {
  vi.useRealTimers();
  __resetBrowserSessionForTests();
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('RequestQueueView daemon readiness gate', () => {
  it('enables Approve in place as the exact candidate passes package acceptance', () => {
    const onApprove = vi.fn();
    const fixture = { reason: null, warnings: [], phases: [], started_at: 1, finished_at: null };
    const props = { outputs: {}, historyQueue: [], selectedRequestId: 'req-1', daemonReady: true, instance: requestMainInstance, onApprove };
    const view = render(<RequestQueueView {...props} queue={[{ ...pendingRequest, candidate_acceptance: { ...fixture, state: 'running' } }]} />);
    const approve = screen.getByRole<HTMLButtonElement>('button', { name: 'Approve' });
    expect(approve.disabled).toBe(true);
    expect(document.querySelector('[data-detail-pane-slot="notice"]')?.textContent).toBe('');
    fireEvent.click(approve);
    expect(onApprove).not.toHaveBeenCalled();
    view.rerender(<RequestQueueView {...props} queue={[{ ...pendingRequest, candidate_acceptance: { ...fixture, state: 'passed', finished_at: 2 } }]} />);
    expect(approve.disabled).toBe(false);
    fireEvent.click(approve);
    expect(onApprove).toHaveBeenCalledOnce();
  });
  it('reruns failed acceptance from the request footer and refreshes the request', async () => {
    const posted: string[] = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (init?.method !== 'POST' || !path.endsWith('/candidate-acceptance')) return Promise.reject(new Error('no network in test'));
      posted.push(path);
      return Promise.resolve(new Response('{}', { status: 202, headers: { 'content-type': 'application/json' } }));
    }));
    const refresh = vi.fn(() => Promise.resolve());
    const acceptance = { reason: 'package build failed', warnings: [], phases: [], started_at: 1, finished_at: 2 };
    const props = { outputs: {}, historyQueue: [], selectedRequestId: 'req-1', daemonReady: true, instance: requestMainInstance,
      onApprove: vi.fn(), onRefreshRequestProjection: refresh };
    const view = render(<RequestQueueView {...props} queue={[{ ...pendingRequest, candidate_acceptance: { ...acceptance, state: 'failed' } }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Rerun acceptance' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(posted).toEqual(['/api/requests/req-1/candidate-acceptance']);
    view.rerender(<RequestQueueView {...props} queue={[{ ...pendingRequest, candidate_acceptance: { ...acceptance, state: 'running', finished_at: null } }]} />);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Rerun acceptance' }).disabled).toBe(true);
  });
  it('advances a running phase and the run total each second without a new projection', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const acceptance = { state: 'running' as const, reason: null, warnings: [], started_at: 90_000, finished_at: null, phases: [
      { name: 'checkout', status: 'passed' as const, elapsed_ms: 1_250, expected_ms: 6_000 },
      { name: 'package_build', status: 'running' as const, started_at: 95_000, expected_ms: 36_000 },
    ] };
    render(<RequestQueueView queue={[{ ...pendingRequest, candidate_acceptance: acceptance }]} historyQueue={[]} outputs={{}}
      selectedRequestId="req-1" daemonReady instance={requestMainInstance} onApprove={vi.fn()} />);
    const durations = () => [...document.querySelectorAll('.request-acceptance__phases tbody tr')].map(row => row.children[2]!.textContent);
    const footer = () => document.querySelector('.detail-pane-footer__line')!.textContent;
    expect(durations()).toEqual(['1.3 s', '5 s']);
    expect(footer()).toContain('0:10');
    await advanceTimers(1_000);
    expect(durations()).toEqual(['1.3 s', '6 s']);
    expect(footer()).toContain('0:11');
    vi.useRealTimers();
  });
  it('shows an accepted approval as queued while leaving other approvals actionable', () => {
    const waiting = { ...pendingRequest, id: 'req-2', title: 'Queued update', status: 'approved' };
    render(<RequestQueueView queue={[pendingRequest, waiting]} historyQueue={[]} outputs={{}} selectedRequestId="req-1"
      daemonReady instance={requestMainInstance} onApprove={vi.fn()} onReject={vi.fn()} onRetry={vi.fn()} />);
    const row = document.querySelector('[data-sidebar-item="req-2"]')!;
    expect(row.querySelector('[aria-description="Queued"]')).toBeTruthy();
    expect((screen.getByRole('button', { name: /^Approve/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('rechecks a transient checkout blocker and restores Approve without an error action', async () => {
    vi.useFakeTimers();
    const refresh = vi.fn();
    function RecoveringApproval() {
      const [blocked, setBlocked] = useState(true);
      const request = blocked ? {
        ...pendingRequest,
        publication_blocker: { code: 'checkout_not_ready' as const, message: 'Git index is locked.' },
      } : pendingRequest;
      return <RequestQueueView queue={[request]} historyQueue={[]} outputs={{}} selectedRequestId="req-1"
        daemonReady instance={requestMainInstance} onApprove={vi.fn()} onReject={vi.fn()} onRetry={vi.fn()}
        onRefreshRequestProjection={async () => {
          refresh();
          if (refresh.mock.calls.length === 1) throw new Error('Transient readiness read failed');
          setBlocked(false);
        }} />;
    }

    render(<RecoveringApproval />);
    const approve = () => screen.getByRole('button', { name: /^Approve/ }) as HTMLButtonElement;
    const approveTip = () => approve().parentElement!.getAttribute('data-app-tip');
    expect(approveTip()).toBe('Checkout state blocks approval: Git index is locked.');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(approve().disabled).toBe(true);
    expect(refresh).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event('focus'));
    await advanceTimers(1_000);
    expect(approve().disabled).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(approveTip()).not.toContain('Checkout state blocks approval');
    vi.useRealTimers();
  });

  it('blocks from canonical dependency readiness and opens only for ready', () => {
    const onApprove = vi.fn();
    const blockedRequest: MandibleRequest = {
      ...pendingRequest,
      depends_on_ids: ['dependency-1'],
      dependencies: [{
        state: 'pending', requested_id: 'dependency-1',
        request_id: 'dependency-1', status: 'executing', outcome: null,
        exit_code: null,
      }],
    };
    const props = {
      instance: requestMainInstance,
      queue: [blockedRequest], historyQueue: [], outputs: {}, selectedRequestId: 'req-1',
      daemonReady: true, onApprove, onReject: () => undefined,
      onRetry: () => undefined, onDismiss: () => undefined,
    };
    const { rerender } = render(<RequestQueueView {...props} />);

    const blocked = screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
    fireEvent.click(blocked);
    expect(onApprove).not.toHaveBeenCalled();

    rerender(<RequestQueueView {...props} queue={[{
      ...blockedRequest,
      dependencies: [{ ...blockedRequest.dependencies![0], state: 'ready', status: 'completed', outcome: 'succeeded', exit_code: 0 }],
    }]} />);
    fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
    expect(onApprove).toHaveBeenCalledWith('req-1', undefined, expect.any(AbortSignal));
  });

  it('disables Approve and fires no approval action while the daemon is not ready', () => {
    const onApprove = vi.fn();
    renderView(false, onApprove);

    const approve = screen.getByRole('button', { name: /^Approve/ }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);

    fireEvent.click(approve);
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('enables Approve and fires the approval action once the daemon is ready', () => {
    const onApprove = vi.fn();
    renderView(true, onApprove);

    const approve = screen.getByRole('button', { name: /^Approve/ }) as HTMLButtonElement;
    expect(approve.disabled).toBe(false);

    fireEvent.click(approve);
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith('req-1', undefined, expect.any(AbortSignal));
  });

  it('cancels a waiting approval by aborting its request, leaving no refusal behind', async () => {
    let received: AbortSignal | undefined;
    const onApprove = vi.fn((_id: string, _proof: unknown, signal: AbortSignal) => new Promise<void>((_resolve, reject) => {
      received = signal;
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    render(
      <RequestQueueView queue={[pendingRequest]} historyQueue={[]} outputs={{}} selectedRequestId="req-1" daemonReady
        instance={requestMainInstance} onApprove={onApprove} onReject={() => undefined} onRetry={() => undefined} onDismiss={() => undefined} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
    const cancel = await screen.findByRole('button', { name: 'Cancel' });
    expect((screen.getByRole('button', { name: /^Approve/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(cancel);
    expect(received?.aborted).toBe(true);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull());
    expect(screen.queryByText('Signing cancelled')).toBeNull();
    expect(screen.queryByText('Approval failed')).toBeNull();
    expect((screen.getByRole('button', { name: /^Approve/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('keeps a refused approval until the request moves past the revision it was refused at', async () => {
    const refusal = new ApiError('The reviewed content changed. The requester must submit a new revision of this request.', 422, null,
      { request: { lifecycle_revision: 3, status: 'pending' }, refusal: { reason: 'head_branch_moved', remedy: 'new_revision' } });
    const props = {
      historyQueue: [], outputs: {}, selectedRequestId: 'req-1', daemonReady: true, instance: requestMainInstance,
      onApprove: vi.fn(() => Promise.reject(refusal)), onReject: () => undefined, onRetry: () => undefined, onDismiss: () => undefined,
    };
    const { rerender } = render(<RequestQueueView {...props} queue={[pendingRequest]} />);
    fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
    const notice = await screen.findByText(refusal.message);
    expect(within(notice.closest('.detail-pane-notice') as HTMLElement).queryByRole('button', { name: 'Retry' })).toBeNull();

    rerender(<RequestQueueView {...props} queue={[{ ...pendingRequest, lifecycle_revision: 2, updated_at: 2 }]} />);
    expect(screen.queryByText(refusal.message)).not.toBeNull();

    rerender(<RequestQueueView {...props} queue={[{ ...pendingRequest, lifecycle_revision: 3, updated_at: 2 }]} />);
    expect(screen.queryByText(refusal.message)).not.toBeNull();

    rerender(<RequestQueueView {...props} queue={[{ ...pendingRequest, lifecycle_revision: 4, updated_at: 3 }]} />);
    await waitFor(() => expect(screen.queryByText(refusal.message)).toBeNull());
  });

  it('sends a signed approval to Settings when Touch ID is not set up', async () => {
    const onApprove = vi.fn(() => Promise.reject(new ApiError('Touch ID is not set up: enroll in Settings → Approvals.', 409, 'operator_signature_approval_key_required')));
    render(
      <RequestQueueView
        queue={[{ ...pendingRequest, approval_tier: 'signed' }]}
        historyQueue={[]}
        outputs={{}}
        selectedRequestId="req-1"
        daemonReady
        instance={requestMainInstance}
        onApprove={onApprove}
        onReject={() => undefined}
        onRetry={() => undefined}
        onDismiss={() => undefined}
      />,
    );
    const settingsLink = () => document.querySelector('a[href*="section=settings-approvals"]');
    expect(settingsLink()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
    await waitFor(() => expect(settingsLink()).not.toBeNull());
  });

  it('shows copied Description as read-only while keeping approval disabled', () => {
    const onApprove = vi.fn();
    renderView(true, onApprove, previewInstance);
    const approve = screen.getByRole('button', { name: /^Approve/ }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Reject' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('textbox', { name: 'Description' })).toBeNull();
    fireEvent.click(approve);
    expect(onApprove).not.toHaveBeenCalled();
  });

});

// Issue 672154b — an ungated merge lands through its requester's own merge
// commit: no human approves it, so it never offers approval and shows no approver.
describe('Ungated merge requests', () => {
  const ungated: MandibleRequest = { ...pendingRequest, id: 'req-u', approval_required: false, approval_tier: 'none' };
  const show = (queue: MandibleRequest[], historyQueue: MandibleRequest[]) => render(
    <RequestQueueView queue={queue} historyQueue={historyQueue} outputs={{}} selectedRequestId="req-u" daemonReady
      instance={requestMainInstance} onApprove={() => undefined} onReject={() => undefined}
      onRetry={() => undefined} onDismiss={() => undefined} />,
  );

  it('offers no approval while the admitted merge waits for its commit', () => {
    show([ungated], []);
    expect(screen.queryByRole('button', { name: /^Approve/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
  });

  it('shows a completed ungated merge in history without an approver or approval evidence', () => {
    show([], [{ ...ungated, status: 'completed', resolved_at: 2, approved_by_user_id: null, approver: null,
      merge_signature: { state: 'unverified', reason: 'signed by an agent key' } }]);
    expect(screen.queryByLabelText('Request attribution')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Approve/ })).toBeNull();
  });
});

describe('Request Description presentation', () => {
  for (const type of ['config-change', 'custody-transfer'] as const) {
    it(`renders multiline ${type} review text without Git fallback and sanitizes Markdown`, () => {
      render(<RequestQueueView queue={[{ ...pendingRequest, type,
        commit_message: '# Review this action\n\nPreserve the existing service.\n\n<script>window.bad=true</script>',
      }]} historyQueue={[]} outputs={{}} selectedRequestId="req-1" daemonReady instance={requestMainInstance}
        onApprove={vi.fn()} onReject={vi.fn()} onSelectedRequestChange={vi.fn()} />);
      expect(screen.getByRole('heading', { name: 'Review this action' })).toBeTruthy();
      expect(screen.getByText('Preserve the existing service.')).toBeTruthy();
      expect(document.querySelector('[aria-label="Request description"] script')).toBeNull();
    });
  }
});

describe('RequestQueueView persisted action expansion', () => {
  it('reveals the full payload behind a truncated one-line action preview', async () => {
    const body = 'A long review comment. '.repeat(30) + 'The complete final sentence.';
    const request = { ...pendingRequest, actions: [{ ...deferredAction, payload: { body }, outcome_detail: null }] };
    render(<RequestQueueView queue={[request]} historyQueue={[]} outputs={{}} selectedRequestId="req-1"
      daemonReady instance={requestMainInstance} onApprove={() => undefined} onReject={() => undefined} />);
    const preview = document.querySelector('.request-action-row__summary')!;
    expect(preview.textContent!.length).toBeLessThan(body.length);
    expect(document.querySelector('.request-action-row__detail')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand Add comment action' }));
    expect(document.querySelector('.request-action-row__detail')?.textContent).toBe(body);
  });

  it('restores normalized per-request expansion and preserves it through queue refetches', async () => {
    const storageKey = 'request-action-expanded:req-1';
    localStorage.setItem(storageKey, JSON.stringify(['action-1', 42, 'action-1']));
    const request = { ...pendingRequest, actions: [deferredAction] };
    const props = {
      historyQueue: [],
      outputs: {},
      selectedRequestId: 'req-1',
      daemonReady: true,
      onApprove: () => undefined,
      onReject: () => undefined,
      onRetry: () => undefined,
      onDismiss: () => undefined,
    };
    const { rerender } = render(<RequestQueueView {...props} queue={[request]} />);

    expect(await screen.findByText('Expanded action detail')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Add comment action' }));
    await waitFor(() => expect(localStorage.getItem(storageKey)).toBe('[]'));

    rerender(<RequestQueueView {...props} queue={[{ ...request, updated_at: 2 }]} />);
    expect(screen.queryByText('Expanded action detail')).toBeNull();
    expect(screen.getByRole('button', { name: 'Expand Add comment action' })).toBeTruthy();
    expect(localStorage.getItem(storageKey)).toBe('[]');
  });
});

describe('Approval review issue and action composition', () => {
  it('preserves reference and action destinations, completion details and saved disclosures', async () => {
    const titles: Record<string, string> = {
      'ref-9b1': 'Reference one with a title outside its ID',
      'ref-9b2': 'Reference two',
      'close-9b1': 'First completed issue',
      'close-9b2': 'Second completed issue',
    };
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (!input.startsWith('/api/spaces/resolve?')) throw new Error('no network in test');
      const ref = new URL(input, 'http://localhost').searchParams.get('ref')!.replace('issue:', '');
      return { ok: true, json: async () => ({ status: 'resolved', entity: { id: ref, short_id: ref, project_key: 'mandible', title: titles[ref] }, detail: { same_project: true } }) };
    }));
    const request: MandibleRequest = {
      ...pendingRequest,
      status: 'completed', exit_code: 0,
      issue_references: ['ref-9b1', 'ref-9b2'],
      issue_closures: ['close-9b1', 'close-9b2'],
      actions: ['close-9b1', 'close-9b2'].map((ref, index) => ({
        ...deferredAction, id: `layout-action-${index}`, kind: 'issue_close', state: 'applied',
        target_issue_ref: ref, ordinal: index, payload: {},
        outcome_detail: index === 0 ? 'Closed after the reviewed target changed.' : null,
      })),
    };
    const props = {
      queue: [], historyQueue: [request], outputs: {}, selectedRequestId: request.id,
      daemonReady: true, instance: requestMainInstance,
      onApprove: () => undefined, onReject: () => undefined, onRetry: () => undefined, onDismiss: () => undefined,
    };
    const view = render(<RequestQueueView {...props} />);
    fireEvent.click(screen.getByRole('tab', { name: 'References' }));
    await screen.findByText(titles['ref-9b1']);
    const references = within(screen.getByRole('tabpanel', { name: 'References' }));
    for (const ref of request.issue_references!) {
      references.getByRole('link', { name: new RegExp(titles[ref]) });
    }
    fireEvent.click(screen.getByRole('tab', { name: 'Actions on merge' }));
    const actions = within(screen.getByRole('tabpanel', { name: 'Actions on merge' }));
    for (const ref of request.issue_closures!) {
      await actions.findByRole('link', { name: new RegExp(titles[ref]) });
    }
    expect(screen.getAllByRole('button', { name: 'Expand Close issue action' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Expand Close issue action' }));
    expect(screen.getByText('Closed after the reviewed target changed.')).toBeTruthy();
    view.rerender(<RequestQueueView {...props} historyQueue={[{ ...request, updated_at: 2 }]} />);
    expect(screen.getByText('Closed after the reviewed target changed.')).toBeTruthy();
    view.unmount();
    render(<RequestQueueView {...props} />);
    expect(screen.getByRole('tab', { name: 'Actions on merge' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('Closed after the reviewed target changed.')).toBeTruthy();
  });
});

describe('Approval closure targets without recorded actions', () => {
  for (const field of ['issue_closures', 'issues'] as const) {
    it(`preserves ${field} closure links without assigning completion evidence`, async () => {
      const request = { ...pendingRequest, status: 'completed', exit_code: 0,
        issue_references: [], actions: [], [field]: ['legacy-9b1', 'legacy-9b2', 'legacy-9b1'] };
      render(<RequestQueueView queue={[]} historyQueue={[request]} outputs={{}}
        selectedRequestId={request.id} daemonReady instance={requestMainInstance}
        onApprove={() => undefined} onReject={() => undefined} />);
      fireEvent.click(screen.getByRole('tab', { name: 'Actions on merge' }));
      const panel = screen.getByRole('tabpanel', { name: 'Actions on merge' });
      expect(panel.querySelectorAll('a')).toHaveLength(2);
      expect(panel.querySelector('a')?.getAttribute('href')).toContain('legacy-9b1');
      expect(panel.querySelector('.request-action-row .shell-status')).toBeNull();
      expect(screen.queryByRole('switch')).toBeNull();

    });
  }
});

describe('Approval body reading position', () => {
  it('restores request and tab positions across A-to-B navigation and respects Console reading and tailing', async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function(this: HTMLElement) {
      return this.textContent?.includes('Tail append') ? 5000 : 2000;
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
    const nativeScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
    onTestFinished(() => {
      if (nativeScrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', nativeScrollTo);
      else delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value(this: HTMLElement, options: ScrollToOptions) {
      this.scrollTop = Math.max(0, Math.min(Number(options.top ?? this.scrollTop), this.scrollHeight - this.clientHeight));
      this.dispatchEvent(new Event('scroll'));
    } });
    const second = { ...pendingRequest, id: 'req-scroll-b', title: 'Second reading position' };
    const initialOutput = consoleOutputFromText('Initial console output');
    const readingOutput = appendConsoleOutput(initialOutput, '\nNew output while reading\n');
    const props = {
      queue: [pendingRequest, second], historyQueue: [], outputs: { 'req-1': initialOutput },
      selectedRequestId: 'req-1', daemonReady: true, instance: requestMainInstance,
      onApprove: () => undefined, onReject: () => undefined,
    };
    const view = render(<RequestQueueView {...props} />);
    const body = () => document.querySelector<HTMLDivElement>('.request-detail__body')!;
    body().scrollTop = 184;
    fireEvent.scroll(body());
    fireEvent.click(screen.getByRole('tab', { name: 'Diff' }));
    expect(body().scrollTop).toBe(0);
    body().scrollTop = 72;
    fireEvent.scroll(body());
    view.rerender(<RequestQueueView {...props} selectedRequestId={second.id} />);
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Info' }).getAttribute('aria-selected')).toBe('true'));
    expect(body().scrollTop).toBe(0);
    body().scrollTop = 39;
    fireEvent.scroll(body());
    view.rerender(<RequestQueueView {...props} />);
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Diff' }).getAttribute('aria-selected')).toBe('true'));
    expect(body().scrollTop).toBe(72);
    fireEvent.click(screen.getByRole('tab', { name: 'Info' }));
    expect(body().scrollTop).toBe(184);
    fireEvent.click(screen.getByRole('tab', { name: 'Console' }));
    expect(body().scrollTop).toBe(1700);
    body().scrollTop = 61;
    fireEvent.scroll(body());
    view.rerender(<RequestQueueView {...props} outputs={{ 'req-1': readingOutput }} />);
    expect(body().scrollTop).toBe(61);
    body().scrollTop = 1700;
    fireEvent.scroll(body());
    view.rerender(<RequestQueueView {...props} outputs={{ 'req-1': appendConsoleOutput(readingOutput, 'Tail append that grows the scroll range\n') }} />);
    expect(body().scrollHeight).toBe(5000);
    await waitFor(() => expect(body().scrollTop).toBe(4700));
  });
});

it('narrates no merge progress, and holds a reported conflict as a notice', () => {
  const executing = { ...pendingRequest, status: 'executing' };
  const props = { queue: [executing], historyQueue: [], selectedRequestId: 'req-1', daemonReady: true, instance: requestMainInstance,
    onApprove: () => undefined, onReject: () => undefined };
  const stages: Array<[string, boolean]> = [
    ['Executing merge command…\n', false],
    ['Request phase: \x1b[1mchecking git locks\x1b[0m...\n', false],
    ['Request phase: publishing approval-signed merge commit 0c1fd85; atomically advancing main...\n', false],
    ['CONFLICT (content): \x1b[31mmerge conflict\x1b[0m in a.ts\n', true],
    ['[hook: Compile agent instructions] Compiled agent projections.\n', true],
  ];
  let output = consoleOutputFromText('');
  const view = render(<RequestQueueView {...props} outputs={{}} />);
  for (const [chunk, conflicted] of stages) {
    output = appendConsoleOutput(output, chunk);
    view.rerender(<RequestQueueView {...props} outputs={{ 'req-1': output }} />);
    expect(Boolean(screen.queryByRole('status'))).toBe(conflicted);
  }
});

for (const savedOffset of [0, 184]) {
for (const settleBeforeTailEffect of [false, true]) {
it(`restores saved Console${savedOffset} when delayed output becomes reachable (settles before tail effect: ${settleBeforeTailEffect})`, async () => {
  localStorage.setItem('request-review-tab:req-1', '"console"');
  localStorage.setItem('request-review-scroll:req-1:console', String(savedOffset));
  const resizeCallbacks: Array<() => void> = [];
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) { resizeCallbacks.push(() => callback([], this as unknown as ResizeObserver)); }
    observe() {}
    disconnect() {}
    unobserve() {}
  });
  let outputReady = false;
  if (settleBeforeTailEffect) {
    const realHook = ScrollPersistence.usePersistedScrollPosition;
    vi.spyOn(ScrollPersistence, 'usePersistedScrollPosition').mockImplementation((ref, key) => {
      const pending = realHook(ref, key);
      useLayoutEffect(() => {
        if (outputReady) for (const notify of resizeCallbacks) notify();
      });
      return pending;
    });
  }
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function(this: HTMLElement) {
    return this.querySelector('.console-output') ? 2000 : 300;
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
  const props = { queue: [pendingRequest], historyQueue: [], outputs: {}, selectedRequestId: 'req-1',
    daemonReady: true, instance: requestMainInstance, onApprove: () => undefined, onReject: () => undefined };
  const view = render(<RequestQueueView {...props} />);
  const body = document.querySelector<HTMLDivElement>('.request-detail__body')!;
  expect(body.scrollTop).toBe(0);
  expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  outputReady = true;
  view.rerender(<RequestQueueView {...props} outputs={{ 'req-1': consoleOutputFromText('Long console output arrived after the saved reading position was loaded.') }} />);
  await waitFor(() => expect(body.scrollTop).toBe(savedOffset));
  expect(localStorage.getItem('request-review-scroll:req-1:console')).toBe(String(savedOffset));
  expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
});
}
}

it('follows the server action list through request events without reverting a newer local copy', async () => {
  const events = stubEventSource();
  const replies: Array<{ resolve(response: Response): void; reject(error: Error): void }> = [];
  vi.stubGlobal('fetch', vi.fn((input: string) => {
    if (!String(input).endsWith('/api/requests/req-1/actions')) return Promise.reject(new Error('no network in test'));
    return new Promise<Response>((resolve, reject) => replies.push({ resolve, reject }));
  }));
  const request: MandibleRequest = { ...pendingRequest, status: 'completed', exit_code: 0,
    actions: undefined, action_count: 3, issue_closures: ['close-loading'], issue_references: [],
    diff_summary: '', spec_content: '', output: '',
  };
  render(<RequestQueueView queue={[]} historyQueue={[request]} outputs={{}} selectedRequestId="req-1"
    daemonReady instance={requestMainInstance} onApprove={() => undefined} onReject={() => undefined} />);
  await waitFor(() => expect(replies).toHaveLength(1));
  expect(document.querySelectorAll('.request-action-row')).toHaveLength(1);
  expect(document.querySelector('.request-action-row a')?.getAttribute('href')).toContain('close-loading');
  const closure = (state: RequestAction['state'], updated_at: number, outcome_detail: string): RequestAction =>
    ({ ...deferredAction, kind: 'issue_close', target_issue_ref: 'close-loading', state, updated_at, outcome_detail });
  replies.shift()!.resolve(new Response(JSON.stringify({ actions: [closure('applied', 5, 'First outcome')] }), {
    headers: { 'content-type': 'application/json' },
  }));
  fireEvent.click(await screen.findByRole('button', { name: 'Expand Close issue action' }));
  await screen.findByText('First outcome');

  act(() => events.emit({ type: 'request:updated', data: { request: { id: 'req-1' } } }));
  await waitFor(() => expect(replies).toHaveLength(1));
  await act(async () => { replies.shift()!.reject(new Error('Refetch unavailable')); });
  expect(screen.getByText('First outcome')).toBeTruthy();
  await screen.findByText('Refetch unavailable');

  act(() => events.emit({ type: 'request:updated', data: { request: { id: 'req-1', actions: [closure('applied', 9, 'Newer outcome')] } } }));
  await screen.findByText('Newer outcome');
  expect(screen.queryByText('Refetch unavailable')).toBeNull();
  act(() => events.emit({ type: 'request:updated', data: { request: { id: 'req-1', actions: [closure('staged', 7, 'Older outcome')] } } }));
  expect(screen.getByText('Newer outcome')).toBeTruthy();
  expect(replies).toHaveLength(0);
});

it('rejects a malformed successful action response instead of confirming an empty list', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } })));
  const { getRequestActions } = await import('../ui/src/api');
  await expect(getRequestActions('req-1')).rejects.toThrow('did not contain an action list');
});

it('shares explicit panel availability without changing saved folding intent', async () => {
  localStorage.setItem('availability-fold', 'true');
  function Panel({ availability }: { availability: CollapsiblePanelAvailability }) {
    const [expanded, setExpanded] = usePersistedViewState('availability-fold', value => value === true, true);
    return <CollapsiblePanel title="Review panel" availability={availability} expanded={expanded}
      onExpandedChange={setExpanded} actions={<span>Known summary</span>}
      persistentContent={<span>Persistent content</span>}>
      <p>Known body</p>
    </CollapsiblePanel>;
  }
  const view = render(<Panel availability="unknown" />);
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByText('Known body')).toBeNull();
  expect(screen.queryByText('Persistent content')).toBeNull();
  expect(screen.queryByText('Known summary')).toBeNull();
  view.rerender(<Panel availability="unavailable" />);
  expect(screen.queryByText('Known summary')).toBeNull();
  expect(screen.queryByText('Known body')).toBeNull();
  expect(screen.queryByText('Persistent content')).toBeNull();
  expect(localStorage.getItem('availability-fold')).toBe('true');
  view.rerender(<Panel availability="available" />);
  expect(screen.getByRole('button', { name: 'Review panel' }).getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText('Known body')).toBeTruthy();
  expect(screen.getByText('Known summary')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Review panel' }));
  await waitFor(() => expect(localStorage.getItem('availability-fold')).toBe('false'));
  view.rerender(<Panel availability="unknown" />);
  view.rerender(<Panel availability="unavailable" />);
  view.rerender(<Panel availability="available" />);
  expect(screen.getByRole('button', { name: 'Review panel' }).getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByText('Known body')).toBeNull();
});

it('keeps unknown breakdown distinct from confirmed absence and available zero-file data', () => {
  const report: RequestChangeReport = {
    schema: 'mandible-auth-change-report@1', classifier_version: 'mandible-request-change-classifier@1',
    rules_version: 'mandible-request-change-rules@1', rename_similarity_percent: 50,
    comparison: { base_sha: 'a'.repeat(40), head_sha: 'b'.repeat(40), merge_base_sha: 'a'.repeat(40) },
    totals: { files: 0, additions: 0, deletions: 0, text_files: 0, binary_files: 0 }, files: [],
  };
  const view = render(<RequestChangeBreakdown requestId="availability-report" report={undefined} />);
  expect(screen.queryByText('Unavailable')).toBeNull();
  view.rerender(<RequestChangeBreakdown requestId="availability-report" report={null} />);
  expect(screen.getByText('Unavailable')).toBeTruthy();
  expect(screen.queryByRole('tablist', { name: 'Change breakdown view' })).toBeNull();
  view.rerender(<RequestChangeBreakdown requestId="availability-report" report={report} />);
  expect(screen.queryByText('Unavailable')).toBeNull();
  expect(screen.getByRole('tablist', { name: 'Change breakdown view' })).toBeTruthy();
  expect(screen.getByText('The reviewed commits contain no file changes.')).toBeTruthy();
});

for (const coverage of ['absent', 'empty', 'partial', 'wrong-reference', 'duplicate'] as const) {
  it('blocks approval with ' + coverage + ' prerequisite projection coverage', () => {
    const ready = { state: 'ready' as const, requested_id: 'spatial', request_id: 'spatial',
      status: 'completed' as const, outcome: 'succeeded' as const, exit_code: 0 };
    const projections = coverage === 'absent' ? undefined : coverage === 'empty' ? []
      : coverage === 'partial' ? [ready] : coverage === 'wrong-reference' ? [ready, { ...ready, requested_id: 'other' }]
        : [ready, { ...ready, requested_id: 'validation' }, { ...ready, requested_id: 'validation' }];
    const onApprove = vi.fn();
    render(<RequestQueueView queue={[{ ...pendingRequest, depends_on_ids: ['spatial', 'validation'], dependencies: projections }]}
      outputs={{}} selectedRequestId="req-1" daemonReady instance={requestMainInstance} onApprove={onApprove} />);
    const approve = screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    fireEvent.click(approve);
    expect(onApprove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('tab', { name: 'Prerequisites' }));
    const prerequisites = within(screen.getByRole('group', { name: 'Request prerequisites' }));
    expect(prerequisites.getAllByRole('button')).toHaveLength(2);
    expect(prerequisites.getByRole('button', { name: /^validation/ })).toBeTruthy();
  });
}

for (const history of [false, true]) {
  it('renders and navigates every prerequisite in ' + (history ? 'history' : 'queue') + ' while reconciling readiness', () => {
    const ids = ['spatial', 'validation', 'source', 'missing', 'ambiguous'];
    const states = ['ready', 'pending', 'failed', 'missing', 'ambiguous'] as const;
    const dependencies = ids.map((id, index) => ({ requested_id: id,
      request_id: index < 3 ? id : null, state: states[index],
      status: index === 0 ? 'completed' as const : index === 1 ? 'pending' as const : index === 2 ? 'failed' as const : null,
      outcome: index === 0 ? 'succeeded' as const : index === 2 ? 'failed' as const : null,
      exit_code: index === 0 ? 0 : null }));
    const request = { ...pendingRequest, status: history ? 'completed' : 'pending',
      depends_on_ids: ids, dependencies };
    const onNavigateRequest = vi.fn();
    const onSelectedRequestChange = vi.fn();
    const props = { outputs: {}, selectedRequestId: 'req-1', entityRef: 'req-1', daemonReady: true, instance: requestMainInstance,
      onNavigateRequest, onSelectedRequestChange };
    rememberEntityRoute('request', 'req-1', { id: 'req-1' });
    const view = render(<RequestQueueView {...props} queue={history ? [] : [request]} historyQueue={history ? [request] : []} />);
    const prerequisitesTab = () => screen.getByRole('tab', { name: 'Prerequisites' });
    expect(prerequisitesTab().textContent).toContain('1/5');
    fireEvent.click(prerequisitesTab());
    const popover = () => within(screen.getByRole('group', { name: 'Request prerequisites' }));
    const rows = popover().getAllByRole('button');
    const rowStates = () => popover().getAllByRole('button')
      .map(row => row.querySelector('.shell-status')?.getAttribute('aria-description'));
    expect(rows).toHaveLength(5);
    expect(rowStates()).toEqual(['Merged', 'Pending', 'Failed', 'Missing', 'Ambiguous']);
    if (!history) expect((screen.getByRole('button', { name: /^Approve/ }) as HTMLButtonElement).disabled).toBe(true);
    onSelectedRequestChange.mockClear();
    const updated = { ...request, dependencies: dependencies.map(dependency => ({ ...dependency,
      state: 'ready' as const, status: 'completed' as const, outcome: 'succeeded' as const,
      request_id: dependency.requested_id, exit_code: 0 })) };
    view.rerender(<RequestQueueView {...props} queue={history ? [] : [updated]} historyQueue={history ? [updated] : []} />);
    expect(onSelectedRequestChange).not.toHaveBeenCalled();
    expect(rowStates()).toEqual(Array(5).fill('Merged'));
    expect(prerequisitesTab().textContent).toContain('5/5');
    if (!history) expect((screen.getByRole('button', { name: /^Approve/ }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(popover().getByRole('button', { name: /^source/ }));
    expect(onSelectedRequestChange).toHaveBeenCalledWith('source');
    expect(onNavigateRequest).toHaveBeenCalledWith('source');
  });
}
