import type { InheritedTag, Result, Tag } from '../../../src/tags/tag';
import { briefingGroupHref } from './briefing-routes';
import { useQuery } from '@tanstack/react-query';
import { queryClient } from '../query/client';
import { NativeSelect } from '../components/shared/NativeSelect';
import { tagsCommand } from '../components/shared/EntityTagsEditor';
import { Icon } from '../components/icons/Icon';
import { type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { RequestFileBriefingLinks, RequestReviewRejectComposer, RequestReviewMarkdown, RequestReviewTextFile, RequestReviewDetachedDrafts, RequestReviewComments, RequestReviewCommentsButton, requestReviewVersions, RequestReviewComparison,
  useRequestReview, type RequestReviewState } from './RequestReview';
import { RequestReviewNarrative } from './RequestReviewNarrative';
import { SegmentedControl } from '../components/shared/SegmentedControl';
import type { RequestReviewComment } from '../../../src/feedback/request-review';
import type { SubmissionAttestationView } from '../../../src/feedback/review-attestation';
import { ChangeList, type DiffTargetReady } from '../components/ChangeList';
import { ViewSidebar } from '../components/ViewSidebar';
import { VIEW_SIDEBAR_GEOMETRY } from '../view-sidebar-geometry';
import { IssuePill } from '../components/shared/IssuePill';
import { GroupedReferenceList, ReferenceRow, type ReferenceGroup } from '../components/shared/GroupedReferenceList';
import { AttributionIdentity, CopyButton, IdentityEvidenceMark, type IdentityEvidence } from '../components/shared/DetailHeaderIdentity';
import { DetailPaneHeader } from '../components/shared/DetailPaneHeader';
import { DetailPaneFooter, type DetailPaneFooterSummary, type DetailPaneFooterTab } from '../components/shared/DetailPaneFooter';
import { DetailPaneIconAction } from '../components/shared/DetailPaneIconAction';
import { command, useRegisterCommands, type RegistryCommand } from '../commands';
import { appTip } from '../components/shared/AppHoverTips';
import { DetailPaneModal } from '../components/shared/DetailPaneModal';
import { DetailPaneNotice } from '../components/shared/DetailPaneNotice';
import { DetailPaneReadingColumn, DetailPaneShell, metadataItems } from '../components/shared/DetailPaneShell';
import { ContextualAction } from '../components/shared/ContextualAction';
import { EntityTimestamps } from '../components/shared/EntityTimestamps';
import { CollapsiblePanel } from '../components/shared/CollapsiblePanel';
import { DisclosureChevronIcon } from '../components/shared/DisclosureChevronIcon';
import { SidebarSearchFilterHeader } from '../components/shared/SidebarSearchFilterHeader';
import { TabLine, type TabLineTab } from '../components/shared/TabLine';
import { SidebarItemRow, VocabularyBadge } from '../components/shared/SidebarItemRow';
import { SidebarArrangedList, useSidebarArrangement } from '../components/shared/SidebarArrangement';
import { useProjectLabels } from '../hooks/useProjectLabels';
import { useSidebarFold } from '../components/shared/sidebar-fold';
import type { SidebarDragSource, SidebarReorderBinding } from '../components/shared/sidebar-order';
import { APPROVAL_DECLARATION, approvalStatus, isHistoricalApprovalStatus } from '../types/entity-metadata';
import { matchesEntityFilter } from '../query/entity-filter';
import { EntityFilterMenu, entityFilterCount, useEntityQuery } from '../components/shared/EntityFilterMenu';
import type { MarkdownPreviewPolicy } from '../components/markdown/preview';

import { linkifyResourceRefs as linkifyArtifactRefs } from '../resource-refs';
import { routeWithParams, shortRouteId } from '../routing';
import { actionErrorApplies, requestActionError, type RequestActionError as ActionError } from './request-action-error';
import { SignedActionNotice, SignedActionPending, signedActionTip, submissionEvidence, useSignedActions, type SignedActions } from '../components/shared/SignedAction';
import { formatRelativeTime } from '../lib/format';
import { createCoalescedRefresh } from '../lib/coalesced-refresh';
import { renderInlineMarkdown, renderMarkdown, stripMarkdownText } from '../lib/markdown';
import { usePersistedScrollPosition } from '../hooks/usePersistedScrollPosition';
import { ConsoleOutput } from '../components/console/ConsoleOutput';
import { type ConsoleOutput as ConsoleOutputData, consoleOutputFromText, consoleRowCount, createConsoleFold } from '../components/console/console-output';
import { readPersistedViewState, writePersistedViewState, usePersistedViewState } from '../hooks/usePersistedViewState';
import { useEditedFilter } from '../hooks/useEditedFilter';
import { useLiveLoad } from '../app-shell';
import { acquireSharedSse } from '../sse-shared';
import type { SSEPayload } from '../sse-client';
import { REQUEST_PROJECTION_EVENTS } from '../state';
import { actionEventSubject, reconcileAction, reconcileActionList } from './request-action-list';
import {
  fetchRequestHooks,
  canPerformOperation,
  getRequestActions,
  getRequestDetail,
  getRequestBriefingGroups,
  getRequestDiffFile,
  openRequestFileInEditor,
  changeRequestResponsibility,
  isApiErrorStatus,
  createRequestHook,
  setRequestActionVeto,
  rerunCandidateAcceptance,
  updateRequestHook,
  deleteRequestHook,
  type RequestAction,
  type RequestHook,
  type AttributionReadProjection,
  type MergeSignatureClaim,
  type ApprovalTier,
  type InstanceInfo,
  type ReadUserIdentity,
  requestApprovalReview, type ShownRequestApproval,
} from '../api';
import { exhausted } from '../../../src/exhaustive';
import type { RequestConvergence, RequestReturnCause } from '../../../src/types';
import {
  type RequestType,
  describeHolds,
  isRequestDependencyReady,
  type IssueAccounting,
  type RequestChangeReport,
  type RequestDependencyProjection,
  type RequestExecutionAttempt,
  type CandidateAcceptancePhase,
  type CandidateAcceptanceProjection,
  type RequestPublicationBlocker,
  type ProtectedBaseAudit,
  requestKindName,
  APPROVAL_PHASES,
} from '../../../src/contracts';
import { RequestChangeBreakdown } from './RequestChangeBreakdown';
import { useEntityRoute } from '../hooks/useEntityRoute';
import { EntityRouteState, isUnopenedEntityRoute } from '../components/shared/EntityRouteState';
import { requestChangeBreakdownStorageKey } from './request-change-breakdown-state';
import { isFailedLikeStatus } from './request-presentation';
import { badgeToneStyle, VOCABULARY, type VocabularyEntry } from '../components/shared/vocabulary';
import { StatusIndicator } from '@window-shell/react/indicators';
import { requestState, relabel, STATES, stepState, type StatusEntry } from '../components/shared/status';
import { navigateRequestFile, navigateRequestReviewView, useRequestReviewNavigation, type RequestBreakdownSnapshot, type RequestReviewNavigation, type RequestReviewView } from './request-review-navigation';
import { DiffStat } from '../components/shared/DiffStat';

const changeOrders = [{ value: 'narrative', label: 'Narrative order' }, { value: 'files', label: 'File order' }] as const;
const REQUESTS_FILTER_STORAGE_KEY = 'mandible_requests_filter:v1';

const RETAINED_FINALIZED_AUTH_KEY = 'mandible.request.retained-finalized-selection';

type RequestActionRetry =
  | { kind: 'approve'; proof?: ShownRequestApproval }
  | { kind: 'retry' }
  | { kind: 'acceptance' }
  | { kind: 'veto'; action: RequestAction; vetoed: boolean };

type RequestActionError = ActionError<RequestActionRetry>;

const ACTION_ERROR_TITLE: Record<RequestActionRetry['kind'], string> = {
  approve: 'Approval failed',
  retry: 'Retry failed',
  acceptance: 'Acceptance rerun failed',
  veto: 'Veto failed',
};

export type { RequestType } from '../../../src/contracts';

export type MandibleRequest = {
  id?: string;
  request_id?: string;
  session_id?: string | null;
  type?: RequestType;
  title?: string;
  summary?: string;
  repo?: string;
  /** The registered project `repo` resolves to; none when it names no single project. */
  project_ids?: string[];
  /** Effective tags: the request's own and its issues'. */
  tags?: Tag[];
  /** In the detail payload: the tags inherited from its issues, and from which. */
  inherited_tags?: InheritedTag[];
  base?: string;
  head?: string;
  base_branch?: string;
  head_branch?: string;
  merge_preflight_base_sha?: string | null;
  merge_effective_head_sha?: string | null;
  merge_head_sha?: string | null;
  merge_preflight_queue_fingerprint?: string | null;
  change_report?: RequestChangeReport | null;
  status?: string;
  state?: string;
  exit_code?: number | null;
  /** Issue cc8fe29 — why a `failed` execution failed. */
  failure_reason?: string | null;
  /** Issue cc8fe29 — every execution of this request, oldest first (detail route only). */
  execution_attempts?: RequestExecutionAttempt[];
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
  /** A merge's authored Verification and Caveats; null on legacy merges, whose Description is their whole Git message. */
  verification?: string | null;
  caveats?: string | null;
  commit_message_digest?: string | null;
  /** Detail route only: the exact Git message bytes the digest binds, on merges that have one. */
  merge_message?: string | null;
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
  dependencies?: RequestDependencyProjection[];
  requested_by_user_id?: string | null;
  requester_evidence_method?: string | null;
  requester_credential_id?: string | null;
  approved_by_user_id?: string | null;
  /** False for an ungated merge: no human approves it. */
  approval_required?: boolean | null;
  execution_evidence_id?: string | null;
  supersedes_request_id?: string | null;
  superseded_by_request_id?: string | null;
  /** Why the request last went back to its agent; null when it never did. */
  return_cause?: RequestReturnCause | null;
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
  publication_blocker?: RequestPublicationBlocker | null;
  // Issue 117ba80 — protected-base commits that are neither Mandible merges nor operator-signed.
  base_audit?: ProtectedBaseAudit | null;
  // Issue 60e5e03 — a pending merge's target protection; `repo` is the target's registered work repository.
  base_coverage?: { kind: 'protected' | 'not_confirmed' | 'unprotected'; repo: string | null } | null;
  action_count?: number;
  actions?: RequestAction[];
  convergence?: RequestConvergence | null;
  [key: string]: unknown;
};

function requestPrerequisites(request: MandibleRequest) {
  return (request.depends_on_ids ?? []).map(id => {
    const matches = (request.dependencies ?? []).filter(dependency => dependency.requested_id === id);
    const dependency = matches.length === 1 ? matches[0] : undefined;
    return { id, dependency, state: dependency?.state ?? 'unavailable', ready: isRequestDependencyReady(dependency) };
  });
}

function publicationBlockerTitle(blocker: RequestPublicationBlocker): string {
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
type FindRequest = (id: string) => MandibleRequest | undefined;

function RequestPrerequisiteRow({ prerequisite, findRequest, onSelect }: {
  prerequisite: Prerequisite;
  findRequest: FindRequest;
  onSelect: (id: string) => void;
}) {
  const { id, dependency, state } = prerequisite;
  const reference = dependency?.request_id ?? id;
  const known = findRequest(reference);
  const resolved = useEntityRoute('request', known ? null : dependency?.request_id);
  const entity = resolved.status === 'resolved' ? resolved.entity : undefined;
  const short = typeof (known?.short_id ?? entity?.short_id) === 'string' ? String(known?.short_id ?? entity?.short_id) : shortRouteId(reference);
  const title = known ? getRequestTitle(known) : typeof entity?.title === 'string' && entity.title ? entity.title : short;
  const request: MandibleRequest = { ...(known ?? entity), id: reference, title, status: dependency?.status ?? state };
  const lifecycle = getStatusEntry(request);
  const unresolved = !dependency?.request_id;
  return (
    <SidebarItemRow
      itemId={reference}
      label={stripMarkdownText(title)}
      content={<span dangerouslySetInnerHTML={{ __html: linkifyArtifactRefs(renderInlineMarkdown(title)) }} />}
      selectionLabel={stripMarkdownText(title)}
      onSelect={() => onSelect(reference)}
      leading={<StatusIndicator entry={unresolved ? relabel(STATES.step.failed, lifecycle.label) : lifecycle} display="icon" />}
      badges={unresolved ? null : <VocabularyBadge vocabulary={VOCABULARY.requestType} value={getRequestType(request)} />}
    />
  );
}

function RequestPrerequisiteRows({ prerequisites, findRequest, onSelect }: {
  prerequisites: readonly Prerequisite[];
  findRequest: FindRequest;
  onSelect: (id: string) => void;
}) {
  return <div className="request-footer__rows" role="group" aria-label="Request prerequisites">
    {prerequisites.map(prerequisite =>
      <RequestPrerequisiteRow key={prerequisite.id} prerequisite={prerequisite} findRequest={findRequest} onSelect={onSelect} />)}
  </div>;
}

/** Ready prerequisites out of all; done once every one is ready, failed when one can no longer become ready. */
function prerequisitesSummary(prerequisites: readonly Prerequisite[]) {
  const ready = prerequisites.filter(prerequisite => prerequisite.ready).length;
  const blocked = prerequisites.some(prerequisite => !prerequisite.ready && prerequisite.state !== 'pending');
  return {
    state: ready === prerequisites.length ? STATES.step.done : blocked ? STATES.step.failed : STATES.step.waiting,
    text: `${ready}/${prerequisites.length}`,
  };
}

type RequestQueueViewProps = {
  queue: MandibleRequest[];
  historyQueue?: MandibleRequest[];
  outputs: Record<string, ConsoleOutputData>;
  /** Known branch names per repo — used to detect stale entries whose branch was merged & deleted. */
  branchesByRepo?: Record<string, string[]>;
  selectedRequestId?: string | null;
  /** The ref of an `/request/<ref>` path: the view selects and scrolls to the request it names. */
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
  onSelectedRequestChange?: (id: string | null) => void;
  /** Explicit row/filter navigation; passive selection updates only notify onSelectedRequestChange. */
  onNavigateRequest?: (id: string | null) => void;
  onApprove: (requestId: string, proof: ShownRequestApproval | undefined, signal: AbortSignal) => Promise<void>;
  onReject: (requestId: string, reason?: string) => void | Promise<void>;
  onRetry: (requestId: string) => void | Promise<void>;
  onRefreshRequestProjection?: (signal: AbortSignal) => Promise<void>;
  autoShowConsoleOnApproval?: boolean;
  autoReturnToAbstractOnSuccess?: boolean;
  retainFinalizedSelection?: boolean;
};

function getRequestId(request: MandibleRequest): string {
  return request.id || request.request_id || '';
}

type RequestBodyProjection = Pick<MandibleRequest, 'diff_summary' | 'spec_content' | 'output' | 'change_report' | 'actions'>;

function retainKnownRequestBody(request: MandibleRequest, known?: RequestBodyProjection): MandibleRequest {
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

function getRequestTitle(request: MandibleRequest): string {
  return request.title || request.summary || requestKindName(getRequestType(request));
}

function getRequestStatus(request: MandibleRequest): string {
  return approvalStatus(request);
}

function getRequestType(request: MandibleRequest): RequestType {
  return request.type ?? 'merge';
}

function getApprovalTier(request: MandibleRequest): ApprovalTier {
  return request.approval_tier ?? 'signed';
}

/**
 * What the request itself says about its approval, which outranks the execution evidence's method; undefined leaves
 * the evidence to that method. The approved submission's attestation decides; an approval recorded before
 * submissions were signed has only its merge signature, if any. `approved` is null when the review records no
 * approved submission, and undefined until the review is read.
 */
function approverEvidence(request: MandibleRequest, approved: SubmissionAttestationView | null | undefined, signature: MergeSignatureClaim): IdentityEvidence | undefined {
  if (getApprovalTier(request) === 'none') return undefined;
  if (approved && approved.state !== 'unattested') return submissionEvidence(approved);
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
      return request.approver && approved !== undefined ? submissionEvidence(approved ?? { state: 'unattested', reason: 'legacy' }) : undefined;
  }
}

/** Returns true when the request type has meaningful diff stats to display. */
function typeHasDiffStats(type: RequestType): boolean {
  return type === 'merge' || type === 'commit';
}

function getStats(request: MandibleRequest): { files: number | null; additions: number | null; deletions: number | null } {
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

function getCreatedAtMs(request: MandibleRequest): number | null {
  return getTimestampMs(request.created_at ?? null);
}

function getResolvedAtMs(request: MandibleRequest): number {
  const resolved = getTimestampMs(request.resolved_at ?? null);
  if (resolved != null) return resolved;
  const created = getCreatedAtMs(request);
  return created ?? Date.now();
}

/** Issue cc8fe29 — shown once a request has failed at least once or run more than once. */
function visibleExecutionAttempts(request: MandibleRequest): RequestExecutionAttempt[] {
  const attempts = request.execution_attempts ?? [];
  return attempts.length > 1 || attempts.some((attempt) => attempt.result === 'failed') ? attempts : [];
}

const isHistoryStatus = isHistoricalApprovalStatus;

function isActiveApprovalStatus(status: string): boolean {
  return status === 'approved' || status === 'executing';
}

const MERGE_CONFLICT_MARKERS = ['merge conflict', 'conflicts remain', 'manual resolution'];

/** Once the output reports a merge conflict, the merge needs attention for the rest of the run. */
function foldMergeConflict(reported: boolean, line: string): boolean {
  if (reported) return true;
  // eslint-disable-next-line no-control-regex
  const text = line.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').toLowerCase();
  return MERGE_CONFLICT_MARKERS.some(marker => text.includes(marker));
}

/**
 * The request's state. A completed request keeps its label, but its icon is that of its post-merge work while that work
 * is unconfirmed or has failed.
 */
function getStatusEntry(request: MandibleRequest): StatusEntry {
  const entry = requestState(getRequestStatus(request), getRequestType(request));
  const convergence = mergedConvergence(request);
  return convergence && convergence.state !== 'complete' ? relabel(CONVERGENCE_STEP[convergence.state], entry.label) : entry;
}

/** Why a returned request is back with its agent, or what the post-merge work of a completed one has confirmed, for the tip of its state. */
function getStatusTip(request: MandibleRequest): string | undefined {
  if (getRequestStatus(request) === 'returned') return headMoveTitle(request.return_cause);
  const convergence = mergedConvergence(request);
  return convergence ? convergenceTitle(convergence) : undefined;
}

function headMoveTitle(cause: RequestReturnCause | null | undefined): string | undefined {
  if (cause?.kind !== 'head_moved') return undefined;
  const from = cause.from_sha.slice(0, 12);
  return cause.to_sha ? `Branch moved from ${from} to ${cause.to_sha.slice(0, 12)}` : `Branch deleted at ${from}`;
}

/** The request's state as an icon, whose tip is the state's or its post-merge work's. */
function statusWithTip(request: MandibleRequest): StatusEntry {
  const entry = getStatusEntry(request);
  const tip = getStatusTip(request);
  return tip ? relabel(entry, tip) : entry;
}

function mergedConvergence(request: MandibleRequest): ConvergenceSummary | null {
  return getRequestStatus(request) === 'completed' ? getConvergence(request) : null;
}

/**
 * Issue 27241e6 — convergence is the second half of "delivered". `Completed`
 * on its own only says the merge landed; these three values say whether the
 * registered post-merge work has been confirmed.
 */
type ConvergenceSummary = RequestConvergence & {
  state: 'complete' | 'pending' | 'failed';
};

function getConvergence(request: MandibleRequest): ConvergenceSummary | null {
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

/** A duration as `m:ss`. */
function clockDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** The current time, advancing each second while `ticking`. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  return now;
}

/** The run's state, and its elapsed time at `now` while it runs or its duration once it has finished. */
function acceptanceFooterSummary(acceptance: CandidateAcceptanceProjection | null, now: number): DetailPaneFooterSummary | undefined {
  if (!acceptance) return undefined;
  const step = acceptanceStep(acceptance);
  const end = acceptance.state === 'running' ? now : acceptance.finished_at;
  const text = acceptance.started_at !== null && end !== null ? clockDuration(end - acceptance.started_at) : undefined;
  return { state: relabel(step, acceptanceTip(acceptance, step)), text };
}

/** A finished phase's duration in tenths of a second; a running phase's elapsed time at `now` in whole seconds. */
function phaseDuration(phase: CandidateAcceptancePhase, now: number): string {
  if (phase.status === 'running') return `${Math.max(0, Math.floor((now - phase.started_at) / 1000))} s`;
  return phase.elapsed_ms === null ? '' : acceptanceSeconds(phase.elapsed_ms);
}

/** The run's reason, warnings and per-stage timings at `now`. */
function AcceptancePanel({ acceptance, now }: { acceptance: CandidateAcceptanceProjection; now: number }) {
  return (
    <div className="request-acceptance">
      {acceptance.reason && <p className="request-acceptance__reason">{acceptance.reason}</p>}
      {acceptance.warnings.length > 0 && (
        <ul className="request-acceptance__warnings">
          {acceptance.warnings.map(warning => <li key={warning}>{warning}</li>)}
        </ul>
      )}
      {acceptance.phases.length > 0 && (
        <table className="request-acceptance__phases">
          <thead><tr><th scope="col">Phase</th><th scope="col" aria-label="State" /><th scope="col">Duration</th><th scope="col">Expected</th></tr></thead>
          <tbody>
            {acceptance.phases.map(phase => (
              <tr key={phase.name} className={phase.status === 'failed' ? 'request-acceptance__phase--failed' : undefined}>
                <th scope="row">{phase.name.replaceAll('_', ' ')}</th>
                <td><StatusIndicator entry={stepState(phase.status)} display="icon" /></td>
                <td>{phaseDuration(phase, now)}</td>
                <td>{phase.expected_ms === null ? '' : acceptanceSeconds(phase.expected_ms)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function getInlineActionList(request: MandibleRequest): RequestAction[] | undefined {
  if (!Array.isArray(request.actions)) return undefined;
  if (request.actions.length === 0 && typeof request.action_count === 'number' && request.action_count > 0) return undefined;
  return request.actions;
}

/** The action's kind as what it does to its object; the heading of its group. */
function formatActionKind(kind: RequestAction['kind']): string {
  switch (kind) {
    case 'comment_add': return 'Add comment';
    case 'issue_close': return 'Close issue';
    case 'issue_keep_open': return 'Keep issue open';
    case 'worker_status_set': return 'Set worker status';
    case 'tag_add': return 'Add tag';
    case 'tag_rm': return 'Remove tag';
    case 'checkpoint_add': return 'Add checkpoint';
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

/** A machine kind such as `accepted-release` as words: "Accepted release". */
function humanizeKind(kind: string): string {
  const words = kind.replace(/[-_]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function actionPayloadSummary(action: RequestAction, preview = true): string {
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
      return String(payload.value ?? '');
    case 'tag_add':
    case 'tag_rm':
      return String(payload.tag ?? '');
    case 'checkpoint_add':
      return preview ? humanizeKind(String(payload.kind ?? '')) : JSON.stringify(payload.payload ?? {}, null, 2);
    case 'link_add': {
      const target = String(payload.target ?? '');
      const type = payload.type ? ` as ${String(payload.type)}` : '';
      const note = payload.note ? `: ${summarize(String(payload.note), 120)}` : '';
      return `${target}${type}${note}`;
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

/** The issues a request declares it closes, when it has no recorded actions to close them. */
function unrecordedIssueClosures(request: MandibleRequest, actions: readonly RequestAction[]): string[] {
  const declared = request.issue_closures ?? request.issues;
  return actions.length === 0 && Array.isArray(declared)
    ? uniqueStrings(declared.filter((ref): ref is string => typeof ref === 'string'))
    : [];
}

/** Whether the merge will do anything beyond the merge itself: recorded actions, declared closures, or held issues. */
function hasMergeActions(request: MandibleRequest, actions: readonly RequestAction[]): boolean {
  return actions.length > 0 || unrecordedIssueClosures(request, actions).length > 0 || (request.issue_accounting?.held ?? []).length > 0;
}

function RequestMergeActions({
  request,
  actions,
  inFlightActionIds,
  instance,
  onToggleVeto,
}: {
  request: MandibleRequest;
  actions?: RequestAction[];
  inFlightActionIds: Set<string>;
  instance?: InstanceInfo | null;
  onToggleVeto: (requestId: string, action: RequestAction, vetoed: boolean) => void;
}): JSX.Element | null {
  const requestId = getRequestId(request);
  const repoId = request.repo ?? '';
  const [expandedActionIds, setExpandedActionIds] = usePersistedViewState(
    `request-action-expanded:${requestId}`,
    normalizeExpandedActionIds,
    DEFAULT_EXPANDED_ACTION_IDS,
  );
  const expandedIds = useMemo(() => new Set(expandedActionIds), [expandedActionIds]);
  const status = getRequestStatus(request);
  const canVeto = status === 'pending';
  const actionRows = actions ?? [];
  const unrecordedClosures = unrecordedIssueClosures(request, actionRows);
  const heldIssues = request.issue_accounting?.held ?? [];
  const conditionalHolds = (action: RequestAction) => {
    if (action.kind !== 'issue_close' || action.payload?.when_released !== true) return null;
    const entry = heldIssues.find((issue) => issue.issue === action.target_issue_ref || issue.issue_id === action.target_issue_ref);
    return entry ? describeHolds(entry) : '';
  };

  const toggleExpanded = (actionId: string) => {
    setExpandedActionIds((prev) => {
      const next = new Set(prev);
      if (next.has(actionId)) next.delete(actionId);
      else next.add(actionId);
      return Array.from(next);
    });
  };

  const groups = new Map<string, ReferenceGroup & { rows: JSX.Element[] }>();
  const addRow = (title: string, row: JSX.Element) => {
    const group = groups.get(title) ?? { key: title, title, rows: [] };
    group.rows.push(row);
    groups.set(title, group);
  };
  const approved = status !== 'pending';

  for (const ref of unrecordedClosures) {
    addRow('Close issue', (
      <ReferenceRow key={ref} className="request-action-row" reference={<IssuePill issueRef={ref} context={repoId} layout="compact-row" />} />
    ));
  }
  for (const action of actionRows) {
    const vetoed = action.state === 'vetoed';
    const vetoBusy = inFlightActionIds.has(action.id);
    const canToggle = canVeto && (action.state === 'staged' || action.state === 'vetoed');
    const detail = action.outcome_detail || actionPayloadSummary(action, false);
    const canExpand = Boolean(detail) && (action.kind !== 'issue_close' || action.state !== 'staged');
    const expanded = canExpand && expandedIds.has(action.id);
    const holds = conditionalHolds(action);
    const kindLabel = holds === null ? formatActionKind(action.kind) : 'Close issue when released';
    const summary = holds !== null ? holds || null : action.kind === 'issue_close' ? null : actionPayloadSummary(action);
    addRow(kindLabel, (
      <ReferenceRow
        key={action.id}
        className={`request-action-row request-action-row--${action.state}${canExpand ? ' request-action-row--expandable' : ''}${expanded ? ' request-action-row--expanded' : ''}`}
        {...appTip(action.outcome_detail ?? undefined)}
        reference={<IssuePill issueRef={action.target_issue_ref} context={repoId} layout="compact-row" />}
        summary={summary && <span className="request-action-row__summary" {...appTip(summary)}>{summary}</span>}
        detail={expanded && detail && (
          <div id={`request-action-detail-${action.id}`} className="request-action-row__detail">{detail}</div>
        )}
        trailing={(
          <>
            {canExpand && (
              <button
                type="button"
                className="request-action-row__expand"
                aria-expanded={expanded}
                aria-controls={`request-action-detail-${action.id}`}
                aria-label={`${expanded ? 'Collapse' : 'Expand'} ${kindLabel} action`}
                onClick={() => toggleExpanded(action.id)}
              >
                <DisclosureChevronIcon expanded={expanded} size={13} />
              </button>
            )}
            {!canToggle && (approved || action.state !== 'staged') && (
              <StatusIndicator entry={STATES.action[action.state]} display="icon" />
            )}
            {canToggle && (
              <DetailPaneIconAction
                label={vetoBusy ? 'Saving' : vetoed ? 'Restore' : 'Veto'}
                className={`request-action-row__veto${vetoed ? ' request-action-row__veto--on' : ''}`}
                aria-pressed={vetoed}
                disabled={vetoBusy || !canPerformOperation(
                  instance,
                  'POST',
                  `/api/requests/${encodeURIComponent(requestId)}/actions/${encodeURIComponent(action.id)}/veto`,
                  { vetoed: !vetoed },
                )}
                onClick={() => onToggleVeto(requestId, action, !vetoed)}
              >
                <Icon name={vetoed ? 'resume' : 'dismiss'} size={14} />
              </DetailPaneIconAction>
            )}
          </>
        )}
      />
    ));
  }
  for (const issue of heldIssues.filter((held) => !held.closes_by)) {
    const holds = describeHolds(issue);
    addRow('Held open', (
      <ReferenceRow
        key={issue.issue_id}
        className="request-action-row request-action-row--held"
        reference={<IssuePill issueRef={issue.issue} context={repoId} layout="compact-row" />}
        summary={<span className="request-action-row__summary" {...appTip(holds)}>{holds}</span>}
      />
    ));
  }

  return <GroupedReferenceList groups={[...groups.values()]} />;
}

/** The actions' count before the merge; afterwards their progress: settled out of those not vetoed. */
function mergeActionsSummary(request: MandibleRequest, actions: RequestAction[] | undefined): DetailPaneFooterSummary {
  const live = (actions ?? []).filter(action => action.state !== 'vetoed');
  const settled = live.filter(action => action.state !== 'staged').length;
  if (getRequestStatus(request) !== 'completed' && settled === 0) return { text: String(live.length) };
  const state = live.some(action => action.state === 'failed') ? STATES.step.failed
    : settled === live.length ? STATES.step.done : STATES.step.running;
  return { state, text: `${settled}/${live.length}` };
}

/** Check if the request's head_branch no longer exists in the repo's known branches. */
function isBranchMerged(
  request: MandibleRequest,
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

function getRequestHash(request: MandibleRequest): string {
  const id = getRequestId(request);
  return id ? id.slice(0, 8) : '';
}

function formatMetadataTimestamp(value?: string | number | null): string | null {
  const timestamp = getTimestampMs(value ?? null);
  if (timestamp == null) return null;
  return `${formatRelativeTime(timestamp, { style: 'recent' })} (${new Date(timestamp).toLocaleString()})`;
}

function getStringField(request: MandibleRequest, field: string): string | null {
  const value = request[field];
  return typeof value === 'string' && value.trim() ? value : null;
}

function MetadataRow({ label, value }: { label: string; value: string | JSX.Element | null | undefined }): JSX.Element | null {
  if (value == null || value === '') return null;
  return (
    <div className="request-detail-metadata__row">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

async function copyRequestText(value: string): Promise<void> {
  if (!value || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
  await navigator.clipboard.writeText(value);
}

const REQUEST_DESCRIPTION_PREVIEW: MarkdownPreviewPolicy = { softBreaks: 'preserve' };
const MERGE_DESCRIPTION_PREVIEW: MarkdownPreviewPolicy = { softBreaks: 'preserve', sectionLabels: true };

type RequestDetailView = Exclude<RequestReviewView, 'info'> | 'abstract';

function draftDiscardCommand(path: string, run: () => void, disabled: boolean): RegistryCommand {
  const id = `request.discardDraft:${path}` as const;
  const title = `Discard edits to ${path}`;
  return disabled ? { id, title, context: 'view', enabled: false, run } : { id, title, context: 'view', enabled: true, run };
}

function RequestDetail({
  request,
  history,
  mergeActions,
  renderActions,
  onReject,
  onReturned,
  signed,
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
  request: MandibleRequest;
  findPrerequisiteRequest: FindRequest;
  onSelectRequest: (id: string) => void;
  history?: boolean;
  branchMerged?: boolean;
  /** The Actions on merge panel and the actions it shows. */
  mergeActions: { panel: JSX.Element; actions: RequestAction[] | undefined };
  renderActions: (review: RequestReviewState, openCandidate: () => void, rejectButton: RefObject<HTMLButtonElement | null>) => JSX.Element | null;
  onReject: (id: string, reason: string) => void | Promise<void>;
  onReturned?: (signal: AbortSignal) => Promise<void>;
  signed: SignedActions;
  canWriteReview: boolean;
  executionOutput?: ConsoleOutputData;
  notice?: JSX.Element | null;
  autoShowConsoleOnApproval?: boolean;
  autoReturnToAbstractOnSuccess?: boolean;
  navigation: RequestReviewNavigation;
  restoredBreakdown?: RequestBreakdownSnapshot;
}): JSX.Element {
  const requestType = getRequestType(request);
  useLayoutEffect(() => {
    if (!restoredBreakdown) return;
    writePersistedViewState(requestChangeBreakdownStorageKey(getRequestId(request)), restoredBreakdown.breakdown);
    for (const [key, position] of Object.entries(restoredBreakdown.itemOffsets)) writePersistedViewState(key, position);
  }, [restoredBreakdown]);
  const normalizeDisclosure = (value: unknown, expanded: boolean) => typeof value === 'boolean' ? value : expanded;
  const [showSpec, setShowSpec] = usePersistedViewState(`request-spec-expanded:${getRequestId(request)}`, normalizeDisclosure, false);
  const [showDirtyNote, setShowDirtyNote] = usePersistedViewState(`request-protected-root-expanded:${getRequestId(request)}`, normalizeDisclosure, true);
  const [showVerification, setShowVerification] = usePersistedViewState(`request-verification-expanded:${getRequestId(request)}`, normalizeDisclosure, true);
  const [showCaveats, setShowCaveats] = usePersistedViewState(`request-caveats-expanded:${getRequestId(request)}`, normalizeDisclosure, true);
  const [savedViewMode, setSavedViewMode] = usePersistedViewState<RequestDetailView>(
    `request-review-tab:${getRequestId(request)}`,
    (value, defaults) => value === 'abstract' || value === 'console' || value === 'diff' || value === 'breakdown' ? value : defaults,
    autoShowConsoleOnApproval && getRequestStatus(request) === 'executing' ? 'console' : 'abstract',
  );
  const requestedView = navigation.view === 'info' ? 'abstract' : navigation.view ?? savedViewMode;
  const viewMode = requestedView === 'breakdown' && requestType !== 'merge' ? 'abstract' : requestedView;
  const setViewMode = (view: RequestDetailView) => {
    setSavedViewMode(view);
    navigateRequestReviewView(getRequestId(request), view === 'abstract' ? 'info' : view);
  };
  const bodyRef = useRef<HTMLDivElement>(null);
  const [bodyElement, setBodyElement] = useState<HTMLDivElement | null>(null);
  const attachBody = useCallback((node: HTMLDivElement | null) => { bodyRef.current = node; setBodyElement(node); }, []);
  const targetToken = navigation.file ? `${getRequestId(request)}:${navigation.token}` : undefined;
  const targetReady = useRef<{ token: string; result: DiffTargetReady } | null>(null);
  const [unmatchedTarget, setUnmatchedTarget] = useState<string | null>(null);
  const hasConsoleReadingPosition = readPersistedViewState<number | null>(
    `request-review-scroll:${getRequestId(request)}:console`,
    value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null,
    null,
  ) !== null;
  const scrollRestoring = usePersistedScrollPosition(bodyRef, `request-review-scroll:${getRequestId(request)}:${viewMode}`, {
    initialPosition: viewMode === 'breakdown' ? restoredBreakdown?.outerOffset : undefined,
    target: viewMode === 'console' && !hasConsoleReadingPosition ? {
      token: `${getRequestId(request)}:console-tail`,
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
    const update = () => node.style.setProperty('--request-diff-target-scroll-space', `${Math.max(0, node.clientHeight - 8)}px`);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => { observer.disconnect(); node.style.removeProperty('--request-diff-target-scroll-space'); };
  }, [targetToken, viewMode]);
  const [metadataOpen, setMetadataOpen] = useState(false);
  const [responsibilityDialog, setResponsibilityDialog] = useState<Record<string, unknown> | null>(null);
  const [responsibilityReason, setResponsibilityReason] = useState('');
  const [responsibilityError, setResponsibilityError] = useState<string | null>(null);
  const [responsibilityBusy, setResponsibilityBusy] = useState(false);
  const openResponsibility = async () => {
    setResponsibilityError(null);
    try { setResponsibilityDialog(await getRequestDetail(getRequestId(request))); }
    catch (error) { setResponsibilityError(error instanceof Error ? error.message : String(error)); }
  };
  const changeResponsibility = async (action: 'assume' | 'release' | 'withdraw') => {
    if (!responsibilityDialog) return;
    setResponsibilityBusy(true); setResponsibilityError(null);
    try {
      await changeRequestResponsibility(getRequestId(request), action, responsibilityDialog, responsibilityReason);
      setResponsibilityDialog(await getRequestDetail(getRequestId(request)));
      setResponsibilityReason('');
    } catch (error) { setResponsibilityError(error instanceof Error ? error.message : String(error)); }
    finally { setResponsibilityBusy(false); }
  };
  const [gitMessage, setGitMessage] = useState<Result<string, string> | null>(null);
  const openGitMessage = async () => {
    try {
      const detail = await getRequestDetail(getRequestId(request)) as MandibleRequest | null;
      setGitMessage(typeof detail?.merge_message === 'string'
        ? { ok: true, value: detail.merge_message }
        : { ok: false, error: 'The request has no generated Git message.' });
    } catch (error) { setGitMessage({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
  };
  const headerRef = useRef<HTMLElement>(null);
  const rejectButton = useRef<HTMLButtonElement>(null);

  const commitMsg = typeof request.commit_message === 'string' ? request.commit_message : '';
  const specContent = typeof request.spec_content === 'string' ? request.spec_content : '';
  const dirtyAction = request.protected_root_dirty_action ?? null;
  const diffRaw = typeof request.diff_summary === 'string' ? request.diff_summary : '';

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
  const fullId = getRequestId(request);
  const status = getRequestStatus(request);
  const review = useRequestReview(fullId, status, request.updated_at, request.lifecycle_revision, canWriteReview, signed, onReject, onReturned);
  const briefingGroups = useQuery({
    queryKey: ['request-briefing-groups', fullId, request.updated_at],
    queryFn: ({ signal }) => getRequestBriefingGroups(fullId, signal),
    enabled: requestType === 'merge',
  }, queryClient).data ?? [];
  const [changeOrder, setChangeOrder] = usePersistedViewState<'narrative' | 'files'>(
    `request-change-order:${fullId}`, value => value === 'files' ? 'files' : 'narrative', 'narrative',
  );
  const hasNarrative = !review.readOnly && review.data?.round.owner.request_id === fullId && !!review.data.narrative;
  const narrativeOrder = hasNarrative && changeOrder === 'narrative' && !navigation.file
    && review.navigation?.comment.source.kind !== 'request_file';
  const description = review.data?.round.bindings.find(binding => binding.source.kind === 'request_description');
  const verificationBinding = review.data?.round.bindings.find(binding => binding.source.kind === 'request_verification');
  const caveatsBinding = review.data?.round.bindings.find(binding => binding.source.kind === 'request_caveats');
  const comparedVersion = review.data?.versions.find(version => version.id === review.target?.id);
  const historical = review.target?.kind === 'revision';
  const displayedDescription = historical ? comparedVersion?.description : description?.source.kind === 'request_description'
    ? description.source.text : request.commit_message;
  const changeReport = review.readOnly ? review.comparison : request.change_report;
  const revisionVersions = requestReviewVersions(review, fullId, onSelectRequest, () => setViewMode('diff'));
  const successorId = request.superseded_by_request_id;
  const successorShort = successorId ? findPrerequisiteRequest(successorId)?.short_id : undefined;
  const successor = successorId ? {
    label: `Superseded by request:${typeof successorShort === 'string' ? successorShort : shortRouteId(successorId)}`,
    run: () => onSelectRequest(successorId),
  } : undefined;
  const selectFile = (index: number) => {
    const file = review.data?.narrative_report?.files[index];
    if (!file) return;
    review.setNavigation(null);
    review.clearSelection();
    setSavedViewMode('diff');
    navigateRequestReviewView(fullId, 'diff', { oldPath: file.old_path, newPath: file.new_path });
  };
  const selectComment = (comment: RequestReviewComment) => {
    if (review.readOnly) review.selectComparison();
    if (comment.source.kind === 'request_description' || comment.source.kind === 'request_verification' || comment.source.kind === 'request_caveats') {
      if (comment.source.kind === 'request_verification') setShowVerification(true);
      if (comment.source.kind === 'request_caveats') setShowCaveats(true);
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
  const runtimeVerification = mergedConvergence(request)?.runtime_verification;
  const acceptance = request.candidate_acceptance ?? null;
  const acceptanceNow = useNow(acceptance?.state === 'running');
  const acceptanceSummary = acceptanceFooterSummary(acceptance, acceptanceNow);
  const baseAudit = status === 'pending' ? request.base_audit ?? null : null;
  const foldConflict = useMemo(() => createConsoleFold(foldMergeConflict, false), []);
  const mergeConflict = status === 'executing' && foldConflict(consoleOutput);
  const executionAttempts = visibleExecutionAttempts(request);
  const prerequisites = requestPrerequisites(request);
  const failedLike = isFailedLikeStatus(status);
  const requestHash = getRequestHash(request);

  const baseBranch = request.base_branch ?? request.base;
  const headBranch = request.head_branch ?? request.head;
  const repoId = request.repo ?? '';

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


  const showDiffStats = typeHasDiffStats(requestType);
  const hasStats = stats.files != null || stats.additions != null || stats.deletions != null;
  const statsSummary = showDiffStats && hasStats
    ? <>{formatNumber(stats.files ?? 0)} files · <DiffStat additions={stats.additions ?? 0} deletions={stats.deletions ?? 0} /></>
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
  const approvalEvidence = approverEvidence(request, review.data && (review.data.approved?.attestation ?? null), request.merge_signature ?? { state: 'none' });

  const createdAt = formatMetadataTimestamp(request.created_at ?? null);
  const lastExecutedAt = formatMetadataTimestamp(request.last_executed_at ?? null);
  const resolvedAt = formatMetadataTimestamp(request.resolved_at ?? null);
  const finalizedAt = formatMetadataTimestamp(request.finalized_at as string | number | null | undefined);
  const mergeSha = getStringField(request, 'merge_sha') ?? getStringField(request, 'merged_sha');
  const targetRepo = getStringField(request, 'target_repo_root');

  const modeTabs: readonly TabLineTab[] = [
    { id: 'abstract', label: 'Info', icon: 'info' },
    { id: 'console', label: 'Console', icon: 'terminal' },
    ...(requestType === 'merge' ? [{ id: 'breakdown', label: 'Breakdown', icon: 'workflow' } as const] : []),
    { id: 'diff', label: 'Diff', icon: 'diff' },
  ];
  const subheader = (
    <div className="request-detail__aux-left">
      <TabLine
        ariaLabel="Request view"
        tabs={modeTabs}
        active={viewMode}
        onActivate={(tab) => setViewMode(tab as RequestDetailView)}
        labels="hidden"
        edge="bottom"
        idPrefix="request-detail"
      />
    </div>
  );

  const selectedDiffFile = commentTarget ?? navigation.file;
  const reviewedChanges = () => (
    <ChangeList
            files={changeReport?.files}
            expandFirst
            patch={requestType === 'merge' || review.readOnly || changeReport ? undefined : diffRaw}
            emptyLabel={requestType === 'merge' && request.change_report === null ? 'Change inventory unavailable' : undefined}
            scope={`request:${getRequestId(request)}`}
            revision={changeReport?.comparison.head_sha}
            loadFile={(_file, index, signal) => getRequestDiffFile(fullId, index, signal,
              review.target?.kind === 'against' ? review.target.id : undefined, undefined, historical ? review.target?.id : undefined)}
            target={commentTarget ?? (navigation.file && targetToken ? { ...navigation.file, navigationToken: targetToken } : undefined)}
            lineTarget={lineTarget}
            openInEditor={requestType === 'merge' && request.head_branch ? path => openRequestFileInEditor(fullId, path) : undefined}
            renderFileStatus={file => {
              const status = review.readOnly ? null : review.drafts.fileStatus(file.new_path);
              const label = status === 'conflict' ? 'Draft conflict' : status === 'draft' ? 'Review draft' : file.operator_edited ? 'Operator edit' : null;
              return label && <span className="change-list__badge">{label}</span>;
            }}
            renderFileActions={(_file, index) => <RequestFileBriefingLinks groups={review.readOnly ? [] : briefingGroups} index={index} />}
            renderTextFile={(file, pair, index, view) => <RequestReviewTextFile review={review} pair={pair} index={index} view={view}
              headerControls={selectedDiffFile ? selectedDiffFile.oldPath === file.old_path && selectedDiffFile.newPath === file.new_path : index === 0} />}
            contentReady={review.readOnly ? Boolean(review.comparison) || !comparedVersion?.head : requestType === 'merge'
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
            ariaLabel="Request changes"
          />
  );

  const overlays = (
    <>
    <DetailPaneModal
      open={metadataOpen}
      onClose={() => setMetadataOpen(false)}
      titleId="request-metadata-title"
      title="Request metadata"
      closeLabel="Close request metadata"
      excludeAboveRef={headerRef}
      scrollOwnerSelector=".request-detail"
      scrollLockClassName="request-detail--metadata-open"
      className="request-detail__metadata-modal"
      panelClassName="request-detail__metadata-panel"
    >
      <dl className="request-detail-metadata__content">
        <MetadataRow
          label="Full request id"
          value={(
            <button
              type="button"
              className="request-detail-metadata__copy"
              onClick={() => void copyRequestText(fullId)}
            >
              {fullId || 'unknown'}
            </button>
          )}
        />
        <MetadataRow label="Status" value={status} />
        <MetadataRow label="Type" value={requestType} />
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
        <MetadataRow label="Failure" value={failedLike ? request.failure_reason ?? null : null} />
        <MetadataRow label="Exit code" value={request.exit_code != null && request.exit_code !== 0 ? String(request.exit_code) : null} />
        <MetadataRow label="Merge SHA" value={mergeSha} />
        <MetadataRow label="Finalized" value={finalizedAt} />
        <MetadataRow label="Session" value={sessionId ?? null} />
        <MetadataRow label="Target repo" value={targetRepo} />
      </dl>
    </DetailPaneModal>
    <DetailPaneModal
      open={gitMessage !== null}
      onClose={() => setGitMessage(null)}
      titleId="request-git-message-title"
      title="Git message"
      closeLabel="Close Git message"
      excludeAboveRef={headerRef}
      scrollOwnerSelector=".request-detail"
      panelClassName="detail-pane-modal__text-panel"
      headerActions={gitMessage?.ok
        ? <CopyButton value={gitMessage.value} label="Copy Git message" className="detail-pane-modal__header-action" />
        : undefined}
    >
      {gitMessage?.ok
        ? <pre className="detail-pane-modal__text">{gitMessage.value}</pre>
        : gitMessage && <DetailPaneNotice severity="error" density="compact" placement="inline">{gitMessage.error}</DetailPaneNotice>}
    </DetailPaneModal>
    </>
  );

  const branchMetadata = (
    <span className="request-detail__branch-meta">
      {requestKindName(requestType)}
      {headBranch ? (
        <>{' · '}<code>{headBranch}</code>{baseBranch ? <>{' \u2192 '}<BaseBranchName request={request} branch={baseBranch} /></> : null}</>
      ) : null}
      {request.merge_effective_head_sha && request.merge_head_sha ? (
        <>{' · verification at '}<code>{request.merge_head_sha.slice(0, 12)}</code></>
      ) : null}
    </span>
  );
  const resolvedAtMs = isHistoryStatus(status) ? getTimestampMs(request.resolved_at ?? null) : null;
  const briefingGroupLinks = briefingGroups.map(group => (
    <a key={group.group_key} className="request-detail__briefing-group" href={briefingGroupHref(group.group_key, shortRouteId(fullId))}
      {...appTip('Open the group with this request selected')}>
      <Icon name="briefingBundleExpanded" size={14} />{group.name} · {group.members.length} changed
    </a>
  ));
  const infoMetadata = metadataItems(
    branchMetadata,
    statsSummary || briefingGroupLinks.length ? <>
      {statsSummary}
      {briefingGroupLinks.map((link, index) => <span key={link.key}>{statsSummary || index ? ' · ' : null}{link}</span>)}
    </> : null,
    resolvedAtMs !== null
      ? `${statusEntry.label} ${formatRelativeTime(resolvedAtMs, { style: 'recent' })}`
      : <EntityTimestamps createdAt={request.created_at} updatedAt={request.updated_at} createdBy={requesterDisplayName} />,
  );
  const seal = (approver || approvalEvidence) && status !== 'pending' && (
    <span className="request-detail__attribution" aria-label="Request attribution">
      {approver ? (
        <>
          Approved by{' '}
          <AttributionIdentity
            display={approver.display_name}
            user={approver}
            attribution={request.execution_evidence}
            source="request_queue"
            evidence={approvalEvidence}
          />
        </>
      ) : approvalEvidence && <IdentityEvidenceMark evidence={approvalEvidence} />}
    </span>
  );
  const decision = renderActions(review, () => setViewMode('diff'), rejectButton);
  const footerControls = (seal || decision) ? <>
    {seal}
    {decision}
    <RequestReviewRejectComposer review={review} anchor={rejectButton} />
  </> : null;
  const footerTabs: DetailPaneFooterTab[] = [
    ...(acceptance ? [{
      id: 'acceptance', label: 'Acceptance', icon: 'custodyPackage' as const, summary: acceptanceSummary,
      panel: <AcceptancePanel acceptance={acceptance} now={acceptanceNow} />,
    }] : []),
    {
      id: 'actions', label: 'Actions on merge', icon: 'tasks',
      ...(hasMergeActions(request, mergeActions.actions ?? []) ? {
        summary: mergeActionsSummary(request, mergeActions.actions),
        panel: mergeActions.panel,
      } : { empty: true }),
    },
    {
      id: 'prerequisites', label: 'Prerequisites', icon: 'request',
      ...(prerequisites.length ? {
        summary: prerequisitesSummary(prerequisites),
        panel: <RequestPrerequisiteRows prerequisites={prerequisites} findRequest={findPrerequisiteRequest} onSelect={onSelectRequest} />,
      } : { empty: true }),
    },
    ...(canIssueLink ? [{
      id: 'references', label: 'References', icon: 'issues' as const,
      ...(referenceRefs.length ? {
        summary: { text: String(referenceRefs.length) },
        panel: (
          <div className="request-detail__reference-rows">
            {referenceRefs.map(ref => <IssuePill key={ref} issueRef={ref} context={repoId} layout="compact-row" />)}
          </div>
        ),
      } : { empty: true as const }),
    }] : []),
  ];

  const sourceShown = viewMode === 'abstract' || viewMode === 'diff';
  const activeDraft = review.activeDraft;
  const menuCommands: RegistryCommand[] = [
    command('request.showMetadata', { enabled: true, run: () => setMetadataOpen(true) }),
    command('request.responsibility', { enabled: true, run: () => { void openResponsibility(); } }),
    ...(requestType === 'merge' && request.commit_message_digest ? [command('request.showGitMessage', {
      enabled: true, run: () => { void openGitMessage(); },
    })] : []),
    ...(sourceShown ? [command('request.toggleSource', {
      display: review.showSource, enabled: true, run: () => review.setShowSource(shown => !shown),
    })] : []),
    ...(sourceShown && review.activeFile?.format === 'lines' && activeDraft && !activeDraft.editing ? [command('request.editFile', {
      enabled: true, run: () => { review.setNavigation(null); review.clearSelection(); activeDraft.toggle(); },
    })] : []),
    ...(sourceShown && activeDraft?.edited ? [command('request.discardEdits', {
      enabled: !activeDraft.busy && !activeDraft.writeConflict, run: () => activeDraft.revert(),
    })] : []),
    ...(review.available ? review.drafts.detached.map(draft => draftDiscardCommand(draft.path, draft.revert,
      draft.busy || draft.writeConflict)) : []),
  ];
  useRegisterCommands(menuCommands);
  const menuMetadata = [
    ...(repoId ? [{ label: 'Repository', value: repoId }] : []),
    ...(headBranch && baseBranch ? [{ label: 'Branch', value: `${headBranch} \u2192 ${baseBranch}` }] : []),
    ...(createdAt ? [{ label: 'Created', value: createdAt }] : []),
    ...(requesterDisplayName ? [{ label: 'Requested by', value: requesterDisplayName }] : []),
    ...(resolvedAt ? [{ label: 'Resolved', value: resolvedAt }] : []),
    ...(mergeSha ? [{ label: 'Merge commit', value: mergeSha.slice(0, 12) }] : []),
    ...(executionAttempts.length > 1 ? [{ label: 'Attempts', value: String(executionAttempts.length) }] : []),
    ...(failedLike && request.failure_reason ? [{ label: 'Failure', value: request.failure_reason }] : []),
  ];

  return (
    <DetailPaneShell
      headerPlacement="frame"
      className={`request-detail__pane request-detail-pane${history ? ' request-detail-pane--history' : ''}`}
      headerClassName="request-detail__header"
      headerPrimaryClassName="request-detail__header-primary"
      subheaderClassName="request-detail__aux-header"
      bodyRef={attachBody}
      bodyClassName={`request-detail__body${viewMode === 'console' ? ' request-detail__body--console' : ''}`}
      headerRef={headerRef}
      subheader={subheader}
      footer={{ content: <DetailPaneFooter view="requests" tabs={footerTabs} controls={footerControls} ariaLabel="Request footer" />, ariaLabel: 'Request footer' }}
      notice={<>
        {notice}
        {mergeConflict && <DetailPaneNotice severity="warning" density="compact">Merge needs attention in the terminal</DetailPaneNotice>}
        {review.error && !review.rejecting &&
          <DetailPaneNotice density="compact" severity="error">{review.error}</DetailPaneNotice>}
        {review.data?.returned && <DetailPaneNotice severity={review.data.returned.delivered ? 'info' : 'warning'}
          density="compact" title={<>
            {review.data.returned.delivered ? 'Review delivered' : 'Review notice undelivered'}{' '}
            <IdentityEvidenceMark evidence={submissionEvidence(review.data.returned.attestation)} />
          </>}>
          {review.data.returned.reason}
        </DetailPaneNotice>}
        {runtimeVerification && (
          <DetailPaneNotice severity="info" density="compact" title="Update verification is pending">
            {runtimeVerification.reason}
          </DetailPaneNotice>
        )}
        {baseAudit && (baseAudit.status === 'unexpected' || baseAudit.status === 'error') && (
          <DetailPaneNotice severity="warning" density="compact" source="request.base-audit"
            title={baseAudit.status === 'unexpected' ? `Unexpected history on ${baseBranch ?? 'the base'}` : 'Base history check failed'}>
            {baseAudit.status === 'error' ? baseAudit.error : (
              <>
                These commits on the base are neither recorded Mandible merges nor signed by an operator signer.
                <ul className="request-base-audit__commits">
                  {baseAudit.unexpected.map((commit) => (
                    <li key={commit.sha}><code>{commit.sha.slice(0, 10)}</code> {commit.subject} — {commit.signer ? `signed by ${commit.signer}` : 'unsigned'}</li>
                  ))}
                  {baseAudit.missing_merges.map((sha) => (
                    <li key={sha}><code>{sha.slice(0, 10)}</code> — recorded Mandible merge no longer in the branch history</li>
                  ))}
                </ul>
                {baseAudit.truncated && `Only the newest ${baseAudit.checked_commits} commits were checked.`}
              </>
            )}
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
          variant="entity"
          identity={{ kind: 'request', id: shortRef, link: { entity: 'request', ref: shortRef } }}
          state={{ entry: statusEntry, tip: getStatusTip(request), open: successor }}
          versions={revisionVersions}
          menu={{ commands: menuCommands, tags: { ref: `request:${fullId}` }, metadata: menuMetadata }}
          title={<span dangerouslySetInnerHTML={{
            __html: linkifyArtifactRefs(renderInlineMarkdown(getRequestTitle(request))),
          }} />}
          actions={(
            <>
              {viewMode === 'diff' && hasNarrative && <SegmentedControl label="Change order" options={changeOrders}
                value={narrativeOrder ? 'narrative' : 'files'} onChange={order => {
                  review.setNavigation(null);
                  review.clearSelection();
                  setChangeOrder(order);
                  if (order === 'narrative' && navigation.file) setViewMode('diff');
                }} />}
              {revisionVersions && <RequestReviewComparison review={review} id={fullId} openDiff={() => setViewMode('diff')} />}
              <RequestReviewCommentsButton review={review} />
            </>
          )}
          actionsLabel="Request actions"
        />
      )}
    >
        {viewMode === 'console' ? (
          <div id="request-detail-panel-console" role="tabpanel" aria-labelledby="request-detail-tab-console" className="request-detail__console-view">
            {hasConsoleOutput ? (
              <ConsoleOutput key={fullId} output={consoleOutput} scroller={bodyElement} holdFollow={scrollRestoring.current} />
            ) : (
              <div className="request-detail__console-empty">No console output.</div>
            )}
          </div>
        ) : (
        <>
        {viewMode === 'diff' ? (
          <div id="request-detail-panel-diff" role="tabpanel" aria-labelledby="request-detail-tab-diff" style={targetToken ? { paddingBottom: 'var(--request-diff-target-scroll-space, 0px)' } : undefined}>
          {!historical && comparedVersion && comparedVersion.description !== request.commit_message &&
            <RequestReviewMarkdown review={review} value={commitMsg} comparison={comparedVersion.description ?? ''} label="Description comparison" />}
          {review.comparisonError && <DetailPaneNotice severity="error" density="compact" title="Revision comparison unavailable">
            {review.comparisonError}
          </DetailPaneNotice>}
          {!review.readOnly && <RequestReviewDetachedDrafts review={review} />}
          {narrativeOrder
            ? <RequestReviewNarrative key={review.data!.round.id} id={fullId} review={review} briefingGroups={briefingGroups} onFile={selectFile} />
            : reviewedChanges()}
          </div>
      ) : viewMode === 'breakdown' ? (
        <div id="request-detail-panel-breakdown" role="tabpanel" aria-labelledby="request-detail-tab-breakdown">
          <RequestChangeBreakdown
            requestId={fullId}
            report={request.change_report}
            initialState={restoredBreakdown?.breakdown}
            initialOffsets={restoredBreakdown?.itemOffsets}
            onFileActivate={(file, breakdown) => {
              const itemOffsets: Record<string, number> = {};
              const prefix = `request-breakdown-scroll:${fullId}:`;
              try {
                for (let index = 0; index < window.localStorage.length; index += 1) {
                  const key = window.localStorage.key(index);
                  if (key?.startsWith(prefix)) itemOffsets[key] = readPersistedViewState(key, value => typeof value === 'number' && value >= 0 ? value : 0, 0);
                }
              } catch { /* Active owners below remain authoritative when storage is unavailable. */ }
              for (const node of bodyRef.current?.querySelectorAll<HTMLElement>('[data-request-scroll-key]') ?? []) {
                const key = node.dataset.requestScrollKey;
                if (key?.startsWith(prefix)) itemOffsets[key] = node.scrollTop;
              }
              navigateRequestFile(fullId, { oldPath: file.old_path, newPath: file.new_path }, {
                requestId: fullId, breakdown, outerOffset: bodyRef.current?.scrollTop ?? 0, itemOffsets,
              });
            }}
          />
        </div>
      ) : (
          <div id="request-detail-panel-abstract" role="tabpanel" aria-labelledby="request-detail-tab-abstract">
          <DetailPaneReadingColumn metadata={infoMetadata} prose className="collapsible-panel-region--persistent-disclosures">
            {executionAttempts.length > 0 && (
              <section className="request-executions" aria-label="Executions">
                <h3 className="request-executions__title">Executions</h3>
                <ol className="request-executions__list">
                  {executionAttempts.map((attempt) => (
                    <li
                      key={attempt.revision}
                      className={`request-executions__item request-executions__item--${attempt.result}`}
                    >
                      <span className="request-executions__result">
                        {attempt.result === 'failed' ? 'Failed' : 'Succeeded'}
                        {attempt.exit_code != null && attempt.exit_code !== 0 ? ` (exit ${attempt.exit_code})` : ''}
                      </span>
                      <span className="request-executions__time">{formatMetadataTimestamp(attempt.occurred_at)}</span>
                      {attempt.failure_reason && (
                        <span className="request-executions__reason">{attempt.failure_reason}</span>
                      )}
                    </li>
                  ))}
                </ol>
              </section>
            )}
            {displayedDescription ? (
              <div className="spec-panel">
                <RequestReviewMarkdown review={review} binding={review.readOnly ? undefined : description}
                  value={displayedDescription}
                  label="Request description" previewPolicy={getRequestType(request) === 'merge' ? MERGE_DESCRIPTION_PREVIEW : REQUEST_DESCRIPTION_PREVIEW} />
              </div>
            ) : null}
            {!historical && request.verification ? (
              <CollapsiblePanel title="Verification" expanded={showVerification} onExpandedChange={setShowVerification} bodyClassName="spec-panel">
                <RequestReviewMarkdown review={review} binding={review.readOnly ? undefined : verificationBinding}
                  value={request.verification} label="Request verification" previewPolicy={MERGE_DESCRIPTION_PREVIEW} />
              </CollapsiblePanel>
            ) : null}
            {!historical && request.caveats ? (
              <CollapsiblePanel title="Caveats" expanded={showCaveats} onExpandedChange={setShowCaveats} bodyClassName="spec-panel">
                <RequestReviewMarkdown review={review} binding={review.readOnly ? undefined : caveatsBinding}
                  value={request.caveats} label="Request caveats" previewPolicy={MERGE_DESCRIPTION_PREVIEW} />
              </CollapsiblePanel>
            ) : null}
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
          </DetailPaneReadingColumn>
          </div>
        )}
        </>
      )}
      <RequestReviewComments review={review} onNavigate={selectComment} />
      <DetailPaneModal open={responsibilityDialog !== null} onClose={() => setResponsibilityDialog(null)}
        titleId="request-responsibility-title" title="Request responsibility" closeLabel="Close responsibility">
        <p>Taking responsibility preserves authorship and existing execution. Protected effects still require human approval.</p>
        <label>Reason<textarea value={responsibilityReason} onChange={event => setResponsibilityReason(event.currentTarget.value)} /></label>
        {responsibilityError && <DetailPaneNotice severity="error" density="compact" placement="inline">{responsibilityError}</DetailPaneNotice>}
        <div className="request-detail__header-actions">
          {(['assume', 'release', 'withdraw'] as const).map(action => <button type="button"
            disabled={responsibilityBusy || !responsibilityReason.trim()}
            onClick={() => { void changeResponsibility(action); }}>{action === 'assume' ? 'Assume responsibility' : action === 'release' ? 'Relinquish responsibility' : 'Withdraw request'}</button>)}
        </div>
      </DetailPaneModal>
    </DetailPaneShell>
  );
}

/** Compact sidebar list item for the request queue sidebar layout. */
function RequestSidebarRow({ request, selected, onSelect, actions, reorder, drag }: {
  request: MandibleRequest;
  selected: boolean;
  onSelect: (id: string) => void;
  actions: ReactNode;
  reorder?: SidebarReorderBinding;
  drag?: SidebarDragSource;
}): JSX.Element {
  const id = getRequestId(request);
  const title = getRequestTitle(request);
  return (
    <SidebarItemRow
      itemId={id}
      label={stripMarkdownText(title)}
      content={<span dangerouslySetInnerHTML={{ __html: linkifyArtifactRefs(renderInlineMarkdown(title)) }} />}
      selectionLabel={stripMarkdownText(title)}
      selected={selected}
      ariaCurrent={selected ? 'true' : undefined}
      onSelect={() => onSelect(id)}
      leading={<StatusIndicator entry={statusWithTip(request)} display="icon" />}
      badges={<VocabularyBadge vocabulary={VOCABULARY.requestType} value={getRequestType(request)} />}
      actions={actions}
      reorder={reorder}
      drag={drag}
    />
  );
}

/** Hooks management panel for request hook settings. */
export function RequestHooksPanel({
  onClose,
  instance,
}: {
  onClose?: () => void;
  instance?: InstanceInfo | null;
}): JSX.Element {
  const [hooks, setHooks] = useState<RequestHook[]>([]);
  const readAvailable = canPerformOperation(instance, 'GET', '/api/requests/hooks');
  const createAllowed = canPerformOperation(instance, 'POST', '/api/requests/hooks');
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
    values: { repo_pattern: string; request_type: RequestType; command: string; label: string };
    signature: string;
  } | null>(null);
  const updateAllowed = (id: string) => canPerformOperation(instance, 'PUT', `/api/requests/hooks/${id}`);
  const deleteAllowed = (id: string) => canPerformOperation(instance, 'DELETE', `/api/requests/hooks/${id}`);
  const formChangesAllowed = readAvailable && (editId ? updateAllowed(editId) : createAllowed);
  const changesUnavailable = !createAllowed || hooks.some((hook) => !updateAllowed(hook.id) || !deleteAllowed(hook.id));

  // Form fields
  const [formRepo, setFormRepo] = useState('*');
  const [formType, setFormType] = useState<RequestType>('merge');
  const [formCommand, setFormCommand] = useState('');
  const [formLabel, setFormLabel] = useState('');

  const editValues = { repo_pattern: formRepo, request_type: formType, command: formCommand, label: formLabel };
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
        const saved = await updateRequestHook(id, values);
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
      const data = await fetchRequestHooks();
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
      setActionError('Request hook changes are unavailable in this instance.');
      return;
    }
    setActionError(null);
    try {
      await createRequestHook(editValues);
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

  const handleEdit = async (hook: RequestHook) => {
    if (!updateAllowed(hook.id)) return;
    if (editId && editId !== hook.id && !(await handleFinishEdit())) return;
    setFormRepo(hook.repo_pattern);
    setFormType(hook.request_type as RequestType);
    setFormCommand(hook.command);
    setFormLabel(hook.label);
    setEditId(hook.id);
    editSaveBaselineRef.current = JSON.stringify({
      repo_pattern: hook.repo_pattern,
      request_type: hook.request_type,
      command: hook.command,
      label: hook.label,
    });
    editSaveQueuedSignatureRef.current = editSaveBaselineRef.current;
    setEditSaveState('saved');
    setShowForm(true);
  };

  const handleToggle = async (hook: RequestHook) => {
    if (hook.builtin || !updateAllowed(hook.id)) return; // Built-in hooks cannot be toggled
    setActionError(null);
    try {
      await updateRequestHook(hook.id, { enabled: !hook.enabled });
      await loadHooks();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to toggle hook');
    }
  };

  const handleDelete = async (hook: RequestHook) => {
    if (hook.builtin || !deleteAllowed(hook.id)) return;
    setActionError(null);
    try {
      await deleteRequestHook(hook.id);
      await loadHooks();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to delete hook');
    }
  };

  return (
    <div className="request-hooks-panel">
      <div className="request-hooks-panel__header">
        <h2 className="request-hooks-panel__title">Request Hooks</h2>
        <div className="request-hooks-panel__actions">
          <button
            type="button"
            className="request-hooks-panel__add-button"
            onClick={() => void handleAdd()}
            disabled={!createAllowed}
            aria-label="Add request hook"
            title="Add request hook"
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
        <DetailPaneNotice severity="error" density="compact" title="Request Hooks could not be loaded" actions={
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => { void loadHooks(); }}>Retry loading</button>
        }>{loadError}</DetailPaneNotice>
      )}
      {actionError && <DetailPaneNotice severity="error" density="compact" title="Request Hooks action failed">{actionError}</DetailPaneNotice>}
      {!readAvailable && (
        <DetailPaneNotice severity="info" density="compact" title="Request Hooks unavailable">
          This instance cannot read request-hook configuration.
        </DetailPaneNotice>
      )}
      {readAvailable && changesUnavailable && (
        <DetailPaneNotice severity="info" density="compact" title="Approval-hook changes unavailable">
          This instance can read request hooks, but cannot change their configuration.
        </DetailPaneNotice>
      )}

      {showForm && (
        <div className="request-hooks-panel__form" data-settings-searchable>
          <div className="request-hooks-panel__form-row" data-settings-searchable>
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
          <div className="request-hooks-panel__form-row" data-settings-searchable>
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
          <div className="request-hooks-panel__form-row" data-settings-searchable>
            <label>Request kind</label>
            <NativeSelect
              value={formType}
              onChange={(e) => setFormType((e.target as HTMLSelectElement).value as RequestType)}
              disabled={!formChangesAllowed}
              aria-label="Request kind"
            >
              {(['merge', 'force-push', 'branch-delete', 'config-change', 'data-delete'] as const).map((kind) => (
                <option key={kind} value={kind}>{requestKindName(kind)}</option>
              ))}
            </NativeSelect>
          </div>
          <div className="request-hooks-panel__form-row" data-settings-searchable>
            <label>Command</label>
            <textarea
              placeholder="Shell command to run after the request executes"
              value={formCommand}
              rows={3}
              onChange={(e) => setFormCommand((e.target as HTMLTextAreaElement).value)}
              disabled={!formChangesAllowed}
              aria-label="Hook command"
            />
            {editId && (editSaveError ? (
              <DetailPaneNotice severity="error" density="compact">{editSaveError}</DetailPaneNotice>
            ) : (
              <span className="request-hooks-panel__save-status" role="status" aria-live="polite">
                {editSaveState === 'saving' ? 'Saving…' : editSaveState === 'saved' ? 'Saved' : editSaveState === 'incomplete' ? 'Enter a repository pattern and command to save' : 'Changes save automatically'}
              </span>
            ))}
          </div>
          <div className="request-hooks-panel__form-actions">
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
                  className="request-hooks-panel__add-button request-hooks-panel__add-button--commit"
                  onClick={() => void handleCreate()}
                  disabled={!formChangesAllowed || !formRepo.trim() || !formCommand.trim()}
                  aria-label="Create request hook"
                  title="Create request hook"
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
        <div className="request-hooks-panel__empty">Request hooks are unavailable in this instance.</div>
      ) : loading ? (
        <div className="request-hooks-panel__empty">Loading hooks...</div>
      ) : loadError ? null : hooks.length === 0 ? (
        <div className="request-hooks-panel__empty">No hooks configured.</div>
      ) : (
        <div className="request-hooks-panel__list">
          {hooks.map((hook) => {
            const hookType: VocabularyEntry | undefined = VOCABULARY.requestType.entries[hook.request_type as RequestType];
            return (
            <div
              key={hook.id}
              data-settings-searchable
              className={`request-hooks-panel__item${!hook.enabled ? ' request-hooks-panel__item--disabled' : ''}${hook.builtin ? ' request-hooks-panel__item--builtin' : ''}`}
            >
              <div className="request-hooks-panel__item-header">
                <button
                  type="button"
                  className={`request-hooks-panel__toggle${hook.enabled ? ' request-hooks-panel__toggle--on' : ''}`}
                  onClick={() => void handleToggle(hook)}
                  disabled={hook.builtin || !updateAllowed(hook.id)}
                  title={hook.builtin ? 'Built-in hooks are always enabled' : !updateAllowed(hook.id) ? 'Unavailable in this instance' : (hook.enabled ? 'Disable' : 'Enable')}
                >
                  {hook.enabled ? 'ON' : 'OFF'}
                </button>
                <span className="request-hooks-panel__item-label">
                  {hook.label || hook.command}
                </span>
                {hook.builtin && (
                  <span className="request-hooks-panel__builtin-badge">built-in</span>
                )}
              </div>
              <div className="request-hooks-panel__item-meta">
                <span className="type-badge type-badge--sm" style={hookType ? badgeToneStyle(hookType.tone) : undefined}>
                  {hookType?.label ?? hook.request_type}
                </span>
                <span className="request-hooks-panel__item-repo">{hook.repo_pattern}</span>
              </div>
              <div className="request-hooks-panel__item-command">
                <code>{hook.command}</code>
              </div>
              {!hook.builtin && (
                <div className="request-hooks-panel__item-actions">
                  <button
                    type="button"
                    className="request-hooks-panel__item-action"
                    onClick={() => void handleEdit(hook)}
                    disabled={!updateAllowed(hook.id)}
                    aria-label={`Edit ${hook.label || hook.command}`}
                    title="Edit hook"
                  >
                    <Icon name="editHook" size={16} />
                  </button>
                  <button
                    type="button"
                    className="request-hooks-panel__item-action request-hooks-panel__item-action--delete"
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
            );
          })}
        </div>
      )}
    </div>
  );
}


export function RequestQueueView({
  queue,
  historyQueue,
  outputs,
  branchesByRepo,
  selectedRequestId: externalSelectedId,
  entityRef = null,
  reviewRouteParams = {},
  reviewRouteActive = true,
  onSelectedRequestChange,
  onNavigateRequest,
  onApprove,
  onReject,
  onRetry,
  onRefreshRequestProjection,
  sidebarHidden = false,
  daemonReady = true,
  instance = null,
  autoShowConsoleOnApproval = true,
  autoReturnToAbstractOnSuccess = true,
  retainFinalizedSelection = true,
}: RequestQueueViewProps): JSX.Element {
  const reviewNavigation = useRequestReviewNavigation(reviewRouteParams, reviewRouteActive);
  const routeResolution = useEntityRoute('request', entityRef);
  const initialRequestId = routeResolution.status === 'resolved' && typeof routeResolution.entity.id === 'string'
    ? routeResolution.entity.id : undefined;
  const [requestSearch, setRequestSearch] = useEditedFilter(REQUESTS_FILTER_STORAGE_KEY, 'queue:active');
  const projectLabel = useProjectLabels();
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);

  // Local selection state — mirrors app state via onSelectedRequestChange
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
  type RequestBody = {
    diff_summary: string;
    spec_content: string;
    output: string;
    change_report?: RequestChangeReport | null;
  };
  const [hydratedBodies, setHydratedBodies] = useState<Record<string, RequestBody>>({});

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
  // The id being retained, visible to the auto-select effect in the same commit
  // as its finalization, before the retained state renders and lists the row.
  const retainingIdRef = useRef<string | null>(retainedFinalizedId);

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
    retainingIdRef.current = null;
    if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(RETAINED_FINALIZED_AUTH_KEY);
  }, [retainedFinalizedId]);

  useEffect(() => {
    if (!selectedId || !retainedFinalizedId) return;
    if (selectedId !== retainedFinalizedId) clearRetainedFinalized();
  }, [clearRetainedFinalized, retainedFinalizedId, selectedId]);

  const handleSelect = useCallback((id: string) => {
    deepLinkRef.current.selection = null;
    setLocalSelectedId(id);
    onSelectedRequestChange?.(id);
    onNavigateRequest?.(id);
  }, [onSelectedRequestChange, onNavigateRequest]);

  // Bug: bdcc1f5 — deep-link from graph node click: select the initial request
  useEffect(() => {
    if (!initialRequestId || deepLinkRef.current.route !== initialRequestId
      || deepLinkRef.current.selection !== initialRequestId) return;
    setLocalSelectedId(initialRequestId);
    onSelectedRequestChange?.(initialRequestId);
  // Only run on mount / when initialRequestId changes
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialRequestId]);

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
      const id = getRequestId(request);
      const status = getRequestStatus(request);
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
          retainingIdRef.current = id;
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
        const status = getRequestStatus(r);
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
        const id = getRequestId(r);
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
    () => new Set(activeQueue.map((r) => getRequestId(r))),
    [activeQueue],
  );

  const historyRequests = useMemo(() => {
    // Use dedicated history endpoint data if available, fall back to filtering active queue
    const source = historyQueue && historyQueue.length > 0
      ? historyQueue
      : queue.filter((r) => {
          const status = getRequestStatus(r);
          return isHistoryStatus(status);
        });
    // Exclude items still lingering from recent resolution AND items already in active queue
    const filtered = source.filter((r) => {
      const id = getRequestId(r);
      return !recentlyResolved.has(id) && !activeIds.has(id);
    });
    return filtered
      .slice()
      .sort((a, b) => getResolvedAtMs(b) - getResolvedAtMs(a));
  }, [queue, historyQueue, recentlyResolved, activeIds]);

  // Requests waiting for approval come first, so the list opens as the approvals queue.
  const orderedActiveQueue = useMemo(
    () => [...activeQueue].sort((a, b) =>
      Number(getRequestStatus(b) === 'pending') - Number(getRequestStatus(a) === 'pending')
      || (getCreatedAtMs(b) ?? 0) - (getCreatedAtMs(a) ?? 0)),
    [activeQueue],
  );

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
  // The daemon reports where a click-to-sheet approval stands.
  const signed = useSignedActions();
  const { step: signingStep } = signed;
  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<{ request_id?: unknown; phase?: unknown }>).detail;
      const phase = APPROVAL_PHASES.find((known) => known === detail?.phase);
      if (typeof detail?.request_id !== 'string' || !phase) return;
      signingStep(detail.request_id, phase);
    };
    window.addEventListener('request:approval_phase', listener);
    return () => window.removeEventListener('request:approval_phase', listener);
  }, [signingStep]);
  const [actionLists, setActionLists] = useState<Map<string, RequestAction[]>>(() => new Map());
  const [inFlightActionIds, setInFlightActionIds] = useState<Set<string>>(() => new Set());
  const inFlightActionIdsRef = useRef<Set<string>>(new Set());

  const [actionLoadErrors, setActionLoadErrors] = useState<Map<string, string>>(() => new Map());
  const reconcileActionsForRequest = useCallback((requestId: string, actions: readonly RequestAction[]) => {
    setActionLists((prev) => new Map(prev).set(requestId, reconcileActionList(prev.get(requestId), actions)));
    setActionLoadErrors((prev) => {
      if (!prev.has(requestId)) return prev;
      const next = new Map(prev);
      next.delete(requestId);
      return next;
    });
  }, []);

  const updateActionForRequest = useCallback((requestId: string, action: RequestAction) => {
    setActionLists((prev) => new Map(prev).set(requestId, reconcileAction(prev.get(requestId), action)));
  }, []);

  const queueRows = useMemo(() => [...queue, ...(historyQueue ?? [])], [queue, historyQueue]);
  const queueRowsRef = useRef(queueRows);
  queueRowsRef.current = queueRows;
  const [actionErrors, setActionErrors] = useState<Map<string, RequestActionError>>(() => new Map());
  // An action error belongs to the request state it was raised against; once the request moves on, it no longer applies.
  useEffect(() => {
    setActionErrors((prev) => {
      if (prev.size === 0) return prev;
      const rows = new Map(queueRows.map((row) => [getRequestId(row), row]));
      let next: Map<string, RequestActionError> | null = null;
      for (const [id, error] of prev) {
        const row = rows.get(id);
        if (row && !actionErrorApplies(error, row)) (next ??= new Map(prev)).delete(id);
      }
      return next ?? prev;
    });
  }, [queueRows]);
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
    retry: RequestActionRetry,
  ) => {
    const acceptance = queueRowsRef.current.find((row) => getRequestId(row) === requestId)?.candidate_acceptance?.state ?? null;
    setActionErrors((prev) => new Map(prev).set(requestId, requestActionError(error, fallback, retry, acceptance)));
  }, []);

  const runAction = useCallback(
    (
      id: string,
      action: (requestId: string) => void | Promise<void>,
      fallbackError: string,
      retry: RequestActionRetry,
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

  const { run: runSigned } = signed;
  const handleApprove = useCallback((id: string, proof?: ShownRequestApproval) => {
    if (!daemonReady || !canPerformOperation(instance, 'POST', `/api/requests/${encodeURIComponent(id)}/approve`)) return;
    clearActionError(id);
    runSigned(id, 'approve', signal => onApprove(id, proof, signal), 'checking')
      .catch((err) => setActionError(id, err, 'Approval failed. Try again.', { kind: 'approve', proof }));
  }, [clearActionError, daemonReady, instance, onApprove, runSigned, setActionError]);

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
        (requestId) => `/api/requests/${encodeURIComponent(requestId)}/retry`,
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

  const handleRerunAcceptance = useCallback((id: string) => {
    runAction(
      id,
      async (requestId) => {
        await rerunCandidateAcceptance(requestId);
        await onRefreshRequestProjection?.(new AbortController().signal);
      },
      'Acceptance rerun failed. Try again.',
      { kind: 'acceptance' },
      (requestId) => `/api/requests/${encodeURIComponent(requestId)}/candidate-acceptance`,
    );
  }, [runAction, onRefreshRequestProjection]);

  const handleToggleActionVeto = useCallback(
    (requestId: string, action: RequestAction, vetoed: boolean) => {
      if (!canPerformOperation(
        instance,
        'POST',
        `/api/requests/${encodeURIComponent(requestId)}/actions/${encodeURIComponent(action.id)}/veto`,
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
      setRequestActionVeto(requestId, action.id, vetoed)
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

  const retryActionError = useCallback((requestId: string, retry: RequestActionRetry) => {
    switch (retry.kind) {
      case 'approve':
        handleApprove(requestId, retry.proof);
        return;
      case 'retry':
        handleRetry(requestId);
        return;
      case 'acceptance':
        handleRerunAcceptance(requestId);
        return;
      case 'veto':
        handleToggleActionVeto(requestId, retry.action, retry.vetoed);
    }
  }, [handleApprove, handleRerunAcceptance, handleRetry, handleToggleActionVeto]);

  const requestQuery = useEntityQuery(APPROVAL_DECLARATION, requestSearch, queueRows, projectLabel, setRequestSearch);
  const filterMode = requestQuery.filter.values.queue?.[0] ?? 'all';

  // The queue chooses the source list, which keeps recently resolved requests in the active queue for a while.
  const sidebarItems = useMemo((): MandibleRequest[] => {
    if (filterMode === 'active') {
      // Active = pending, queued, executing, recently-failed — plus lingering
      const active = [...orderedActiveQueue, ...lingeringQueue];
      // Deduplicate (lingering items may overlap with orderedActiveQueue)
      const seen = new Set<string>();
      return active.filter((r) => {
        const id = getRequestId(r);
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
    const activeSet = new Set(allActive.map((r) => getRequestId(r)));
    const allHistory = historyRequests.filter((r) => !activeSet.has(getRequestId(r)));
    return [...allActive, ...allHistory];
  }, [filterMode, orderedActiveQueue, lingeringQueue, historyRequests]);

  const filteredSidebarItems = useMemo((): MandibleRequest[] => {
    const rowFilter = { ...requestQuery.filter, values: { ...requestQuery.filter.values, queue: ['all'] } };
    return sidebarItems.filter((request) => matchesEntityFilter(requestQuery.model, rowFilter, request));
  }, [requestQuery.filter, requestQuery.model, sidebarItems]);

  const searchingApprovals = Boolean(requestQuery.filter.text.trim());
  const fold = useSidebarFold('requests', searchingApprovals);
  const arrangement = useSidebarArrangement<MandibleRequest>({
    view: 'approvals',
    declaration: APPROVAL_DECLARATION,
    rows: filteredSidebarItems,
    getId: getRequestId,
    projectLabel,
    rowLabel: (request) => stripMarkdownText(getRequestTitle(request)),
    searching: searchingApprovals,
    filtered: searchingApprovals || requestQuery.constrained > 0,
  });

  // Find the selected request from whichever loaded list contains it. The
  // selection is always a full id: an `/request/<ref>` path resolves to one first.
  const selectedListRequest = useMemo((): MandibleRequest | null => {
    if (!selectedId) return null;
    return (
      queue.find((r) => getRequestId(r) === selectedId) ??
      (historyQueue ?? []).find((r) => getRequestId(r) === selectedId) ??
      null
    );
  }, [selectedId, queue, historyQueue]);

  // Bug: 2cddba2 — a deep-linked request outside the loaded history slice
  // matches neither list. Fetch it from the detail route so the pane can render
  // it; a 404 is cached as 'not_found' so the pane shows an honest
  // missing-request state instead of the placeholder.
  // Review D1 — any other failure is cached as 'error' and rendered with an
  // explicit retry affordance instead of an eternal "Loading request…".
  const [fetchedRequests, setFetchedRequests] = useState<Record<string, MandibleRequest | 'not_found' | 'error'>>({});
  useEffect(() => {
    if (!selectedId || selectedListRequest || fetchedRequests[selectedId]) return;
    const id = selectedId;
    let active = true;
    getRequestDetail(id)
      .then((detail) => {
        if (!active) return;
        const record = detail as MandibleRequest | null;
        setFetchedRequests((prev) => ({
          ...prev,
          [id]: record && getRequestId(record) ? record : 'not_found',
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
  const selectedRequestRaw = useMemo((): MandibleRequest | null => {
    const detail = selectedFetched && typeof selectedFetched === 'object' ? selectedFetched : undefined;
    if (selectedListRequest) return retainKnownRequestBody(selectedListRequest, detail);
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
    getRequestDetail(selectedId)
      .then((detail) => {
        if (!active || !detail) return;
        const hydrated = detail as MandibleRequest;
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
  const selectedRequest = useMemo((): MandibleRequest | null => {
    if (!selectedRequestRaw) return null;
    const hydration = hydratedBodies[getRequestId(selectedRequestRaw)];
    return retainKnownRequestBody(selectedRequestRaw, hydration);
  }, [selectedRequestRaw, hydratedBodies]);

  const observesTransientBlocker = reviewRouteActive && Boolean(
    (selectedRequest && getRequestStatus(selectedRequest) === 'pending' && selectedRequest.publication_blocker)
      || queue.some(request => getRequestStatus(request) === 'pending' && request.publication_blocker),
  );
  useEffect(() => {
    if (!observesTransientBlocker || !onRefreshRequestProjection) return;
    const refresh = createCoalescedRefresh(onRefreshRequestProjection);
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
  }, [observesTransientBlocker, onRefreshRequestProjection]);

  const loadActions = useCallback((requestId: string) => {
    getRequestActions(requestId)
      .then((actions) => reconcileActionsForRequest(requestId, actions))
      .catch((err: unknown) => setActionLoadErrors((prev) => new Map(prev).set(requestId, err instanceof Error ? err.message : String(err))));
  }, [reconcileActionsForRequest]);

  const selectedInlineActions = selectedRequest ? getInlineActionList(selectedRequest) : undefined;
  useEffect(() => {
    if (selectedId && selectedInlineActions) reconcileActionsForRequest(selectedId, selectedInlineActions);
  }, [selectedId, selectedInlineActions, reconcileActionsForRequest]);

  // The action list follows the server: every request event naming a request carries its actions, or names the
  // selected request whose actions are then refetched.
  useEffect(() => {
    if (!selectedId) return;
    loadActions(selectedId);
    const events = acquireSharedSse();
    const onEvent = (payload: SSEPayload) => {
      const subject = actionEventSubject(payload.data);
      if (subject?.actions) reconcileActionsForRequest(subject.requestId, subject.actions);
      else if (subject?.requestId === selectedId) loadActions(selectedId);
    };
    for (const type of REQUEST_PROJECTION_EVENTS) events.on(type, onEvent);
    events.onState((state, meta) => {
      if (state === 'open' && meta.reconnected) loadActions(selectedId);
    });
    events.connect();
    return () => events.close();
  }, [selectedId, loadActions, reconcileActionsForRequest]);

  // Auto-select first item when sidebar list changes and nothing is selected.
  // Bug: 2eeadd0 — Also clear selectedId when the selected item is no longer
  // present in the sidebar (e.g. all items completed/dismissed and queue empties),
  // so the orphaned detail card does not remain visible with an empty sidebar.
  useEffect(() => {
    if (deepLinkRef.current.selection || (entityRef && !initialRequestId)) return;
    if (
      selectedId &&
      !(selectedId === retainingIdRef.current && retainedFinalizedId !== selectedId) &&
      filteredSidebarItems.length === 0
    ) {
      // Sidebar is now empty — clear the orphaned selection.
      setLocalSelectedId(null);
      onSelectedRequestChange?.(null);
      return;
    }
    if (
      selectedId &&
      !(selectedId === retainingIdRef.current && retainedFinalizedId !== selectedId) &&
      !filteredSidebarItems.some((item) => getRequestId(item) === selectedId)
    ) {
      // Selected item no longer in the filtered list — promote first item.
      const firstId = getRequestId(filteredSidebarItems[0]);
      setLocalSelectedId(firstId);
      onSelectedRequestChange?.(firstId);
      return;
    }
    if (!selectedId && filteredSidebarItems.length > 0) {
      const firstId = getRequestId(filteredSidebarItems[0]);
      setLocalSelectedId(firstId);
      onSelectedRequestChange?.(firstId);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestSearch, filteredSidebarItems]);


  // Render the action buttons for the selected request in the detail panel
  const renderDetailActions = (request: MandibleRequest, review: RequestReviewState, openCandidate: () => void, rejectButton: RefObject<HTMLButtonElement | null>): JSX.Element | null => {
    const id = getRequestId(request);
    const status = getRequestStatus(request);
    const isFailed = isFailedLikeStatus(status);
    const isHistory = isHistoryStatus(status);
    if (isHistory && !isFailed) {
      // Completed and terminal dispositions have no actions.
      return null;
    }
    // Bug: 645f8a8 — while the daemon is not ready (rebuilding / starting), all
    // mutating actions are blocked. Kept separate from actionDisabled (in-flight)
    // so it doesn't trip the "Submitting…" label when nothing is actually queued.
    const rejectAllowed = daemonReady && canPerformOperation(instance, 'POST', `/api/requests/${encodeURIComponent(id)}/reject`);
    const retryAllowed = daemonReady && canPerformOperation(instance, 'POST', `/api/requests/${encodeURIComponent(id)}/retry`);
    const approvalAllowed = daemonReady && canPerformOperation(instance, 'POST', `/api/requests/${encodeURIComponent(id)}/approve`);
    const actionDisabled = inFlight.has(id);
    if (status === 'approved') return null;
    const isExecuting = status === 'executing';
    const signing = signed.states.get(id)?.kind === 'signing';

    if (isFailed) {
      const isRetrying = retryingIds.has(id);
      return (
        <div className="request-actions">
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

    const acceptance = request.candidate_acceptance?.state;
    const rerunBlocked = acceptance === 'running' ? 'Package/runtime acceptance running'
      : !daemonReady || !canPerformOperation(instance, 'POST', `/api/requests/${encodeURIComponent(id)}/candidate-acceptance`)
        ? 'Rerun acceptance is unavailable' : null;
    const rerunTip = rerunBlocked ?? 'Rerun acceptance';
    const rerunAcceptance = status === 'pending' && acceptance && acceptance !== 'passed' && (
      <span className="request-action-tip" tabIndex={rerunBlocked ? 0 : undefined} {...appTip(rerunTip)}>
        <DetailPaneIconAction label="Rerun acceptance" tip={rerunTip} disabled={Boolean(rerunBlocked) || actionDisabled}
          onClick={() => handleRerunAcceptance(id)}>
          <Icon name="rerun" size={14} />
        </DetailPaneIconAction>
      </span>
    );

    if (review.readOnly) return rerunAcceptance ? <div className="request-actions">{rerunAcceptance}</div> : null;
    if (isExecuting || getApprovalTier(request) === 'none') return null;



    const dependencyBlocked = requestPrerequisites(request).some(prerequisite => !prerequisite.ready);
    const shown = review.data;
    const currentReview = shown && shown.status === 'pending'
      && shown.round.owner.request_id === id
      && shown.comparison_head === (request.change_report?.comparison.head_sha ?? null)
      && shown.frozen_head === (request.merge_effective_head_sha ?? null)
      && (request.lifecycle_revision === undefined || request.lifecycle_revision === shown.precondition.expected_revision);
    const proof = currentReview && shown.proof_digest
      ? { revision: shown.precondition.expected_revision, review: requestApprovalReview(shown) } : undefined;
    const acceptanceBlocker = acceptance === 'running' ? 'Package acceptance is running'
      : acceptance === 'failed' ? 'Package acceptance failed'
      : acceptance === 'stale' ? 'Package acceptance is out of date'
      : acceptance === 'none' ? 'Package acceptance is required' : null;
    const prepareAllowed = canPerformOperation(instance, 'POST', `/api/requests/${encodeURIComponent(id)}/review/freeze`);
    const approveBlocked = signing ? 'Signing' : review.busy ? 'Review update in progress'
      : !approvalAllowed ? 'Approval is unavailable'
      : acceptanceBlocker ?? (dependencyBlocked ? 'Prerequisites are incomplete'
      : request.publication_blocker ? `${publicationBlockerTitle(request.publication_blocker)}: ${request.publication_blocker.message}`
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
    const returnBlocked = signing ? 'Signing' : !review.available || review.busy || !currentReview
      ? 'Return is unavailable' : review.drafts.hasConflicts ? 'Resolve draft conflicts'
      : hasUnsentReview ? null : 'No comments or edits to return';
    const approvalTip = approveBlocked ?? (review.drafts.hasEdits ? 'Review edited candidate' : signedActionTip('approve'));
    return (
      <div className="request-actions">
        {rerunAcceptance}
        <SignedActionPending state={signed.states.get(id)} onCancel={() => signed.cancel(id)} />
        <span className="request-action-tip" tabIndex={approveBlocked ? 0 : undefined} {...appTip(approvalTip)}>
          <button type="button" className="btn btn--success" disabled={Boolean(approveBlocked)}
            onClick={() => {
              if (approveBlocked) return;
              if (review.drafts.hasEdits) void review.freeze(openCandidate);
              else handleApprove(id, proof);
            }}>Approve</button>
        </span>
        {status === 'pending' && <>
          <span className="request-action-tip" tabIndex={returnBlocked ? 0 : undefined} {...appTip(returnBlocked ?? signedActionTip('return'))}>
            <button type="button" className="btn btn--ghost" disabled={Boolean(returnBlocked)}
              aria-description={returning ? `${returning} unsent` : undefined} onClick={review.returnToRequester}>Return</button>
          </span>
          <button type="button" className="btn btn--danger" ref={rejectButton} disabled={!rejectAllowed || review.busy || signing}
            onClick={review.openReject}>Reject</button>
        </>}
      </div>
    );
  };

  return (
    <div className="request-sidebar-layout">
      <ViewSidebar
        {...VIEW_SIDEBAR_GEOMETRY.requests}
        className="request-sidebar"
        ariaLabel="Requests"
        hidden={sidebarHidden}
        header={
          <SidebarSearchFilterHeader
            value={requestSearch}
            onValueChange={(value) => { releaseDeepLink(); setRequestSearch(value); }}
            placeholder="Search requests..."
            searchAriaLabel="Search requests"
            clearAriaLabel="Clear request search"
            inputType="text"
            onBlurWithin={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  setFilterMenuOpen(false);
                }
              }}
            complete={requestQuery.complete}
            filterTrigger={{
              ariaLabel: 'Advanced request filters',
              title: 'Advanced request filters',
              open: filterMenuOpen,
              count: entityFilterCount(requestQuery, arrangement.sort),
              onToggle: () => setFilterMenuOpen((prev) => !prev),
            }}
            panel={filterMenuOpen ? {
              id: 'request-filter-panel',
              variant: 'popover',
              ariaLabel: 'Request filter and sort controls',
              onDismiss: () => setFilterMenuOpen(false),
              children: (
                <EntityFilterMenu
                  state={requestQuery}
                  query={requestSearch}
                  onQueryChange={(value) => { releaseDeepLink(); setRequestSearch(value); }}
                  groupBy={{ options: arrangement.groupByOptions, value: arrangement.groupBy, onChange: arrangement.setGroupBy }}
                  sort={arrangement.sort}
                />
              ),
            } : undefined}
          />
        }
      >
        <SidebarArrangedList
          ariaLabel="Requests"
          selectedId={selectedId}
          onSelect={(request) => handleSelect(getRequestId(request))}
          arrangement={arrangement}
          fold={fold}
          renderRow={(request, place) => (
            <RequestSidebarRow
              key={place.key}
              request={request}
              selected={getRequestId(request) === selectedId}
              onSelect={handleSelect}
              actions={place.actions([tagsCommand(`request:${getRequestId(request)}`)])}
              reorder={place.reorder}
              drag={place.drag}
            />
          )}
        />
      </ViewSidebar>

      {/* RIGHT detail panel */}
      <div
        className="request-detail"
        style={{ position: 'relative' }}
      >
        {isUnopenedEntityRoute(routeResolution) && (routeResolution.status !== 'resolving' || !selectedRequest) ? (
          <EntityRouteState kind="request" resolution={routeResolution} />
        ) : !selectedRequest ? (
          <div className="request-detail__empty">
            <p className="text-muted">
              {selectedId && selectedNotFound
                ? `Request ${selectedId.slice(0, 8)} was not found — it may have been deleted or expired.`
                : selectedId && selectedFetchFailed
                  ? `Failed to load request ${selectedId.slice(0, 8)} — the daemon may be unavailable.`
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
          const id = getRequestId(request);
          const status = getRequestStatus(request);
          const isFailed = isFailedLikeStatus(status);
          const isHistory = isHistoryStatus(status);
          const inlineActions = getInlineActionList(request);
          const requestActions = actionLists.get(id) ?? inlineActions;
          const actionError = actionErrors.get(id) ?? null;
          const actionLoadError = actionLoadErrors.get(id) ?? null;
          const restoredBreakdown = reviewNavigation.breakdown?.requestId === id ? reviewNavigation.breakdown : undefined;
          return (
            <RequestDetail
              key={`${id}:${restoredBreakdown ? reviewNavigation.token : 'current'}`}
              navigation={reviewNavigation}
              restoredBreakdown={restoredBreakdown}
              request={request}
              onSelectRequest={handleSelect}
              findPrerequisiteRequest={ref => queue.find(item => getRequestId(item) === ref)
                ?? historyQueue?.find(item => getRequestId(item) === ref)}
              history={isHistory}
              branchMerged={isHistory && !isFailed && isBranchMerged(request, branchesByRepo)}
              executionOutput={outputs[id]}
              notice={signed.states.get(id)?.kind === 'refused' ? (
                <SignedActionNotice state={signed.states.get(id)} source="request:signed-action"
                  onDismiss={() => signed.dismiss(id)} />
              ) : actionError && !signed.states.has(id) ? (
                <DetailPaneNotice
                  severity="error"
                  density="compact"
                  title={ACTION_ERROR_TITLE[actionError.retry.kind]}
                  actions={(
                    <>
                      {actionError.retryable && (
                        <button
                          type="button"
                          className="btn btn--ghost"
                          disabled={inFlight.has(id)}
                          onClick={() => retryActionError(id, actionError.retry)}
                        >
                          Retry
                        </button>
                      )}
                      <ContextualAction
                        aria-label="Dismiss request error"
                        title="Dismiss request error"
                        onClick={() => clearActionError(id)}
                      >
                        <Icon name="dismiss" /></ContextualAction>
                    </>
                  )}
                >
                  {actionError.message}
                </DetailPaneNotice>
              ) : actionLoadError ? (
                <DetailPaneNotice severity="error" density="compact" title="Loading the actions failed"
                  actions={<button type="button" className="btn btn--ghost" onClick={() => loadActions(id)}>Retry</button>}>
                  {actionLoadError}
                </DetailPaneNotice>
              ) : null}
              mergeActions={{
                actions: requestActions,
                panel: (
                  <RequestMergeActions
                    request={request}
                    actions={requestActions}
                    inFlightActionIds={inFlightActionIds}
                    instance={instance}
                    onToggleVeto={handleToggleActionVeto}
                  />
                ),
              }}
              renderActions={(review, openCandidate, rejectButton) => renderDetailActions(request, review, openCandidate, rejectButton)}
              onReject={onReject}
              onReturned={onRefreshRequestProjection}
              signed={signed}
              canWriteReview={daemonReady && canPerformOperation(instance, 'POST', `/api/requests/${encodeURIComponent(id)}/return`)}
              autoShowConsoleOnApproval={autoShowConsoleOnApproval}
              autoReturnToAbstractOnSuccess={autoReturnToAbstractOnSuccess}
            />
          );
        })()}

      </div>
    </div>
  );
}

/**
 * Issue 60e5e03 — the target branch of a pending merge, marked "Not in effect" when its protection there is not
 * confirmed, and linked to that branch in the projects view when the target is a registered checkout.
 */
export function BaseBranchName({ request, branch }: { request: MandibleRequest; branch: string }): JSX.Element {
  const coverage = request.status === 'pending' ? request.base_coverage : null;
  if (coverage?.kind !== 'not_confirmed') return <code>{branch}</code>;
  const mark = <span className="request-detail__base-warning" aria-label="Not in effect" {...appTip('Not in effect')}><Icon name="warning" size={12} /></span>;
  return coverage.repo ? (
    <a href={routeWithParams({ kind: 'view', tab: 'projects' }, { repo: coverage.repo, branch }, [], '')}><code>{branch}</code>{mark}</a>
  ) : <><code>{branch}</code>{mark}</>;
}
