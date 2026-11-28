import { TrackedBriefingDisclosure, TrackedBriefingDocumentPanel } from './feedback/TrackedBriefingDocumentPanel';
import { NativeSelect } from '../components/shared/NativeSelect';
import { Icon } from '../components/icons/Icon';
import { type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AuthReviewRejectComposer, AuthReviewMarkdown, AuthReviewTextFile, AuthReviewDetachedDrafts, AuthReviewComments, AuthReviewCommentsButton, authReviewComparisonChoices, authReviewSelector,
  useAuthRequestReview, type AuthRequestReviewState } from './AuthRequestReview';
import { AuthReviewNarrative } from './AuthReviewNarrative';
import type { RequestReviewComment } from '../../../src/feedback/request-review';
import { ChangeList, type DiffTargetReady } from '../components/ChangeList';
import { ViewSidebar } from '../components/ViewSidebar';
import { VIEW_SIDEBAR_GEOMETRY } from '../view-sidebar-geometry';
import { IssuePill } from '../components/shared/IssuePill';
import { AttributionIdentity, IdentityEvidenceMark, type IdentityEvidence } from '../components/shared/DetailHeaderIdentity';
import { DetailPaneHeader } from '../components/shared/DetailPaneHeader';
import { appTip } from '../components/shared/AppHoverTips';
import { DetailPaneMenuTrigger } from '../components/shared/DetailPaneMenuTrigger';
import { DetailPaneModal } from '../components/shared/DetailPaneModal';
import { DetailPaneNotice } from '../components/shared/DetailPaneNotice';
import { DetailPaneShell } from '../components/shared/DetailPaneShell';
import { ContextualAction } from '../components/shared/ContextualAction';
import { EntityTimestamps } from '../components/shared/EntityTimestamps';
import { CollapsiblePanel } from '../components/shared/CollapsiblePanel';
import { DisclosureChevronIcon } from '../components/shared/DisclosureChevronIcon';
import { SidebarSearchFilterHeader } from '../components/shared/SidebarSearchFilterHeader';
import { IconTabList, type IconTab } from '../components/shared/IconTabList';
import { RequestListRow } from '../components/shared/RequestListRow';
import { SidebarItemBadge, SidebarItemRow } from '../components/shared/SidebarItemRow';
import { SidebarArrangedList, SidebarGroupBySection, useProjectLabels, useSidebarArrangement } from '../components/shared/SidebarArrangement';
import { useSidebarFold } from '../components/shared/sidebar-fold';
import type { SidebarReorderBinding } from '../components/shared/sidebar-order';
import { APPROVAL_DECLARATION } from '../types/entity-metadata';
import type { MarkdownPreviewPolicy } from '../components/markdown/preview';

import { linkifyResourceRefs as linkifyArtifactRefs } from '../resource-refs';
import { entityHref, shortRouteId, viewHref } from '../routing';
import { APPROVAL_SETTINGS_SECTION, approvalRefusal, approveTitle } from './auth-approval';
import { formatRelativeTime } from '../lib/format';
import { createCoalescedRefresh } from '../lib/coalesced-refresh';
import { renderInlineMarkdown, renderMarkdown, stripMarkdownText } from '../lib/markdown';
import { usePersistedScrollPosition } from '../hooks/usePersistedScrollPosition';
import { ConsoleOutput } from '../components/console/ConsoleOutput';
import { type ConsoleOutput as ConsoleOutputData, consoleOutputFromText, consoleRowCount, createConsoleFold } from '../components/console/console-output';
import { readPersistedViewState, writePersistedViewState, usePersistedViewState } from '../hooks/usePersistedViewState';
import { useAnchoredMenu } from '../hooks/useAnchoredMenu';
import { useLiveLoad } from '../app-shell';
import {
  fetchAuthHooks,
  cancelApprovalProof,
  canPerformOperation,
  getAuthRequestActions,
  getAuthRequestDetail,
  getAuthDiffFile,
  openAuthFileInEditor,
  changeAuthResponsibility,
  isApiErrorStatus,
  createAuthHook,
  setAuthRequestActionVeto,
  updateAuthHook,
  deleteAuthHook,
  type AuthRequestAction,
  type AuthHook,
  type AttributionReadProjection,
  type MergeSignatureClaim,
  type ApprovalTier,
  ApiError,
  type InstanceInfo,
  type ReadUserIdentity,
  authApprovalReview, type ShownAuthApproval,
} from '../api';
import { exhausted } from '../../../src/exhaustive';
import type { AuthConvergence } from '../../../src/types';
import {
  AUTH_REQUEST_TYPES,
  type AuthRequestType,
  describeHolds,
  isAuthDependencyReady,
  type IssueAccounting,
  type AuthChangeReport,
  type AuthDependencyProjection,
  type AuthExecutionAttempt,
  type CandidateAcceptanceProjection,
  type AuthPublicationBlocker,
  type ProtectedBaseAudit,
} from '../../../src/contracts';
import { AuthChangeBreakdown } from './AuthChangeBreakdown';
import { useEntityRoute } from '../hooks/useEntityRoute';
import { EntityRouteState, isUnopenedEntityRoute } from '../components/shared/EntityRouteState';
import { authChangeBreakdownStorageKey } from './auth-change-breakdown-state';
import { AUTH_TYPE_META, isFailedLikeStatus } from './auth-presentation';
import { ActivityIndicator, FadeText, StatusIndicator } from '@window-shell/react/indicators';
import { authState, relabel, STATES, stepState, type StatusEntry } from '../components/shared/status';
import { navigateAuthFile, navigateAuthReviewView, useAuthReviewNavigation, type AuthBreakdownSnapshot, type AuthReviewNavigation, type AuthReviewView } from './auth-review-navigation';

function TrackedReviewDocuments({ documents }: { documents: import('../../../src/contracts').TrackedBriefingDocument[] }) {
  return <ul>{documents.map(doc => <li key={`${doc.project_id}:${doc.path}`}>
    <TrackedBriefingDocumentPanel document={doc} showCommit />
  </li>)}</ul>;
}

const RETAINED_FINALIZED_AUTH_KEY = 'mandible.auth.retained-finalized-selection';

type AuthActionRetry =
  | { kind: 'approve'; proof?: ShownAuthApproval }
  | { kind: 'retry' }
  | { kind: 'veto'; action: AuthRequestAction; vetoed: boolean };

type AuthActionError = {
  message: string;
  code: string | null;
  retry: AuthActionRetry;
};

export type { AuthRequestType } from '../../../src/contracts';

export type AuthRequest = {
  id?: string;
  request_id?: string;
  session_id?: string | null;
  type?: AuthRequestType;
  title?: string;
  summary?: string;
  repo?: string;
  /** The registered project `repo` resolves to; none when it names no single project. */
  project_ids?: string[];
  base?: string;
  head?: string;
  base_branch?: string;
  head_branch?: string;
  merge_preflight_base_sha?: string | null;
  merge_effective_head_sha?: string | null;
  merge_head_sha?: string | null;
  merge_preflight_queue_fingerprint?: string | null;
  change_report?: AuthChangeReport | null;
  status?: string;
  state?: string;
  exit_code?: number | null;
  /** Issue cc8fe29 — why a `failed` execution failed. */
  failure_reason?: string | null;
  /** Issue cc8fe29 — every execution of this request, oldest first (detail route only). */
  execution_attempts?: AuthExecutionAttempt[];
  error?: string | null;
  output?: string;
  stats?: {
    files?: number;
    additions?: number;
    deletions?: number;
  };
  files_changed?: number;
  additions?: number;
  deletions?: number;
  /** The authored Description, using its historical signed-record key. */
  commit_message?: string;
  // Issue 7d64d8f — present when commit_message is the agent-authored
  // canonical change message the merge will commit verbatim.
  commit_message_digest?: string | null;
  spec_content?: string;
  diff_summary?: string;
  post_merge_handoff?: string | null;
  // Issue 8ae6b5f — where an explicit dirty policy moved protected-root
  // changes before submission; read-only.
  protected_root_dirty_action?: {
    policy: string;
    action: string;
    branch: string | null;
    worktree: string | null;
    stash: string | null;
    files: Array<{ status: string; path: string }>;
    message: string;
  } | null;
  issue_references?: string[] | null;
  issue_closures?: string[] | null;
  issue_accounting?: IssueAccounting | null;
  issue_ids?: string[] | null;
  created_at?: string | number;
  updated_at?: string | number;
  last_executed_at?: string | number | null;
  resolved_at?: number | string | null;
  depends_on_ids?: string[];
  dependencies?: AuthDependencyProjection[];
  requested_by_user_id?: string | null;
  requester_evidence_method?: string | null;
  requester_credential_id?: string | null;
  approved_by_user_id?: string | null;
  execution_evidence_id?: string | null;
  supersedes_request_id?: string | null;
  superseded_by_request_id?: string | null;
  lifecycle_events?: Array<{
    revision: number;
    event_type: string;
    snapshot_sha256: string;
    actor_user_id: string | null;
    reason: string | null;
    related_request_id: string | null;
  }>;
  requester?: ReadUserIdentity | null;
  approver?: ReadUserIdentity | null;
  execution_evidence?: AttributionReadProjection | null;
  merge_signature?: MergeSignatureClaim;
  approval_tier?: ApprovalTier;
  /** The lifecycle revision shown; approving sends it so the server approves only what was reviewed. */
  lifecycle_revision?: number | null;
  // Issue 7d83fe5 — runtime self-update acceptance of the current candidate.
  candidate_acceptance?: CandidateAcceptanceProjection | null;
  publication_blocker?: AuthPublicationBlocker | null;
  // Issue 117ba80 — protected-base commits that are neither Mandible merges nor operator-signed.
  base_audit?: ProtectedBaseAudit | null;
  action_count?: number;
  actions?: AuthRequestAction[];
  convergence?: AuthConvergence | null;
  [key: string]: unknown;
};

function requestPrerequisites(request: AuthRequest) {
  return (request.depends_on_ids ?? []).map(id => {
    const matches = (request.dependencies ?? []).filter(dependency => dependency.requested_id === id);
    const dependency = matches.length === 1 ? matches[0] : undefined;
    return { id, dependency, state: dependency?.state ?? 'unavailable', ready: isAuthDependencyReady(dependency) };
  });
}

function publicationBlockerTitle(blocker: AuthPublicationBlocker): string {
  switch (blocker.code) {
    case 'runtime_handoff_lock': return 'Runtime handoff blocks approval';
    case 'checkout_not_ready': return 'Checkout state blocks approval';
    case 'ownership_conflict': return 'Service ownership blocks approval';
    case 'unreadable_state': return 'Service state blocks approval';
    case 'missing_definition': return 'Service definition blocks approval';
    case 'starting': return 'Service startup blocks approval';
    default: return exhausted(blocker, 'Approval is blocked');
  }
}

type Prerequisite = ReturnType<typeof requestPrerequisites>[number];
type FindRequest = (id: string) => AuthRequest | undefined;

function AuthPrerequisiteItem({ prerequisite, findRequest, onSelect, row }: {
  prerequisite: Prerequisite;
  findRequest: FindRequest;
  onSelect: (id: string) => void;
  row?: boolean;
}) {
  const { id, dependency, state, ready } = prerequisite;
  const reference = dependency?.request_id ?? id;
  const known = findRequest(reference);
  const resolved = useEntityRoute('auth', known ? null : dependency?.request_id);
  const entity = resolved.status === 'resolved' ? resolved.entity : undefined;
  const shortId = known?.short_id ?? entity?.short_id;
  const short = typeof shortId === 'string' ? shortId : shortRouteId(reference);
  const title = known ? getAuthTitle(known) : typeof entity?.title === 'string' && entity.title ? entity.title : short;
  const stateLabel = ready ? 'Complete' : state[0].toUpperCase() + state.slice(1);
  const step = ready ? STATES.step.done : state === 'pending' ? STATES.step.waiting : STATES.step.failed;
  const tip = `${title} · ${stateLabel}`;
  if (row) return <AuthRequestRow request={{
    ...(known ?? entity), id: reference, title, status: dependency?.status ?? state,
  }} selected={false} onSelect={onSelect} showStatus unresolved={!dependency?.request_id} />;
  return <a className="issue-pill auth-prerequisites__pill" href={entityHref('auth', short)}
    aria-description={tip} {...appTip(tip)} onClick={event => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      onSelect(reference);
    }}><StatusIndicator entry={relabel(step, stateLabel)} display="icon" />
    <span className="issue-pill__id">{short}</span></a>;
}

function AuthPrerequisites({ request, findRequest, onSelect }: { request: AuthRequest; findRequest: FindRequest; onSelect: (id: string) => void }) {
  const prerequisites = requestPrerequisites(request);
  const hasOverflow = prerequisites.length > 3;
  const [showAll, setShowAll] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const open = hasOverflow && showAll;
  const menuStyle = useAnchoredMenu({ open, anchorRef: anchor, menuRef: menu, placement: 'bottom-start', onDismiss: () => setShowAll(false) });
  useLayoutEffect(() => {
    if (open) menu.current?.querySelector('button')?.focus({ preventScroll: true });
  }, [open]);
  if (!prerequisites.length) return null;
  return <div className="auth-prerequisites" role="group" aria-label="Request prerequisites">
    <span className="auth-prerequisites__icon" {...appTip('Prerequisites')}><Icon name="copyLink" size={14} /></span>
    {(hasOverflow ? prerequisites.slice(0, 2) : prerequisites).map(prerequisite =>
      <AuthPrerequisiteItem key={prerequisite.id} prerequisite={prerequisite} findRequest={findRequest} onSelect={onSelect} />)}
    {hasOverflow && <button type="button" ref={anchor} className="issue-pill auth-prerequisites__overflow"
      aria-label={`Show all ${prerequisites.length} prerequisites`} aria-haspopup="dialog" aria-expanded={open}
      onClick={() => setShowAll(!open)}>+{prerequisites.length - 2}</button>}
    {open && <div ref={menu} role="dialog" aria-label="Request prerequisites" popover="manual"
      className="sidebar-search-filter__panel sidebar-search-filter__panel--popover app-anchored-menu auth-prerequisites__popover" style={menuStyle}>
      {prerequisites.map(prerequisite => <AuthPrerequisiteItem key={prerequisite.id} prerequisite={prerequisite} findRequest={findRequest}
        onSelect={reference => { setShowAll(false); onSelect(reference); }} row />)}
    </div>}
  </div>;
}

type AuthQueueViewProps = {
  queue: AuthRequest[];
  historyQueue?: AuthRequest[];
  outputs: Record<string, ConsoleOutputData>;
  /** Known branch names per repo — used to detect stale entries whose branch was merged & deleted. */
  branchesByRepo?: Record<string, string[]>;
  selectedAuthId?: string | null;
  /** The ref of an `/auth/<ref>` path: the view selects and scrolls to the request it names. */
  entityRef?: string | null;
  reviewRouteParams?: Record<string, string>;
  reviewRouteActive?: boolean;
  sidebarHidden?: boolean;
  /**
   * Bug: 645f8a8 — daemon readiness gate. When false (daemon is rebuilding /
   * starting / not yet ready for normal mutations), the mutating action buttons
   * (Approve/Reject/Retry) are disabled and their handlers are blocked
   * so no mutation POST fires into a half-initialized daemon. Defaults to true.
   */
  daemonReady?: boolean;
  instance?: InstanceInfo | null;
  onSelectAuth?: (id: string | null) => void;
  /** Explicit row/filter navigation; passive selection updates only notify onSelectAuth. */
  onNavigateRequest?: (id: string | null) => void;
  onApprove: (requestId: string, proof?: ShownAuthApproval) => void | Promise<void>;
  onReject: (requestId: string, reason?: string) => void | Promise<void>;
  onRetry: (requestId: string) => void | Promise<void>;
  onRefreshAuthProjection?: (signal: AbortSignal) => Promise<void>;
  autoShowConsoleOnApproval?: boolean;
  autoReturnToAbstractOnSuccess?: boolean;
  retainFinalizedSelection?: boolean;
};

function getAuthId(request: AuthRequest): string {
  return request.id || request.request_id || '';
}

type AuthBodyProjection = Pick<AuthRequest, 'diff_summary' | 'spec_content' | 'output' | 'change_report' | 'actions'>;

function retainKnownAuthBody(request: AuthRequest, known?: AuthBodyProjection): AuthRequest {
  if (!known) return request;
  return {
    ...request,
    diff_summary: request.diff_summary === undefined ? known.diff_summary : request.diff_summary,
    spec_content: request.spec_content === undefined ? known.spec_content : request.spec_content,
    output: request.output === undefined ? known.output : request.output,
    change_report: request.change_report === undefined ? known.change_report : request.change_report,
    actions: request.actions === undefined ? known.actions : request.actions,
  };
}

function getAuthTitle(request: AuthRequest): string {
  return request.title || request.summary || 'Approval Request';
}

function getAuthStatus(request: AuthRequest): string {
  return request.status || request.state || 'pending';
}

function getAuthType(request: AuthRequest): AuthRequestType {
  return request.type ?? 'merge';
}

/** A request the daemon did not classify is shown as a courtesy approval, which claims nothing. */
function getApprovalTier(request: AuthRequest): ApprovalTier {
  return request.approval_tier ?? 'courtesy';
}

/**
 * What the request itself says about its approval, which outranks the execution
 * evidence's method; undefined leaves the evidence to that method.
 */
function approverEvidence(request: AuthRequest, signature: MergeSignatureClaim): IdentityEvidence | undefined {
  if (getApprovalTier(request) === 'courtesy') {
    if (!request.approver) return undefined;
    return {
      kind: 'exception',
      label: 'Courtesy approval',
      tip: "Not operator-verified: any process running as you can perform a courtesy approval through Mandible's local API.",
    };
  }
  switch (signature.state) {
    case 'verified':
      return { kind: 'seal', tip: 'The approval key signed this merge after a Touch ID match.' };
    case 'unverified':
      return {
        kind: 'exception',
        label: 'Signature not verified',
        tip: signature.reason ? `The merge signature did not verify: ${signature.reason}` : 'The merge signature did not verify.',
      };
    case 'none':
      return undefined;
  }
}

/** Returns true when the request type has meaningful diff stats to display. */
function typeHasDiffStats(type: AuthRequestType): boolean {
  return type === 'merge' || type === 'commit';
}

function getStats(request: AuthRequest): { files: number | null; additions: number | null; deletions: number | null } {
  const files = request.stats?.files ?? request.files_changed ?? null;
  const additions = request.stats?.additions ?? request.additions ?? null;
  const deletions = request.stats?.deletions ?? request.deletions ?? null;
  return { files, additions, deletions };
}

function formatNumber(value: number): string {
  return value.toLocaleString();
}

function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values.filter(Boolean)));
}

/** Parse [branch-name] prefix from commit message first line. */
function parseBranchTag(message: string): { branch: string | null; body: string } {
  const match = message.match(/^\[([^\]]+)\]\s*/);
  if (match) {
    return { branch: match[1], body: message.slice(match[0].length) };
  }
  return { branch: null, body: message };
}

function looksLikeBranchName(value: string): boolean {
  if (!value) return false;
  if (value === 'main' || value === 'master' || value === 'develop') {
    return true;
  }
  return /^(feature|fix|bugfix|hotfix|chore|release)\//.test(value);
}

const RESOLVED_LINGER_MS = 1500;

function getTimestampMs(value?: string | number | null): number | null {
  if (value == null) return null;
  if (typeof value === 'number') return value;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function getCreatedAtMs(request: AuthRequest): number | null {
  return getTimestampMs(request.created_at ?? null);
}

function getLastExecutedAtMs(request: AuthRequest): number | null {
  return getTimestampMs(request.last_executed_at ?? null);
}

function getResolvedAtMs(request: AuthRequest): number {
  const resolved = getTimestampMs(request.resolved_at ?? null);
  if (resolved != null) return resolved;
  const created = getCreatedAtMs(request);
  return created ?? Date.now();
}

/** Issue cc8fe29 — shown once a request has failed at least once or run more than once. */
function visibleExecutionAttempts(request: AuthRequest): AuthExecutionAttempt[] {
  const attempts = request.execution_attempts ?? [];
  return attempts.length > 1 || attempts.some((attempt) => attempt.result === 'failed') ? attempts : [];
}

function isHistoryStatus(status: string): boolean {
  return status === 'completed' || status === 'rejected' || status === 'withdrawn' || status === 'superseded'
    || status === 'returned' || status === 'dismissed' || status === 'error';
}

function isActiveApprovalStatus(status: string): boolean {
  return status === 'approved' || status === 'executing';
}

type AuthExecutionCallout = {
  text: string;
  spinner: boolean;
};

const MERGE_CONFLICT_MARKERS = ['merge conflict', 'conflicts remain', 'manual resolution'];
const MERGE_CONFLICT_CALLOUT: AuthExecutionCallout = { text: 'Merge needs attention in the terminal', spinner: false };
const PREPARING_CALLOUT: AuthExecutionCallout = { text: 'Preparing auth merge', spinner: true };
const AUTH_EXECUTION_PHASES: ReadonlyArray<{ markers: readonly string[]; callout: AuthExecutionCallout }> = [
  { markers: ['checking git locks'], callout: { text: 'Checking git lock state', spinner: true } },
  { markers: ['running merge preflight'], callout: { text: 'Running merge preflight checks', spinner: true } },
  { markers: ['reusing submit-time merge preflight'], callout: { text: 'Using submit-time merge check', spinner: true } },
  { markers: ['publishing approval-signed merge commit'], callout: { text: 'Publishing the signed merge commit', spinner: true } },
  { markers: ['signed merge complete', '[hook:'], callout: { text: 'Signed merge complete; running follow-up actions', spinner: true } },
];

/** The banner shows the latest phase the output has announced; a merge conflict holds it once reported. */
function advanceExecutionCallout(current: AuthExecutionCallout, line: string): AuthExecutionCallout {
  if (current === MERGE_CONFLICT_CALLOUT) return current;
  // eslint-disable-next-line no-control-regex
  const text = line.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').toLowerCase();
  if (MERGE_CONFLICT_MARKERS.some(marker => text.includes(marker))) return MERGE_CONFLICT_CALLOUT;
  return AUTH_EXECUTION_PHASES.find(phase => phase.markers.some(marker => text.includes(marker)))?.callout ?? current;
}

type ApprovalPhase = 'updating_candidate' | 'awaiting_signature';

function approvalPhaseLabel(phase: ApprovalPhase | undefined): string {
  switch (phase) {
    case 'updating_candidate': return 'Base moved; updating the merge…';
    case 'awaiting_signature': return 'Touch ID to approve. If the system sheet is not in front, click it.';
    default: return 'Checking the request…';
  }
}

function getStatusEntry(request: AuthRequest): StatusEntry {
  return authState(getAuthStatus(request), getAuthType(request));
}

/**
 * Issue 27241e6 — convergence is the second half of "delivered". `Completed`
 * on its own only says the merge landed; these three values say whether the
 * registered post-merge work has been confirmed.
 */
type ConvergenceSummary = AuthConvergence & {
  state: 'complete' | 'pending' | 'failed';
};

function getConvergence(request: AuthRequest): ConvergenceSummary | null {
  const raw = request.convergence;
  if (!raw || typeof raw !== 'object') return null;
  const state = (raw as { state?: unknown }).state;
  if (state !== 'complete' && state !== 'pending' && state !== 'failed') return null;
  return { ...raw, state, hooks: Array.isArray(raw.hooks) ? raw.hooks : [] };
}

const CONVERGENCE_STEP: Record<ConvergenceSummary['state'], StatusEntry> = {
  complete: STATES.step.done,
  pending: STATES.step.running,
  failed: STATES.step.failed,
};

function convergenceTitle(convergence: ConvergenceSummary): string {
  const hooks = convergence.hooks
    .map((hook) => {
      const name = hook.label || hook.hook_id || 'hook';
      const attempts = hook.attempts != null && hook.max_attempts != null
        ? ` (${hook.attempts}/${hook.max_attempts} attempts)`
        : '';
      return `${name}: ${hook.state ?? 'unknown'}${attempts}`;
    })
    .join('\n');
  const heading = convergence.state === 'complete'
    ? 'Merged and every registered post-merge hook succeeded.'
    : convergence.state === 'pending'
      ? 'Merged. Post-merge work or runtime verification is not yet confirmed.'
      : 'Merged. A required post-merge hook failed, so this machine is not live. Issue closures are withheld.';
  return hooks ? `${heading}\n\n${hooks}` : heading;
}

/** Issue 7d83fe5 — the step state of a pending runtime self-update's acceptance, which approval requires. */
const ACCEPTANCE_STEPS: Record<CandidateAcceptanceProjection['state'], StatusEntry> = {
  none: relabel(STATES.step.waiting, 'Package/runtime acceptance not run'),
  running: relabel(STATES.step.running, 'Package/runtime acceptance running'),
  passed: relabel(STATES.step.done, 'Package/runtime acceptance passed'),
  failed: relabel(STATES.step.failed, 'Package/runtime acceptance failed'),
  stale: relabel(STATES.step.warning, 'Package/runtime acceptance stale'),
};
const ACCEPTANCE_SCOPE = 'Checks the packaged app in an isolated instance. Installed upgrade qualification is separate.';
const ACCEPTANCE_SLOW_STEP = relabel(STATES.step.warning, 'Package/runtime acceptance passed, slower than expected');

function acceptanceStep(acceptance: CandidateAcceptanceProjection): StatusEntry {
  return acceptance.state === 'passed' && acceptance.warnings.length > 0 ? ACCEPTANCE_SLOW_STEP : ACCEPTANCE_STEPS[acceptance.state];
}

function acceptanceTip(acceptance: CandidateAcceptanceProjection, step: StatusEntry): string {
  return [step.label, ACCEPTANCE_SCOPE, acceptance.reason, ...acceptance.warnings].filter(Boolean).join(' ');
}

const acceptanceSeconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** The run's warnings and per-stage timings, for a run in progress, a failure, or a slow pass. */
function AcceptanceTimings({ acceptance }: { acceptance: CandidateAcceptanceProjection }) {
  return (
    <>
      {acceptance.warnings.length > 0 && (
        <ul className="auth-acceptance__warnings">
          {acceptance.warnings.map(warning => <li key={warning}>{warning}</li>)}
        </ul>
      )}
      {acceptance.phases.length > 0 && (
        <table className="auth-acceptance__phases">
          <tbody>
            {acceptance.phases.map(phase => (
              <tr key={phase.name} className={phase.status === 'failed' ? 'auth-acceptance__phase--failed' : undefined}>
                <th scope="row">{phase.name.replaceAll('_', ' ')}</th>
                <td><StatusIndicator entry={stepState(phase.status)} display="icon" /></td>
                <td>{phase.elapsed_ms === null ? '' : acceptanceSeconds(phase.elapsed_ms)}</td>
                <td>{phase.expected_ms === null ? '' : `expected ${acceptanceSeconds(phase.expected_ms)}`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function getInlineActionList(request: AuthRequest): AuthRequestAction[] | undefined {
  if (!Array.isArray(request.actions)) return undefined;
  if (request.actions.length === 0 && typeof request.action_count === 'number' && request.action_count > 0) return undefined;
  return request.actions;
}

function formatActionKind(kind: AuthRequestAction['kind']): string {
  switch (kind) {
    case 'comment_add': return 'Comment';
    case 'issue_close': return 'Close issue';
    case 'issue_keep_open': return 'Keep open';
    case 'worker_status_set': return 'Worker status';
    case 'label_add': return 'Add label';
    case 'label_rm': return 'Remove label';
    case 'checkpoint_add': return 'Checkpoint';
    case 'link_add': return 'Link issue';
    case 'briefing_group_promote': return 'Promote Briefing Base';
    case 'preview_teardown': return 'Discard preview';
    default:
      // Render rather than throw — a newer daemon must not blank this pane —
      // but bind to `never` so a new kind is a build error here, not a raw
      // enum string in the pane a human reads before approving a merge.
      return exhausted(kind, String(kind));
  }
}

function actionPayloadSummary(action: AuthRequestAction, preview = true): string {
  const payload = action.payload ?? {};
  const summarize = (value: string, limit: number) => preview ? truncateSummary(value, limit) : value;
  switch (action.kind) {
    case 'comment_add':
      return summarize(String(payload.body ?? ''), 180);
    case 'issue_close':
      return payload.reason_comment
        ? `Reason: ${summarize(String(payload.reason_comment), 160)}`
        : '';
    case 'issue_keep_open':
      return summarize(String(payload.remainder ?? ''), 180);
    case 'worker_status_set':
      return `Set to ${String(payload.value ?? '')}`;
    case 'label_add':
      return `Add ${String(payload.label ?? '')}`;
    case 'label_rm':
      return `Remove ${String(payload.label ?? '')}`;
    case 'checkpoint_add':
      return `Checkpoint ${String(payload.kind ?? '')}`;
    case 'link_add': {
      const target = String(payload.target ?? '');
      const type = payload.type ? ` as ${String(payload.type)}` : '';
      const note = payload.note ? `: ${summarize(String(payload.note), 120)}` : '';
      return `Link ${target}${type}${note}`;
    }
    case 'briefing_group_promote': {
      // The one staged action that mutates canonical Briefing Base state, so
      // the approver needs to read which bundle replaces which — not raw JSON.
      const proposal = String(payload.proposal_bundle_ref ?? '');
      const base = String(payload.expected_base_bundle_ref ?? '');
      const group = String(payload.group_ref ?? '');
      return `Promote ${proposal} to Base of ${group} (replacing ${base})`;
    }
    case 'preview_teardown':
      return String(payload.branch ?? '');
    default:
      return exhausted(action.kind, JSON.stringify(payload));
  }
}

function truncateSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1)).trim()}…`;
}

const DEFAULT_EXPANDED_ACTION_IDS: string[] = [];

function normalizeExpandedActionIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value.filter((item): item is string => typeof item === 'string')));
}

function AuthActionBundle({
  request,
  actions,
  inFlightActionIds,
  instance,
  onToggleVeto,
}: {
  request: AuthRequest;
  actions?: AuthRequestAction[];
  inFlightActionIds: Set<string>;
  instance?: InstanceInfo | null;
  onToggleVeto: (requestId: string, action: AuthRequestAction, vetoed: boolean) => void;
}): JSX.Element | null {
  const requestId = getAuthId(request);
  const repoId = request.repo ?? '';
  const [expandedActionIds, setExpandedActionIds] = usePersistedViewState(
    `auth-action-expanded:${requestId}`,
    normalizeExpandedActionIds,
    DEFAULT_EXPANDED_ACTION_IDS,
  );
  const [bundleExpanded, setBundleExpanded] = usePersistedViewState(
    `auth-action-bundle-expanded:${requestId}`,
    (value, defaults) => typeof value === 'boolean' ? value : defaults,
    true,
  );
  const expandedIds = useMemo(() => new Set(expandedActionIds), [expandedActionIds]);
  const status = getAuthStatus(request);
  const canVeto = status === 'pending';
  const actionRows = actions ?? [];
  const declaredClosures = request.issue_closures ?? request.issues;
  const unrecordedClosures = actionRows.length === 0 && Array.isArray(declaredClosures)
    ? uniqueStrings(declaredClosures.filter((ref): ref is string => typeof ref === 'string'))
    : [];
  const heldIssues = request.issue_accounting?.held ?? [];
  const conditionalHolds = (action: AuthRequestAction) => {
    if (action.kind !== 'issue_close' || action.payload?.when_released !== true) return null;
    const entry = heldIssues.find((issue) => issue.issue === action.target_issue_ref || issue.issue_id === action.target_issue_ref);
    return entry ? describeHolds(entry) : '';
  };

  if (actionRows.length === 0 && unrecordedClosures.length === 0 && heldIssues.length === 0) {
    return null;
  }

  const toggleExpanded = (actionId: string) => {
    setExpandedActionIds((prev) => {
      const next = new Set(prev);
      if (next.has(actionId)) next.delete(actionId);
      else next.add(actionId);
      return Array.from(next);
    });
  };

  return (
    <CollapsiblePanel
      title="Actions on merge"
      expanded={bundleExpanded}
      onExpandedChange={setBundleExpanded}
      className="auth-action-bundle"
    >
      <div className="auth-action-bundle__rows">
        {unrecordedClosures.map(ref => (
          <div key={ref} className="auth-action-row">
            <div className="auth-action-row__main">
              <div className="auth-action-row__top">
                <span className="auth-action-row__kind">Close issue</span>
                <IssuePill issueRef={ref} context={repoId} layout="compact-row" />
              </div>
            </div>
          </div>
        ))}
        {actions !== undefined && unrecordedClosures.length > 0 && (
          <div className="auth-action-row__summary">No action status recorded.</div>
        )}
        {actionRows.map((action) => {
          const vetoed = action.state === 'vetoed';
          const vetoBusy = inFlightActionIds.has(action.id);
          const canToggle = canVeto && (action.state === 'staged' || action.state === 'vetoed');
          const detail = action.outcome_detail || actionPayloadSummary(action, false);
          const canExpand = Boolean(detail) && (action.kind !== 'issue_close' || action.state !== 'staged');
          const expanded = canExpand && expandedIds.has(action.id);
          const holds = conditionalHolds(action);
          const kindLabel = holds === null ? formatActionKind(action.kind) : 'Closes when released';
          const summary = holds !== null ? holds || null : action.kind === 'issue_close' ? null : actionPayloadSummary(action);
          return (
            <div
              key={action.id}
              className={`auth-action-row auth-action-row--${action.state}${canExpand ? ' auth-action-row--expandable' : ''}${expanded ? ' auth-action-row--expanded' : ''}`}
              {...appTip(action.outcome_detail ?? undefined)}
            >
              <div className="auth-action-row__main">
                <div className="auth-action-row__top">
                  <span className="auth-action-row__kind">{kindLabel}</span>
                  <IssuePill issueRef={action.target_issue_ref} context={repoId} layout="compact-row" />
                  {summary && <span className="auth-action-row__summary" {...appTip(summary)}>{summary}</span>}
                </div>
                {expanded && detail && (
                  <div id={`auth-action-detail-${action.id}`} className="auth-action-row__detail">{detail}</div>
                )}
              </div>
              <div className="auth-action-row__controls">
                {canExpand && (
                  <button
                    type="button"
                    className="auth-action-row__expand"
                    aria-expanded={expanded}
                    aria-controls={`auth-action-detail-${action.id}`}
                    aria-label={`${expanded ? 'Collapse' : 'Expand'} ${kindLabel} action`}
                    onClick={() => toggleExpanded(action.id)}
                  >
                    <DisclosureChevronIcon expanded={expanded} size={13} />
                  </button>
                )}
                {action.state !== 'staged' && !canToggle && (
                  <StatusIndicator entry={STATES.action[action.state]} display="icon" />
                )}
                {canToggle && (
                  <button
                    type="button"
                    className={`auth-action-row__veto${vetoed ? ' auth-action-row__veto--on' : ''}`}
                    role="switch"
                    aria-checked={vetoed}
                    disabled={vetoBusy || !canPerformOperation(
                      instance,
                      'POST',
                      `/api/auth/request/${encodeURIComponent(requestId)}/actions/${encodeURIComponent(action.id)}/veto`,
                      { vetoed: !vetoed },
                    )}
                    onClick={() => onToggleVeto(requestId, action, !vetoed)}
                  >
                    {vetoBusy ? 'Saving' : vetoed ? 'Restore' : 'Veto'}
                  </button>
                )}
              </div>
            </div>
          );
        })}
        {heldIssues.filter((issue) => !issue.closes_by).map((issue) => {
          const holds = describeHolds(issue);
          return (
            <div key={issue.issue_id} className="auth-action-row auth-action-row--held">
              <div className="auth-action-row__main">
                <div className="auth-action-row__top">
                  <span className="auth-action-row__kind">Held open</span>
                  <IssuePill issueRef={issue.issue} context={repoId} layout="compact-row" />
                  <span className="auth-action-row__summary" {...appTip(holds)}>{holds}</span>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </CollapsiblePanel>
  );
}

/** Check if the request's head_branch no longer exists in the repo's known branches. */
function isBranchMerged(
  request: AuthRequest,
  branchesByRepo?: Record<string, string[]>,
): boolean {
  if (!branchesByRepo) return false;
  const repo = request.repo ?? '';
  const headBranch = request.head_branch ?? request.head ?? '';
  if (!repo || !headBranch) return false;
  const branches = branchesByRepo[repo];
  if (!branches || branches.length === 0) return false;
  return !branches.includes(headBranch);
}

function getRequestHash(request: AuthRequest): string {
  const id = getAuthId(request);
  return id ? id.slice(0, 8) : '';
}

function getStatusOrder(request: AuthRequest): number {
  const status = getAuthStatus(request);
  if (status === 'pending') return 0;
  if (status === 'approved' || status === 'executing') return 1;
  if (isFailedLikeStatus(status)) return 2;
  return 3;
}

function getSubmissionTimestampLabel(request: AuthRequest): string {
  const createdAtMs = getCreatedAtMs(request);
  const lastExecutedAtMs = getLastExecutedAtMs(request);
  const showLastAttempt =
    lastExecutedAtMs != null &&
    (createdAtMs == null || lastExecutedAtMs !== createdAtMs);

  const submissionLabel = createdAtMs != null
    ? formatRelativeTime(createdAtMs, { style: 'recent' })
    : 'unknown';
  const lastAttemptLabel = showLastAttempt && lastExecutedAtMs != null
    ? `last attempt: ${formatRelativeTime(lastExecutedAtMs, { style: 'recent' })}`
    : null;
  return lastAttemptLabel
    ? `${submissionLabel} · ${lastAttemptLabel}`
    : submissionLabel;
}

function getResolvedTimestampLabel(request: AuthRequest): string {
  const resolvedAtMs = getResolvedAtMs(request);
  return `resolved ${formatRelativeTime(resolvedAtMs, { style: 'recent' })}`;
}

function formatMetadataTimestamp(value?: string | number | null): string | null {
  const timestamp = getTimestampMs(value ?? null);
  if (timestamp == null) return null;
  return `${formatRelativeTime(timestamp, { style: 'recent' })} (${new Date(timestamp).toLocaleString()})`;
}

function getStringField(request: AuthRequest, field: string): string | null {
  const value = request[field];
  return typeof value === 'string' && value.trim() ? value : null;
}

function MetadataRow({ label, value }: { label: string; value: string | JSX.Element | null | undefined }): JSX.Element | null {
  if (value == null || value === '') return null;
  return (
    <div className="auth-detail-metadata__row">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

async function copyAuthText(value: string): Promise<void> {
  if (!value || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
  await navigator.clipboard.writeText(value);
}

type AuthDescriptionViewState = {
  descriptionExpanded: boolean;
  referencesExpanded: boolean;
};

const AUTH_DESCRIPTION_PREVIEW: MarkdownPreviewPolicy = { softBreaks: 'preserve' };
const MERGE_DESCRIPTION_PREVIEW: MarkdownPreviewPolicy = { softBreaks: 'preserve', sectionLabels: true };

const DEFAULT_AUTH_DESCRIPTION_VIEW_STATE: AuthDescriptionViewState = {
  descriptionExpanded: true,
  referencesExpanded: true,
};

function normalizeAuthDescriptionViewState(value: unknown, defaults: Readonly<AuthDescriptionViewState>): AuthDescriptionViewState {
  const stored = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  return {
    descriptionExpanded: typeof stored.descriptionExpanded === 'boolean' ? stored.descriptionExpanded : defaults.descriptionExpanded,
    referencesExpanded: typeof stored.referencesExpanded === 'boolean' ? stored.referencesExpanded : defaults.referencesExpanded,
  };
}

type AuthDetailView = Exclude<AuthReviewView, 'info'> | 'abstract';

function AuthRequestDetail({
  request,
  history,
  actionBundle,
  renderActions,
  onReject,
  onReturned,
  canWriteReview,
  executionOutput,
  notice,
  autoShowConsoleOnApproval = true,
  autoReturnToAbstractOnSuccess = true,
  navigation,
  restoredBreakdown,
  findPrerequisiteRequest,
  onSelectRequest,
}: {
  request: AuthRequest;
  findPrerequisiteRequest: FindRequest;
  onSelectRequest: (id: string) => void;
  history?: boolean;
  branchMerged?: boolean;
  actionBundle?: JSX.Element | null;
  renderActions: (review: AuthRequestReviewState, openCandidate: () => void, rejectButton: RefObject<HTMLButtonElement | null>) => JSX.Element | null;
  onReject: (id: string, reason: string) => void | Promise<void>;
  onReturned?: (signal: AbortSignal) => Promise<void>;
  canWriteReview: boolean;
  executionOutput?: ConsoleOutputData;
  notice?: JSX.Element | null;
  autoShowConsoleOnApproval?: boolean;
  autoReturnToAbstractOnSuccess?: boolean;
  navigation: AuthReviewNavigation;
  restoredBreakdown?: AuthBreakdownSnapshot;
}): JSX.Element {
  const authType = getAuthType(request);
  useLayoutEffect(() => {
    if (!restoredBreakdown) return;
    writePersistedViewState(authChangeBreakdownStorageKey(getAuthId(request)), restoredBreakdown.breakdown);
    for (const [key, position] of Object.entries(restoredBreakdown.itemOffsets)) writePersistedViewState(key, position);
  }, [restoredBreakdown]);
  const [descriptionView, setDescriptionView] = usePersistedViewState(
    `auth-description-view:${getAuthId(request)}`,
    normalizeAuthDescriptionViewState,
    DEFAULT_AUTH_DESCRIPTION_VIEW_STATE,
  );
  const normalizeDisclosure = (value: unknown, expanded: boolean) => typeof value === 'boolean' ? value : expanded;
  const [showSpec, setShowSpec] = usePersistedViewState(`auth-spec-expanded:${getAuthId(request)}`, normalizeDisclosure, false);
  const [showDirtyNote, setShowDirtyNote] = usePersistedViewState(`auth-protected-root-expanded:${getAuthId(request)}`, normalizeDisclosure, true);
  const [savedViewMode, setSavedViewMode] = usePersistedViewState<AuthDetailView>(
    `auth-review-tab:${getAuthId(request)}`,
    (value, defaults) => value === 'abstract' || value === 'console' || value === 'diff' || value === 'breakdown' ? value : defaults,
    autoShowConsoleOnApproval && getAuthStatus(request) === 'executing' ? 'console' : 'abstract',
  );
  const requestedView = navigation.view === 'info' ? 'abstract' : navigation.view ?? savedViewMode;
  const viewMode = requestedView === 'breakdown' && authType !== 'merge' ? 'abstract' : requestedView;
  const setViewMode = (view: AuthDetailView) => {
    setSavedViewMode(view);
    navigateAuthReviewView(getAuthId(request), view === 'abstract' ? 'info' : view);
  };
  const bodyRef = useRef<HTMLDivElement>(null);
  const [bodyElement, setBodyElement] = useState<HTMLDivElement | null>(null);
  const attachBody = useCallback((node: HTMLDivElement | null) => { bodyRef.current = node; setBodyElement(node); }, []);
  const targetToken = navigation.file ? `${getAuthId(request)}:${navigation.token}` : undefined;
  const targetReady = useRef<{ token: string; result: DiffTargetReady } | null>(null);
  const [unmatchedTarget, setUnmatchedTarget] = useState<string | null>(null);
  const hasConsoleReadingPosition = readPersistedViewState<number | null>(
    `auth-review-scroll:${getAuthId(request)}:console`,
    value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null,
    null,
  ) !== null;
  const scrollRestoring = usePersistedScrollPosition(bodyRef, `auth-review-scroll:${getAuthId(request)}:${viewMode}`, {
    initialPosition: viewMode === 'breakdown' ? restoredBreakdown?.outerOffset : undefined,
    target: viewMode === 'console' && !hasConsoleReadingPosition ? {
      token: `${getAuthId(request)}:console-tail`,
      resolve: () => bodyRef.current ? bodyRef.current.scrollHeight - bodyRef.current.clientHeight : null,
    } : viewMode === 'diff' && targetToken ? {
      token: targetToken,
      resolve: () => {
        if (targetReady.current?.token !== targetToken || !bodyRef.current) return null;
        if (targetReady.current.result.kind === 'unavailable') return 0;
        return bodyRef.current.scrollTop + targetReady.current.result.element.getBoundingClientRect().top - bodyRef.current.getBoundingClientRect().top - 8;
      },
    } : undefined,
  });
  useLayoutEffect(() => {
    const node = bodyRef.current;
    if (!node || !targetToken || viewMode !== 'diff') return;
    const update = () => node.style.setProperty('--auth-diff-target-scroll-space', `${Math.max(0, node.clientHeight - 8)}px`);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => { observer.disconnect(); node.style.removeProperty('--auth-diff-target-scroll-space'); };
  }, [targetToken, viewMode]);
  const [metadataOpen, setMetadataOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [responsibilityDialog, setResponsibilityDialog] = useState<Record<string, unknown> | null>(null);
  const [responsibilityReason, setResponsibilityReason] = useState('');
  const [responsibilityError, setResponsibilityError] = useState<string | null>(null);
  const [responsibilityBusy, setResponsibilityBusy] = useState(false);
  const openResponsibility = async () => {
    setResponsibilityError(null);
    try { setResponsibilityDialog(await getAuthRequestDetail(getAuthId(request))); }
    catch (error) { setResponsibilityError(error instanceof Error ? error.message : String(error)); }
  };
  const changeResponsibility = async (action: 'assume' | 'release' | 'withdraw') => {
    if (!responsibilityDialog) return;
    setResponsibilityBusy(true); setResponsibilityError(null);
    try {
      await changeAuthResponsibility(getAuthId(request), action, responsibilityDialog, responsibilityReason);
      setResponsibilityDialog(await getAuthRequestDetail(getAuthId(request)));
      setResponsibilityReason('');
    } catch (error) { setResponsibilityError(error instanceof Error ? error.message : String(error)); }
    finally { setResponsibilityBusy(false); }
  };
  const headerRef = useRef<HTMLElement>(null);
  const actionsTriggerRef = useRef<HTMLButtonElement>(null);
  const rejectButton = useRef<HTMLButtonElement>(null);
  const actionsMenuRef = useRef<HTMLDivElement>(null);
  const actionsMenuStyle = useAnchoredMenu({
    open: actionsOpen,
    anchorRef: actionsTriggerRef,
    menuRef: actionsMenuRef,
    onDismiss: () => setActionsOpen(false),
  });

  const commitMsg = typeof request.commit_message === 'string' ? request.commit_message : '';
  const canonicalDigest =
    typeof request.commit_message_digest === 'string' && request.commit_message_digest
      ? request.commit_message_digest
      : '';
  const isCanonicalMessage = canonicalDigest !== '' && commitMsg !== '';
  const specContent = typeof request.spec_content === 'string' ? request.spec_content : '';
  const dirtyAction = request.protected_root_dirty_action ?? null;
  const diffRaw = typeof request.diff_summary === 'string' ? request.diff_summary : '';

  const commitBranch = useMemo(() => isCanonicalMessage ? parseBranchTag(commitMsg).branch : null, [commitMsg, isCanonicalMessage]);
  const specHtml = useMemo(
    () => specContent ? linkifyArtifactRefs(renderMarkdown(specContent)) : '',
    [specContent],
  );
  const persistedOutput = typeof request.output === 'string' ? request.output : '';
  const consoleOutput = useMemo(
    () => executionOutput ?? consoleOutputFromText(persistedOutput),
    [executionOutput, persistedOutput],
  );
  const hasConsoleOutput = consoleRowCount(consoleOutput) > 0;

  const stats = getStats(request);
  const fullId = getAuthId(request);
  const status = getAuthStatus(request);
  const review = useAuthRequestReview(fullId, status, request.updated_at, request.lifecycle_revision, canWriteReview, onReject, onReturned);
  const [changeOrder, setChangeOrder] = usePersistedViewState<'narrative' | 'files'>(
    `auth-change-order:${fullId}`, value => value === 'files' ? 'files' : 'narrative', 'narrative',
  );
  const hasNarrative = !review.readOnly && review.data?.round.owner.auth_request_id === fullId && !!review.data.narrative;
  const narrativeOrder = hasNarrative && changeOrder === 'narrative' && !navigation.file
    && review.navigation?.comment.source.kind !== 'request_file';
  const description = review.data?.round.bindings.find(binding => binding.source.kind === 'request_description');
  const comparedVersion = review.data?.versions.find(version => version.id === review.target?.id);
  const historical = review.target?.kind === 'revision';
  const displayedDescription = historical ? comparedVersion?.description : description?.source.kind === 'request_description'
    ? description.source.text : request.commit_message;
  const changeReport = review.readOnly ? review.comparison : request.change_report;
  const revisionSelector = authReviewSelector(review, fullId, onSelectRequest, () => setViewMode('diff'));
  const selectFile = (index: number) => {
    const file = review.data?.narrative_report?.files[index];
    if (!file) return;
    review.setNavigation(null);
    review.clearSelection();
    setSavedViewMode('diff');
    navigateAuthReviewView(fullId, 'diff', { oldPath: file.old_path, newPath: file.new_path });
  };
  const selectComment = (comment: RequestReviewComment) => {
    if (review.readOnly) review.selectComparison();
    if (comment.source.kind === 'request_description') {
      setDescriptionView(current => ({ ...current, descriptionExpanded: true }));
      setViewMode('abstract');
    } else {
      if (comment.source.kind === 'request_narrative') setChangeOrder('narrative');
      setViewMode('diff');
    }
    review.setNavigation({ comment, token: crypto.randomUUID() });
  };
  const targetComment = review.navigation?.comment;
  const targetFile = targetComment?.source.kind === 'request_file' ? targetComment.source : undefined;
  const targetInventoryFile = targetFile && request.change_report?.files[targetFile.file_index];
  const commentTarget = targetInventoryFile && review.navigation ? {
    oldPath: targetInventoryFile.old_path, newPath: targetInventoryFile.new_path, navigationToken: review.navigation.token,
  } : undefined;
  const lineTarget = targetFile?.format === 'lines' && targetComment && targetComment.anchor.status !== 'detached' && review.navigation
    ? { side: targetFile.side, startLine: targetComment.anchor.start_offset + 1, endLine: targetComment.anchor.end_offset, token: review.navigation.token }
    : undefined;
  const statusEntry = getStatusEntry(request);
  const completedConvergence = status === 'completed'
    ? getConvergence(request)
    : null;
  const runtimeVerification = completedConvergence?.runtime_verification;
  const publicationBlocker = status === 'pending' ? request.publication_blocker ?? null : null;
  const acceptance = status === 'pending' ? request.candidate_acceptance ?? null : null;
  const acceptanceEntry = acceptance ? acceptanceStep(acceptance) : null;
  const acceptanceDetail = acceptance && (acceptance.state === 'failed' || acceptance.state === 'stale'
    || (acceptance.state === 'passed' && acceptance.warnings.length > 0));
  const baseAudit = status === 'pending' ? request.base_audit ?? null : null;
  const failedLike = isFailedLikeStatus(status);
  const foldExecutionCallout = useMemo(() => createConsoleFold(advanceExecutionCallout, PREPARING_CALLOUT), []);
  const executionCallout = status === 'executing' ? foldExecutionCallout(consoleOutput) : null;
  const showFailure = failedLike;
  const executionAttempts = visibleExecutionAttempts(request);
  const attemptLabel = executionAttempts.length > 1 ? `Attempt ${executionAttempts.length}` : null;
  const requestHash = getRequestHash(request);

  const baseBranch = request.base_branch ?? request.base;
  const headBranch = request.head_branch ?? request.head;
  const repoId = request.repo ?? '';
  const repoName = repoId.includes('/') && !looksLikeBranchName(repoId) && repoId.split('/').length === 2
    ? repoId.split('/')[1]
    : repoId;

  const sessionId = request.session_id;
  const structuredReferenceIds = request.issue_references;
  const referenceRefs = useMemo(
    () => uniqueStrings([
      ...(Array.isArray(structuredReferenceIds) ? structuredReferenceIds : []),
    ]),
    [structuredReferenceIds]
  );
  const canIssueLink = Boolean(repoId) && !looksLikeBranchName(repoId);

  const previousRequestIdRef = useRef<string | null>(null);
  const previousStatusRef = useRef<string | null>(null);
  useEffect(() => {
    const selectionChanged = previousRequestIdRef.current !== fullId;
    const previous = previousStatusRef.current;

    if (!navigation.view && !selectionChanged && autoShowConsoleOnApproval && status === 'executing' && previous !== 'executing') {
      setSavedViewMode('console');
    }
    if (!navigation.view && !selectionChanged && autoReturnToAbstractOnSuccess && status === 'completed'
      && previous !== null && isActiveApprovalStatus(previous)) {
      setSavedViewMode('abstract');
    }

    previousRequestIdRef.current = fullId;
    previousStatusRef.current = status;
  }, [autoReturnToAbstractOnSuccess, autoShowConsoleOnApproval, fullId, status]);


  const typeMeta = AUTH_TYPE_META[authType];
  const showDiffStats = typeHasDiffStats(authType);
  const hasStats = stats.files != null || stats.additions != null || stats.deletions != null;
  const statsSummary = showDiffStats && hasStats
    ? `${formatNumber(stats.files ?? 0)} files · +${formatNumber(stats.additions ?? 0)} -${formatNumber(stats.deletions ?? 0)}`
    : null;
  const shortRef = requestHash || 'unknown';
  const requester = request.requester ?? null;
  const requesterDisplayName = requester?.display_name
    ? /^(codex|claude(?: code)?)$/i.test(requester.display_name.trim())
      ? requester.display_name.toLowerCase().startsWith('codex') ? 'codex' : 'claude'
      : requester.display_name
    : null;
  const approver = request.approver ?? null;
  const latestLifecycle = request.lifecycle_events?.at(-1) ?? null;
  // A daemon that predates `merge_signature` sends nothing; absent evidence is
  // "none", never "verified".
  const approvalEvidence = approverEvidence(request, request.merge_signature ?? { state: 'none' });

  const createdAt = formatMetadataTimestamp(request.created_at ?? null);
  const lastExecutedAt = formatMetadataTimestamp(request.last_executed_at ?? null);
  const resolvedAt = formatMetadataTimestamp(request.resolved_at ?? null);
  const finalizedAt = formatMetadataTimestamp(request.finalized_at as string | number | null | undefined);
  const mergeSha = getStringField(request, 'merge_sha') ?? getStringField(request, 'merged_sha');
  const targetRepo = getStringField(request, 'target_repo_root');
  const closeActionsAfter = (callback: () => void) => {
    callback();
    setActionsOpen(false);
  };

  const modeTabs: readonly IconTab[] = [
    { id: 'abstract', label: 'Info', tooltip: 'Info', icon: <Icon name="info" size={18} /> },
    { id: 'console', label: 'Console', tooltip: 'Console', icon: <Icon name="terminal" size={18} /> },
    ...(authType === 'merge' ? [{ id: 'breakdown', label: 'Breakdown', tooltip: 'Breakdown', icon: <Icon name="workflow" size={18} /> }] : []),
    { id: 'diff', label: 'Diff', tooltip: 'Diff', icon: <Icon name="diff" size={18} /> },
  ];
  const subheader = (
    <>
      <div className="auth-detail__aux-left">
        <IconTabList
          ariaLabel="Approval request view"
          tabs={modeTabs}
          activeTab={viewMode}
          onActiveTabChange={(tab) => setViewMode(tab as AuthDetailView)}
          idPrefix="auth-detail"
          className="auth-detail__mode-tabs"
        />
      </div>
      <div className="auth-detail__action-strip">
        {renderActions(review, () => setViewMode('diff'), rejectButton)}
        <AuthReviewRejectComposer review={review} anchor={rejectButton} />
      </div>
    </>
  );

  const selectedDiffFile = commentTarget ?? navigation.file;
  const reviewedChanges = () => (
    <ChangeList
            files={changeReport?.files}
            expandFirst
            patch={authType === 'merge' || review.readOnly || changeReport ? undefined : diffRaw}
            emptyLabel={authType === 'merge' && request.change_report === null ? 'Change inventory unavailable' : undefined}
            scope={`auth:${getAuthId(request)}`}
            revision={changeReport?.comparison.head_sha}
            loadFile={(_file, index, signal) => getAuthDiffFile(fullId, index, signal,
              review.target?.kind === 'against' ? review.target.id : undefined, undefined, historical ? review.target?.id : undefined)}
            target={commentTarget ?? (navigation.file && targetToken ? { ...navigation.file, navigationToken: targetToken } : undefined)}
            lineTarget={lineTarget}
            openInEditor={authType === 'merge' && request.head_branch ? path => openAuthFileInEditor(fullId, path) : undefined}
            renderFileStatus={file => {
              const status = review.readOnly ? null : review.drafts.fileStatus(file.new_path);
              const label = status === 'conflict' ? 'Draft conflict' : status === 'draft' ? 'Review draft' : file.operator_edited ? 'Operator edit' : null;
              return label && <span className="change-list__badge">{label}</span>;
            }}
            renderTextFile={(file, pair, index, view) => <AuthReviewTextFile review={review} pair={pair} index={index} view={view}
              headerControls={selectedDiffFile ? selectedDiffFile.oldPath === file.old_path && selectedDiffFile.newPath === file.new_path : index === 0} />}
            contentReady={review.readOnly ? Boolean(review.comparison) || !comparedVersion?.head : authType === 'merge'
              ? request.change_report !== undefined : request.diff_summary !== undefined}
            onTargetReady={(token, result) => {
              if (token === commentTarget?.navigationToken && result.kind === 'file') {
                result.element.scrollIntoView({ block: 'nearest' });
                return;
              }
              if (token !== targetToken) return;
              targetReady.current = { token, result };
              setUnmatchedTarget(result.kind === 'unavailable' ? token : null);
              scrollRestoring.resolveTarget();
            }}
            ariaLabel="Approval request changes"
          />
  );

  const overlays = (
    <DetailPaneModal
      open={metadataOpen}
      onClose={() => setMetadataOpen(false)}
      titleId="auth-metadata-title"
      title="Approval metadata"
      closeLabel="Close auth metadata"
      excludeAboveRef={headerRef}
      scrollOwnerSelector=".auth-detail"
      scrollLockClassName="auth-detail--metadata-open"
      className="auth-detail__metadata-modal"
      panelClassName="auth-detail__metadata-panel"
    >
      <dl className="auth-detail-metadata__content">
        <MetadataRow
          label="Full request id"
          value={(
            <button
              type="button"
              className="auth-detail-metadata__copy"
              onClick={() => void copyAuthText(fullId)}
            >
              {fullId || 'unknown'}
            </button>
          )}
        />
        <MetadataRow label="Status" value={status} />
        <MetadataRow label="Type" value={authType} />
        <MetadataRow label="Repo" value={repoId || null} />
        <MetadataRow label="Head branch" value={headBranch ?? null} />
        <MetadataRow label="Base branch" value={baseBranch ?? null} />
        <MetadataRow label="Created" value={createdAt} />
        <MetadataRow label="Updated" value={formatMetadataTimestamp(request.updated_at ?? null)} />
        <MetadataRow label="Last executed" value={lastExecutedAt} />
        <MetadataRow label="Resolved" value={resolvedAt} />
        <MetadataRow label="Requester evidence" value={request.requester_evidence_method ?? null} />
        <MetadataRow label="Requester credential" value={request.requester_credential_id ?? null} />
        <MetadataRow label="Requester" value={requester?.display_name ?? request.requested_by_user_id ?? null} />
        {request.merge_effective_head_sha && <>
          <MetadataRow label="Requester verification commit" value={request.merge_head_sha ?? null} />
          <MetadataRow label="Frozen change edit" value={request.merge_effective_head_sha} />
        </>}
        <MetadataRow label="Approver" value={approver?.display_name ?? request.approved_by_user_id ?? null} />
        <MetadataRow label="Execution evidence" value={request.execution_evidence?.evidence_method ?? null} />
        <MetadataRow label="Lifecycle revision" value={latestLifecycle ? String(latestLifecycle.revision) : null} />
        <MetadataRow label="Revision digest" value={latestLifecycle?.snapshot_sha256 ?? null} />
        <MetadataRow label="Lifecycle actor" value={latestLifecycle?.actor_user_id ?? null} />
        <MetadataRow label="Lifecycle reason" value={latestLifecycle?.reason ?? null} />
        <MetadataRow label="Supersedes request" value={request.supersedes_request_id ?? null} />
        <MetadataRow label="Superseded by request" value={request.superseded_by_request_id ?? null} />
        <MetadataRow label="Merge SHA" value={mergeSha} />
        <MetadataRow label="Finalized" value={finalizedAt} />
        <MetadataRow label="Session" value={sessionId ?? null} />
        <MetadataRow label="Target repo" value={targetRepo} />
      </dl>
    </DetailPaneModal>
  );

  const headerState = (
            <>
              <StatusIndicator entry={statusEntry} display="state" />
              {completedConvergence && (
                <StatusIndicator entry={relabel(CONVERGENCE_STEP[completedConvergence.state], convergenceTitle(completedConvergence))} display="icon" />
              )}
              {acceptance && acceptanceEntry && <StatusIndicator entry={relabel(acceptanceEntry, acceptanceTip(acceptance, acceptanceEntry))} display="icon" />}
              {baseAudit?.status === 'unexpected' && (
                <StatusIndicator entry={relabel(STATES.step.warning, 'Unexpected base history')} display="icon" />
              )}
              {attemptLabel && <span className="attempt-tag">{attemptLabel}</span>}
            </>
  );
  const headerMetadata = (
            <div className="auth-detail__secondary-metadata">
              <div className="auth-detail__subtitle">
                <span className="auth-detail__primary-metadata">
                  {statsSummary && <span>{statsSummary}</span>}
                  <EntityTimestamps
                    createdAt={request.created_at}
                    updatedAt={request.updated_at}
                    createdBy={requesterDisplayName}
                  />
                </span>
                <div className="auth-detail__subtitle-line">
                  <span className="auth-detail__branch-meta">
                    {typeMeta.label.toLowerCase()}
                    {(headBranch && baseBranch) ? (
                      <>
                        {' · '}<code>{headBranch}</code>{' \u2192 '}<code>{baseBranch}</code>
                      </>
                    ) : commitBranch ? (
                      <>{' · '}<code>{commitBranch}</code></>
                    ) : null}
                  </span>
                  <AuthPrerequisites request={request} findRequest={findPrerequisiteRequest} onSelect={onSelectRequest} />
                </div>
              </div>
              {(approver || approvalEvidence) && (
                <div className="auth-detail__attribution" aria-label="Approval attribution">
                  {approver ? (
                    <div>
                      Approved by{' '}
                      <AttributionIdentity
                        display={approver.display_name}
                        user={approver}
                        attribution={request.execution_evidence}
                        source="auth_queue"
                        evidence={approvalEvidence}
                      />
                    </div>
                  ) : approvalEvidence && <IdentityEvidenceMark evidence={approvalEvidence} />}
                </div>
              )}
            </div>
  );

  return (
    <DetailPaneShell
      headerPlacement="frame"
      className={`auth-detail__pane auth-detail-pane${history ? ' auth-detail-pane--history' : ''}`}
      headerClassName="auth-detail__header"
      headerPrimaryClassName="auth-detail__header-primary"
      subheaderClassName="auth-detail__aux-header"
      bodyRef={attachBody}
      bodyClassName={`auth-detail__body${viewMode === 'console' ? ' auth-detail__body--console' : ''}`}
      headerRef={headerRef}
      subheader={subheader}
      notice={<>
        {notice}
        {review.error && !review.rejecting &&
          <DetailPaneNotice density="compact" severity="error">{review.error}</DetailPaneNotice>}
        {review.data?.returned && <DetailPaneNotice severity={review.data.returned.delivered ? 'info' : 'warning'}
          density="compact" title={review.data.returned.delivered ? 'Review delivered' : 'Review notice undelivered'}>
          {review.data.returned.reason}
        </DetailPaneNotice>}
        {runtimeVerification && (
          <DetailPaneNotice severity="info" density="compact" title="Update verification is pending">
            {runtimeVerification.reason}
          </DetailPaneNotice>
        )}
        {viewMode === 'diff' && targetToken && unmatchedTarget === targetToken && (
          <DetailPaneNotice severity="warning" density="compact">
            This request has no captured change matching the selected before/after paths.
          </DetailPaneNotice>
        )}
      </>}
      overlays={overlays}
      header={(
        <DetailPaneHeader
          {...(revisionSelector
            ? { variant: 'versioned', state: headerState, selector: revisionSelector, supportingMetadata: headerMetadata } as const
            : { variant: 'standard', status: headerState, secondaryMetadata: headerMetadata } as const)}
          identity={{
            entityLabel: repoName,
            displayRef: shortRef,
            canonicalRef: fullId,
            copyRef: `auth:${shortRef}`,
            copyLabel: `Copy auth:${shortRef}`,
            link: { entity: 'auth', ref: shortRef },
          }}
          title={<span dangerouslySetInnerHTML={{
            __html: linkifyArtifactRefs(renderInlineMarkdown(getAuthTitle(request))),
          }} />}
          actions={(
            <div className="auth-detail__header-actions">
              <AuthReviewCommentsButton review={review} />
              <DetailPaneMenuTrigger
                buttonRef={actionsTriggerRef}
                label="Approval actions"
                expanded={actionsOpen}
                onClick={() => setActionsOpen((open) => !open)}
              />
              {actionsOpen && (
                <div
                  ref={actionsMenuRef}
                  className="auth-detail__actions-menu app-anchored-menu"
                  role="menu"
                  popover="manual"
                  style={actionsMenuStyle}
                >
                  <button
                    type="button"
                    className="auth-detail__actions-item"
                    role="menuitem"
                    onClick={() => closeActionsAfter(() => setMetadataOpen(true))}
                  >
                    Show metadata
                  </button>
                  <button type="button" className="auth-detail__actions-item" role="menuitem"
                    onClick={() => closeActionsAfter(() => { void openResponsibility(); })}>Responsibility</button>
                  {(viewMode === 'abstract' || viewMode === 'diff') && <button type="button" className="auth-detail__actions-item"
                    role="menuitemcheckbox" aria-checked={review.showSource} onClick={() => closeActionsAfter(
                      () => review.setShowSource(shown => !shown),
                    )}>Show source</button>}
                  {(viewMode === 'abstract' || viewMode === 'diff') && review.activeFile?.format === 'lines' && review.activeDraft && !review.activeDraft.editing &&
                    <button type="button" className="auth-detail__actions-item" role="menuitem"
                      onClick={() => closeActionsAfter(() => {
                        review.setNavigation(null);
                        review.clearSelection();
                        review.activeDraft?.toggle();
                      })}>Edit</button>}
                  {(viewMode === 'abstract' || viewMode === 'diff') && review.activeDraft?.edited &&
                    <button type="button" className="auth-detail__actions-item" role="menuitem"
                      disabled={review.activeDraft.busy || review.activeDraft.writeConflict}
                      onClick={() => closeActionsAfter(() => review.activeDraft?.revert())}>Discard edits</button>}
                  {review.available && review.drafts.detached.map(draft =>
                    <button key={draft.path} type="button" className="auth-detail__actions-item" role="menuitem"
                      disabled={draft.busy || draft.writeConflict}
                      onClick={() => closeActionsAfter(draft.revert)}>Discard edits to {draft.path}</button>)}
                  {revisionSelector && review.target?.kind !== 'revision' && authReviewComparisonChoices(review, fullId).map(choice =>
                    <button key={choice.value} type="button" className="auth-detail__actions-item"
                      role="menuitemradio" aria-checked={(review.target?.id ?? '') === choice.value}
                      onClick={() => closeActionsAfter(() => {
                        review.selectComparison(choice.value ? { kind: 'against', id: choice.value } : undefined);
                        setViewMode('diff');
                      })}>Compare with {choice.label}</button>)}
                </div>
              )}
            </div>
          )}
          actionsLabel="Approval header actions"
        />
      )}
    >
        {showFailure && (
          <div className={`auth-failure${status === 'expired' ? ' auth-failure--expired' : ''}`}>
            <div className="auth-failure__header">
              <span className="auth-failure__title">
                {status === 'expired'
                  ? 'Expired'
                  : status === 'needs_rebase'
                    ? 'Needs rebase'
                    : 'Failed'}
              </span>
              {request.exit_code != null && request.exit_code !== 0 && (
                <span className="auth-failure__code">Exit {request.exit_code}</span>
              )}
            </div>
            <p className="auth-failure__summary">
              {status === 'expired'
                ? 'Expired without a response.'
                : status === 'needs_rebase'
                  ? 'Another auth merge changed the target branch; rebase and retry this request.'
                  : request.failure_reason}
            </p>
          </div>
        )}

        {executionAttempts.length > 0 && (
          <section className="auth-executions" aria-label="Executions">
            <h3 className="auth-executions__title">Executions</h3>
            <ol className="auth-executions__list">
              {executionAttempts.map((attempt) => (
                <li
                  key={attempt.revision}
                  className={`auth-executions__item auth-executions__item--${attempt.result}`}
                >
                  <span className="auth-executions__result">
                    {attempt.result === 'failed' ? 'Failed' : 'Succeeded'}
                    {attempt.exit_code != null && attempt.exit_code !== 0 ? ` (exit ${attempt.exit_code})` : ''}
                  </span>
                  <span className="auth-executions__time">{formatMetadataTimestamp(attempt.occurred_at)}</span>
                  {attempt.failure_reason && (
                    <span className="auth-executions__reason">{attempt.failure_reason}</span>
                  )}
                </li>
              ))}
            </ol>
          </section>
        )}

        {publicationBlocker && (
          <div className="auth-failure" role="status">
            <strong>{publicationBlockerTitle(publicationBlocker)}</strong>
            <p className="auth-failure__summary">{publicationBlocker.message}</p>
          </div>
        )}
        {acceptance && acceptanceDetail && (
          <div className={`auth-failure${acceptance.state === 'failed' ? '' : ' auth-failure--expired'}`}>
            <div className="auth-failure__header">
              <span className="auth-failure__title">{acceptanceEntry?.label}</span>
            </div>
            {acceptance.reason && <p className="auth-failure__summary">{acceptance.reason}</p>}
            <AcceptanceTimings acceptance={acceptance} />
          </div>
        )}

        {baseAudit && (baseAudit.status === 'unexpected' || baseAudit.status === 'error') && (
          <div className="auth-failure auth-failure--expired">
            <div className="auth-failure__header">
              <span className="auth-failure__title">
                {baseAudit.status === 'unexpected' ? `Unexpected history on ${baseBranch ?? 'the base'}` : 'Base history check failed'}
              </span>
            </div>
            {baseAudit.status === 'error' ? (
              <p className="auth-failure__summary">{baseAudit.error}</p>
            ) : (
              <>
                <p className="auth-failure__summary">
                  These commits on the base are neither recorded Mandible merges nor signed by an operator signer.
                </p>
                {baseAudit.unexpected.map((commit) => (
                  <p key={commit.sha} className="auth-failure__summary">
                    {commit.sha.slice(0, 10)} {commit.subject} — {commit.signer ? `signed by ${commit.signer}` : 'unsigned'}
                  </p>
                ))}
                {baseAudit.missing_merges.map((sha) => (
                  <p key={sha} className="auth-failure__summary">
                    {sha.slice(0, 10)} — recorded Mandible merge no longer in the branch history
                  </p>
                ))}
                {baseAudit.truncated && (
                  <p className="auth-failure__summary">Only the newest {baseAudit.checked_commits} commits were checked.</p>
                )}
              </>
            )}
          </div>
        )}

        {executionCallout && (
          <div className="auth-execution-callout">
            {executionCallout.spinner && <ActivityIndicator />}
            <span className="auth-execution-callout__text">
              {executionCallout.text}
            </span>
          </div>
        )}

        {viewMode === 'console' ? (
          <div id="auth-detail-panel-console" role="tabpanel" aria-labelledby="auth-detail-tab-console" className="auth-detail__console-view">
            {hasConsoleOutput ? (
              <ConsoleOutput key={fullId} output={consoleOutput} scroller={bodyElement} holdFollow={scrollRestoring.current} />
            ) : (
              <div className="auth-detail__console-empty">No console output.</div>
            )}
          </div>
        ) : (
        <>
        {viewMode === 'diff' ? (
          <div id="auth-detail-panel-diff" role="tabpanel" aria-labelledby="auth-detail-tab-diff" style={targetToken ? { paddingBottom: 'var(--auth-diff-target-scroll-space, 0px)' } : undefined}>
          {!historical && comparedVersion && comparedVersion.description !== request.commit_message &&
            <AuthReviewMarkdown review={review} value={commitMsg} comparison={comparedVersion.description ?? ''} label="Description comparison" />}
          {review.comparisonError && <DetailPaneNotice severity="error" density="compact" title="Revision comparison unavailable">
            {review.comparisonError}
          </DetailPaneNotice>}
          {!review.readOnly && <AuthReviewDetachedDrafts review={review} />}
          {!review.readOnly && review.data?.tracked_groups?.length ? (
            <section aria-label="Briefing groups">
              {review.data.tracked_groups.map(group => (
                <TrackedBriefingDisclosure key={group.group_id} title={group.name}>
                  <ul>{group.members.flatMap(member => member.file_indexes.map(index => (
                    <li key={`${member.project_id}:${member.path}:${index}`}>
                      <button type="button" onClick={() => {
                        const file = request.change_report?.files[index];
                        if (file) {
                          review.setNavigation(null);
                          review.clearSelection();
                          navigateAuthReviewView(fullId, 'diff', { oldPath: file.old_path, newPath: file.new_path });
                        }
                      }}>{member.path}</button>
                    </li>
                  )))}</ul>
                  <TrackedReviewDocuments documents={group.documents} />
                </TrackedBriefingDisclosure>
              ))}
            </section>
          ) : null}
          {!review.readOnly && review.data?.tracked_group_history?.map(receipt => (
            <TrackedBriefingDisclosure key={receipt.round_id} title={`Briefing groups · review ${receipt.revision}`}>
              {receipt.groups.map(group => <section key={group.group_id} aria-label={group.name}>
                <h4>{group.name}</h4>
                <TrackedReviewDocuments documents={group.documents} />
              </section>)}
            </TrackedBriefingDisclosure>
          ))}
          {hasNarrative && <div className="auth-review__side" role="group" aria-label="Change order">
            <button type="button" aria-pressed={narrativeOrder} onClick={() => {
              review.setNavigation(null);
              review.clearSelection();
              setChangeOrder('narrative');
              if (navigation.file) setViewMode('diff');
            }}>Narrative order</button>
            <button type="button" aria-pressed={!narrativeOrder} onClick={() => {
              review.setNavigation(null);
              review.clearSelection();
              setChangeOrder('files');
            }}>File order</button>
          </div>}
          {narrativeOrder
            ? <AuthReviewNarrative key={review.data!.round.id} id={fullId} review={review} onFile={selectFile} />
            : reviewedChanges()}
          </div>
      ) : viewMode === 'breakdown' ? (
        <div id="auth-detail-panel-breakdown" role="tabpanel" aria-labelledby="auth-detail-tab-breakdown">
          <AuthChangeBreakdown
            requestId={fullId}
            report={request.change_report}
            initialState={restoredBreakdown?.breakdown}
            initialOffsets={restoredBreakdown?.itemOffsets}
            onFileActivate={(file, breakdown) => {
              const itemOffsets: Record<string, number> = {};
              const prefix = `auth-breakdown-scroll:${fullId}:`;
              try {
                for (let index = 0; index < window.localStorage.length; index += 1) {
                  const key = window.localStorage.key(index);
                  if (key?.startsWith(prefix)) itemOffsets[key] = readPersistedViewState(key, value => typeof value === 'number' && value >= 0 ? value : 0, 0);
                }
              } catch { /* Active owners below remain authoritative when storage is unavailable. */ }
              for (const node of bodyRef.current?.querySelectorAll<HTMLElement>('[data-auth-scroll-key]') ?? []) {
                const key = node.dataset.authScrollKey;
                if (key?.startsWith(prefix)) itemOffsets[key] = node.scrollTop;
              }
              navigateAuthFile(fullId, { oldPath: file.old_path, newPath: file.new_path }, {
                requestId: fullId, breakdown, outerOffset: bodyRef.current?.scrollTop ?? 0, itemOffsets,
              });
            }}
          />
        </div>
      ) : (
          <div id="auth-detail-panel-abstract" role="tabpanel" aria-labelledby="auth-detail-tab-abstract">
          <div className="auth-detail__panels collapsible-panel-region--persistent-disclosures">
            <div className="auth-detail__left-col">
              <CollapsiblePanel
                title={request.merge_effective_head_sha && request.merge_head_sha
                  ? `Description · verification at ${request.merge_head_sha.slice(0, 12)}` : "Description"}
                availability={displayedDescription === undefined ? 'unknown' : displayedDescription ? 'available' : 'unavailable'}
                expanded={descriptionView.descriptionExpanded}
                onExpandedChange={descriptionExpanded => setDescriptionView(current => ({ ...current, descriptionExpanded }))}
                bodyClassName="spec-panel"
              >
                <AuthReviewMarkdown review={review} binding={review.readOnly ? undefined : description}
                  value={typeof displayedDescription === 'string' ? displayedDescription : ''}
                  label="Request description" previewPolicy={getAuthType(request) === 'merge' ? MERGE_DESCRIPTION_PREVIEW : AUTH_DESCRIPTION_PREVIEW} />
              </CollapsiblePanel>
              {referenceRefs.length > 0 && canIssueLink && (
                <CollapsiblePanel
                  title="References"
                  expanded={descriptionView.referencesExpanded}
                  onExpandedChange={referencesExpanded => setDescriptionView(current => ({ ...current, referencesExpanded }))}
                >
                  <div className="auth-detail__reference-rows">
                    {referenceRefs.map(ref => <IssuePill key={ref} issueRef={ref} context={repoId} layout="row" />)}
                  </div>
                </CollapsiblePanel>
              )}
              {actionBundle}
              {dirtyAction && (
                <CollapsiblePanel
                  title="Protected-root changes"
                  expanded={showDirtyNote}
                  onExpandedChange={setShowDirtyNote}
                  bodyClassName="spec-panel"
                >
                  <p>{dirtyAction.message}</p>
                  {dirtyAction.files.length > 0 && (
                    <ul className="protected-root-files">
                      {dirtyAction.files.map((file) => (
                        <li key={file.path}><code>{file.status}</code> {file.path}</li>
                      ))}
                    </ul>
                  )}
                </CollapsiblePanel>
              )}
              {/* Issue 8ae6b5f — new requests carry no spec. A spec stored by an
                  older request stays visible, read-only, as reviewed history. */}
              {specHtml && (
                <CollapsiblePanel
                  title="Specification"
                  expanded={showSpec}
                  onExpandedChange={setShowSpec}
                  bodyClassName="spec-panel"
                >
                  <div
                    className="rendered-markdown"
                    dangerouslySetInnerHTML={{ __html: specHtml }}
                  />
                </CollapsiblePanel>
              )}
            </div>
          </div>
          </div>
        )}
        </>
      )}
      <AuthReviewComments review={review} onNavigate={selectComment} />
      <DetailPaneModal open={responsibilityDialog !== null} onClose={() => setResponsibilityDialog(null)}
        titleId="auth-responsibility-title" title="Request responsibility" closeLabel="Close responsibility">
        <p>Taking responsibility preserves authorship and existing execution. Protected effects still require human approval.</p>
        <label>Reason<textarea value={responsibilityReason} onChange={event => setResponsibilityReason(event.currentTarget.value)} /></label>
        {responsibilityError && <p role="alert">{responsibilityError}</p>}
        <div className="auth-detail__header-actions">
          {(['assume', 'release', 'withdraw'] as const).map(action => <button type="button"
            disabled={responsibilityBusy || !responsibilityReason.trim()}
            onClick={() => { void changeResponsibility(action); }}>{action === 'assume' ? 'Assume responsibility' : action === 'release' ? 'Relinquish responsibility' : 'Withdraw request'}</button>)}
        </div>
      </DetailPaneModal>
    </DetailPaneShell>
  );
}

/** Compact sidebar list item for the auth queue sidebar layout. */
function AuthSidebarRow({ request, selected, onSelect, showRepo, actions, reorder }: {
  request: AuthRequest;
  selected: boolean;
  onSelect: (id: string) => void;
  /** Whether the row names its repository, which it does when the list is not grouped by project. */
  showRepo: boolean;
  actions: ReactNode;
  reorder?: SidebarReorderBinding;
}): JSX.Element {
  const id = getAuthId(request);
  const title = getAuthTitle(request);
  const typeMeta = AUTH_TYPE_META[getAuthType(request)];
  const repo = showRepo ? request.repo?.trim() || null : null;
  return (
    <SidebarItemRow
      itemId={id}
      label={stripMarkdownText(title)}
      content={<span dangerouslySetInnerHTML={{ __html: linkifyArtifactRefs(renderInlineMarkdown(title)) }} />}
      selectionLabel={stripMarkdownText(title)}
      selected={selected}
      ariaCurrent={selected ? 'true' : undefined}
      onSelect={() => onSelect(id)}
      leading={<StatusIndicator entry={getStatusEntry(request)} display="icon" />}
      badges={<>
        <SidebarItemBadge className={typeMeta.cssClass}>{typeMeta.label}</SidebarItemBadge>
        {repo ? <SidebarItemBadge>{repo}</SidebarItemBadge> : null}
      </>}
      actions={actions}
      reorder={reorder}
    />
  );
}

function AuthRequestRow({
  request,
  selected,
  onSelect,
  showStatus = false,
  unresolved = false,
}: {
  request: AuthRequest;
  selected: boolean;
  onSelect: (id: string) => void;
  showStatus?: boolean;
  unresolved?: boolean;
}): JSX.Element {
  const id = getAuthId(request);
  const status = getAuthStatus(request);
  const lifecycle = getStatusEntry(request);
  const statusEntry = unresolved ? relabel(STATES.step.failed, lifecycle.label) : lifecycle;

  const authType = getAuthType(request);
  const sidebarTypeMeta = AUTH_TYPE_META[authType];

  const isHistory = isHistoryStatus(status);
  const timestampLabel = isHistory
    ? getResolvedTimestampLabel(request)
    : getSubmissionTimestampLabel(request);

  const repo = request.repo && request.repo.trim() ? request.repo.trim() : null;

  return <RequestListRow requestId={id} selection="current" selected={selected} onSelect={() => onSelect(id)}
    leading={<StatusIndicator entry={statusEntry} display="icon" />}
    title={<span dangerouslySetInnerHTML={{ __html: linkifyArtifactRefs(renderInlineMarkdown(getAuthTitle(request))) }} />}
    metadata={<>
      {repo && <span className="auth-sidebar-item__repo" {...appTip(repo)}>{repo}</span>}
      {!unresolved && <span className={`type-badge type-badge--sm ${sidebarTypeMeta.cssClass}`}>{sidebarTypeMeta.label}</span>}
      {showStatus || status === 'approved' ? <span className="auth-sidebar-item__metadata-text">
        {statusEntry.label}
      </span> : null}
      {!unresolved && <span className="auth-sidebar-item__metadata-text">{timestampLabel}</span>}
    </>} />;
}

/** Hooks management panel for auth hook settings. */
export function AuthHooksPanel({
  onClose,
  instance,
}: {
  onClose?: () => void;
  instance?: InstanceInfo | null;
}): JSX.Element {
  const [hooks, setHooks] = useState<AuthHook[]>([]);
  const readAvailable = canPerformOperation(instance, 'GET', '/api/auth/hooks');
  const createAllowed = canPerformOperation(instance, 'POST', '/api/auth/hooks');
  const [loading, setLoading] = useState(readAvailable);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [editSaveError, setEditSaveError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [editSaveState, setEditSaveState] = useState<'idle' | 'incomplete' | 'saving' | 'saved'>('idle');
  const editSaveTimerRef = useRef<number | null>(null);
  const editSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const editSaveRevisionRef = useRef(0);
  const editSaveBaselineRef = useRef<string | null>(null);
  const editSaveQueuedSignatureRef = useRef<string | null>(null);
  const pendingEditRef = useRef<{
    id: string;
    values: { repo_pattern: string; auth_type: AuthRequestType; command: string; label: string };
    signature: string;
  } | null>(null);
  const updateAllowed = (id: string) => canPerformOperation(instance, 'PUT', `/api/auth/hooks/${id}`);
  const deleteAllowed = (id: string) => canPerformOperation(instance, 'DELETE', `/api/auth/hooks/${id}`);
  const formChangesAllowed = readAvailable && (editId ? updateAllowed(editId) : createAllowed);
  const changesUnavailable = !createAllowed || hooks.some((hook) => !updateAllowed(hook.id) || !deleteAllowed(hook.id));

  // Form fields
  const [formRepo, setFormRepo] = useState('*');
  const [formType, setFormType] = useState<AuthRequestType>('merge');
  const [formCommand, setFormCommand] = useState('');
  const [formLabel, setFormLabel] = useState('');

  const editValues = { repo_pattern: formRepo, auth_type: formType, command: formCommand, label: formLabel };
  const editSignature = JSON.stringify(editValues);
  const editSignatureRef = useRef(editSignature);
  editSignatureRef.current = editSignature;

  if (showForm && editId && editSignature !== editSaveQueuedSignatureRef.current) {
    pendingEditRef.current = { id: editId, values: editValues, signature: editSignature };
  } else {
    pendingEditRef.current = null;
  }

  const persistEdit = useCallback(async (
    id: string,
    values: typeof editValues,
    signature: string,
  ): Promise<boolean> => {
    if (!values.repo_pattern.trim() || !values.command.trim()) {
      setEditSaveState('incomplete');
      return false;
    }
    if (signature === editSaveQueuedSignatureRef.current) {
      await editSaveQueueRef.current;
      return signature === editSaveBaselineRef.current;
    }
    const revision = ++editSaveRevisionRef.current;
    editSaveQueuedSignatureRef.current = signature;
    setEditSaveError(null);
    setEditSaveState('saving');
    let succeeded = false;
    editSaveQueueRef.current = editSaveQueueRef.current.catch(() => undefined).then(async () => {
      try {
        const saved = await updateAuthHook(id, values);
        succeeded = true;
        if (revision === editSaveRevisionRef.current) {
          editSaveBaselineRef.current = signature;
          setHooks((current) => current.map((hook) => hook.id === id ? saved : hook));
          if (editSignatureRef.current === signature) setEditSaveState('saved');
        }
      } catch (err) {
        if (revision === editSaveRevisionRef.current) {
          setEditSaveError(err instanceof Error ? err.message : 'Failed to update hook');
          editSaveQueuedSignatureRef.current = editSaveBaselineRef.current;
          setEditSaveState('idle');
        }
      }
    });
    await editSaveQueueRef.current;
    return succeeded;
  }, []);

  const persistEditRef = useRef(persistEdit);
  persistEditRef.current = persistEdit;

  useEffect(() => () => {
    if (editSaveTimerRef.current !== null) window.clearTimeout(editSaveTimerRef.current);
    const pending = pendingEditRef.current;
    if (pending) void persistEditRef.current(pending.id, pending.values, pending.signature);
  }, []);

  useEffect(() => {
    if (!showForm || !editId) return;
    if (editSaveTimerRef.current !== null) window.clearTimeout(editSaveTimerRef.current);
    if (editSignature === editSaveQueuedSignatureRef.current) {
      setEditSaveState(editSignature === editSaveBaselineRef.current ? 'saved' : 'saving');
      return;
    }
    if (!formRepo.trim() || !formCommand.trim()) {
      setEditSaveState('incomplete');
      return;
    }
    setEditSaveState('idle');
    setEditSaveError(null);
    editSaveTimerRef.current = window.setTimeout(() => {
      editSaveTimerRef.current = null;
      void persistEdit(editId, editValues, editSignature);
    }, 350);
    return () => {
      if (editSaveTimerRef.current !== null) window.clearTimeout(editSaveTimerRef.current);
      editSaveTimerRef.current = null;
    };
  }, [showForm, editId, editSignature, formRepo, formCommand, persistEdit]);

  const loadHooks = useCallback(async () => {
    if (!readAvailable) {
      setHooks([]);
      setLoadError(null);
      setActionError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const data = await fetchAuthHooks();
      setHooks(data);
      setActionError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load hooks');
    } finally {
      setLoading(false);
    }
  }, [readAvailable]);

  useEffect(() => { void loadHooks(); }, [loadHooks]);

  const resetForm = () => {
    if (editSaveTimerRef.current !== null) window.clearTimeout(editSaveTimerRef.current);
    editSaveTimerRef.current = null;
    editSaveRevisionRef.current += 1;
    editSaveBaselineRef.current = null;
    editSaveQueuedSignatureRef.current = null;
    pendingEditRef.current = null;
    setFormRepo('*');
    setFormType('merge');
    setFormCommand('');
    setFormLabel('');
    setEditId(null);
    setShowForm(false);
    setEditSaveState('idle');
    setEditSaveError(null);
  };

  const handleCreate = async () => {
    if (!createAllowed) {
      setActionError('Approval hook changes are unavailable in this instance.');
      return;
    }
    setActionError(null);
    try {
      await createAuthHook(editValues);
      resetForm();
      await loadHooks();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to create hook');
    }
  };

  const handleFinishEdit = async () => {
    if (!editId) return true;
    if (editSaveTimerRef.current !== null) window.clearTimeout(editSaveTimerRef.current);
    editSaveTimerRef.current = null;
    const saved = await persistEdit(editId, editValues, editSignature);
    if (saved) resetForm();
    return saved;
  };

  const handleAdd = async () => {
    if (editId && !(await handleFinishEdit())) return;
    resetForm();
    setShowForm(true);
  };

  const handleEdit = async (hook: AuthHook) => {
    if (!updateAllowed(hook.id)) return;
    if (editId && editId !== hook.id && !(await handleFinishEdit())) return;
    setFormRepo(hook.repo_pattern);
    setFormType(hook.auth_type as AuthRequestType);
    setFormCommand(hook.command);
    setFormLabel(hook.label);
    setEditId(hook.id);
    editSaveBaselineRef.current = JSON.stringify({
      repo_pattern: hook.repo_pattern,
      auth_type: hook.auth_type,
      command: hook.command,
      label: hook.label,
    });
    editSaveQueuedSignatureRef.current = editSaveBaselineRef.current;
    setEditSaveState('saved');
    setShowForm(true);
  };

  const handleToggle = async (hook: AuthHook) => {
    if (hook.builtin || !updateAllowed(hook.id)) return; // Built-in hooks cannot be toggled
    setActionError(null);
    try {
      await updateAuthHook(hook.id, { enabled: !hook.enabled });
      await loadHooks();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to toggle hook');
    }
  };

  const handleDelete = async (hook: AuthHook) => {
    if (hook.builtin || !deleteAllowed(hook.id)) return;
    setActionError(null);
    try {
      await deleteAuthHook(hook.id);
      await loadHooks();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to delete hook');
    }
  };

  return (
    <div className="auth-hooks-panel">
      <div className="auth-hooks-panel__header">
        <h2 className="auth-hooks-panel__title">Approval Hooks</h2>
        <div className="auth-hooks-panel__actions">
          <button
            type="button"
            className="auth-hooks-panel__add-button"
            onClick={() => void handleAdd()}
            disabled={!createAllowed}
            aria-label="Add approval hook"
            title="Add approval hook"
          >
            <Icon name="addHook" size={16} />
          </button>
          {onClose && (
            <button
              type="button"
              className="btn btn--sm btn--ghost"
              onClick={onClose}
            >
              Close
            </button>
          )}
        </div>
      </div>

      {loadError && readAvailable && (
        <DetailPaneNotice severity="error" density="compact" title="Approval Hooks could not be loaded" actions={
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => { void loadHooks(); }}>Retry loading</button>
        }>{loadError}</DetailPaneNotice>
      )}
      {actionError && <DetailPaneNotice severity="error" density="compact" title="Approval Hooks action failed">{actionError}</DetailPaneNotice>}
      {!readAvailable && (
        <DetailPaneNotice severity="info" density="compact" title="Approval Hooks unavailable">
          This instance cannot read approval-hook configuration.
        </DetailPaneNotice>
      )}
      {readAvailable && changesUnavailable && (
        <DetailPaneNotice severity="info" density="compact" title="Approval-hook changes unavailable">
          This instance can read approval hooks, but cannot change their configuration.
        </DetailPaneNotice>
      )}

      {showForm && (
        <div className="auth-hooks-panel__form" data-settings-searchable>
          <div className="auth-hooks-panel__form-row" data-settings-searchable>
            <label>Label</label>
            <input
              type="text"
              placeholder="Hook description"
              value={formLabel}
              onChange={(e) => setFormLabel((e.target as HTMLInputElement).value)}
              disabled={!formChangesAllowed}
              aria-label="Hook label"
            />
          </div>
          <div className="auth-hooks-panel__form-row" data-settings-searchable>
            <label>Repo pattern</label>
            <input
              type="text"
              placeholder="* for all, or repo name"
              value={formRepo}
              onChange={(e) => setFormRepo((e.target as HTMLInputElement).value)}
              disabled={!formChangesAllowed}
              aria-label="Repository pattern"
            />
          </div>
          <div className="auth-hooks-panel__form-row" data-settings-searchable>
            <label>Approval type</label>
            <NativeSelect
              value={formType}
              onChange={(e) => setFormType((e.target as HTMLSelectElement).value as AuthRequestType)}
              disabled={!formChangesAllowed}
              aria-label="Approval type"
            >
              <option value="merge">Merge</option>
              <option value="force-push">Force Push</option>
              <option value="branch-delete">Branch Delete</option>
              <option value="config-change">Config Change</option>
              <option value="data-delete">Data Delete</option>
            </NativeSelect>
          </div>
          <div className="auth-hooks-panel__form-row" data-settings-searchable>
            <label>Command</label>
            <textarea
              placeholder="Shell command to run after approval action"
              value={formCommand}
              rows={3}
              onChange={(e) => setFormCommand((e.target as HTMLTextAreaElement).value)}
              disabled={!formChangesAllowed}
              aria-label="Hook command"
            />
            {editId && (editSaveError ? (
              <span className="auth-hooks-panel__save-status auth-hooks-panel__save-status--error" role="alert">
                {editSaveError}
              </span>
            ) : (
              <span className="auth-hooks-panel__save-status" role="status" aria-live="polite">
                {editSaveState === 'saving' ? 'Saving…' : editSaveState === 'saved' ? 'Saved' : editSaveState === 'incomplete' ? 'Enter a repository pattern and command to save' : 'Changes save automatically'}
              </span>
            ))}
          </div>
          <div className="auth-hooks-panel__form-actions">
            {editId ? (
              <>
                <button type="button" className="btn btn--sm btn--ghost" onClick={() => void handleFinishEdit()}>
                  Done
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="auth-hooks-panel__add-button auth-hooks-panel__add-button--commit"
                  onClick={() => void handleCreate()}
                  disabled={!formChangesAllowed || !formRepo.trim() || !formCommand.trim()}
                  aria-label="Create approval hook"
                  title="Create approval hook"
                >
                  <Icon name="addHook" size={16} />
                </button>
                <button type="button" className="btn btn--sm btn--ghost" onClick={resetForm}>
                  Cancel
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {!readAvailable ? (
        <div className="auth-hooks-panel__empty">Approval hooks are unavailable in this instance.</div>
      ) : loading ? (
        <div className="auth-hooks-panel__empty">Loading hooks...</div>
      ) : loadError ? null : hooks.length === 0 ? (
        <div className="auth-hooks-panel__empty">No hooks configured.</div>
      ) : (
        <div className="auth-hooks-panel__list">
          {hooks.map((hook) => (
            <div
              key={hook.id}
              data-settings-searchable
              className={`auth-hooks-panel__item${!hook.enabled ? ' auth-hooks-panel__item--disabled' : ''}${hook.builtin ? ' auth-hooks-panel__item--builtin' : ''}`}
            >
              <div className="auth-hooks-panel__item-header">
                <button
                  type="button"
                  className={`auth-hooks-panel__toggle${hook.enabled ? ' auth-hooks-panel__toggle--on' : ''}`}
                  onClick={() => void handleToggle(hook)}
                  disabled={hook.builtin || !updateAllowed(hook.id)}
                  title={hook.builtin ? 'Built-in hooks are always enabled' : !updateAllowed(hook.id) ? 'Unavailable in this instance' : (hook.enabled ? 'Disable' : 'Enable')}
                >
                  {hook.enabled ? 'ON' : 'OFF'}
                </button>
                <span className="auth-hooks-panel__item-label">
                  {hook.label || hook.command}
                </span>
                {hook.builtin && (
                  <span className="auth-hooks-panel__builtin-badge">built-in</span>
                )}
              </div>
              <div className="auth-hooks-panel__item-meta">
                <span className={`type-badge type-badge--sm ${AUTH_TYPE_META[hook.auth_type as AuthRequestType]?.cssClass ?? 'type-badge--merge'}`}>
                  {AUTH_TYPE_META[hook.auth_type as AuthRequestType]?.label ?? hook.auth_type}
                </span>
                <span className="auth-hooks-panel__item-repo">{hook.repo_pattern}</span>
              </div>
              <div className="auth-hooks-panel__item-command">
                <code>{hook.command}</code>
              </div>
              {!hook.builtin && (
                <div className="auth-hooks-panel__item-actions">
                  <button
                    type="button"
                    className="auth-hooks-panel__item-action"
                    onClick={() => void handleEdit(hook)}
                    disabled={!updateAllowed(hook.id)}
                    aria-label={`Edit ${hook.label || hook.command}`}
                    title="Edit hook"
                  >
                    <Icon name="editHook" size={16} />
                  </button>
                  <button
                    type="button"
                    className="auth-hooks-panel__item-action auth-hooks-panel__item-action--delete"
                    onClick={() => void handleDelete(hook)}
                    disabled={!deleteAllowed(hook.id)}
                    aria-label={`Delete ${hook.label || hook.command}`}
                    title="Delete hook"
                  >
                    <Icon name="removeHook" size={16} />
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const AUTH_TYPE_OPTIONS: { value: AuthRequestType | 'all'; label: string }[] = [
  { value: 'all', label: 'All types' },
  ...AUTH_REQUEST_TYPES.map(value => ({ value, label: AUTH_TYPE_META[value].label })),
];

type AuthFilterMode = 'active' | 'all' | 'historical';

export function AuthQueueView({
  queue,
  historyQueue,
  outputs,
  branchesByRepo,
  selectedAuthId: externalSelectedId,
  entityRef = null,
  reviewRouteParams = {},
  reviewRouteActive = true,
  onSelectAuth,
  onNavigateRequest,
  onApprove,
  onReject,
  onRetry,
  onRefreshAuthProjection,
  sidebarHidden = false,
  daemonReady = true,
  instance = null,
  autoShowConsoleOnApproval = true,
  autoReturnToAbstractOnSuccess = true,
  retainFinalizedSelection = true,
}: AuthQueueViewProps): JSX.Element {
  const reviewNavigation = useAuthReviewNavigation(reviewRouteParams, reviewRouteActive);
  const routeResolution = useEntityRoute('auth', entityRef);
  const initialRequestId = routeResolution.status === 'resolved' && typeof routeResolution.entity.id === 'string'
    ? routeResolution.entity.id : undefined;
  // Sidebar filter: Active (default) | All | Historical
  const [filterMode, setFilterMode] = useState<AuthFilterMode>('active');

  // Type filter: 'all' = show all types
  const [typeFilter, setTypeFilter] = useState<AuthRequestType | 'all'>('all');

  // Repo filter: null = show all repos
  const [repoFilter, setRepoFilter] = useState<string | null>(null);

  // Branch filter: null = show all branches within the selected repo
  const [branchFilter, setBranchFilter] = useState<string | null>(null);

  // Branch autocomplete input text (separate from the committed filter value)
  const [branchInput, setBranchInput] = useState<string>('');
  const [authSearch, setAuthSearch] = useState('');
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);

  // Local selection state — mirrors app state via onSelectAuth
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null);
  // Route intent owns the visible detail immediately, before controlled saved
  // selection or a canonical-id notification can propagate through the app.
  const deepLinkRef = useRef({ route: initialRequestId, selection: initialRequestId ?? null });
  if (deepLinkRef.current.route !== initialRequestId) {
    deepLinkRef.current = { route: initialRequestId, selection: initialRequestId ?? null };
  }
  const selectedId = entityRef && !initialRequestId ? null : deepLinkRef.current.selection
    ?? (externalSelectedId !== undefined ? externalSelectedId : localSelectedId);

  // Bug: 0de95bf — history list rows omit the diff/spec/output body blobs. The
  // detail body is fetched from the detail route when a request is selected and
  // cached here so the detail pane can render the full spec/diff/console.
  // (commit_message stays in the list projection, so it is not re-fetched.)
  type AuthRequestBody = {
    diff_summary: string;
    spec_content: string;
    output: string;
    change_report?: AuthChangeReport | null;
  };
  const [hydratedBodies, setHydratedBodies] = useState<Record<string, AuthRequestBody>>({});

  const releaseDeepLink = useCallback(() => {
    deepLinkRef.current.selection = null;
    onNavigateRequest?.(null);
  }, [onNavigateRequest]);

  // Track newly finalized requests so the active queue can retain the selected
  // row until the user deliberately moves elsewhere.
  const [recentlyResolved, setRecentlyResolved] = useState<
    Map<string, { status: string; resolvedAt: number }>
  >(() => new Map());

  const [retainedFinalizedId, setRetainedFinalizedId] = useState<string | null>(() => (
    typeof sessionStorage === 'undefined' ? null : sessionStorage.getItem(RETAINED_FINALIZED_AUTH_KEY)
  ));

  const clearRetainedFinalized = useCallback(() => {
    if (retainedFinalizedId) {
      setRecentlyResolved((previous) => {
        if (!previous.has(retainedFinalizedId)) return previous;
        const next = new Map(previous);
        next.delete(retainedFinalizedId);
        return next;
      });
    }
    setRetainedFinalizedId(null);
    if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(RETAINED_FINALIZED_AUTH_KEY);
  }, [retainedFinalizedId]);

  useEffect(() => {
    if (!selectedId || !retainedFinalizedId) return;
    if (selectedId !== retainedFinalizedId) clearRetainedFinalized();
  }, [clearRetainedFinalized, retainedFinalizedId, selectedId]);

  const handleSelect = useCallback((id: string) => {
    deepLinkRef.current.selection = null;
    setLocalSelectedId(id);
    onSelectAuth?.(id);
    onNavigateRequest?.(id);
  }, [onSelectAuth, onNavigateRequest]);

  // Bug: bdcc1f5 — deep-link from graph node click: select the initial request
  useEffect(() => {
    if (!initialRequestId || deepLinkRef.current.route !== initialRequestId
      || deepLinkRef.current.selection !== initialRequestId) return;
    setLocalSelectedId(initialRequestId);
    onSelectAuth?.(initialRequestId);
  // Only run on mount / when initialRequestId changes
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialRequestId]);

  // Bug: bdcc1f5 / review D2 (issue f59b5bd) — scroll the deep-linked row into
  // view keyed on the current selection; each re-run cancels the stale timer so
  // a superseded selection can never scroll.
  useEffect(() => {
    if (!selectedId || deepLinkRef.current.selection !== selectedId) return;
    const timer = setTimeout(() => {
      const el = document.querySelector(`[data-sidebar-item="${selectedId}"]`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }, 200);
    return () => clearTimeout(timer);
  }, [selectedId]);

  // Use a ref for timeout tracking so we can clean up
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  // Clean up timers on unmount
  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();
    };
  }, []);

  // Detect newly resolved requests by comparing queue status changes.
  const prevQueueRef = useRef<Map<string, { status: string }>>(
    new Map(),
  );
  useEffect(() => {
    const prevStatuses = prevQueueRef.current;
    const nextStatuses = new Map<string, { status: string }>();

    for (const request of queue) {
      const id = getAuthId(request);
      const status = getAuthStatus(request);
      nextStatuses.set(id, { status });

      const prevStatus = prevStatuses.get(id);
      if (
        prevStatus &&
        !isHistoryStatus(prevStatus.status) &&
        isHistoryStatus(status)
      ) {
        setRecentlyResolved((prev) => {
          const next = new Map(prev);
          next.set(id, { status, resolvedAt: Date.now() });
          return next;
        });

        if (retainFinalizedSelection && selectedId === id) {
          setRetainedFinalizedId(id);
          if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(RETAINED_FINALIZED_AUTH_KEY, id);
          continue;
        }

        const existingTimer = timersRef.current.get(id);
        if (existingTimer) {
          clearTimeout(existingTimer);
        }

        const timer = setTimeout(() => {
          setRecentlyResolved((prev) => {
            const next = new Map(prev);
            next.delete(id);
            return next;
          });
          timersRef.current.delete(id);
        }, RESOLVED_LINGER_MS);
        timersRef.current.set(id, timer);
      }
    }

    prevQueueRef.current = nextStatuses;
  }, [queue, retainFinalizedSelection, selectedId]);

  useEffect(() => {
    if (!retainFinalizedSelection && retainedFinalizedId) clearRetainedFinalized();
  }, [clearRetainedFinalized, retainFinalizedSelection, retainedFinalizedId]);

  const activeQueue = useMemo(
    () =>
      queue.filter((r) => {
        const status = getAuthStatus(r);
        return status === 'pending' || isActiveApprovalStatus(status) ||
          isFailedLikeStatus(status);
      }),
    [queue],
  );

  const lingeringQueue = useMemo(
    () => {
      const candidates = [...queue, ...(historyQueue ?? [])];
      const seen = new Set<string>();
      return candidates.filter((r) => {
        const id = getAuthId(r);
        if (seen.has(id)) return false;
        seen.add(id);
        return recentlyResolved.has(id) || retainedFinalizedId === id;
      });
    },
    [historyQueue, queue, recentlyResolved, retainedFinalizedId],
  );

  // Bug: 72384c5 — deduplicate history: exclude IDs already shown in the active queue
  // (failed items with exit_code != 0 live in both listActive and listHistory).
  const activeIds = useMemo(
    () => new Set(activeQueue.map((r) => getAuthId(r))),
    [activeQueue],
  );

  const historyRequests = useMemo(() => {
    // Use dedicated history endpoint data if available, fall back to filtering active queue
    const source = historyQueue && historyQueue.length > 0
      ? historyQueue
      : queue.filter((r) => {
          const status = getAuthStatus(r);
          return isHistoryStatus(status);
        });
    // Exclude items still lingering from recent resolution AND items already in active queue
    const filtered = source.filter((r) => {
      const id = getAuthId(r);
      return !recentlyResolved.has(id) && !activeIds.has(id);
    });
    return filtered
      .slice()
      .sort((a, b) => getResolvedAtMs(b) - getResolvedAtMs(a));
  }, [queue, historyQueue, recentlyResolved, activeIds]);

  type SortMode = 'newest' | 'oldest' | 'status';
  const [sortMode, setSortMode] = useState<SortMode>('newest');
  const [customOrder, setCustomOrder] = useState<string[] | null>(null);

  const sortedActiveQueue = useMemo(() => {
    const sorted = [...activeQueue];
    switch (sortMode) {
      case 'oldest':
        return sorted.sort((a, b) => (getCreatedAtMs(a) ?? 0) - (getCreatedAtMs(b) ?? 0));
      case 'status':
        return sorted.sort((a, b) => getStatusOrder(a) - getStatusOrder(b));
      case 'newest':
      default:
        return sorted.sort((a, b) => (getCreatedAtMs(b) ?? 0) - (getCreatedAtMs(a) ?? 0));
    }
  }, [activeQueue, sortMode]);

  const orderedActiveQueue = useMemo(() => {
    if (!customOrder) return sortedActiveQueue;
    const byId = new Map(sortedActiveQueue.map((request) => [getAuthId(request), request]));
    const ordered = customOrder
      .map((id) => byId.get(id))
      .filter((request): request is AuthRequest => Boolean(request));
    for (const request of sortedActiveQueue) {
      const id = getAuthId(request);
      if (!customOrder.includes(id)) {
        ordered.push(request);
      }
    }
    return ordered;
  }, [customOrder, sortedActiveQueue]);

  const handleSortChange = useCallback((nextMode: SortMode) => {
    setSortMode(nextMode);
    setCustomOrder(null);
  }, []);

  const hasActiveList = orderedActiveQueue.length + lingeringQueue.length > 0;
  const [, setTimeTick] = useState(0);
  useLiveLoad(() => setTimeTick((t) => t + 1), [], hasActiveList ? 30_000 : undefined);

  const [inFlight, setInFlight] = useState<Set<string>>(() => new Set());
  const inFlightRef = useRef<Set<string>>(new Set());
  const setInFlightState = useCallback(
    (updater: (prev: Set<string>) => Set<string>) => {
      const next = updater(inFlightRef.current);
      inFlightRef.current = next;
      setInFlight(next);
    },
    [],
  );
  // The daemon reports where a click-to-sheet approval stands. It renders in
  // place: nothing here may raise a window or take focus from the Touch ID sheet,
  // because the sheet stops matching while it is not frontmost.
  const [approvalPhases, setApprovalPhases] = useState<Map<string, ApprovalPhase>>(() => new Map());
  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<{ request_id?: unknown; phase?: unknown }>).detail;
      if (typeof detail?.request_id !== 'string' || (detail.phase !== 'updating_candidate' && detail.phase !== 'awaiting_signature')) return;
      const { request_id: requestId, phase } = detail;
      if (!inFlightRef.current.has(requestId)) return;
      setApprovalPhases((prev) => new Map(prev).set(requestId, phase));
    };
    window.addEventListener('auth:approval_phase', listener);
    return () => window.removeEventListener('auth:approval_phase', listener);
  }, []);
  useEffect(() => {
    setApprovalPhases((prev) => {
      if ([...prev.keys()].every((id) => inFlight.has(id))) return prev;
      return new Map([...prev].filter(([id]) => inFlight.has(id)));
    });
  }, [inFlight]);
  const [actionLists, setActionLists] = useState<Map<string, AuthRequestAction[]>>(() => new Map());
  const [inFlightActionIds, setInFlightActionIds] = useState<Set<string>>(() => new Set());
  const inFlightActionIdsRef = useRef<Set<string>>(new Set());

  const setActionListForRequest = useCallback((requestId: string, actions: AuthRequestAction[]) => {
    setActionLists((prev) => {
      const next = new Map(prev);
      next.set(requestId, actions);
      return next;
    });
  }, []);

  // Install a first-paint action list without overwriting one this session has
  // already loaded or mutated (issue 80ced49).
  const seedActionListForRequest = useCallback((requestId: string, actions: AuthRequestAction[]) => {
    setActionLists((prev) => {
      if (prev.has(requestId)) return prev;
      const next = new Map(prev);
      next.set(requestId, actions);
      return next;
    });
  }, []);

  const updateActionForRequest = useCallback((requestId: string, action: AuthRequestAction) => {
    setActionLists((prev) => {
      const current = prev.get(requestId) ?? [];
      const nextActions = current.some((item) => item.id === action.id)
        ? current.map((item) => (item.id === action.id ? action : item))
        : [...current, action].sort((a, b) => a.ordinal - b.ordinal);
      const next = new Map(prev);
      next.set(requestId, nextActions);
      return next;
    });
  }, []);

  const [actionErrors, setActionErrors] = useState<Map<string, AuthActionError>>(() => new Map());
  const clearActionError = useCallback((requestId: string) => {
    setActionErrors((prev) => {
      if (!prev.has(requestId)) return prev;
      const next = new Map(prev);
      next.delete(requestId);
      return next;
    });
  }, []);

  const setActionError = useCallback((
    requestId: string,
    error: unknown,
    fallback: string,
    retry: AuthActionRetry,
  ) => {
    const message = error instanceof Error ? error.message : fallback;
    const code = error instanceof ApiError ? error.code : null;
    setActionErrors((prev) => {
      const next = new Map(prev);
      next.set(requestId, { message, code, retry });
      return next;
    });
  }, []);

  const runAction = useCallback(
    (
      id: string,
      action: (requestId: string) => void | Promise<void>,
      fallbackError: string,
      retry: AuthActionRetry,
      pathForRequest: (requestId: string) => string,
    ): boolean => {
      // Bug: 645f8a8 — block all mutating actions while the daemon is not ready
      // (rebuilding / starting). The buttons are also disabled, but gate here too
      // so no mutation POST can fire from a keyboard/programmatic trigger.
      if (!daemonReady || !id || !canPerformOperation(instance, 'POST', pathForRequest(id))) {
        return false;
      }
      if (!id || inFlightRef.current.has(id)) {
        return false;
      }
      clearActionError(id);
      setInFlightState((prev) => {
        const next = new Set(prev);
        next.add(id);
        return next;
      });
      Promise.resolve(action(id))
        .catch((err) => {
          setActionError(id, err, fallbackError, retry);
        })
        .finally(() => {
          setInFlightState((prev) => {
            if (!prev.has(id)) {
              return prev;
            }
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        });
      return true;
    },
    [clearActionError, setActionError, setInFlightState, daemonReady, instance],
  );

  const handleApprove = useCallback(
    (id: string, proof?: ShownAuthApproval) => runAction(
      id,
      requestId => proof ? onApprove(requestId, proof) : onApprove(requestId),
      'Approval failed. Try again.',
      { kind: 'approve', proof },
      (requestId) => `/api/auth/request/${encodeURIComponent(requestId)}/approve`,
    ),
    [runAction, onApprove],
  );

  // Track retry-specific in-flight state so the button label stays exact.
  const [retryingIds, setRetryingIds] = useState<Set<string>>(() => new Set());
  const retryingIdsRef = useRef<Set<string>>(new Set());
  const setRetryingIdsState = useCallback(
    (updater: (prev: Set<string>) => Set<string>) => {
      const next = updater(retryingIdsRef.current);
      retryingIdsRef.current = next;
      setRetryingIds(next);
    },
    [],
  );

  const handleRetry = useCallback(
    (id: string) => {
      const started = runAction(
        id,
        onRetry,
        'Retry failed. Try again.',
        { kind: 'retry' },
        (requestId) => `/api/auth/request/${encodeURIComponent(requestId)}/retry`,
      );
      if (!started) return;
      setRetryingIdsState((prev) => {
        const next = new Set(prev);
        next.add(id);
        return next;
      });
    },
    [runAction, onRetry, setRetryingIdsState],
  );

  // Keep retryingIds in sync with inFlight: remove ids from retryingIds when
  // they leave inFlight (action completed or failed).
  useEffect(() => {
    setRetryingIdsState((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set(prev);
      for (const id of prev) {
        if (!inFlight.has(id)) {
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inFlight]);

  const handleToggleActionVeto = useCallback(
    (requestId: string, action: AuthRequestAction, vetoed: boolean) => {
      if (!canPerformOperation(
        instance,
        'POST',
        `/api/auth/request/${encodeURIComponent(requestId)}/actions/${encodeURIComponent(action.id)}/veto`,
        { vetoed },
      )) {
        return;
      }
      if (inFlightActionIdsRef.current.has(action.id)) return;
      clearActionError(requestId);
      const started = new Set(inFlightActionIdsRef.current);
      started.add(action.id);
      inFlightActionIdsRef.current = started;
      setInFlightActionIds(started);
      setAuthRequestActionVeto(requestId, action.id, vetoed)
        .then((updated) => updateActionForRequest(requestId, updated))
        .catch((err) => setActionError(
          requestId,
          err,
          'Action veto update failed.',
          { kind: 'veto', action, vetoed },
        ))
        .finally(() => {
          const settled = new Set(inFlightActionIdsRef.current);
          settled.delete(action.id);
          inFlightActionIdsRef.current = settled;
          setInFlightActionIds(settled);
        });
    },
    [clearActionError, instance, setActionError, updateActionForRequest],
  );

  const retryActionError = useCallback((requestId: string, retry: AuthActionRetry) => {
    switch (retry.kind) {
      case 'approve':
        handleApprove(requestId, retry.proof);
        return;
      case 'retry':
        handleRetry(requestId);
        return;
      case 'veto':
        handleToggleActionVeto(requestId, retry.action, retry.vetoed);
    }
  }, [handleApprove, handleRetry, handleToggleActionVeto]);

  // Build the sidebar list based on the active filter mode
  const sidebarItems = useMemo((): AuthRequest[] => {
    if (filterMode === 'active') {
      // Active = pending, queued, executing, recently-failed — plus lingering
      const active = [...orderedActiveQueue, ...lingeringQueue];
      // Deduplicate (lingering items may overlap with orderedActiveQueue)
      const seen = new Set<string>();
      return active.filter((r) => {
        const id = getAuthId(r);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    }
    if (filterMode === 'historical') {
      return historyRequests;
    }
    // 'all': active items first (newest), then history
    const allActive = [...orderedActiveQueue, ...lingeringQueue];
    const activeSet = new Set(allActive.map((r) => getAuthId(r)));
    const allHistory = historyRequests.filter((r) => !activeSet.has(getAuthId(r)));
    return [...allActive, ...allHistory];
  }, [filterMode, orderedActiveQueue, lingeringQueue, historyRequests]);

  // Derive unique repo names from all sidebar items (before repo filtering),
  // sorted by most recent activity (most-recently-touched repo first).
  // Bug: 74dd78b — sort repos by recency instead of alphabetically
  const uniqueRepos = useMemo((): string[] => {
    // Track the latest timestamp per repo
    const repoLatest = new Map<string, number>();
    for (const r of sidebarItems) {
      const repo = r.repo && r.repo.trim() ? r.repo.trim() : null;
      if (!repo) continue;
      const ts =
        getTimestampMs(r.resolved_at ?? null) ??
        getTimestampMs(r.last_executed_at ?? null) ??
        getTimestampMs(r.created_at ?? null) ??
        0;
      const existing = repoLatest.get(repo) ?? 0;
      if (ts > existing) repoLatest.set(repo, ts);
    }
    return Array.from(repoLatest.entries())
      .sort(([, a], [, b]) => b - a)
      .map(([repo]) => repo)
      // Bug: bdcc1f5 — filter out old worktree directory artifacts and non-canonical names
      .filter((repo) =>
        !repo.toLowerCase().startsWith('feature') &&
        !repo.includes('__') &&
        repo !== 'main' &&
        repo !== 'Main' &&
        repo !== 'test' &&
        repo !== 'tmp'
      );
  }, [sidebarItems]);

  // Derive unique head-branch names for the currently selected repo (for autocomplete).
  // Bug: 74dd78b — branch autocomplete within selected repo
  const uniqueBranchesForRepo = useMemo((): string[] => {
    if (!repoFilter) return [];
    const branchLatest = new Map<string, number>();
    for (const r of sidebarItems) {
      const repo = r.repo && r.repo.trim() ? r.repo.trim() : null;
      if (repo !== repoFilter) continue;
      const branch = (r.head_branch ?? r.head ?? '').trim();
      if (!branch) continue;
      const ts =
        getTimestampMs(r.resolved_at ?? null) ??
        getTimestampMs(r.last_executed_at ?? null) ??
        getTimestampMs(r.created_at ?? null) ??
        0;
      const existing = branchLatest.get(branch) ?? 0;
      if (ts > existing) branchLatest.set(branch, ts);
    }
    return Array.from(branchLatest.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([branch]) => branch);
  }, [sidebarItems, repoFilter]);

  // Reset repoFilter if it no longer exists in the current list;
  // also reset branchFilter whenever repoFilter changes.
  useEffect(() => {
    if (repoFilter && !uniqueRepos.includes(repoFilter)) {
      setRepoFilter(null);
      setBranchFilter(null);
      setBranchInput('');
    }
  }, [uniqueRepos, repoFilter]);

  // Apply type, repo, and branch filters on top of the mode-filtered list
  const filteredSidebarItems = useMemo((): AuthRequest[] => {
    let items = sidebarItems;
    const query = authSearch.trim().toLowerCase();
    if (query) {
      items = items.filter((r) => {
        const values = [
          getAuthId(r),
          getAuthTitle(r),
          getAuthStatus(r),
          getAuthType(r),
          r.repo ?? '',
          r.head_branch ?? r.head ?? '',
          r.base_branch ?? r.base ?? '',
          r.commit_message ?? '',
        ];
        return values.some((value) => String(value).toLowerCase().includes(query));
      });
    }
    if (typeFilter !== 'all') {
      items = items.filter((r) => getAuthType(r) === typeFilter);
    }
    if (repoFilter) {
      items = items.filter((r) => {
        const repo = r.repo && r.repo.trim() ? r.repo.trim() : null;
        return repo === repoFilter;
      });
    }
    if (branchFilter) {
      items = items.filter((r) => {
        const branch = (r.head_branch ?? r.head ?? '').trim();
        return branch === branchFilter;
      });
    }
    return items;
  }, [sidebarItems, authSearch, typeFilter, repoFilter, branchFilter]);

  const searchingApprovals = Boolean(authSearch.trim());
  const fold = useSidebarFold('auth', searchingApprovals);
  const arrangement = useSidebarArrangement<AuthRequest>({
    view: 'approvals',
    declaration: APPROVAL_DECLARATION,
    rows: filteredSidebarItems,
    getId: getAuthId,
    projectLabel: useProjectLabels(),
    rowLabel: (request) => stripMarkdownText(getAuthTitle(request)),
    searching: searchingApprovals,
  });

  // Find the selected request from whichever loaded list contains it. The
  // selection is always a full id: an `/auth/<ref>` path resolves to one first.
  const selectedListRequest = useMemo((): AuthRequest | null => {
    if (!selectedId) return null;
    return (
      queue.find((r) => getAuthId(r) === selectedId) ??
      (historyQueue ?? []).find((r) => getAuthId(r) === selectedId) ??
      null
    );
  }, [selectedId, queue, historyQueue]);

  // Bug: 2cddba2 — a deep-linked request outside the loaded history slice
  // matches neither list. Fetch it from the detail route so the pane can render
  // it; a 404 is cached as 'not_found' so the pane shows an honest
  // missing-request state instead of the placeholder.
  // Review D1 — any other failure is cached as 'error' and rendered with an
  // explicit retry affordance instead of an eternal "Loading request…".
  const [fetchedRequests, setFetchedRequests] = useState<Record<string, AuthRequest | 'not_found' | 'error'>>({});
  useEffect(() => {
    if (!selectedId || selectedListRequest || fetchedRequests[selectedId]) return;
    const id = selectedId;
    let active = true;
    getAuthRequestDetail(id)
      .then((detail) => {
        if (!active) return;
        const record = detail as AuthRequest | null;
        setFetchedRequests((prev) => ({
          ...prev,
          [id]: record && getAuthId(record) ? record : 'not_found',
        }));
      })
      .catch((error) => {
        if (!active) return;
        if (isApiErrorStatus(error, 404)) {
          setFetchedRequests((prev) => ({ ...prev, [id]: 'not_found' }));
        } else {
          setFetchedRequests((prev) => ({ ...prev, [id]: 'error' }));
        }
      });
    return () => {
      active = false;
    };
  }, [selectedId, selectedListRequest, fetchedRequests]);

  // Review D1 — clear the cached failure so the fetch effect retries.
  const retrySelectedFetch = useCallback(() => {
    if (!selectedId) return;
    setFetchedRequests((prev) => {
      if (!(selectedId in prev)) return prev;
      const next = { ...prev };
      delete next[selectedId];
      return next;
    });
  }, [selectedId]);

  const selectedFetched = selectedId ? fetchedRequests[selectedId] : undefined;
  const selectedNotFound = Boolean(selectedId) && !selectedListRequest && selectedFetched === 'not_found';
  const selectedFetchFailed = Boolean(selectedId) && !selectedListRequest && selectedFetched === 'error';
  const selectedRequestRaw = useMemo((): AuthRequest | null => {
    const detail = selectedFetched && typeof selectedFetched === 'object' ? selectedFetched : undefined;
    if (selectedListRequest) return retainKnownAuthBody(selectedListRequest, detail);
    return detail ?? null;
  }, [selectedListRequest, selectedFetched]);

  // Bug: 0de95bf — a list row from the history projection carries no body
  // blobs (diff_summary/spec_content/output are undefined, not null). Fetch the
  // full body from the detail route on selection and cache it. Active-queue
  // rows already carry the full body, so no fetch fires for them.
  const selectedNeedsBody = Boolean(
    selectedRequestRaw &&
      selectedRequestRaw.diff_summary === undefined &&
      selectedRequestRaw.spec_content === undefined &&
      selectedRequestRaw.output === undefined,
  );
  useEffect(() => {
    if (!selectedId || !selectedNeedsBody || hydratedBodies[selectedId]) return;
    let active = true;
    getAuthRequestDetail(selectedId)
      .then((detail) => {
        if (!active || !detail) return;
        const hydrated = detail as AuthRequest;
        setHydratedBodies((prev) => ({
          ...prev,
          [selectedId]: {
            diff_summary: typeof hydrated.diff_summary === 'string' ? hydrated.diff_summary : '',
            spec_content: typeof hydrated.spec_content === 'string' ? hydrated.spec_content : '',
            output: typeof hydrated.output === 'string' ? hydrated.output : '',
            change_report: hydrated.change_report,
          },
        }));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [selectedId, selectedNeedsBody, hydratedBodies]);

  // Merge any fetched body into the selected request for the detail pane.
  const selectedRequest = useMemo((): AuthRequest | null => {
    if (!selectedRequestRaw) return null;
    const hydration = hydratedBodies[getAuthId(selectedRequestRaw)];
    return retainKnownAuthBody(selectedRequestRaw, hydration);
  }, [selectedRequestRaw, hydratedBodies]);

  const observesTransientBlocker = reviewRouteActive && Boolean(
    (selectedRequest && getAuthStatus(selectedRequest) === 'pending' && selectedRequest.publication_blocker)
      || queue.some(request => getAuthStatus(request) === 'pending' && request.publication_blocker),
  );
  useEffect(() => {
    if (!observesTransientBlocker || !onRefreshAuthProjection) return;
    const refresh = createCoalescedRefresh(onRefreshAuthProjection);
    const request = () => refresh.request();
    request();
    const interval = window.setInterval(request, 1_000);
    const whenVisible = () => {
      if (document.visibilityState === 'visible') request();
    };
    document.addEventListener('visibilitychange', whenVisible);
    window.addEventListener('focus', request);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', whenVisible);
      window.removeEventListener('focus', request);
      refresh.stop();
    };
  }, [observesTransientBlocker, onRefreshAuthProjection]);

  useEffect(() => {
    if (!selectedRequest) return;
    const requestId = getAuthId(selectedRequest);
    const inlineActions = getInlineActionList(selectedRequest);
    if (inlineActions !== undefined) {
      // Issue 80ced49: the queue prop's inline actions are a first-paint seed,
      // not an authoritative refresh. This effect re-runs whenever the selected
      // request object is re-derived (body hydration rewrites its identity), and
      // an unconditional re-seed replayed the stale prop over a locally applied
      // veto toggle, silently reverting the user's action. Seed once per request
      // and let the actions refetch below carry real server updates.
      seedActionListForRequest(requestId, inlineActions);
    }
    let active = true;
    getAuthRequestActions(requestId)
      .then((actions) => {
        if (active) setActionListForRequest(requestId, actions);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [selectedRequest, seedActionListForRequest, setActionListForRequest]);

  // Auto-select first item when sidebar list changes and nothing is selected.
  // Bug: 2eeadd0 — Also clear selectedId when the selected item is no longer
  // present in the sidebar (e.g. all items completed/dismissed and queue empties),
  // so the orphaned detail card does not remain visible with an empty sidebar.
  useEffect(() => {
    if (deepLinkRef.current.selection || (entityRef && !initialRequestId)) return;
    if (
      selectedId &&
      filteredSidebarItems.length === 0
    ) {
      // Sidebar is now empty — clear the orphaned selection.
      setLocalSelectedId(null);
      onSelectAuth?.(null);
      return;
    }
    if (
      selectedId &&
      !filteredSidebarItems.some((item) => getAuthId(item) === selectedId)
    ) {
      // Selected item no longer in the filtered list — promote first item.
      const firstId = getAuthId(filteredSidebarItems[0]);
      setLocalSelectedId(firstId);
      onSelectAuth?.(firstId);
      return;
    }
    if (!selectedId && filteredSidebarItems.length > 0) {
      const firstId = getAuthId(filteredSidebarItems[0]);
      setLocalSelectedId(firstId);
      onSelectAuth?.(firstId);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterMode, authSearch, typeFilter, repoFilter, branchFilter, filteredSidebarItems]);

  const clearAuthFilters = useCallback(() => {
    releaseDeepLink();
    setFilterMode('active');
    setTypeFilter('all');
    setRepoFilter(null);
    setBranchFilter(null);
    setBranchInput('');
    setSortMode('newest');
    setCustomOrder(null);
  }, [releaseDeepLink]);

  const activeFilterSummary = useMemo(() => {
    const labels: string[] = [];
    if (filterMode !== 'active') labels.push(filterMode);
    if (typeFilter !== 'all') labels.push(AUTH_TYPE_META[typeFilter].label);
    if (repoFilter) labels.push(repoFilter.includes('/') ? repoFilter.split('/')[1] : repoFilter);
    if (branchFilter) labels.push(branchFilter.split('/').pop() ?? branchFilter);
    if (filterMode === 'active' && sortMode !== 'newest') labels.push(sortMode);
    return labels.join(' · ');
  }, [branchFilter, filterMode, repoFilter, sortMode, typeFilter]);

  // Render the action buttons for the selected request in the detail panel
  const renderDetailActions = (request: AuthRequest, review: AuthRequestReviewState, openCandidate: () => void, rejectButton: RefObject<HTMLButtonElement | null>): JSX.Element | null => {
    const id = getAuthId(request);
    const status = getAuthStatus(request);
    const isFailed = isFailedLikeStatus(status);
    const isHistory = isHistoryStatus(status);
    if (isHistory && !isFailed) {
      // Completed and terminal dispositions have no actions.
      return null;
    }
    // Bug: 645f8a8 — while the daemon is not ready (rebuilding / starting), all
    // mutating actions are blocked. Kept separate from actionDisabled (in-flight)
    // so it doesn't trip the "Submitting…" label when nothing is actually queued.
    const rejectAllowed = daemonReady && canPerformOperation(instance, 'POST', `/api/auth/request/${encodeURIComponent(id)}/reject`);
    const retryAllowed = daemonReady && canPerformOperation(instance, 'POST', `/api/auth/request/${encodeURIComponent(id)}/retry`);
    const approvalAllowed = daemonReady && canPerformOperation(instance, 'POST', `/api/auth/request/${encodeURIComponent(id)}/approve`);
    const actionDisabled = inFlight.has(id);
    if (status === 'approved') return null;
    const isExecuting = status === 'executing';
    const isSubmitting = actionDisabled && !isExecuting && !isFailed;

    if (isFailed) {
      const isRetrying = retryingIds.has(id);
      return (
        <div className="auth-actions">
          <button
            type="button"
            className="btn btn--success"
            onClick={() => handleRetry(id)}
            disabled={actionDisabled || !retryAllowed}
          >
            {isRetrying ? 'Retrying...' : 'Retry'}
          </button>
        </div>
      );
    }

    if (review.readOnly) return null;
    // During the inFlight window (API call in progress, status still 'pending'),
    // show a single disabled "Submitting…" button so users get immediate feedback.
    if (isSubmitting) {
      return (
        <div className="auth-actions">
          <button
            type="button"
            className="btn btn--success btn--submitting"
            disabled
          >
            {approvalPhaseLabel(approvalPhases.get(id))}
          </button>
          {getApprovalTier(request) === 'signed' && (
            <button type="button" className="btn btn--ghost" onClick={() => {
              void cancelApprovalProof(id).catch((error) => setActionError(id, error, 'Could not cancel signing.', { kind: 'approve' }));
            }}>Cancel signing</button>
          )}
        </div>
      );
    }

    if (isExecuting) {
      return (
        <div className="auth-actions">
          <button
            type="button"
            className="btn btn--ghost btn--submitting"
            disabled
          >
            Executing…
          </button>
        </div>
      );
    }



    const dependencyBlocked = requestPrerequisites(request).some(prerequisite => !prerequisite.ready);
    const shown = review.data;
    const currentReview = shown && shown.status === 'pending'
      && shown.round.owner.auth_request_id === id
      && shown.comparison_head === (request.change_report?.comparison.head_sha ?? null)
      && shown.frozen_head === (request.merge_effective_head_sha ?? null)
      && (request.lifecycle_revision === undefined || request.lifecycle_revision === shown.precondition.expected_revision);
    const proof = currentReview && shown.proof_digest
      ? { revision: shown.precondition.expected_revision, review: authApprovalReview(shown) } : undefined;
    const acceptance = request.candidate_acceptance?.state;
    const acceptanceBlocker = acceptance === 'running' ? 'Package acceptance is running'
      : acceptance === 'failed' ? 'Package acceptance failed'
      : acceptance === 'stale' ? 'Package acceptance is out of date'
      : acceptance === 'none' ? 'Package acceptance is required' : null;
    const prepareAllowed = canPerformOperation(instance, 'POST', `/api/auth/request/${encodeURIComponent(id)}/review/freeze`);
    const approveBlocked = review.busy ? 'Review update in progress'
      : !approvalAllowed ? 'Approval is unavailable'
      : acceptanceBlocker ?? (dependencyBlocked ? 'Prerequisites are incomplete'
      : request.publication_blocker ? publicationBlockerTitle(request.publication_blocker)
      : shown?.review_candidate_blocker ?? (review.drafts.hasConflicts ? 'Resolve draft conflicts'
      : (request.lifecycle_revision != null || request.merge_effective_head_sha) && !proof ? 'Review the current revision'
      : review.drafts.hasEdits && (!review.available || !prepareAllowed) ? 'Preparing edits is unavailable' : null));
    const editedPaths = new Set(review.drafts.editedPaths);
    for (const file of request.change_report?.files ?? []) {
      if (file.operator_edited && file.new_path) editedPaths.add(file.new_path);
    }
    const returning = review.openDraftCommentCount + editedPaths.size;
    // Resolving a thread hides it from the badge, but its annotation still belongs to the unsent round.
    const hasUnsentReview = review.draftCommentCount > 0 || editedPaths.size > 0;
    const returnBlocked = !review.available || review.busy || !currentReview
      ? 'Return is unavailable' : review.drafts.hasConflicts ? 'Resolve draft conflicts'
      : hasUnsentReview ? null : 'No comments or edits to return';
    const approvalTip = approveBlocked ?? (review.drafts.hasEdits ? 'Review edited candidate' : approveTitle(getApprovalTier(request)));
    return (
      <div className="auth-actions">
        <span className="auth-action-tip" tabIndex={approveBlocked ? 0 : undefined} {...appTip(approvalTip)}>
          <button type="button" className="btn btn--success" disabled={Boolean(approveBlocked)}
            onClick={() => {
              if (approveBlocked) return;
              if (review.drafts.hasEdits) void review.freeze(openCandidate);
              else handleApprove(id, proof);
            }}>Approve</button>
        </span>
        {status === 'pending' && <>
          <span className="auth-action-tip" tabIndex={returnBlocked ? 0 : undefined} {...appTip(returnBlocked ?? undefined)}>
            <button type="button" className="btn btn--ghost" disabled={Boolean(returnBlocked)}
              aria-description={returning ? `${returning} unsent` : undefined} onClick={review.returnToRequester}>Return</button>
          </span>
          <button type="button" className="btn btn--danger" ref={rejectButton} disabled={!rejectAllowed || review.busy}
            onClick={review.openReject}>Reject</button>
        </>}
      </div>
    );
  };

  return (
    <div className="auth-sidebar-layout">
      <ViewSidebar
        {...VIEW_SIDEBAR_GEOMETRY.auth}
        className="auth-sidebar"
        ariaLabel="Approval requests"
        hidden={sidebarHidden}
        header={
          <SidebarSearchFilterHeader
            value={authSearch}
            onValueChange={(value) => { releaseDeepLink(); setAuthSearch(value); }}
            placeholder="Search approval requests..."
            searchAriaLabel="Search approval requests"
            clearAriaLabel="Clear auth search"
            inputType="text"
            onBlurWithin={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  setFilterMenuOpen(false);
                }
              }}
            filterTrigger={{
              ariaLabel: 'Advanced approval filters',
              title: 'Advanced approval filters',
              open: filterMenuOpen,
              active: Boolean(activeFilterSummary),
              onToggle: () => setFilterMenuOpen((prev) => !prev),
            }}
            summarySlot={activeFilterSummary ? <FadeText>{activeFilterSummary}</FadeText> : undefined}
            panel={filterMenuOpen ? {
              id: 'auth-filter-panel',
              variant: 'popover',
              ariaLabel: 'Approval filter and sort controls',
              onDismiss: () => setFilterMenuOpen(false),
              children: (
                <>
              <div className="sidebar-search-filter__section sidebar-search-filter__section--header">
                <span>Filters</span>
                <button type="button" className="sidebar-search-filter__clear-action" onClick={clearAuthFilters}>Clear</button>
              </div>
              <div className="sidebar-search-filter__section">
                <span className="sidebar-search-filter__label">Queue</span>
                <div className="sidebar-search-filter__options sidebar-search-filter__options--segmented">
                  {(['active', 'all', 'historical'] as AuthFilterMode[]).map((mode) => (
                    <button key={mode} type="button" className={`sidebar-search-filter__option${filterMode === mode ? ' sidebar-search-filter__option--active' : ''}`} onClick={() => { releaseDeepLink(); setFilterMode(mode); }}>
                      {mode}
                    </button>
                  ))}
                </div>
              </div>
              {filterMode === 'active' && (
                <div className="sidebar-search-filter__section">
                  <span className="sidebar-search-filter__label">Sort</span>
                  <div className="sidebar-search-filter__options sidebar-search-filter__options--segmented">
                    {(['newest', 'oldest', 'status'] as SortMode[]).map((mode) => (
                      <button key={mode} type="button" className={`sidebar-search-filter__option${sortMode === mode ? ' sidebar-search-filter__option--active' : ''}`} onClick={() => handleSortChange(mode)}>
                        {mode}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div className="sidebar-search-filter__section">
                <span className="sidebar-search-filter__label">Type</span>
                <div className="sidebar-search-filter__options">
                  {AUTH_TYPE_OPTIONS.map((opt) => (
                    <button key={opt.value} type="button" className={`sidebar-search-filter__option${typeFilter === opt.value ? ' sidebar-search-filter__option--active' : ''}`} onClick={() => { releaseDeepLink(); setTypeFilter(opt.value); }}>
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
              {uniqueRepos.length > 1 && (
                <div className="sidebar-search-filter__section">
                  <span className="sidebar-search-filter__label">Repo</span>
                  <div className="sidebar-search-filter__options">
                    <button
                      type="button"
                      className={`sidebar-search-filter__option${repoFilter === null ? ' sidebar-search-filter__option--active' : ''}`}
                      onClick={() => {
                        releaseDeepLink();
                        setRepoFilter(null);
                        setBranchFilter(null);
                        setBranchInput('');
                      }}
                    >
                      All repos
                    </button>
                    {uniqueRepos.map((repo) => {
                      const displayName = repo.includes('/') && repo.split('/').length === 2 ? repo.split('/')[1] : repo;
                      return (
                        <button
                          key={repo}
                          type="button"
                          className={`sidebar-search-filter__option${repoFilter === repo ? ' sidebar-search-filter__option--active' : ''}`}
                          onClick={() => {
                            releaseDeepLink();
                            setRepoFilter(repoFilter === repo ? null : repo);
                            setBranchFilter(null);
                            setBranchInput('');
                          }}
                        >
                          {displayName}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              {repoFilter && uniqueBranchesForRepo.length > 1 && (
                <div className="sidebar-search-filter__section">
                  <span className="sidebar-search-filter__label">Branch</span>
                  <div className="auth-sidebar__branch-filter-row">
                    <input
                      type="text"
                      className="auth-sidebar__branch-input"
                      placeholder="Filter by branch..."
                      value={branchInput}
                      list="auth-branch-list"
                      onChange={(e) => {
                        releaseDeepLink();
                        const val = (e.target as HTMLInputElement).value;
                        setBranchInput(val);
                        setBranchFilter(uniqueBranchesForRepo.includes(val) ? val : null);
                      }}
                    />
                    {branchInput && (
                      <button type="button" className="auth-sidebar__branch-clear" onClick={() => { releaseDeepLink(); setBranchInput(''); setBranchFilter(null); }} aria-label="Clear branch filter">
                        <Icon name="dismiss" />
                        </button>
                    )}
                  </div>
                  <datalist id="auth-branch-list">
                    {uniqueBranchesForRepo.map((branch) => <option key={branch} value={branch} />)}
                  </datalist>
                  <div className="auth-sidebar__branch-tags">
                    {uniqueBranchesForRepo.slice(0, 5).map((branch) => (
                      <button
                        key={branch}
                        type="button"
                        className={`auth-sidebar__branch-tag${branchFilter === branch ? ' auth-sidebar__branch-tag--active' : ''}`}
                        onClick={() => {
                          releaseDeepLink();
                          if (branchFilter === branch) {
                            setBranchFilter(null);
                            setBranchInput('');
                          } else {
                            setBranchFilter(branch);
                            setBranchInput(branch);
                          }
                        }}
                        title={branch}
                      >
                        {branch.split('/').pop() ?? branch}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <SidebarGroupBySection options={arrangement.groupByOptions} value={arrangement.groupBy} onChange={arrangement.setGroupBy} />
                </>
              ),
            } : undefined}
          />
        }
        bodyClassName="auth-sidebar__list"
      >
              {filteredSidebarItems.length === 0 ? (
                <div className="auth-sidebar__empty">
                  {authSearch
                    ? 'No requests match the search.'
                    : typeFilter !== 'all'
                      ? `No ${AUTH_TYPE_META[typeFilter].label.toLowerCase()} requests.`
                      : branchFilter
                        ? `No requests for branch ${branchFilter.split('/').pop() ?? branchFilter}.`
                        : repoFilter
                          ? `No requests for ${repoFilter.includes('/') ? repoFilter.split('/')[1] : repoFilter}.`
                          : filterMode === 'active'
                            ? 'No active requests.'
                            : filterMode === 'historical'
                              ? 'No historical requests.'
                              : 'No approval requests.'}
                </div>
              ) : (
                <SidebarArrangedList
                  arrangement={arrangement}
                  fold={fold}
                  renderRow={(request, place) => (
                    <AuthSidebarRow
                      key={place.key}
                      request={request}
                      selected={getAuthId(request) === selectedId}
                      onSelect={handleSelect}
                      showRepo={arrangement.groupBy !== 'project'}
                      actions={place.pinAction}
                      reorder={place.reorder}
                    />
                  )}
                />
              )}
      </ViewSidebar>

      {/* RIGHT detail panel */}
      <div
        className="auth-detail"
        style={{ position: 'relative' }}
      >
        {isUnopenedEntityRoute(routeResolution) && (routeResolution.status !== 'resolving' || !selectedRequest) ? (
          <EntityRouteState kind="auth" resolution={routeResolution} />
        ) : !selectedRequest ? (
          <div className="auth-detail__empty">
            <p className="text-muted">
              {selectedId && selectedNotFound
                ? `Approval request ${selectedId.slice(0, 8)} was not found — it may have been deleted or expired.`
                : selectedId && selectedFetchFailed
                  ? `Failed to load approval request ${selectedId.slice(0, 8)} — the daemon may be unavailable.`
                  : selectedId && !selectedListRequest
                    ? 'Loading request…'
                    : 'No requests in this view'}
            </p>
            {selectedId && selectedFetchFailed ? (
              <button type="button" onClick={retrySelectedFetch}>
                Retry
              </button>
            ) : null}
          </div>
        ) : (() => {
          const request = selectedRequest;
          const id = getAuthId(request);
          const status = getAuthStatus(request);
          const isFailed = isFailedLikeStatus(status);
          const isHistory = isHistoryStatus(status);
          const inlineActions = getInlineActionList(request);
          const requestActions = actionLists.get(id) ?? inlineActions;
          const actionError = actionErrors.get(id) ?? null;
          const restoredBreakdown = reviewNavigation.breakdown?.requestId === id ? reviewNavigation.breakdown : undefined;
          return (
            <AuthRequestDetail
              key={`${id}:${restoredBreakdown ? reviewNavigation.token : 'current'}`}
              navigation={reviewNavigation}
              restoredBreakdown={restoredBreakdown}
              request={request}
              onSelectRequest={handleSelect}
              findPrerequisiteRequest={ref => queue.find(item => getAuthId(item) === ref)
                ?? historyQueue?.find(item => getAuthId(item) === ref)}
              history={isHistory}
              branchMerged={isHistory && !isFailed && isBranchMerged(request, branchesByRepo)}
              executionOutput={outputs[id]}
              notice={actionError ? (
                <DetailPaneNotice
                  severity={approvalRefusal(actionError.code)?.severity ?? 'error'}
                  density="compact"
                  title={approvalRefusal(actionError.code)?.title ?? 'Approval action failed'}
                  actions={(
                    <>
                      <button
                        type="button"
                        className="btn btn--ghost"
                        disabled={inFlight.has(id)}
                        onClick={() => retryActionError(id, actionError.retry)}
                      >
                        Retry
                      </button>
                      <ContextualAction
                        aria-label="Dismiss auth error"
                        title="Dismiss auth error"
                        onClick={() => clearActionError(id)}
                      >
                        <Icon name="dismiss" /></ContextualAction>
                    </>
                  )}
                >
                  {approvalRefusal(actionError.code)?.body ?? actionError.message}
                  {approvalRefusal(actionError.code)?.setUp && (
                    <>{' '}<a href={viewHref('settings', { section: APPROVAL_SETTINGS_SECTION })}>Set up Touch ID</a></>
                  )}
                </DetailPaneNotice>
              ) : null}
              actionBundle={(
                <AuthActionBundle
                  request={request}
                  actions={requestActions}
                  inFlightActionIds={inFlightActionIds}
                  instance={instance}
                  onToggleVeto={handleToggleActionVeto}
                />
              )}
              renderActions={(review, openCandidate, rejectButton) => renderDetailActions(request, review, openCandidate, rejectButton)}
              onReject={onReject}
              onReturned={onRefreshAuthProjection}
              canWriteReview={daemonReady && canPerformOperation(instance, 'POST', `/api/auth/request/${encodeURIComponent(id)}/return`)}
              autoShowConsoleOnApproval={autoShowConsoleOnApproval}
              autoReturnToAbstractOnSuccess={autoReturnToAbstractOnSuccess}
            />
          );
        })()}

      </div>
    </div>
  );
}
