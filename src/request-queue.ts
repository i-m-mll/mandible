import { canonicalJson } from "./canonical-json.js";
import { moveReviewedRenames, type ReviewedRenameMove } from "./artifact-current-text.js";
import { changeEditRef, readChangeEditFile } from "./feedback/change-edit-git.js";
import { carryRequestNarrative } from "./request-narrative-check.js";
import { collectRequestMergeReview } from "./request-change-report.js";
import {
  appendRequestNarrativeAnswer, ensureRequestReviewRound, readRequestReviewSource, requestNarrativeAnswerMembers,
  requestReviewRound, resolveRequestReviewComment, type NarrativeAnswerMutation,
} from "./feedback/request-review.js";
import {
  appendReviewAnnotation, appendReviewThreadEvent, commitReviewSubmission, effectiveReviewAnnotations, prepareReviewSubmission,
  reviewSubmissionStatement, type ReviewActor, type ReviewAnnotationMutation, type ReviewRoundOwner, type ReviewSubmissionInput,
  type SubmissionAttestationClaim, type SubmissionContent, type SubmissionDecision, type SubmissionOutcome,
} from "./feedback/review-store.js";
import type { ReviewThreadActor, ReviewThreadMutation } from "./feedback/review-types.js";
import {
  carryRequestDrafts, insertCarriedDrafts, matchesDraftSnapshot, mutateRequestDraft,
  prepareRequestReviewChangeEdit, readEditFile, requestDrafts, requestOwnedDrafts, requestOwnedDraftStamps,
} from "./feedback/request-drafts.js";
import type { RequestReviewDraft, ReviewChangeEdit, ReviewDraftMutation, ReviewDraftStamp } from "./feedback/request-draft-types.js";
import { withLedgerMutationActor } from "./ledger/mutation-history.js";
import { withRequestOrigin } from "./request-origin.js";
import { mutateWorkUnit } from "./work-unit-history.js";
import { requestDependencies, canonicalRequestDependencies, requestRevalidationOrder } from "./request-dependency.js";
import { listActiveRequests, mapRow, parseChangeReport } from "./request-row.js";
import { listRequestHistorySummaries } from "./ledger-reads/request-history.js";
import { forEachInEventLoopSlices } from "./event-loop-slices.js";
import { assertRequestPublication, bindRequestPublication } from "./request-publication.js";
import { OPERATOR_STATEMENT_NAMESPACE, TOUCH_ID_TIMED_OUT, statementBytes, type OperatorSigningAuthority } from "./operator-signing/authority.js";
import { reviewedMergeMessage, reviewStatementDigest, withReviewTrailer } from "./feedback/review-attestation.js";
import { SignedActionRefused } from "./operator-signing/http.js";
import { buildCommit, commitTime, defaultMergeMessage, signedCommitObject, writeCommitObject } from "./commit-object.js";
import type { EvidenceMethod } from "./users/types.js";
import { DOMAIN_EVENTS, OPERATOR_PROOF_WINDOW_MS, type ApprovalPhase, type RequestChangeReport, type RequestResolvedPayload } from "./contracts.js";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { childOutput, observeChild } from "./child-observation.js";
import { checkCheckoutReadiness, blockingEntries, type CheckoutCandidate, type CheckoutReadiness } from "../cli/checkout-readiness.mjs";
import { accessSync, constants as fsConstants, existsSync, realpathSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import SqliteDatabase from "./sqlite.js";

import { executeRequestCommand, type RequestExecutionResult } from "./request-executor.js";
import {
  authorizedMergeSignerLines,
  extractSuccessfulMergeCommitSha,
  landedCommitOfMerge,
  extractAtomicMergeState,
  isValidCommitSha,
  verifyApprovedMerge,
  verifyMergeCommitSignature,
  type MergeSignatureVerification,
} from "./request-signature-verification.js";
import { cleanCommitMessage, directCommitReason, publishDirectCommit, readStagedCommit, type StagedCommit } from "./direct-commit.js";
import {
  WITHHOLD_UNTIL_CONVERGED,
  addRequestAction,
  countRequestActions,
  deleteRequestAction,
  insertRequestActions,
  listRequestActions,
  normalizeRequestActionInput,
  normalizeRequestActionInputs,
  replaceRequestActionsLocked,
  requireRequestAction,
  setRequestActionVeto,
  updateRequestAction,
} from "./request-actions.js";
import { REQUEST_TYPES, requestExecutionStatus, computeRequestOutcome, isRequestDependencyReady } from "./contracts.js";
import { assertNever } from "./exhaustive.js";
import {
  RequestExecutionContextError,
  requestGitEnv,
  requestReviewDiffRange,
  classifyGitFailure,
  describeGitFailure,
  liveCommitRefReader,
  readCommitRefs,
  resolveRequestMergeExecutionContext,
  resolveBranchHeadSha,
  resolveTargetBranchSha,
  isUnbornBase,
  mergeParents,
  baseTree,
  type CommitRefReader,
} from "./request-context.js";
import { releaseUnpublishedReviewRevision, retainReviewRevision } from "./git-change-review.js";
import { readGitCommitFacts } from "./git-object-facts.js";
import {
  canonicalizeChangeMessage,
  requestDescriptionRequirement,
  commitMessageRequirement,
  commitSubjectRequirement,
  changeMessageDigest,
  isCanonicalChangeMessage,
  canonicalReviewField,
  composeMergeMessage,
} from "./request-change-message.js";
import type { RebuildFailure } from "./types.js";
import type { RuntimePublicationBinding } from "./runtime-handoff-proof.js";
import { validateRuntimeSource, verifyRuntimeHandoffAuthority } from "./runtime-handoff-proof.js";
import { runtimeHandoffLockRefusal, type RuntimeHandoffLock } from "../scripts/runtime-handoff-lock.mjs";
import { requestChangesBuildInputs } from "./runtime-build-scope.js";
import {
  ACCEPTANCE_DISK_NEED_BYTES,
  ACCEPTED_PACKAGE_RELEASED,
  CandidateAcceptanceRuns,
  CANDIDATE_ACCEPTANCE_INTERRUPTED,
  candidateAcceptanceProjection,
  candidateAcceptanceRefusal,
  latestCandidateAcceptance,
  type CandidateAcceptanceCandidate,
  type CandidateAcceptanceRead,
  type CandidateAcceptanceExecutor,
  type CandidateAcceptanceInput,
} from "./candidate-acceptance.js";
import { summarizeBaseAuditFindings, type RequestPublicationBlocker, type CandidateAcceptanceProjection, type ProtectedBaseAudit } from "./contracts.js";
import { ACCEPTANCE_EXPECTED_TOTAL_MS } from "../scripts/acceptance-progress.mjs";
import { REQUEST_HOOK_ENV_ALLOWLIST, RequestHookManager, type PlannedRequestHook, requestHookPath, formatHookExecutionResult, MANDIBLE_REBUILD_HOOK_ID, type RuntimeCleanupDebt, type RuntimeHandoffReconcileScope, type RuntimeVerificationResult } from "./request-hooks.js";
import { getMandibleCacheDir, getMandibleHome, getUserHome } from "./platform-paths.js";
import {
  describeRecomputeRefusal,
  type ClassifiedRefusal,
  type RecomputeRefusal,
} from "./request-recompute-refusal.js";
import { canonicalRepoKeyForPath, observeRepoIdentities, RepoIdentityReadSetChanged, requestRepoMatcher, type RepoIdentityObservation, type RequestRepoMatcher } from "./repo-identity.js";
import { REMOVE_MERGED_BRANCHES_STEP } from "./notices/contract.js";
import { RETRIED_KEPT_REASONS, awaitsPreviewDiscard, checkoutTopLevel, isRetriedKeptBranch, listLandedBranches, removeLandedBranch, type BranchRemoval, type MergeLanding } from "./merged-branch-removal.js";
import { findMissingWorktrees, previewLedgerRefusal } from "../scripts/preview-custody.mjs";
import { branchHasOwnCommits } from "./trash-service.js";
import {
  auditProtectedBase,
  heldCommits,
  saveProtectedBaseAudit,
  unseenBaseAuditFindings,
} from "./protected-base-audit.js";
import { scheduleResolvedWorkerArchive } from "./conversations/retention.js";
import type { ConversationSource } from "./parsers/types.js";
import { getDaemonLogger } from "./daemon-log.js";
import { getDb } from "./db.js";
import { resolveId, shortRef } from "./entity-refs.js";
import type { RestartAvailabilityLifecycle } from "./restart-availability.js";
import {
  applyRequestLedgerCompletion,
  applyRequestLedgerClosure,
  applyWithheldRequestClosures,
  recordRequestMergeSucceededFact,
  requestActionIssueCloseRefs,
  resolveOperationalIssueRef,
  storedIssueClosures,
  syncRequestLedgerLinks,
} from "./ledger/operational-links.js";
import { getLedgerIssueContentDigest } from "./ledger/issue-heads.js";
import { resolveProjectRef } from "./ledger/project-registry.js";
import { coverageProtection } from "./protected-branches.js";
import { historyGitEnv, type BranchCoverage } from "./protection-anchors.js";
import { mergeGated, mergeTargetCoverage, protectedBaseAuditFor, repoTargetMismatch, type MergeTarget } from "./merge-target.js";
import {
  SUBMISSION_DECISION_SYNTAX, accountLandedIssues, branchTip, currentHolds, describeAccountingRefusals,
  type DecisionSyntax, type IssueAccounting, type IssueAccountingRefusal,
} from "./landed-issues.js";
import { LedgerStore } from "./ledger/store.js";
import { setTags } from "./tags/store.js";
import {
  assertEvidenceMethod,
  localDefaultAttribution,
  resolveSessionIdAttributionResult,
  systemAction,
  type AttributionContext,
} from "./identity/resolver.js";
import {
  AttributionReadResolver,
  requestAttributionReadFields,
} from "./identity/read-projection.js";
import {
  addAttributionEvidence,
  getAttributionEvidence,
  getOperator,
  getUserById,
} from "./users/store.js";
import {
  LEDGER_STORED_WORKER_STATUSES,
  type LedgerRelationshipType,
  type LedgerStoredWorkerStatus,
} from "./ledger/types.js";
import { broadcast as defaultBroadcast } from "./sse.js";
import { actorHolder, ancestorHolderSession, ancestorRefusal, custodyGate, recordResponsibilityTransfer, type AncestorRefusal, type CustodyGrant, type ResponsibilityActor, type ResponsibilityHolder } from "./responsibility.js";
import { shellQuote } from "./shell-quote.js";
import { openDaemonIncident, raiseDaemonIncident, resolveDaemonIncident } from "./operational-incidents.js";
import { promoteBriefingGroupProposal } from "./feedback/briefing-groups.js";
import { appendRequestLifecycleEvent, listRequestLifecycleEvents, requestInitiatingOrigin } from "./request-lifecycle.js";
import { requestHasRetryableStatus, requestCanRepeatExecution } from "./request-retry.js";
import { acceptedReleaseSelection, bindAcceptedRelease } from "./accepted-release-selection.js";
import { LegacyAcceptanceEvidenceMissing, assertAcceptedReleaseAvailable } from "../scripts/accepted-release.mjs";
import { markAcceptedReleaseNeeded } from "../scripts/accepted-release-retention.mjs";
import { fitsFreeSpace, freeSpaceFloorBytes, RAW_FREE_FLOOR_BYTES, type VolumeSpace } from "./free-space.js";
import { GeneratedStorageMaintenance, generatedStorageSliceRunner } from './generated-storage.js';
import { GeneratedStorageIncident } from './generated-storage-incident.js';
import { retireFailedDelivery } from './failed-delivery-retirement.js';
import { requestPublicationSnapshot, requestSnapshot, requestSnapshotDigest } from "./request-snapshot.js";
import { NOTICE_STATUSES, type OutcomeReporter } from "./notices/contract.js";
import { NoticeLog, type NoticeCause } from "./notices/log.js";
import { startDueRepoMaintenance, withRepoKeyMaintenancePaused } from "./repo-maintenance.js";
import type {
  RequestConvergence,
  RequestDependencyProjection,
  RequestGoLiveSupersession,
  RequestGoLiveSupersessionReport,
  RequestHookRun,
  RequestOutputChunk,
  MandibleRequest,
  RequestLifecycleActor,
  RequestAction,
  RequestActionInput,
  StoredRequestActionKind,
  RequestInput,
  RequestLifecycleEvent,
  RequestOutcome,
  RequestStatus,
  RequestSummary,
  SseEvent
} from "./types.js";
import { attribute } from "./main-thread-work.js";

// Pending approvals are human-cadence, not machine-cadence — the queue is
// async by design, so the default TTL gives a week rather than a day.
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RECENT_RESOLVED_MS = 60 * 60 * 1000; // Show resolved items for 1 hour

/**
 * Issue cc8fe29 — every return to `pending` clears the previous attempt's
 * result. Parameters: expires_at, updated_at.
 */
const RETURN_TO_PENDING_ASSIGNMENTS =
  "status = 'pending', resolved_at = NULL, approved_at = NULL, approved_by_user_id = NULL, " +
  "execution_evidence_id = NULL, " +
  "exit_code = NULL, error = NULL, output = '', " +
  "expires_at = ?, updated_at = ?";


type WorkUnitCustody = {
  id: string;
  issue_id: string;
  ledger_issue_id: string | null;
  repo_id: string;
  branch: string;
  kind: "solo" | "partition" | "integration";
  state: string;
  owner_user_id: string;
  responsibility_session_id: string | null;
  custody_generation: number;
  request_id: string | null;
};

// Issue 75f52ac — off-loop git spawns for the background finalizer queue.
const execFileAsync = promisify(execFile);

// Issue 75f52ac — background finalizer queue tuning.
// Concurrency is 1 (steps touch shared tables); FIFO with dedup by request id.
const FINALIZER_MAX_QUEUED = 32;
// Per-step retry ceiling. A step that keeps throwing is marked failed after
// this many attempts (surfaced in request:finalized) so the request still
// finalizes instead of looping forever.
const FINALIZER_MAX_ATTEMPTS = 3;
/** Delays before the second and third attempt of a finalizer step, a hook, or a branch removal. */
const RETRY_DELAYS_MS = [30_000, 120_000] as const;
/** Expiry, moved heads and stuck executions: the conditions are time and Git refs, which have no event. */
const PENDING_CHECK_INTERVAL_MS = 5 * 60_000;
/** The check for work a trigger should have done. */
const BACKSTOP_INTERVAL_MS = 15 * 60_000;
/** How often a runtime handoff in flight is reconciled. */
const HANDOFF_POLL_INTERVAL_MS = 5_000;
/** Jobs of the backstop check. */
type BackstopJob = "finalizer" | "branch_removal" | "handoff" | "restart_queue" | "hook_convergence" | "candidate_refresh";
/** Jobs whose every cause has a trigger, so the check finding their work is a defect. */
const BACKSTOP_INCIDENT_JOBS: ReadonlySet<BackstopJob> = new Set(["finalizer", "handoff", "restart_queue"]);
// Stage 3 finalizer steps in execution order. Durable per-step state is keyed
// by these names in requests.merge_finalizer_state.
export const FINALIZER_STEP_NAMES = [
  "revalidate_pending",
  "auto_dismiss_duplicates",
  "resolve_ancestry_work_units",
  "move_reviewed_renames",
  "archive_worker_threads",
  REMOVE_MERGED_BRANCHES_STEP,
] as const;
type FinalizerStepName = (typeof FINALIZER_STEP_NAMES)[number];
// Issue 75f52ac — per-step output persisted alongside step state. The terminal
// request:finalized payload is reconstructed from these persisted outputs rather
// than process-local accumulators, so a step whose output was produced on an
// EARLIER pass (or before a crash) is not lost when a later pass skips the
// already-done step or a fresh queue replays the row.
type FinalizerStepOutput = {
  resolved_work_unit_ids?: string[];
  archived_thread_count?: number;
  renamed_artifacts?: ReviewedRenameMove[];
  /** `BRANCH_REMOVAL_OUTPUT`, written as each branch resolves. */
  branches?: BranchRemoval[];
};
type FinalizerStepState = {
  state: "pending" | "done" | "failed";
  attempts: number;
  error?: string;
  at: number;
  output?: FinalizerStepOutput;
  /** Consecutive removal-runner passes that could not reach the merge's checkout. */
  removal_failures?: number;
};
type FinalizerState = Partial<Record<FinalizerStepName, FinalizerStepState>>;

/**
 * Issue 75f52ac — bounded, single-concurrency FIFO queue that runs the heavy
 * post-merge finalizers off the daemon event loop. Dedups by request id; when
 * full, `enqueue` reports overflow (false) rather than throwing — the row stays
 * unfinalized and the backstop check re-enqueues it. `drain()` resolves once the
 * queue is fully idle (used by the self-merge restart drain and tests).
 */
class FinalizerQueue {
  private readonly ids: string[] = [];
  private readonly queued = new Set<string>();
  private active: { request_id: string; step: FinalizerStepName | "verify_merge" } | null = null;
  private drainWaiters: Array<() => void> = [];

  constructor(
    private readonly process: (id: string, markStep: (step: FinalizerStepName) => void) => Promise<void>,
    private readonly maxQueued: number = FINALIZER_MAX_QUEUED,
  ) {}

  /** Returns false when the queue is full (overflow is a backstop, not an error). */
  enqueue(id: string): boolean {
    if (this.queued.has(id)) {
      return true;
    }
    if (this.ids.length >= this.maxQueued) {
      return false;
    }
    this.ids.push(id);
    this.queued.add(id);
    void this.run();
    return true;
  }

  get idle(): boolean {
    return this.active === null && this.ids.length === 0;
  }

  pending() {
    return { active: this.active, queued_request_ids: [...this.ids] };
  }

  async drain(): Promise<void> {
    if (this.idle) {
      return;
    }
    await new Promise<void>((resolve) => this.drainWaiters.push(resolve));
  }

  private async run(): Promise<void> {
    if (this.active) return;
    try {
      while (this.ids.length > 0) {
        const id = this.ids.shift()!;
        this.queued.delete(id);
        this.active = { request_id: id, step: "verify_merge" };
        try {
          await this.process(id, step => { this.active = { request_id: id, step }; });
        } catch {
          // process() is written to never throw; guard defensively so one bad
          // request cannot wedge the queue.
        }
      }
    } finally {
      this.active = null;
      const waiters = this.drainWaiters;
      this.drainWaiters = [];
      for (const waiter of waiters) {
        waiter();
      }
    }
  }
}
const VALID_WORKER_STATUSES: readonly string[] = LEDGER_STORED_WORKER_STATUSES;
const VALID_RELATIONSHIP_TYPES = [
  "parent_child",
  "blocks",
  "duplicate_of",
  "related",
  "references",
  "fixed_by",
  "caused_by",
  "implements",
  "tests",
];

const requestLog = getDaemonLogger();

type MergeTreeResult =
  | { status: "clean"; tree: string; files: string[]; message: string }
  | { status: "conflict"; files: string[]; message: string }
  | { status: "error"; files: string[]; message: string };

type StaleMergeRecovery =
  | { outcome: "atomic_applied"; mergeSha: string }
  | { outcome: "atomic_needs_recovery"; detail: string }
  | { outcome: "requeued"; detail: string }
  | { outcome: "failed"; detail: string };

type GoLiveSuccession =
  | { kind: "none" }
  | { kind: "superseded"; supersession: RequestGoLiveSupersession }
  | { kind: "not_contained"; merge_sha: string; latest_request_id: string; latest_merge_sha: string };

async function gitIsAncestor(cwd: string, ancestor: string, descendant: string): Promise<{ ok: true; value: boolean } | { ok: false; error: string }> {
  const result = await observeChild("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd, timeout: 5_000, env: requestGitEnv() });
  if (result.status === 0) return { ok: true, value: true };
  if (result.status === 1) return { ok: true, value: false };
  return { ok: false, error: result.error?.message ?? (result.stderr.trim() || `git exited ${result.status ?? result.signal}`) };
}

function completionSignal(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>(complete => { resolve = complete; });
  return { promise, resolve };
}

export class RequestQueueError extends Error {
  readonly code: "not_found" | "invalid_status" | "invalid_command" | "issue_accounting_refused" | "merge_conflict" | "merge_check_failed" | "requester_control_required" | "action_disposition_required" | "target_mismatch" | "custody_required" | "custody_conflict" | "lifecycle_precondition_required" | "lifecycle_conflict" | "recovery_refused" | "operator_required" | "approval_required";
  readonly status?: RequestStatus;
  readonly details?: unknown;
  /** Set when an approval-time recompute refused: why, and the one remedy that applies. */
  readonly refusal?: ClassifiedRefusal;

  constructor(
    code: RequestQueueError["code"],
    message: string,
    status?: RequestStatus,
    details?: unknown,
    refusal?: ClassifiedRefusal,
  ) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
    this.refusal = refusal;
  }
}

function recomputeRefused(refusal: RecomputeRefusal): RequestQueueError {
  const { reason, remedy, message } = describeRecomputeRefusal(refusal);
  return new RequestQueueError("merge_check_failed", message, undefined, undefined, { reason, remedy });
}

export interface RequestMergeCheckInput {
  repo?: string | null;
  base_branch?: string | null;
  head_branch?: string | null;
  cwd?: string | null;
  request_id?: string | null;
}

/** The candidate a merge's issue decisions are accounted against. */
interface IssueDecisionScope {
  repo: string | null;
  cwd: string;
  target_repo_root: string | null;
  baseSha: string;
  headSha: string;
  ownIssueId: string | null;
}

type StagedIssueDecisions =
  | { ok: true; accounting: IssueAccounting; actions: RequestActionInput[]; closures: string[] }
  | { ok: false; refusals: IssueAccountingRefusal[]; accounting: IssueAccounting };

/** What `request check` reports submission would decide. */
export type IssueAccountingPreview =
  | { ok: true; issue_accounting: IssueAccounting }
  | { ok: false; issue_accounting: IssueAccounting; refusals: IssueAccountingRefusal[]; message: string };

/**
 * What starts a removal pass: a merge or a scheduled retry of one merge, the
 * backstop sweep, startup, or a storage pass that discarded a preview. Sweeps
 * and retries are counted: they retry `failed` branches and count toward
 * failing a checkout the runner cannot reach.
 */
type BranchRemovalScope = { merge: MandibleRequest } | { retry: MandibleRequest } | "sweep" | "startup" | "discarded-preview";

function isIssueDecision(kind: StoredRequestActionKind): boolean {
  return kind === "issue_close" || kind === "issue_keep_open";
}

function accountingRefusal(staged: Extract<StagedIssueDecisions, { ok: false }>, syntax: DecisionSyntax): RequestQueueError {
  return new RequestQueueError("issue_accounting_refused", describeAccountingRefusals(staged.refusals, syntax), undefined,
    { refusals: staged.refusals, accounting: staged.accounting });
}

export interface RequestMergeConflict {
  scope: "target" | "queue";
  request_id: string | null;
  head_branch: string | null;
  files: string[];
  message: string;
}

// Issue fbf2a58 — a queued request whose head branch ref no longer exists
// (already merged and torn down, or manually deleted). Distinct from a merge
// conflict: it contributes no bytes and cannot be simulated, so it is reported
// as a stale-request condition with remediation rather than a conflict.
export interface RequestMergeStaleRequest {
  request_id: string;
  head_branch: string;
  message: string;
}

export interface RequestMergeCheckReport {
  status: "clean" | "conflict" | "error" | "unknown" | "stale_request";
  repo: string | null;
  base_branch: string | null;
  head_branch: string | null;
  checked_requests: number;
  conflicts: RequestMergeConflict[];
  // Issue fbf2a58 — populated only when status is "stale_request".
  stale_requests?: RequestMergeStaleRequest[];
  target_head_sha?: string | null;
  queue_fingerprint?: string | null;
  publication_blocker?: RequestPublicationBlocker | null;
  reason?: string;
}

export interface CodexArchiveReplayResult {
  request_id: string;
  archived: number;
  // Scheduling failures only; native archive outcomes belong to child retention.
  attempt_failures: number;
  candidates: Array<{
    provider_session_id: string;
    console_session_id: string | null;
    mandible_session_id: string | null;
    issue_id: string;
    work_unit_id: string | null;
    archived: boolean;
  }>;
}

/**
 * A target ref as read from a ref snapshot. A missing ref reads as the
 * reviewed base when that base is unborn (issue c8817ff), and as absent
 * otherwise.
 */
/**
 * The head branch commit a ref read proves for a pending merge: a commit, `null`
 * when the branch is gone, or `undefined` when the read cannot tell. A missing
 * head is proof of deletion only when the same read listed the base branch,
 * which a pending merge's target always has (issue 543ec2d).
 */
function provenHead(refs: ReadonlyMap<string, string>, request: Pick<MandibleRequest, "base_branch" | "head_branch">): string | null | undefined {
  const head = refs.get(`refs/heads/${request.head_branch}`);
  if (head) return head;
  return refs.has(`refs/heads/${request.base_branch}`) ? null : undefined;
}

function targetRefValue(read: string | null | undefined, reviewedBase: string | null | undefined): string | null {
  return read ?? (reviewedBase && isUnbornBase(reviewedBase) ? reviewedBase : null);
}

type CandidateRef = Pick<MandibleRequest, "merge_candidate_pin_sha" | "merge_candidate_tree_sha" | "merge_preflight_base_sha" | "merge_head_sha" | "merge_effective_head_sha"> & { status?: MandibleRequest["status"] };

/** Whether the package a passing acceptance retained is still there to install. */
function acceptedPackageAvailable(receipt: string): boolean {
  try { assertAcceptedReleaseAvailable(receipt); return true; }
  catch { return false; }
}
type RestartQueuedApproval = RequestLifecycleEvent & { queue_order: number };
type RestartQueueRelease = "released" | "waiting" | "needs_approval";

type ReviewDecisionInput = { round_id: string; annotation_event_ids: string[]; answer_event_ids?: string[] };
type ApprovalReview = ReviewDecisionInput & { proof_digest: string };
/**
 * Issue 91e9c23 — how a checkout read relates to its repo's publications.
 * `exclusive`: the caller holds the repo's execution chain, so no publication
 * writes the checkout during the read. `projection`: a read for display or
 * preflight, made only while the chain is idle; see `readCheckout`.
 */
type CheckoutReadScope = { kind: "exclusive" } | { kind: "projection"; requestId: string | null };
const EXCLUSIVE_READ: CheckoutReadScope = { kind: "exclusive" };
/** Issue 91e9c23 — the request fields a base-only re-pin of an unfrozen candidate changes. */
const BASE_PIN_FIELDS = new Set(["merge_preflight_base_sha", "merge_preflight_queue_fingerprint", "merge_candidate_tree_sha", "merge_candidate_pin_sha", "updated_at"]);
/** Issue 91e9c23 — a merge approval's turn on its repo's execution chain; the execution it starts runs within it. */
type ApprovalTurn = { key: string; adopt(execution: Promise<void>): void };
type ApprovalExecutionContext = { cwd: string; target_repo_root: string; repo: string | null; merge_head_sha: string };
type PreparedRequestSubmission = {
  actor: ReviewActor & { owner: Extract<ReviewRoundOwner, { kind: "request_revision" }> };
  input: ReviewSubmissionInput;
  content: SubmissionContent;
};
type ReviewFreezeInput = ReviewDecisionInput & {
  expected_revision: number; expected_custody_generation: number; draft_snapshot?: ReviewDraftStamp[];
};

/**
 * The hook manager methods the queue calls. Fakes implement this type, so a
 * method the queue starts calling is a type error in every fake that lacks it.
 */
export type RequestQueueHooks = Pick<RequestHookManager,
  | "admittedDrainIdentity" | "configuredApprovalHooks" | "convergence" | "executeHooks" | "getRun" | "grantRetry"
  | "listRequestIdsWithRunnableHooks" | "listRuns" | "pendingRuntimeCleanups" | "planRuns" | "prepareRuntimePublication"
  | "publicationBlocker" | "reclaimAllInterruptedRuns" | "reconcileRuntimeHandoffs" | "reconcileRuntimeRetirement"
  | "recordFailureAlert" | "resolveAlert" | "retireFailedRuntimeHandoff" | "runPending" | "runtimeDeliveryUnsettled"
  | "runtimeHandoffLock" | "runtimeHandoffOwnsRequest" | "runtimeReceiptAccepted" | "runtimeVerificationStatus"
  | "selfUpdatesRuntime" | "verifyCurrentRuntimeHandoff">;

export interface RequestQueueOptions {
  db?: InstanceType<typeof SqliteDatabase>;
  now?: () => number;
  ttlMs?: number;
  broadcast?: (event: SseEvent) => void;
  executor?: typeof executeRequestCommand;
  hookManager?: RequestQueueHooks;
  // Issue 93d978e — override the abandoned-work-unit merge-scan retention
  // window (default 30 days) so tests can exercise the retirement sweep.
  workUnitAbandonedScanRetentionMs?: number;
  // Issue ded17e6 — injectable process-restart hook so the self-merge drain
  // can be exercised without exiting the test runner. Defaults to process.exit.
  restartFn?: () => void;
  startupEpoch?: string;
  // Issue ff784d8 — local, DB-independent self-merge availability receipt.
  restartAvailability?: RestartAvailabilityLifecycle;
  // Issue a09b4d2 — runs candidate acceptance of an exact retained candidate.
  // Only the daemon that owns acceptance supplies one.
  candidateAcceptanceExecutor?: CandidateAcceptanceExecutor | null;
  /** Measures free space where acceptance writes; without it, acceptance runs are admitted unmeasured. */
  freeSpace?: (target: string) => VolumeSpace;
  // Background recovery is disabled for database copies used by previews.
  backgroundMaintenance?: boolean;
  // Preview copies may edit their own request rows, but must not inspect or change
  // host Git state, credentials, executor processes, or hook/runtime state.
  allowExternalEffects?: boolean;
  // Issue 1d44a37 — the report settlement notices are rendered from. Without
  // one, no notices are raised.
  outcomeReporter?: OutcomeReporter | null;
  // Issue 9b7b2ca — the operator's approval key; merge approvals sign through it.
  operatorSigning?: OperatorSigningAuthority | null;
}

/** The caller client auth resolved for an operator approval, recorded on courtesy evidence. */
export interface ApprovalCaller {
  user_id: string;
  evidence_method: EvidenceMethod;
  identity_method: string;
  source: string;
  credential_id: string | null;
}

function cliScript(name: string): string {
  return join(process.env.MANDIBLE_CLI_DIR ?? join(process.cwd(), "cli"), name);
}

/** Git environment for reading a checkout's own configuration: injected overrides removed. */
function checkoutGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0" } as NodeJS.ProcessEnv;
  for (const name of Object.keys(env)) {
    if (name.startsWith("GIT_CONFIG_") || ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CONFIG"].includes(name)) delete env[name];
  }
  return env;
}

const GIT_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const REFS_HEADS_PREFIX = "refs/heads/";

// Issue 08a5f04 (review F1) — upper bound on the number of first-parent
// commits a base transition may contain and still qualify for provenance
// verification. Longer transitions fail closed to the strict requeue error.
const MAX_BASE_TRANSITION_COMMITS = 32;

/**
 * Issue 2205073 — base-transition provenance verification returns *why* it
 * refused, not just a boolean. The reason and its context (commit, key
 * fingerprint, recorded request) are what the approval error needs to name a
 * fix; previously they existed only in daemon_log.
 */
type BaseTransitionResult =
  | { accounted: true }
  | { accounted: false; protected_target: boolean; reason: string; detail: Record<string, unknown> };


type ClosureWorkUnitCandidate = { id: string; repo_id: string; branch: string | null; request_id: string | null };

/**
 * Whether a merge that closes a unit's issue landed that unit: the unit is in
 * the merge's repo and no other request holds it (issue 618ae40).
 */
function workUnitLandedByClosure(row: ClosureWorkUnitCandidate, completed: MandibleRequest, sameRepo: RequestRepoMatcher): boolean {
  return (row.request_id === null || row.request_id === completed.id) && sameRepo.matches(row.repo_id);
}

/**
 * Issue 93d978e — batches merge-side work-unit ancestry checks.
 *
 * Replaces per-row `git merge-base --is-ancestor` spawns with a lazily built
 * per-`(repoRoot, target)` reachable-commit hash set (one `git rev-list <target>`)
 * plus one `git for-each-ref refs/heads` tip map per root. This is provably
 * equivalent to the per-row check: `is-ancestor A B` ⇔ `A ∈ rev-list(B)`
 * (inclusive of B itself). Unlike `for-each-ref --merged`, the reachable-set
 * approach still resolves deleted-branch `last_commit_hash` snapshots and
 * request-head-only evidence, so it preserves current semantics exactly.
 *
 * One instance is constructed per `workUnitsMergedByRequest` call and never
 * shared across requests — the repo state has changed by definition. Any git
 * failure resolves to `false`, matching the previous `gitIsAncestor` catch-all.
 */
class AncestryBatch {
  // key = `${root}\0${target}`; null = rev-list failed (cached, no re-spawn).
  private readonly reachable = new Map<string, Set<string> | null>();
  // per-root branch tip map; null = for-each-ref failed.
  private readonly tips = new Map<string, Map<string, string> | null>();

  // Issue 93d978e — true once any (root, target) rev-list build or any per-root
  // for-each-ref build failed (cached as null). A failed build makes every
  // ancestry test against it read as "not an ancestor", so a caller that mutates
  // state off those negatives (the abandoned-row retirement sweep) must skip the
  // pass rather than tombstone a genuinely merged snapshot that only looked
  // unmerged because the batch could not be built.
  hadFailure(): boolean {
    for (const value of this.reachable.values()) {
      if (value === null) return true;
    }
    for (const value of this.tips.values()) {
      if (value === null) return true;
    }
    return false;
  }

  // Issue 75f52ac — async so the rev-list / for-each-ref spawns run off the
  // daemon event loop inside the background finalizer queue. Same args,
  // timeouts, maxBuffer, and null-on-failure semantics as the previous sync
  // implementation; equivalence to per-row `git merge-base --is-ancestor` is
  // preserved (see class docstring).
  async isAncestor(root: string, candidate: string, target: string): Promise<boolean> {
    let resolved: string | null;
    if (GIT_OID_RE.test(candidate)) {
      resolved = candidate.toLowerCase();
    } else if (candidate.startsWith(REFS_HEADS_PREFIX)) {
      const name = candidate.slice(REFS_HEADS_PREFIX.length);
      resolved = (await this.tipsFor(root))?.get(name) ?? null;
    } else {
      resolved = null;
    }
    if (!resolved) return false;
    const set = await this.reachableFor(root, target);
    return set ? set.has(resolved) : false;
  }

  private async reachableFor(root: string, target: string): Promise<Set<string> | null> {
    const key = `${root}\0${target}`;
    const cached = this.reachable.get(key);
    if (cached !== undefined) return cached;
    let result: Set<string> | null = null;
    try {
      const { stdout } = await execFileAsync("git", ["rev-list", target], {
        cwd: root,
        encoding: "utf8",
        timeout: 10000,
        maxBuffer: 64 * 1024 * 1024,
      });
      result = new Set<string>();
      for (const line of String(stdout).split("\n")) {
        const sha = line.trim().toLowerCase();
        if (sha) result.add(sha);
      }
    } catch {
      result = null;
    }
    this.reachable.set(key, result);
    return result;
  }

  private async tipsFor(root: string): Promise<Map<string, string> | null> {
    const cached = this.tips.get(root);
    if (cached !== undefined) return cached;
    let result: Map<string, string> | null = null;
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["for-each-ref", "--format=%(objectname) %(refname)", REFS_HEADS_PREFIX],
        { cwd: root, encoding: "utf8", timeout: 5000 },
      );
      const out = String(stdout);
      result = new Map<string, string>();
      for (const line of out.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const space = trimmed.indexOf(" ");
        if (space < 0) continue;
        const sha = trimmed.slice(0, space).toLowerCase();
        const refname = trimmed.slice(space + 1);
        const name = refname.startsWith(REFS_HEADS_PREFIX)
          ? refname.slice(REFS_HEADS_PREFIX.length)
          : refname;
        result.set(name, sha);
      }
    } catch {
      result = null;
    }
    this.tips.set(root, result);
    return result;
  }
}

export class RequestQueue {
  readonly db: InstanceType<typeof SqliteDatabase>;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly backgroundMaintenance: boolean;
  private readonly allowExternalEffects: boolean;
  private readonly broadcast: (event: SseEvent) => void;
  private readonly executor: typeof executeRequestCommand;
  private readonly hookManager: RequestQueueHooks;
  readonly notices: NoticeLog | null;
  private readonly uncertainRepoExecutions = new Map<string, string>();
  private disposing: Promise<void> | null = null;
  // Issue 93d978e — abandoned work units older than this window are retired
  // from merge-side ancestry scans (reversible tombstone, not deletion).
  private readonly workUnitAbandonedScanRetentionMs: number;
  // Issue 93d978e — memoized presence of work_units.merge_scan_retired_at.
  // Lightweight test DBs that create work_units ad hoc lack the column; when
  // absent, both the scan filter and the retirement sweep are skipped.
  private workUnitRetirementColumn: boolean | undefined;
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly queuedAdmissions = new Set<Promise<void>>();
  private readonly executionEnvs = new Map<string, NodeJS.ProcessEnv>();
  // Issue ded17e6 — one execution chain per canonical repo identity. Merges in
  // distinct physical repos run concurrently; merges in the same repo (across
  // any path/symlink alias) stay strictly FIFO. Unresolvable identities share a
  // single conservative global chain (UNRESOLVED_CHAIN_KEY).
  private readonly executionChains = new Map<string, Promise<void>>();
  /** Issue 91e9c23 — turns ever installed per repo chain; a projection read that sees it change was overlapped. */
  private readonly chainTurns = new Map<string, number>();
  /** Issue 91e9c23 — the requests of the publications admitted to each repo chain and not yet settled, in admission order. */
  private readonly chainPublications = new Map<string, Map<symbol, string>>();
  /** Issue 91e9c23 — each pending request's last checkout reads made while its chain was idle, by candidate. */
  private readonly idleCheckoutReads = new Map<string, Map<string, CheckoutReadiness>>();
  private identityAdmissionTail: Promise<void> = Promise.resolve();
  private readonly candidateChains = new Map<string, Promise<void>>();
  private readonly phaseRuns = new Set<Promise<unknown>>();
  private readonly phaseAbort = new AbortController();
  private startupRecovery: Promise<void> | null = null;
  private readonly observations = new Set<Promise<void>>();
  // Issue ded17e6 — injectable restart hook for the self-merge drain.
  private readonly restartFn: () => void;
  private readonly startupEpoch?: string;
  private readonly restartAvailability?: RestartAvailabilityLifecycle;
  // Issue 75f52ac — bounded, idempotent, crash-safe queue that runs the heavy
  // post-merge finalizers (Stage 3) off the event loop after request:resolved.
  private readonly finalizerQueue: FinalizerQueue;
  private pendingCheckTimer: ReturnType<typeof setInterval> | null = null;
  private backstopTimer: ReturnType<typeof setInterval> | null = null;
  private handoffPoll: ReturnType<typeof setInterval> | null = null;
  private handoffPollRun: Promise<void> | null = null;
  /** Scheduled retries by job and request; see `scheduleRetry`. */
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  /** Removal passes in a row per merge that ended with a branch refused; cleared by a pass that leaves none. */
  private readonly branchRemovalRefusals = new Map<string, number>();
  private disposed = false;
  private restartAdmissionOwner: string | null = null;
  private readonly reopenedRestartAdmissions = new Set<string>();
  private restartQueueDispatch: Promise<string[]> | null = null;
  private restartQueueDispatchPending = false;
  private shuttingDown = false;
  private _rebuildFailure: RebuildFailure | null = null;
  private readonly acceptanceRuns: CandidateAcceptanceRuns | null;
  private readonly generatedStorage: GeneratedStorageMaintenance | null;
  private storageIncident: GeneratedStorageIncident | null = null;
  private readonly freeSpace: ((target: string) => VolumeSpace) | null;
  // Bug: 681739e — durable marker (meta key) recording when a self-merge
  // scheduled the restart. On the next startup, requests approved before this
  // instant that never recorded a result are recovered immediately instead of
  // waiting out the multi-minute stuck-request threshold.
  private static readonly SELF_MERGE_SHUTDOWN_KEY = "request_self_merge_shutdown_at";
  // Issue ded17e6 — shared chain for requests whose repo identity cannot be
  // resolved (deleted checkout, malformed request, non-merge command). These
  // serialize conservatively with each other, never with resolvable repos.
  private static readonly UNRESOLVED_CHAIN_KEY = "\0mandible-unresolved-repo\0";
  // Issue ded17e6 — cap on how long a self-merge restart waits for foreign-repo
  // executions to drain before forcing the restart (the shutdown marker plus
  // startup recovery is the backstop for anything still running).
  private static readonly SELF_MERGE_DRAIN_CAP_MS = 60_000;

  constructor(options: RequestQueueOptions = {}) {
    this.db = options.db ?? getDb();
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.allowExternalEffects = options.allowExternalEffects !== false;
    this.backgroundMaintenance = options.backgroundMaintenance !== false && this.allowExternalEffects;
    this.freeSpace = options.freeSpace ?? null;
    this.generatedStorage = this.backgroundMaintenance && this.db.name !== ':memory:'
      ? this.generatedStorageMaintenance() : null;
    const broadcast = options.broadcast ?? defaultBroadcast;
    this.broadcast = (event) => {
      broadcast(projectRequestAttributionEvent(this.db, event));
      if (event.event === DOMAIN_EVENTS.REQUEST_RESOLVED || event.event === DOMAIN_EVENTS.REQUEST_UPDATED || event.event === DOMAIN_EVENTS.REQUEST_LIFECYCLE) this.generatedStorage?.enqueue();
      // Issue 7d83fe5 — every resolution path broadcasts here, so this is
      // where a request that left pending gives up its acceptance run.
      if (event.event === DOMAIN_EVENTS.REQUEST_RESOLVED) {
        const { request_id, status } = event.data as { request_id: string; status: string };
        this.acceptanceRuns?.abort(request_id, `Acceptance stopped because the request was ${status.replace(/_/g, " ")}.`);
      }
    };
    this.executor = options.executor ?? executeRequestCommand;
    this.notices = options.outcomeReporter ? new NoticeLog(this.db, options.outcomeReporter, (id) => {
      const request = this.getRequestById(id);
      return request ? { ...this.requestResponsibility(request), work_unit_id: request.custody_work_unit_id ?? null } : null;
    }, this.now) : null;
    this.hookManager = options.hookManager ?? new RequestHookManager(this.db);
    this.operatorSigning = options.operatorSigning ?? null;
    this.workUnitAbandonedScanRetentionMs =
      options.workUnitAbandonedScanRetentionMs ?? 30 * 24 * 60 * 60 * 1000;
    this.restartFn = options.restartFn ?? (() => process.exit(0));
    this.startupEpoch = options.startupEpoch;
    this.restartAvailability = options.restartAvailability;
    this.acceptanceRuns = options.candidateAcceptanceExecutor
      ? new CandidateAcceptanceRuns(this.db, options.candidateAcceptanceExecutor, this.now, (requestId) => this.candidateAcceptanceChanged(requestId),
        (requestId, candidate) => this.prepareAcceptanceFinalization(requestId, candidate),
        this.freeSpace ? () => this.admitAcceptance(this.freeSpace!) : undefined, reason => this.storageIncident?.acceptanceShortfall(reason))
      : null;
    // Before anything can start a run: rows a previous daemon left running were interrupted.
    this.acceptanceRuns?.start();
    // Issue 75f52ac — construct the finalizer queue before any recovery pass:
    // recovery re-runs finalizeSuccessfulMerge, which enqueues Stage 3 work.
    this.finalizerQueue = new FinalizerQueue((id, markStep) => this.runBackgroundFinalizers(id, markStep));
    // Bug: 681739e — fast-recover executions orphaned by a self-merge restart
    // before the generic (threshold-based) stuck-request recovery runs.
    if (this.backgroundMaintenance) {
      // Armed before recovery, so a recovery step that fails cannot leave them off.
      this.startPeriodicChecks();
      // Issue fbf2a58 — reconcile merge requests whose merge already landed but
      // whose finalization write was lost (e.g. a terminal-executed request-land
      // whose post-merge dist rebuild restarted the daemon before the finalize
      // committed). Runs after the stuck-request recovery so it only inspects
      // rows the other recovery paths left pending/approved.
      // Issue 27241e6 — resume hook convergence that a daemon failure between
      // the merge and hook completion left unfinished. Every `running` row
      // belongs to the dead process, so reclaim them first; then sweep.
      // Fire-and-forget: a hook that cannot run must never block startup.
      this.startupRecovery = this.startRecovery().catch(error => { if (!this.disposed) requestLog("warn", "request_startup_recovery_failed", { subsystem: "request", error: errorMessage(error) }); });
    }
  }

  private async startRecovery(): Promise<void> {
    this.generatedStorage?.start();
    if (this.handoffInFlight()) this.armHandoffPoll();
    await this.reconcileRuntimeHandoffs();
    if (this.disposed || !this.isDbOpen()) return;
    (await this.recoverSelfMergeShutdown());
    (await this.recoverStuckRequests());
    void this.removeBranches("startup");
    this.hookManager.reclaimAllInterruptedRuns();
    await this.resumeHookConvergence();
    await this.reconcilePending();
    await this.refreshPendingCandidates(true);
  }

  /** The requests whose handoff this pass accepted; `unsettled` reconciles only handoffs in flight. */
  private async reconcileRuntimeHandoffs(scope: RuntimeHandoffReconcileScope = "all"): Promise<string[]> {
    try {
      const ids = await this.hookManager.reconcileRuntimeHandoffs(
        async (binding, proof) => (await this.adoptRuntimePublication(binding, proof)),
        async (id, handoffError) => {
          // The independent handoff that owned this rebuild has now failed.
          const request = this.getRequestById(id);
          if (request?.repo !== "mandible") return;
          (await this.settleConvergence(request));
          this.failRebuild(request, handoffError);
        },
        (id, error) => {
          // Retained update state is not a fault of the observing daemon.
          // Keep its incident visible while reconciliation retries.
          requestLog("warn", "request_runtime_handoff_reconcile_stuck", { subsystem: "request", request_id: id, error });
          try { this.handoffIncidents.set(id, raiseDaemonIncident(this.db, { task: `runtime-handoff-reconcile/${id}`, exitClass: "runner" }).incident_id); }
          catch (incidentError) { requestLog("error", "request_runtime_handoff_incident_failed", { subsystem: "request", request_id: id, error: errorMessage(incidentError) ?? String(incidentError) }); }
        },
        (id) => {
          requestLog("info", "request_runtime_handoff_reconcile_settled", { subsystem: "request", request_id: id });
          const task = `runtime-handoff-reconcile/${id}`;
          try {
            // An earlier daemon may have raised the incident this one now clears.
            const incidentId = this.handoffIncidents.get(id) ?? openDaemonIncident(this.db, task);
            if (incidentId) resolveDaemonIncident(this.db, { incidentId, task });
          } catch (incidentError) { requestLog("error", "request_runtime_handoff_incident_resolve_failed", { subsystem: "request", request_id: id, error: errorMessage(incidentError) ?? String(incidentError) }); }
          finally { this.handoffIncidents.delete(id); }
        },
        async (id) => {
          const request = this.getRequestById(id);
          return !!request && (await this.settleSupersededGoLive(request)).kind === "superseded";
        },
        scope,
      );
      for (const id of ids) {
        const request = this.getRequestById(id);
        if (request && !(await this.successfulMergeEvidenceFailure(request))) {
          (await this.finalizeSuccessfulMerge(request));
          await this.afterConvergenceHook(request);
        }
      }
      if (ids.length > 0) await this.refreshPendingCandidates();
      return ids;
    } finally { this.publishRuntimeVerificationChanges(); }
  }

  private lastRuntimeVerificationStatus: ReturnType<RequestHookManager['runtimeVerificationStatus']> = null;

  private publishRuntimeVerificationChanges(): void {
    const current = this.hookManager.runtimeVerificationStatus();
    const previous = this.lastRuntimeVerificationStatus;
    if (JSON.stringify(current) === JSON.stringify(previous)) return;
    this.lastRuntimeVerificationStatus = current;
    for (const id of new Set([previous?.requestId, current?.requestId])) {
      if (!id) continue;
      const request = this.getRequestById(id);
      if (request) this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request: { ...request, convergence: this.convergenceForRequest(id) } } });
    }
  }

  /** Only an exact verified first-upgrade receipt may restore legacy cleared candidate fields. */
  private async adoptRuntimePublication(binding: RuntimePublicationBinding, proof: Awaited<ReturnType<typeof verifyRuntimeHandoffAuthority>>): Promise<() => void> {
    const request = this.requireRequest(binding.requestId);
    const observed = this.observationToken(request.id, request);
    const reference = proof.publicationEvidence;
    const evidence = getAttributionEvidence(this.db, reference.evidenceId);
    if (!evidence || evidence.evidence_method !== 'credential_signature' || evidence.details.runtime_publication_digest !== reference.digest
        || evidence.details.commit_sha !== proof.mergeCommit || evidence.details.auth_request_id !== request.id
        || evidence.details.verified !== true || evidence.details.publication_verified !== true
        || evidence.credential_id !== proof.frozenCandidate.signerCredentialId) throw new Error('Frozen publication evidence differs before adoption.');
    const guard = () => {
      this.assertObservation(request.id, observed);
      this.assertPublicationAuthority(this.requireRequest(request.id), evidence.credential_id);
    };
    if (request.status === 'completed' && request.exit_code === 0 && request.execution_evidence_id === reference.evidenceId
        && request.merge_preflight_base_sha === proof.mergeBase && (request.merge_effective_head_sha ?? request.merge_head_sha) === proof.mergeHead
        && request.merge_candidate_tree_sha === proof.frozenCandidate.tree) return guard;
    const priorSnapshot = requestSnapshot(this.db, request.id);
    const prepared = extractAtomicMergeState(request.output).prepared;
    const output = prepared ? request.output : `${request.output}\nMANDIBLE_MERGE_PREPARED ${JSON.stringify({ merge_sha: proof.mergeCommit, base_sha: proof.mergeBase, head_sha: proof.mergeHead, tree_sha: proof.frozenCandidate.tree })}\nMANDIBLE_MERGE_APPLIED ${JSON.stringify({ merge_sha: proof.mergeCommit, base_sha: proof.mergeBase })}`;
    return () => {
      guard();
      const changed = this.db.prepare("UPDATE requests SET status = 'completed', exit_code = 0, merge_preflight_base_sha = ?, merge_head_sha = ?, merge_candidate_tree_sha = ?, merge_atomic_enabled = 1, output = ?, execution_evidence_id = ?, resolved_at = COALESCE(resolved_at, ?), updated_at = ? WHERE id = ? AND execution_evidence_id IS ?").run(
        proof.mergeBase, request.merge_effective_head_sha ? request.merge_head_sha : proof.mergeHead, proof.frozenCandidate.tree, output, reference.evidenceId, this.now(), this.now(), request.id, request.execution_evidence_id,
      );
      if (changed.changes !== 1) throw new Error('Publication evidence pointer changed before adoption.');
      this.appendLifecycleEvent({
        requestId: request.id, eventType: request.status === "completed" ? "revised" : "completed", priorStatus: request.status, nextStatus: "completed", priorSnapshot,
        actor: { user_id: systemAction().user_id, evidence_method: "execution_evidence", evidence_id: reference.evidenceId, authority_path: "system" },
        reason: "Adopted exact signed publication and externally verified first-upgrade runtime receipt; no merge replay.", occurredAt: this.now(),
      });
    };
  }

  get isUpdateAdmissionClosed(): boolean {
    return this.restartAdmissionOwner !== null;
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  /** Issue a09b4d2 — the last merged self-update whose rebuild or runtime handoff failed. */
  get rebuildFailure(): RebuildFailure | null {
    return this._rebuildFailure;
  }

  // --- Issue a09b4d2: runtime self-update gates -------------------------------

  /** The installation's runtime handoff lock, or null when it is free. */
  runtimeHandoffLock(): RuntimeHandoffLock | null {
    return this.hookManager.runtimeHandoffLock();
  }

  /** Delivered self-updates whose cleanup is still waiting. */
  pendingRuntimeCleanups(): Promise<RuntimeCleanupDebt[]> {
    return this.hookManager.pendingRuntimeCleanups();
  }

  /**
   * Each request's publication blocker, given whether merging it self-updates
   * the runtime and changes its build inputs. Routes project (`projection`); a
   * caller that holds the repo's execution chain reads the checkout (`exclusive`).
   */
  async publicationBlockersForRequests(rows: ReadonlyArray<{ request: MandibleRequest; selfUpdates: boolean; changesBuildInputs: boolean }>, scope: "projection" | "exclusive"): Promise<Map<string, RequestPublicationBlocker | null>> {
    const blocker = rows.some(row => row.selfUpdates) ? await this.publicationObservation(rows.some(row => row.selfUpdates && row.changesBuildInputs)) : null;
    const checkoutReads = new Map<string, Promise<CheckoutReadiness>>();
    return new Map(await Promise.all(rows.map(async ({ request, selfUpdates, changesBuildInputs }) => {
      const runtime = publicationBlockerFor({ id: request.id, selfUpdates, changesBuildInputs }, blocker);
      if (runtime || request.status !== "pending" || request.type !== "merge") return [request.id, runtime] as const;
      const cwd = request.target_repo_root ?? request.cwd;
      if (!cwd) return [request.id, null] as const;
      const candidate = request.base_branch && request.merge_preflight_base_sha && request.merge_candidate_tree_sha
        ? { baseBranch: request.base_branch, base: request.merge_preflight_base_sha, target: request.merge_candidate_tree_sha } : undefined;
      const key = JSON.stringify([cwd, candidate, scope === "projection" ? request.id : null]);
      let read = checkoutReads.get(key);
      if (!read) {
        read = this.readCheckout(cwd, candidate, scope === "projection" ? { kind: "projection", requestId: request.id } : EXCLUSIVE_READ);
        checkoutReads.set(key, read);
      }
      const readiness = await read;
      return [request.id, readiness.status === "error" ? { code: "checkout_not_ready" as const, message: readiness.message } : null] as const;
    })));
  }

  /**
   * The installation-wide blocker, observed once per response. Which requests it
   * applies to is `publicationBlockerFor`; history computes those flags on a reader.
   */
  publicationObservation(inspectOwnership: boolean): Promise<RequestPublicationBlocker | null> {
    return this.hookManager.publicationBlocker(inspectOwnership);
  }

  async publicationBlockerForRequest(request: MandibleRequest, scope: "projection" | "exclusive"): Promise<RequestPublicationBlocker | null> {
    const selfUpdates = request.type === "merge" && this.hookManager.selfUpdatesRuntime(request.repo);
    const changesBuildInputs = selfUpdates && this.candidateAcceptanceApplies(request);
    return (await this.publicationBlockersForRequests([{ request, selfUpdates, changesBuildInputs }], scope)).get(request.id) ?? null;
  }

  private candidateAcceptanceApplies(request: Pick<MandibleRequest, "id" | "type" | "command" | "repo" | "merge_head_sha" | "merge_effective_head_sha" | "change_report">): boolean {
    if (request.type !== "merge" || !this.hookManager.selfUpdatesRuntime(request.repo)) return false;
    const stored = request.change_report === undefined || request.merge_effective_head_sha
      ? this.db.prepare("SELECT change_report_json, frozen_change_report_json FROM requests WHERE id = ?")
        .get(request.id) as { change_report_json: unknown; frozen_change_report_json: unknown } | undefined : undefined;
    const report = request.change_report === undefined
      ? parseChangeReport(stored?.frozen_change_report_json ?? stored?.change_report_json) : request.change_report;
    const original = request.merge_effective_head_sha ? parseChangeReport(stored?.change_report_json) : undefined;
    return requestChangesBuildInputs({ ...request, change_report: report }, original);
  }

  /** The request's current retained candidate as acceptance binds it, or null when it has none. */
  private acceptanceCandidate(request: CandidateRef): CandidateAcceptanceCandidate | null {
    const { merge_candidate_pin_sha: pin, merge_candidate_tree_sha: tree, merge_preflight_base_sha: base } = request;
    const head = request.merge_effective_head_sha ?? request.merge_head_sha;
    return pin && tree && base && head ? { pin_sha: pin, tree_sha: tree, base_sha: base, head_sha: head } : null;
  }

  /** Issue 7d83fe5 — acceptance of the request's current candidate; null when acceptance does not apply. */
  candidateAcceptanceForRequest(request: CandidateRef & Pick<MandibleRequest, "id" | "type" | "command" | "repo" | "change_report">): CandidateAcceptanceProjection | null {
    return this.candidateAcceptanceFromRead(request, this.candidateAcceptanceApplies(request)
      ? { applies: true, latest: latestCandidateAcceptance(this.db, request.id) } : { applies: false, latest: null });
  }

  /** Acceptance of the request's current candidate from a ledger read made elsewhere, such as on a reader; joins the open runs this daemon holds. */
  candidateAcceptanceFromRead(request: CandidateRef & Pick<MandibleRequest, "id">, stored: CandidateAcceptanceRead): CandidateAcceptanceProjection | null {
    if (!stored.applies) return null;
    const candidate = this.acceptanceCandidate(request);
    const open = Boolean(candidate && this.acceptanceRuns?.isOpen(request.id, candidate.pin_sha));
    const deferred = candidate && this.acceptanceRuns?.deferral(request.id, candidate.pin_sha) || null;
    return candidateAcceptanceProjection(stored.latest, candidate, open, open ? this.acceptanceRuns!.livePhases(request.id) : [],
      { deferred, packageReleased: receipt => request.status === "pending" && receipt !== null && !acceptedPackageAvailable(receipt) });
  }

  /**
   * Admit an acceptance run when the volume keeps the preview floor after its
   * declared need, evicting every package only a pending request retains
   * before deferring it. Null admits; otherwise why the run does not fit.
   */
  private async admitAcceptance(freeSpace: (target: string) => VolumeSpace): Promise<string | null> {
    const shortfall = (): string | null => {
      let space: VolumeSpace;
      try { space = freeSpace(getMandibleCacheDir()); }
      catch (error) { return `Acceptance waits because free space could not be measured: ${errorMessage(error) ?? String(error)}.`; }
      const floor = freeSpaceFloorBytes(space.capacityBytes);
      if (fitsFreeSpace(space, ACCEPTANCE_DISK_NEED_BYTES, floor)) return null;
      const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
      return `Acceptance waits for free space: it needs ${gib(ACCEPTANCE_DISK_NEED_BYTES)} above a floor of ${gib(floor)}, `
        + `and ${gib(space.availableBytes)} is available (${gib(space.rawAvailableBytes)} without purgeable space, which must stay above ${gib(RAW_FREE_FLOOR_BYTES)}).`;
    };
    if (shortfall() === null) return null;
    await this.generatedStorage?.evictPendingPackages();
    return shortfall();
  }

  /**
   * The operator opened the request: its retained package becomes the most
   * recently needed, and a candidate whose package was evicted is accepted
   * again.
   */
  operatorOpenedRequest(request: MandibleRequest): void {
    if (request.status !== "pending" || !this.acceptanceRuns || !this.candidateAcceptanceApplies(request)) return;
    const acceptance = this.candidateAcceptanceForRequest(request);
    const receipt = latestCandidateAcceptance(this.db, request.id)?.receipt ?? null;
    if (acceptance?.state === "passed" && receipt) {
      try { markAcceptedReleaseNeeded(receipt, this.now()); }
      catch (error) { requestLog("warn", "request_accepted_package_use_failed", { subsystem: "request", request_id: request.id, error: errorMessage(error) ?? String(error) }); }
    }
    if (acceptance?.state !== "stale" || acceptance.reason !== ACCEPTED_PACKAGE_RELEASED) return;
    void this.onObservedRepoChain(request, () => this.startCandidateAcceptanceAutomatically(request.id, true));
  }

  /**
   * Issue 7d83fe5 — the single path that starts candidate acceptance. The
   * daemon calls it when a self-update request is submitted or superseded, when
   * its candidate is re-pinned onto a moved base, and from
   * refreshPendingCandidates; `mandible request acceptance run` calls it through
   * runCandidateAcceptance. A candidate the base moved past is re-pinned
   * first, which starts its run. A run of the current candidate that is open
   * or still has its passing evidence is kept. A lost legacy proof requires a
   * new run for the exact candidate. Null when acceptance does not apply.
   */
  private async ensureCandidateAcceptance(request: MandibleRequest, serialized = false): Promise<CandidateAcceptanceProjection | null> {
    if (!this.candidateAcceptanceApplies(request)) return null;
    const runs = this.acceptanceRuns;
    if (!runs) throw new RequestQueueError("invalid_command", "This daemon does not run candidate acceptance.");
    if (request.status !== "pending") throw new RequestQueueError("invalid_status", "Candidate acceptance applies only to a pending request.");
    let observed = this.observationToken(request.id, request);
    const exact = await this.mergeCandidateExact(request);
    this.assertObservation(request.id, observed);
    if (!exact) {
      request = await (serialized ? this.recomputeStaleCandidateInPhase(request, "acceptance") : this.recomputeStaleCandidate(request, "acceptance"));
      observed = this.observationToken(request.id, request);
    }
    const candidate = this.acceptanceCandidate(request);
    if (!candidate) throw new RequestQueueError("merge_check_failed", "The request has no retained merge candidate.");
    await this.assertReviewedCandidateCurrent(request);
    this.assertObservation(request.id, observed);
    const acceptance = this.candidateAcceptanceForRequest(request)!;
    if (acceptance.state === "running" || runs.deferral(request.id, candidate.pin_sha) !== null) return acceptance;
    if (acceptance.state === "passed") {
      try {
        acceptedReleaseSelection(this.db, request, listRequestActions(this.db, request.id), false);
        return acceptance;
      } catch (error) {
        if (!(error instanceof LegacyAcceptanceEvidenceMissing)) return acceptance;
      }
    }
    requestLog("info", "request_candidate_acceptance_started", { subsystem: "request", request_id: request.id, pin_sha: candidate.pin_sha });
    runs.enqueue(request.id, candidate, () => this.acceptanceInput(this.requireRequest(request.id), candidate.pin_sha));
    return this.candidateAcceptanceForRequest(request)!;
  }

  /** Where and as whom the run executes; a missing project or custody fails the run with the reason. */
  private acceptanceInput(request: MandibleRequest, pinSha: string): Omit<CandidateAcceptanceInput, "signal"> {
    const project = request.repo ? resolveProjectRef(this.db, request.repo) : null;
    if (!project?.ok) throw new Error(`Project ${request.repo ?? "(none)"} is not one registered project.`);
    if (!request.custody_work_unit_id) throw new Error("The request has no delivery work unit in custody.");
    const home = getUserHome();
    const env: NodeJS.ProcessEnv = { GIT_OPTIONAL_LOCKS: "0", MANDIBLE_HOME: getMandibleHome(), MANDIBLE_DB: this.db.name, PATH: requestHookPath(this.db, home) };
    for (const key of REQUEST_HOOK_ENV_ALLOWLIST) if (process.env[key] !== undefined) env[key] = process.env[key];
    env.HOME = home;
    return { repoRoot: request.cwd!, pinSha, projectId: project.project.id, workUnitId: request.custody_work_unit_id, env };
  }

  private prepareAcceptanceFinalization(requestId: string, candidate: CandidateAcceptanceCandidate): (recordId: string) => void {
    const request = this.requireRequest(requestId);
    const assertCandidate = () => {
      const current = this.requireRequest(requestId);
      const exact = this.acceptanceCandidate(current);
      if (current.status !== 'pending' || !this.candidateAcceptanceApplies(current) || !exact
          || Object.keys(candidate).some(key => candidate[key as keyof CandidateAcceptanceCandidate] !== exact[key as keyof CandidateAcceptanceCandidate])) {
        throw new Error('Acceptance no longer belongs to the pending exact candidate.');
      }
      const custody = current.custody_work_unit_id ? this.db.prepare(
        'SELECT request_id, state, ledger_issue_id FROM work_units WHERE id = ?',
      ).get(current.custody_work_unit_id) as { request_id: string; state: string; ledger_issue_id: string | null } | undefined : undefined;
      if (!custody || custody.request_id !== current.id || custody.state !== 'committed' || !custody.ledger_issue_id) {
        throw new Error('Acceptance requires the request-bound committed delivery work unit and canonical ledger issue.');
      }
      return { current, targetIssue: custody.ledger_issue_id };
    };
    assertCandidate();
    this.currentLifecycleSnapshot(requestId);
    const observed = this.observationToken(requestId, request);
    return recordId => {
      this.assertObservation(requestId, observed);
      const { current, targetIssue } = assertCandidate();
      bindAcceptedRelease(this.db, current, recordId, targetIssue, this.now());
    };
  }

  private candidateAcceptanceChanged(requestId: string): void {
    const request = this.readRequestByExactId(requestId);
    if (!request) return;
    const acceptance = this.candidateAcceptanceForRequest(request);
    if (acceptance?.state === "passed" || acceptance?.state === "failed") {
      const elapsed = acceptance.started_at !== null && acceptance.finished_at !== null ? acceptance.finished_at - acceptance.started_at : null;
      requestLog(acceptance.state === "passed" && acceptance.warnings.length === 0 ? "info" : "warn", "request_candidate_acceptance_finished", {
        subsystem: "request", request_id: requestId, state: acceptance.state, reason: acceptance.reason,
        elapsed_ms: elapsed, expected_ms: ACCEPTANCE_EXPECTED_TOTAL_MS, phases: acceptance.phases, warnings: acceptance.warnings,
      });
    }
    this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request: { ...request, candidate_acceptance: acceptance } } });
  }

  /**
   * Issue 7d83fe5 — re-pin each pending self-update request whose candidate
   * the base moved past, which starts its acceptance, and start acceptance of
   * an exact candidate with no result. At startup, also restart an
   * interrupted run. Failed verdicts require an explicit retry. Runs only
   * while restart admission is open. Each request is handled once merges on
   * its repository have settled. A base moved outside the queue is refused
   * and logged, never re-pinned. Returns the requests whose acceptance it
   * brought current, and whether each candidate was already exact.
   */
  async refreshPendingCandidates(startup = false): Promise<Array<{ id: string; exact: boolean }>> {
    const finishObservation = this.beginObservation();
    const handled: Array<{ id: string; exact: boolean }> = [];
    try {
      if (!this.acceptanceRuns || this.isUpdateAdmissionClosed) return handled;
      this.acceptanceRuns.resume();
      const rows = this.db.prepare("SELECT id FROM requests WHERE status = 'pending' ORDER BY created_at").all() as Array<{ id: string }>;
      for (const { id } of rows) {
        const request = this.readRequestByExactId(id);
        if (!request || !this.candidateAcceptanceApplies(request)) continue;
        const exact = await this.mergeCandidateExactUnblocking(request);
        const acceptance = this.candidateAcceptanceForRequest(request);
        if (exact && acceptance?.state === "failed" && acceptance.reason !== CANDIDATE_ACCEPTANCE_INTERRUPTED) continue;
        if (exact && !startup && acceptance?.state !== "none" && acceptance?.state !== "stale") continue;
        if (await this.onObservedRepoChain(request, () => this.startCandidateAcceptanceAutomatically(id, true))) handled.push({ id, exact });
      }
      return handled;
    } finally { finishObservation(); }
  }

  /** `mandible request acceptance run`: ensure acceptance once merges on the request's repository have settled. */
  async runCandidateAcceptance(request: MandibleRequest): Promise<CandidateAcceptanceProjection | null> {
    const finishObservation = this.beginObservation();
    try {
      return (await this.onObservedRepoChain(request, () => this.ensureCandidateAcceptance(this.requireRequest(request.id), true)));
    } finally { finishObservation(); }
  }

  /** The last logged refusal per request, so a refusal that persists is logged once. */
  private readonly acceptanceRefusals = new Map<string, string>();

  /** Automatic triggers never fail the operation that caused them; a refusal is logged. Returns whether acceptance is current. */
  private async startCandidateAcceptanceAutomatically(requestId: string, serialized = false): Promise<boolean> {
    const request = this.readRequestByExactId(requestId);
    if (!this.acceptanceRuns || !request) return false;
    try {
      (await this.ensureCandidateAcceptance(request, serialized));
      this.acceptanceRefusals.delete(requestId);
      return true;
    } catch (error) {
      const reason = errorMessage(error) ?? String(error);
      if (this.acceptanceRefusals.get(requestId) === reason) return false;
      this.acceptanceRefusals.set(requestId, reason);
      requestLog("warn", "request_candidate_acceptance_not_started", { subsystem: "request", request_id: requestId, error: reason });
      return false;
    }
  }

  /** Test and shutdown seam: settles when every enqueued acceptance run has finished. */
  async drainCandidateAcceptances(): Promise<void> {
    const finishObservation = this.beginObservation();
    try {
      await this.acceptanceRuns?.idle();
    } finally { finishObservation(); }
  }

  /** Retire a failed handoff under its current request responsibility. */
  async retireRuntimeHandoff(input: { bindingDigest: string; reason: string }, actor: RequestLifecycleActor): Promise<unknown> {
    const finishObservation = this.beginObservation();
    try {
      this.requireExternalEffects("Runtime handoff retirement");
      const lock = this.runtimeHandoffLock();
      if (!lock?.requestId || lock.bindingDigest !== input.bindingDigest) throw new RequestQueueError("lifecycle_conflict", "Runtime handoff identity changed; refresh and retry.");
      this.requestCustodyForActor(this.requireRequest(lock.requestId), actor);

      let retirement: unknown;
      try {
        retirement = await this.hookManager.retireFailedRuntimeHandoff(input, actor);
        requestLog("warn", "request_runtime_handoff_retired", { subsystem: "request", binding_digest: input.bindingDigest, user_id: actor.user_id });
      } catch (error) {
        throw new RequestQueueError("invalid_status", errorMessage(error) ?? String(error));
      }
      try { await this.refreshPendingCandidates(); }
      catch (error) {
        requestLog("warn", "request_candidate_acceptance_release_refresh_failed", {
          subsystem: "request", binding_digest: input.bindingDigest, error: errorMessage(error) ?? String(error),
        });
      }
      return retirement;
    } finally { this.publishRuntimeVerificationChanges(); finishObservation(); }
  }

  async retireFailedDelivery(requestId: string, reason: string, actor: RequestLifecycleActor, expectedRevision: number, expectedGeneration: number) {
    const finishObservation = this.beginObservation();
    try {
      this.requireExternalEffects('Failed delivery retirement');
      const request = this.requireRequest(requestId);
      const observed = this.observationToken(request.id, request);
      const authorize = () => {
        const current = this.requireRequest(request.id);
        const custody = this.requestCustodyForActor(current, actor);
        if (!Number.isInteger(expectedRevision) || !Number.isInteger(expectedGeneration)) {
          throw new RequestQueueError('lifecycle_precondition_required', 'Expected lifecycle revision and custody generation are required.');
        }
        const latest = this.db.prepare('SELECT revision, snapshot_json, snapshot_sha256 FROM request_lifecycle_events WHERE request_id = ? ORDER BY revision DESC LIMIT 1')
          .get(request.id) as { revision: number; snapshot_json: string; snapshot_sha256: string } | undefined;
        if (!latest || latest.revision !== expectedRevision || requestSnapshotDigest(latest.snapshot_json) !== latest.snapshot_sha256
            || (custody?.custody_generation ?? this.requestResponsibility(current).custody_generation) !== expectedGeneration || custody && custody.request_id !== current.id) {
          throw new RequestQueueError('lifecycle_conflict', 'Request lifecycle or work-unit custody changed; refresh and retry.');
        }
        this.assertObservation(request.id, observed);
        return current;
      };
      authorize();
      const evidenceFailure = await this.successfulMergeEvidenceFailure(request);
      if (evidenceFailure) throw new RequestQueueError('invalid_status', evidenceFailure);
      const result = await retireFailedDelivery(this.db, request, reason, actor, { home: getMandibleHome(), authorize, now: this.now });
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_LIFECYCLE, data: { request_id: request.id, lifecycle: 'revised', retirement: result } });
      return result;
    } catch (error) {
      if (error instanceof RequestQueueError) throw error;
      throw new RequestQueueError('invalid_status', errorMessage(error) ?? String(error));
    } finally { finishObservation(); }
  }

  private closeRestartAdmission(requestId: string): boolean {
    if (this.restartAdmissionOwner) return this.restartAdmissionOwner === requestId;
    this.restartAdmissionOwner = requestId;
    this._rebuildFailure = null;
    this.armHandoffPoll();
    return true;
  }

  private reopenRestartAdmission(requestId: string): void {
    if (this.restartAdmissionOwner !== requestId || this.activeConvergenceDrain
        || [...this.uncertainRepoExecutions.values()].includes(requestId)) return;
    this.restartAdmissionOwner = null;
    this.failedConvergenceDrain = null;
    this.reopenedRestartAdmissions.add(requestId);
    void this.dispatchRestartQueue();
    if (this.acceptanceRuns && !this.disposed) {
      void this.refreshPendingCandidates(true).catch(error => {
        if (!this.disposed) requestLog("warn", "request_candidate_acceptance_resume_failed", { subsystem: "request", error: errorMessage(error) ?? String(error) });
      });
    }
  }

  /** The merge landed but Mandible did not update: report why, and close the rebuild window. */
  private failRebuild(request: MandibleRequest, reason: string): void {
    this.reopenRestartAdmission(request.id);
    this.reportRebuildFailure(request, reason);
  }

  private reportRebuildFailure(request: MandibleRequest, reason: string): void {
    const message = `The merge landed, but Mandible did not update: ${reason.trim().replace(/\.+$/, "")}.`;
    this._rebuildFailure = { request_id: request.id, message, failed_at: this.now() };
    this.restartAvailability?.markRebuildFailed(request.id);
    requestLog("warn", "request_rebuild_failed", { subsystem: "request", request_id: request.id, message });
    this.broadcast({ event: DOMAIN_EVENTS.MANDIBLE_REBUILD_FAILED, data: { ...this._rebuildFailure } });
  }

  /** Whether this instance may touch host resources or run execution work. */
  get externalEffectsAllowed(): boolean {
    return this.allowExternalEffects;
  }

  private requireExternalEffects(operation: string): void {
    if (!this.allowExternalEffects) {
      throw new RequestQueueError(
        "invalid_command",
        `${operation} is unavailable in a copied request preview.`,
      );
    }
  }

  /**
   * Two periodic checks. Every 5 minutes, `reconcilePending` acts on
   * conditions that have no event: expiry, moved heads and stuck executions.
   * Every 15 minutes, while the finalizer queue is idle, `runBackstop` does
   * work a trigger should have done and reports what it finds.
   */
  private startPeriodicChecks(): void {
    const every = (label: string, intervalMs: number, check: () => Promise<void>) => {
      const timer = setInterval(attribute(label, async () => {
        if (this.disposed || !this.isDbOpen()) {
          this.stopPeriodicChecks();
          return;
        }
        try {
          await check();
        } catch (error) {
          if (this.disposed || !this.isDbOpen()) {
            this.stopPeriodicChecks();
            return;
          }
          throw error;
        }
      }), intervalMs);
      timer.unref();
      return timer;
    };
    this.pendingCheckTimer = every("timer:request_pending_check", PENDING_CHECK_INTERVAL_MS, () => this.reconcilePending());
    this.backstopTimer = every("timer:request_backstop", BACKSTOP_INTERVAL_MS, () => this.runBackstop());
  }

  private stopPeriodicChecks(): void {
    if (this.pendingCheckTimer) clearInterval(this.pendingCheckTimer);
    if (this.backstopTimer) clearInterval(this.backstopTimer);
    this.pendingCheckTimer = null;
    this.backstopTimer = null;
  }

  /**
   * Work each trigger should have done: unfinalized merges, branches never
   * removed, handoffs not reconciled, a dispatchable restart queue, runnable
   * hooks and pending candidates. Work with a retry scheduled or already in
   * hand is not the check's. What the check does, not what it finds, is
   * logged as `request_backstop_recovered`.
   */
  private async runBackstop(): Promise<void> {
    if (!this.finalizerQueue.idle) return;
    if (this.handoffInFlight()) this.armHandoffPoll();
    const recovered: string[] = [];
    for (const request of this.unfinalizedMerges()) {
      if (this.retries.has(`finalizer:${request.id}`) || this.finalizing.has(request.id)) continue;
      if (await this.finalizeSuccessfulMerge(request)) recovered.push(request.id);
    }
    this.reportBackstop("finalizer", recovered);
    const pendingBranches = (requestId: string) => (this.readFinalizerState(requestId)[REMOVE_MERGED_BRANCHES_STEP]?.output?.branches ?? [])
      .filter(branch => branch.result === "pending").map(branch => branch.branch);
    const unremoved = new Map(this.branchRemovalRequests(false).flatMap(request => {
      const root = this.mergeCheckoutRoots.get(request.id);
      const pending = pendingBranches(request.id);
      return this.branchRemovalRefusals.has(request.id) || (root && this.branchRemovalRunners.has(root)) || pending.length === 0 ? [] : [[request.id, pending] as const];
    }));
    void this.removeBranches("sweep").then(() => {
      if (this.disposed || !this.isDbOpen()) return;
      this.reportBackstop("branch_removal", [...unremoved].filter(([id, before]) =>
        (this.readFinalizerState(id)[REMOVE_MERGED_BRANCHES_STEP]?.output?.branches ?? []).some(branch => before.includes(branch.branch)
          && branch.result !== "pending" && branch.result !== "failed" && !(branch.result === "kept" && branch.reason === "trash_refused")),
      ).map(([id]) => id));
    });
    void this.convergeWhileIdle(true);
    if (this.allowExternalEffects) void startDueRepoMaintenance(this.db);
  }

  /** Log each request whose work the backstop did, and raise the job's incident when `incident`. */
  private reportBackstop(job: BackstopJob, requestIds: readonly string[], incident = BACKSTOP_INCIDENT_JOBS.has(job)): void {
    for (const id of requestIds) requestLog("warn", "request_backstop_recovered", { subsystem: "request", job, request_id: id });
    if (!incident || requestIds.length === 0) return;
    try { raiseDaemonIncident(this.db, { task: `request-backstop/${job}`, exitClass: "runner" }); }
    catch (error) { requestLog("error", "request_backstop_incident_failed", { subsystem: "request", job, error: errorMessage(error) ?? String(error) }); }
  }

  /**
   * Run `retry` after the delay for work that has failed `failures` times.
   * Once the schedule is spent the backstop check is the only retry. A retry
   * already scheduled under `key` stands.
   */
  private scheduleRetry(key: string, failures: number, retry: () => void): void {
    const delay = RETRY_DELAYS_MS[failures - 1];
    if (delay === undefined || this.disposed || this.retries.has(key)) return;
    const timer = setTimeout(attribute("timer:request_retry", () => {
      this.retries.delete(key);
      if (!this.disposed && this.isDbOpen()) retry();
    }), delay);
    timer.unref();
    this.retries.set(key, timer);
  }

  /** A hook that failed with attempts left runs again on the retry schedule. */
  private scheduleHookRetry(requestId: string): void {
    const failures = Math.max(0, ...(this.hookManager.listRuns(requestId) ?? [])
      .filter(run => run.state === "pending" && !run.runtime_delivery && run.attempts > 0 && run.attempts < run.max_attempts)
      .map(run => run.attempts));
    if (failures > 0) this.scheduleRetry(`hooks:${requestId}`, failures, () => void this.convergeWhileIdle());
  }

  /**
   * After a removal pass that is not a sweep, a merge with a branch refused,
   * failed, or still pending because its checkout was out of reach is retried
   * on the retry schedule.
   */
  private scheduleBranchRemovalRetry(requestId: string): void {
    const key = `branches:${requestId}`;
    if (this.retries.has(key)) return;
    const branches = this.readFinalizerState(requestId)[REMOVE_MERGED_BRANCHES_STEP]?.output?.branches ?? [];
    if (!branches.some(branch => branch.result === "pending" || branch.result === "failed" || (branch.result === "kept" && branch.reason === "trash_refused"))) {
      this.branchRemovalRefusals.delete(requestId);
      return;
    }
    const failures = (this.branchRemovalRefusals.get(requestId) ?? 0) + 1;
    this.branchRemovalRefusals.set(requestId, failures);
    this.scheduleRetry(key, failures, () => {
      const request = this.readRequestByExactId(requestId);
      if (request) void this.removeBranches({ retry: request });
    });
  }

  /**
   * A runtime handoff is in flight while its lock exists, restart admission
   * is closed, or a rebuild with a recorded runtime delivery is pending or
   * running. A completed handoff frees its lock in the same journal write
   * that makes it acceptable, before its rebuild is accepted.
   */
  private handoffInFlight(): boolean {
    return !!this.runtimeHandoffLock() || this.isUpdateAdmissionClosed || this.hookManager.runtimeDeliveryUnsettled();
  }

  /**
   * While a handoff is in flight, reconcile the handoffs in flight and
   * dispatch the restart queue every few seconds. The poll stops at the tick
   * whose reconciliation leaves none in flight, after bringing pending
   * candidates current.
   */
  private armHandoffPoll(): void {
    if (!this.backgroundMaintenance || this.handoffPoll || this.disposed) return;
    this.handoffPoll = setInterval(attribute("timer:request_handoff_poll", () => void this.pollHandoff()), HANDOFF_POLL_INTERVAL_MS);
    this.handoffPoll.unref();
  }

  private stopHandoffPoll(): void {
    if (this.handoffPoll) clearInterval(this.handoffPoll);
    this.handoffPoll = null;
  }

  private pollHandoff(): Promise<void> {
    if (this.handoffPollRun) return this.handoffPollRun;
    const run = (async () => {
      if (this.disposed || !this.isDbOpen()) {
        this.stopHandoffPoll();
        return;
      }
      await this.reconcileRuntimeHandoffs("unsettled");
      await this.dispatchRestartQueue();
      if (this.handoffInFlight()) return;
      this.stopHandoffPoll();
      await this.refreshPendingCandidates();
    })().catch(error => {
      if (!this.disposed) requestLog("warn", "request_handoff_poll_failed", { subsystem: "request", error: errorMessage(error) ?? String(error) });
    }).finally(() => { this.handoffPollRun = null; });
    this.handoffPollRun = run;
    return run;
  }

  /** Daemon incidents this queue raised and resolves once their condition clears. */
  private generatedStorageMaintenance(): GeneratedStorageMaintenance {
    const incident = new GeneratedStorageIncident(this.db, requestLog);
    const cache = getMandibleCacheDir();
    const previews = join(cache, 'previews');
    const binding = { home: getMandibleHome(), db: this.db.name };
    const refusal = previewLedgerRefusal({ base: previews, home: binding.home, ledger: binding.db });
    if (refusal) requestLog('warn', 'preview_retention_disabled', { subsystem: 'request', reason: refusal });
    const runSlice = generatedStorageSliceRunner({ ...binding, cache, daemonPass: refusal === null });
    this.storageIncident = incident;
    return new GeneratedStorageMaintenance(runSlice, pass => {
      if (pass.rows.some(({ storage, action }) => storage === 'previews' && action === 'discard')) void this.removeBranches('discarded-preview');
      const found = incident.observe(pass);
      this.acceptanceRuns?.retryDeferred();
      requestLog('info', 'generated_storage_pass', { subsystem: 'request', outcome: pass.outcome, slices: pass.slices, interrupted: pass.interrupted, duration_ms: pass.durationMs });
      if (found) requestLog('warn', 'generated_storage_cleanup_pending', { subsystem: 'request', ...found });
    }, refusal ? null : {
      find: () => findMissingWorktrees(previews),
      failed: error => requestLog('error', 'preview_worktree_check_failed', { subsystem: 'request', error: errorMessage(error) ?? String(error) }),
    });
  }

  private readonly handoffIncidents = new Map<string, string>();
  private idleConvergenceIncident: string | null = null;
  private noticeIncident: string | null = null;

  /**
   * Hook convergence, then pending candidates; a failure is reported, never
   * discarded. As the backstop, it first reconciles every handoff and
   * dispatches the restart queue, passes over hooks with a retry scheduled,
   * and reports the work it did.
   */
  private async convergeWhileIdle(backstop = false): Promise<void> {
    try {
      if (backstop) {
        // While the handoff poll runs, handoffs and the restart queue are its work.
        const polling = this.handoffPoll !== null;
        const accepted = await this.reconcileRuntimeHandoffs();
        if (!polling && this.handoffPoll === null) this.reportBackstop("handoff", accepted);
        const dispatching = this.restartQueueDispatch !== null || this.handoffPoll !== null;
        const dispatched = await this.dispatchRestartQueue();
        if (!dispatching) this.reportBackstop("restart_queue", dispatched);
      }
      const ran = await this.resumeHookConvergence(10, backstop ? id => this.retries.has(`hooks:${id}`) : undefined);
      if (backstop) this.reportBackstop("hook_convergence", ran);
      const refreshed = await this.refreshPendingCandidates();
      if (backstop) {
        // Only merges through the queue re-pin a stale candidate, and each one revalidates pending requests.
        this.reportBackstop("candidate_refresh", refreshed.filter(entry => !entry.exact).map(entry => entry.id), true);
        this.reportBackstop("candidate_refresh", refreshed.filter(entry => entry.exact).map(entry => entry.id), false);
      }
    } catch (error) {
      if (this.disposed || !this.isDbOpen()) return;
      requestLog("error", "request_idle_convergence_failed", { subsystem: "request", error: errorMessage(error) ?? String(error) });
      try { this.idleConvergenceIncident = raiseDaemonIncident(this.db, { task: "request-idle-convergence", exitClass: "runner" }).incident_id; }
      catch (incidentError) { requestLog("error", "request_idle_convergence_incident_failed", { subsystem: "request", error: errorMessage(incidentError) ?? String(incidentError) }); }
      return;
    }
    const incidentId = this.idleConvergenceIncident;
    this.idleConvergenceIncident = null;
    try { if (incidentId) resolveDaemonIncident(this.db, { incidentId, task: "request-idle-convergence" }); }
    catch (incidentError) { requestLog("error", "request_idle_convergence_incident_failed", { subsystem: "request", error: errorMessage(incidentError) ?? String(incidentError) }); }
  }

  dispose(): Promise<void> {
    this.disposed = true;
    if (this.disposing) return this.disposing;
    this.disposing = this.disposeAdmitted();
    void this.disposing.catch(() => { this.disposing = null; });
    return this.disposing;
  }

  private async disposeAdmitted(): Promise<void> {
    this.phaseAbort.abort();
    for (const controller of this.operatorProofInFlight.values()) controller.abort();
    this.operatorProofs.clear();
    this.stopPeriodicChecks();
    this.stopHandoffPoll();
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    await Promise.allSettled([
      this.startupRecovery, this.pendingReconciliation, this.restartQueueDispatch, this.handoffPollRun, ...this.phaseRuns, ...this.observations, ...this.queuedAdmissions,
      this.finalizerQueue.drain(), this.acceptanceRuns?.stop(), this.generatedStorage?.stop(),
    ]);
  }

  private isDbOpen(): boolean {
    return (this.db as { open?: boolean }).open !== false;
  }

  /**
   * Recover requests that got stuck in 'approved' status because the
   * daemon was killed (e.g. by the post-merge hook) before the executor could
   * record the result.
   *
   * Merge recovery requires the exact retained candidate, authorized signed
   * commit, and durable publication receipt. Applied publication is recovered
   * without replaying the merge. Unproven legacy state requires operator
   * inspection and never mutates the protected repository.
   */
  private async recoverStuckRequests(): Promise<void> {
    const now = this.now();
    const STUCK_THRESHOLD_MS = 5 * 60 * 1000;
    const cutoff = now - STUCK_THRESHOLD_MS;

    const { recoveredSuccessIds, recoveredFailureIds, requeuedIds } =
      (await this.recoverStaleExecutions(cutoff, "daemon restart"));

    for (const id of recoveredSuccessIds) {
      const recovered = this.getRequestReference(id);
      if (recovered) {
        // Issue 75f52ac — staged: emits request:merged → Stage 2 → request:resolved,
        // then enqueues Stage 3 finalizers. finalizeSuccessfulMerge attaches
        // signature/execution evidence on the critical path before request:resolved,
        // matching the prior recovery broadcast behaviour.
        (await this.finalizeSuccessfulMerge(recovered));
        requestLog("warn", "request_recovered_success", {
          subsystem: "request",
          request_id: id,
          reason: "merge_succeeded_result_not_recorded",
        });
      }
    }

    for (const id of recoveredFailureIds) {
      const recovered = this.getRequestReference(id);
      if (recovered) {
        this.broadcast({
          event: DOMAIN_EVENTS.REQUEST_RESOLVED,
          data: this.buildResolvedPayload(recovered)
        });
      }
      requestLog("warn", "request_recovered_interrupted", {
        subsystem: "request",
        request_id: id,
        reason: "approved_unfinished_after_5min",
      });
    }

    for (const id of requeuedIds) {
      const requeued = this.getRequestReference(id);
      if (requeued) {
        this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request: requeued } });
      }
      requestLog("warn", "request_recovered_requeued", {
        subsystem: "request",
        request_id: id,
        reason: "interrupted_merge_aborted_safely",
      });
    }

    (await this.sweepSuccessfulMergeFinalizers());
  }

  /**
   * Issue fbf2a58 — reconcile merge requests whose merge already landed but
   * whose status finalization was lost.
   *
   * A terminal-executed `mandible request land` in the Mandible repo triggers a
   * post-merge dist rebuild that restarts the daemon. If the finalize write
   * races that restart it can be lost, leaving the request 'pending'/'approved'
   * even though its head is already merged. The stale row then poisons queue
   * preflight (its torn-down branch reads as a conflict) until it is deleted by
   * hand.
   *
   * This pass finalizes any pending/approved merge request whose head branch is
   * already an ancestor of — or tree-equivalent to — its target branch,
   * mirroring the branch_reap_proof logic in cli/request-land.sh. Requests whose
   * merge cannot be proven from Git are left untouched: reconciliation never
   * guesses.
   */
  private async recoverSelfMergeShutdown(): Promise<void> {
    const shutdownAt = this.consumeSelfMergeShutdown();
    if (shutdownAt == null) {
      return;
    }
    // approved_at strictly less than the cutoff is recovered; +1 makes the
    // comparison inclusive of requests approved at the recorded instant.
    const result = (await this.recoverStaleExecutions(shutdownAt + 1, "self-merge restart"));
    (await this.emitRecoveredExecutions(result));
    requestLog("info", "request_self_merge_shutdown_recovered", {
      subsystem: "request",
      shutdown_at: shutdownAt,
      recovered_success: result.recoveredSuccessIds.length,
      recovered_failure: result.recoveredFailureIds.length,
      requeued: result.requeuedIds.length,
    });
  }

  /**
   * Broadcast and finalize the outcome of a stale-execution recovery pass.
   * Successful merges run idempotent success finalizers before the resolved
   * broadcast; requeued requests emit an updated event so clients re-render the
   * pending row.
   */
  private async emitRecoveredExecutions(result: {
    recoveredSuccessIds: string[];
    recoveredFailureIds: string[];
    requeuedIds: string[];
  }): Promise<void> {
    for (const id of result.recoveredSuccessIds) {
      const recovered = this.getRequestReference(id);
      if (recovered) {
        (await this.finalizeSuccessfulMerge(recovered));
      }
    }
    for (const id of result.recoveredFailureIds) {
      const recovered = this.getRequestReference(id);
      if (recovered) {
        this.broadcast({ event: DOMAIN_EVENTS.REQUEST_RESOLVED, data: this.buildResolvedPayload(recovered) });
      }
    }
    for (const id of result.requeuedIds) {
      const requeued = this.getRequestReference(id);
      if (requeued) {
        this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request: requeued } });
      }
    }
  }

  /** Bug: 681739e — durably record the instant a self-merge scheduled its restart. */
  private recordSelfMergeShutdown(at: number): void {
    try {
      this.db
        .prepare(
          "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
        )
        .run(RequestQueue.SELF_MERGE_SHUTDOWN_KEY, String(at));
    } catch (error) {
      requestLog("warn", "request_self_merge_shutdown_record_failed", {
        subsystem: "request",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Bug: 681739e — read and clear the self-merge shutdown marker (one-shot). */
  private consumeSelfMergeShutdown(): number | null {
    let raw: string | undefined;
    try {
      const row = this.db
        .prepare("SELECT value FROM meta WHERE key = ?")
        .get(RequestQueue.SELF_MERGE_SHUTDOWN_KEY) as { value?: string } | undefined;
      raw = row?.value;
      if (raw != null) {
        this.db.prepare("DELETE FROM meta WHERE key = ?").run(RequestQueue.SELF_MERGE_SHUTDOWN_KEY);
      }
    } catch {
      return null;
    }
    if (raw == null) {
      return null;
    }
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }

  /** Park an execution that reached its turn after publication became blocked. */
  private async parkExecutionForRestart(request: MandibleRequest, reason = "Execution parked for daemon restart."): Promise<void> {
    this.inFlight.delete(request.id);
    this.executionEnvs.delete(request.id);
    const now = this.now();
    try {
      this.db.transaction(() => {
        const changed = this.db.prepare(
          // Issue fbf2a58 round 2 — drop the just-issued approval FULLY, matching
          // the recoverStaleExecutions requeue path: clearing status/timestamps
          // but leaving approved_by_user_id (or execution_evidence_id) set would
          // leave stale approval attribution on a row awaiting reapproval, which
          // a later evidence-driven finalizer could mistake for a live approval
          // and use to run full finalization. A parked row must carry no approval
          // evidence until it is genuinely re-approved against the rebuilt code.
          `UPDATE requests SET ${RETURN_TO_PENDING_ASSIGNMENTS}
           WHERE id = ? AND status = ? AND exit_code IS NULL`
        ).run(now + this.ttlMs, now, request.id, request.status);
        if (changed.changes === 1) {
          if (request.status === "approved") this.db.prepare("UPDATE requests SET error = ? WHERE id = ?").run(reason, request.id);
          this.appendLifecycleEvent({
            requestId: request.id, eventType: "revised", priorStatus: request.status,
            nextStatus: "pending", actor: systemAction(),
            reason, occurredAt: now,
          });
        }
      })();
    } catch (error) {
      requestLog("warn", "request_execution_park_failed", {
        subsystem: "request",
        request_id: request.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const parked = this.getRequestReference(request.id);
    if (parked) {
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request: parked } });
    }
    requestLog("info", "request_execution_parked", {
      subsystem: "request",
      request_id: request.id,
      reason,
    });
  }

  private restartQueuedApproval(request: MandibleRequest): RestartQueuedApproval | null {
    if (request.status !== "approved" || !request.execution_evidence_id || request.execution_mode === "remote") return null;
    return (this.db.prepare(`SELECT rowid AS queue_order, * FROM request_lifecycle_events
      WHERE request_id = ? AND evidence_id = ? AND next_status = 'approved'
        AND related_request_id IS NOT NULL AND (event_type = 'approved' OR
          (event_type = 'revised' AND prior_status IN ('approved', 'executing')))
      ORDER BY revision DESC LIMIT 1`).get(request.id, request.execution_evidence_id) as RestartQueuedApproval | undefined) ?? null;
  }

  private queueUnstartedApproval(request: MandibleRequest, owner: string): void {
    const queued = this.restartQueuedApproval(request);
    if (queued && (queued.related_request_id === owner || this.lifecycleRevision(request.id) !== queued.revision)) return;
    const evidence = request.execution_evidence_id ? getAttributionEvidence(this.db, request.execution_evidence_id) : null;
    if ((!queued && request.status !== "executing") || !request.approved_by_user_id || !evidence || typeof evidence.details.restart_queue_context !== "string") {
      void this.parkExecutionForRestart(request);
      return;
    }
    const now = this.now();
    this.db.transaction(() => {
      const changed = this.db.prepare(`UPDATE requests SET status = 'approved', updated_at = ?
        WHERE id = ? AND status = ? AND execution_evidence_id = ? AND exit_code IS NULL`).run(now, request.id, request.status, evidence.id);
      if (changed.changes !== 1) return;
      this.appendLifecycleEvent({
        requestId: request.id, eventType: "revised", priorStatus: request.status, nextStatus: "approved", relatedRequestId: owner,
        actor: { user_id: request.approved_by_user_id!, evidence_method: evidence.evidence_method, evidence_id: evidence.id, credential_id: evidence.credential_id },
        reason: "Queued for the Mandible update.", occurredAt: now,
      });
    })();
    this.executionEnvs.delete(request.id);
    this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request: this.requireRequest(request.id) } });
  }

  /** Start or park every queued approval whose update has settled; resolves to the requests it handled. */
  private dispatchRestartQueue(): Promise<string[]> {
    if (this.disposed || this.isUpdateAdmissionClosed) return Promise.resolve([]);
    this.restartQueueDispatchPending = true;
    if (this.restartQueueDispatch) return this.restartQueueDispatch;
    const dispatch = async () => {
      const handled: string[] = [];
      do {
        this.restartQueueDispatchPending = false;
        handled.push(...await this.dispatchRestartQueueInApprovalOrder());
      } while (this.restartQueueDispatchPending && !this.disposed && !this.isUpdateAdmissionClosed);
      return handled;
    };
    this.restartQueueDispatch = dispatch().catch(error => {
      requestLog("error", "request_restart_queue_dispatch_failed", { subsystem: "request", error: errorMessage(error) ?? String(error) });
      return [];
    }).finally(() => { this.restartQueueDispatch = null; });
    return this.restartQueueDispatch;
  }

  private async dispatchRestartQueueInApprovalOrder(): Promise<string[]> {
    const handled: string[] = [];
    const rows = this.db.prepare(`SELECT r.* FROM requests r WHERE r.status = 'approved' AND r.exit_code IS NULL
      ORDER BY (SELECT e.rowid FROM request_lifecycle_events e
        WHERE e.request_id = r.id AND e.event_type = 'approved' AND e.evidence_id = r.execution_evidence_id
        ORDER BY e.revision DESC LIMIT 1)`)
      .all() as Record<string, unknown>[];
    const predecessors = new Map<string, RestartQueueRelease>();
    for (const row of rows) {
      if (this.disposed || this.isUpdateAdmissionClosed) return handled;
      const request = mapRow(row);
      const queued = this.restartQueuedApproval(request);
      if (!queued || !queued.related_request_id || this.inFlight.has(request.id)) continue;
      const owner = queued.related_request_id;
      let release = predecessors.get(owner);
      if (release === undefined) {
        release = await this.restartQueueRelease(owner);
        predecessors.set(owner, release);
      }
      if (this.disposed || this.isUpdateAdmissionClosed) return handled;
      const current = this.getRequestById(request.id);
      if (current?.status !== "approved") continue;
      // Recovery can return the owner to pending and a later approval can reuse
      // its request ID. Only the update in progress when this approval queued
      // can release it across daemon instances.
      if (this.db.prepare(`SELECT 1 FROM request_lifecycle_events
        WHERE request_id = ? AND rowid > ? AND next_status NOT IN ('approved', 'executing', 'completed', 'failed')
        LIMIT 1`).get(owner, queued.queue_order)) release = "needs_approval";
      if (release === "released") await this.executeInBackground(current, true);
      if (release === "needs_approval") await this.parkExecutionForRestart(current, "Queued approval needs a new review. The Mandible update ended without a verified receipt.");
      if (release !== "waiting") handled.push(current.id);
    }
    return handled;
  }

  private async restartQueueRelease(owner: string): Promise<RestartQueueRelease> {
    if (this.reopenedRestartAdmissions.has(owner)) return "released";
    const predecessor = this.getRequestById(owner);
    if (!predecessor || !["approved", "executing", "completed"].includes(predecessor.status)) return "needs_approval";
    try {
      if (await this.hookManager.runtimeReceiptAccepted(owner)) return "released";
      const run = this.hookManager.getRun(owner, MANDIBLE_REBUILD_HOOK_ID);
      return run?.state === "pending" || run?.state === "running" ? "waiting" : "needs_approval";
    } catch (error) {
      requestLog("warn", "request_restart_queue_receipt_unverified", {
        subsystem: "request", request_id: owner, error: errorMessage(error) ?? String(error),
      });
      return "needs_approval";
    }
  }

  private async recoverStaleExecutions(
    cutoff: number,
    context: string,
    excludeInFlight = false,
  ): Promise<{ recoveredSuccessIds: string[]; recoveredFailureIds: string[]; requeuedIds: string[] }> {
    const now = this.now();
    const rows = this.db
      .prepare(
        "SELECT * FROM requests WHERE status IN ('approved', 'executing') " +
          "AND exit_code IS NULL AND COALESCE(approved_at, last_executed_at) < ?"
      )
      .all(cutoff) as Record<string, unknown>[];
    const recoveredSuccessIds: string[] = [];
    const recoveredFailureIds: string[] = [];
    const requeuedIds: string[] = [];

    const complete = this.db.prepare(
      "UPDATE requests SET status = ?, exit_code = ?, resolved_at = ?, updated_at = ?, error = ? WHERE id = ?"
    );
    const requeue = this.db.prepare(
      `UPDATE requests SET ${RETURN_TO_PENDING_ASSIGNMENTS} WHERE id = ?`
    );
    const completeRecovered = (request: MandibleRequest, exitCode: number, error: string | null) => {
      this.db.transaction(() => {
        const status = requestExecutionStatus(exitCode);
        complete.run(status, exitCode, now, now, error, request.id);
        this.appendLifecycleEvent({
          requestId: request.id, eventType: status, priorStatus: request.status,
          nextStatus: status, actor: systemAction(), reason: error, occurredAt: now,
        });
      })();
    };
    const requeueRecovered = (request: MandibleRequest) => {
      this.db.transaction(() => {
        requeue.run(now + this.ttlMs, now, request.id);
        this.appendLifecycleEvent({
          requestId: request.id, eventType: "revised", priorStatus: request.status,
          nextStatus: "pending", actor: systemAction(),
          reason: `Recovered interrupted execution (${context}).`, occurredAt: now,
        });
      })();
    };

    for (const row of rows) {
      const initial = mapRow(row);
      if (excludeInFlight && this.inFlight.has(initial.id)) continue;
      const request = this.requireRequest(initial.id);
      if (!["approved", "executing"].includes(request.status) || request.exit_code !== null) continue;
      const startedAt = request.approved_at ?? (request.approval_required === false ? request.last_executed_at : null);
      if (startedAt === null || startedAt >= cutoff) continue;
      if (this.restartQueuedApproval(request)) continue;
      const observed = this.observationToken(request.id, request);
      if (this.hookManager.runtimeHandoffOwnsRequest(request.id)) continue;
      if (excludeInFlight && this.inFlight.has(request.id)) {
        continue;
      }
      if (request.type === "merge") {
        if (request.merge_atomic_enabled) {
          await this.scheduleAtomicRecovery(request);
          continue;
        }
        const recovery = (await this.inspectStaleMerge(request));
        if (this.observationToken(request.id) !== observed || this.hookManager.runtimeHandoffOwnsRequest(request.id) || this.inFlight.has(request.id)) continue;
        if (recovery.outcome === "atomic_applied") {
          await this.scheduleAtomicRecovery(request);
        } else if (recovery.outcome === "atomic_needs_recovery") {
          this.db.prepare("UPDATE requests SET error = ?, updated_at = ? WHERE id = ?")
            .run(`Atomic merge applied and needs recovery: ${recovery.detail}`, now, request.id);
        } else if (recovery.outcome === "requeued") {
          (await this.dropMergeCandidate(request));
          requeueRecovered(request);
          requeuedIds.push(request.id);
        } else {
          completeRecovered(request, 1, `Interrupted merge (${context}): ${recovery.detail}`);
          recoveredFailureIds.push(request.id);
        }
        continue;
      }

      completeRecovered(request, 1, `Execution interrupted (${context}); repository recovery is unavailable for this request type.`);
      recoveredFailureIds.push(request.id);
    }

    return { recoveredSuccessIds, recoveredFailureIds, requeuedIds };
  }

  private async inspectStaleMerge(request: MandibleRequest): Promise<StaleMergeRecovery> {
    const execution = this.executionToken(request.id);
    const checkoutPaths = [request.cwd, request.target_repo_root].filter(
      (value): value is string => Boolean(value),
    );
    if (checkoutPaths.length === 0 || !request.base_branch || !request.head_branch) {
      return { outcome: "failed", detail: "missing repository, base branch, or head branch metadata" };
    }

    try {
      const gitAt = async (cwd: string, args: string[]): Promise<string> => (await childOutput("git", args, {
        cwd,
        encoding: "utf8",
        timeout: 5000,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      })).trim();
      const identities = await Promise.all(checkoutPaths.map(async (path) => ({
        topLevel: realpathSync((await gitAt(path, ["rev-parse", "--path-format=absolute", "--show-toplevel"]))),
        commonDir: realpathSync((await gitAt(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))),
      }))); 
      const identity = identities[0];
      if (!identity || identities.some(
        (candidate) => candidate.topLevel !== identity.topLevel || candidate.commonDir !== identity.commonDir,
      )) {
        return { outcome: "failed", detail: "cwd and target_repo_root do not identify the same Git checkout" };
      }
      const cwd = identity.topLevel;
      const git = async (args: string[]): Promise<string> => (await gitAt(cwd, args));

      const expectedHead = request.merge_effective_head_sha ?? request.merge_head_sha ?? (await git([
        "rev-parse", "--verify", `refs/heads/${request.head_branch}^{commit}`,
      ]));
      if (request.merge_atomic_enabled) {
        return (await this.inspectAtomicAppliedMerge(request, cwd, git, expectedHead, execution));
      }
      return { outcome: "failed", detail: "Legacy merge execution has no isolated candidate publication proof; operator recovery is required." };
    } catch (error) {
      return {
        outcome: "failed",
        detail: `repository inspection failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private async inspectAtomicAppliedMerge(
    request: MandibleRequest,
    cwd: string,
    git: (args: string[]) => Promise<string>,
    expectedHead: string,
    execution: string,
  ): Promise<StaleMergeRecovery> {
    const baseSha = request.merge_preflight_base_sha;
    const candidateTree = request.merge_candidate_tree_sha;
    if (!baseSha || !candidateTree || !request.base_branch || !request.head_branch || !this.mergeAuthorizer(request)) {
      return { outcome: "failed", detail: "atomic merge recovery metadata is incomplete" };
    }
    const atomicState = extractAtomicMergeState(request.output);
    if (atomicState.invalid) return { outcome: "atomic_needs_recovery", detail: "Malformed or conflicting durable publication checkpoints require operator inspection." };
    const prepared = atomicState.prepared;
    if (!prepared) {
      if (atomicState.applied) {
        return { outcome: "atomic_needs_recovery", detail: "applied checkpoint has no matching prepared commit" };
      }
      return { outcome: "requeued", detail: "atomic executor stopped before preparing a commit" };
    }
    if (
      prepared.base_sha !== baseSha || prepared.head_sha !== expectedHead ||
      prepared.tree_sha !== candidateTree ||
      (atomicState.applied && atomicState.applied.merge_sha !== prepared.merge_sha)
    ) {
      return { outcome: "failed", detail: "durable atomic state does not match the reviewed inputs" };
    }
    const targetSha = (await resolveTargetBranchSha(cwd, request.base_branch));
    if (targetSha === baseSha) {
      if (atomicState.applied) return { outcome: "atomic_needs_recovery", detail: "Recorded publication no longer matches the protected ref; operator inspection is required." };
      return { outcome: "requeued", detail: "prepared atomic commit was not applied" };
    }
    const advanced = targetSha !== prepared.merge_sha;
    if (advanced) {
      try { (await git(["merge-base", "--is-ancestor", prepared.merge_sha, targetSha])); }
      catch { return { outcome: "failed", detail: "protected branch does not contain the durable prepared merge commit" }; }
    }
    const parents = (await git(["show", "-s", "--format=%P", prepared.merge_sha])).split(/\s+/).filter(Boolean);
    const targetTree = (await git(["rev-parse", "--verify", `${prepared.merge_sha}^{tree}`]));
    if (parents.join(" ") !== mergeParents(baseSha, expectedHead).join(" ") || targetTree !== candidateTree) {
      return { outcome: "failed", detail: "target ref does not match the pinned atomic merge commit" };
    }
    const signature = (await this.publicationAuthority(request, cwd, prepared.merge_sha));
    if (!signature.verified) {
      return { outcome: "failed", detail: `atomic merge publication is not authorized: ${signature.reason}` };
    }
    const currentBranch = (await git(["symbolic-ref", "--quiet", "--short", "HEAD"]));
    if (currentBranch !== request.base_branch) {
      return { outcome: "atomic_needs_recovery", detail: "protected worktree is not on the target branch" };
    }
    const indexTree = (await git(["write-tree"]));
    const blockingEntriesNow = async () => blockingEntries((await git(["status", "--porcelain=v2", "-z", "--untracked-files=no", "--ignore-submodules=none"])).split("\0"));
    if (advanced) {
      const currentTree = (await git(["rev-parse", "--verify", `${targetSha}^{tree}`]));
      if (indexTree !== currentTree || (await blockingEntriesNow()).length) return { outcome: "atomic_needs_recovery", detail: "Later protected publication has not synchronized; earlier recovery will not change its checkout." };
      return { outcome: "atomic_applied", mergeSha: prepared.merge_sha };
    }
    if (indexTree !== candidateTree) {
      if (indexTree !== (await baseTree(cwd, baseSha))) {
        return { outcome: "atomic_needs_recovery", detail: "protected index is neither the pinned base nor merge tree" };
      }
      try {
        this.assertExecution(request.id, execution);
        this.assertPublicationAuthority(request, signature.credential_id);
      } catch (error) {
        return { outcome: "atomic_needs_recovery", detail: `collision-safe worktree synchronization is blocked: ${errorMessage(error) ?? String(error)}` };
      }
      const sync = (await observeChild("bash", [cliScript("checkout-sync.sh"), "apply", cwd, baseSha, prepared.merge_sha], {
        cwd, encoding: "utf8", timeout: 60_000, env: checkoutGitEnv(),
      }));
      if (sync.status !== 0) {
        return { outcome: "atomic_needs_recovery", detail: `collision-safe worktree synchronization is blocked: ${(sync.stdout || sync.stderr || String(sync.error)).trim()}` };
      }
      if ((await git(["write-tree"])) !== candidateTree) {
        return { outcome: "atomic_needs_recovery", detail: "protected worktree synchronization did not converge" };
      }
    }
    if ((await blockingEntriesNow()).length) {
      try { this.assertExecution(request.id, execution); this.assertPublicationAuthority(request, signature.credential_id); }
      catch { return { outcome: "atomic_needs_recovery", detail: "Submodule synchronization lost its publication authority." }; }
      const sync = (await observeChild("bash", [cliScript("submodule-sync.sh"), "update", cwd, baseSha, prepared.merge_sha, request.head_branch], {
        cwd, encoding: "utf8", timeout: 60_000, env: checkoutGitEnv(),
      }));
      if (sync.status !== 0) {
        return { outcome: "atomic_needs_recovery", detail: `protected checkout submodules did not follow the merge: ${(sync.stdout || sync.stderr || String(sync.error)).trim()}` };
      }
      const remaining = (await blockingEntriesNow());
      if (remaining.length) {
        return { outcome: "atomic_needs_recovery", detail: `protected checkout differs from the merge tree: ${remaining.join("; ")}` };
      }
    }
    const synced = (await observeChild("bash", [cliScript("checkout-sync.sh"), "verify", cwd, baseSha, prepared.merge_sha], {
      cwd, encoding: "utf8", timeout: 60_000, env: checkoutGitEnv(),
    }));
    if (synced.status !== 0) {
      return { outcome: "atomic_needs_recovery", detail: (synced.stdout || synced.stderr || String(synced.error)).trim() };
    }
    try { this.assertExecution(request.id, execution); this.assertPublicationAuthority(request, signature.credential_id); if (!isUnbornBase(baseSha)) (await git(["update-ref", "ORIG_HEAD", baseSha])); }
    catch { return { outcome: "atomic_needs_recovery", detail: "Native post-hook original-head input could not be restored." }; }
    return { outcome: "atomic_applied", mergeSha: prepared.merge_sha };
  }

  /**
   * Find an existing pending request that would be a duplicate of the given
   * payload. Returns the existing request if found, or null.
   *
   * Bug: 16985e8 — agents can accidentally submit the same request multiple
   * times (retry logic, curl fallback). We check two conditions:
   * 1. Same session_id + same title (same agent, same logical operation)
   * 2. Same head_branch + same base_branch (any session, branch can only merge once)
   *
   * Issue 608d1db — both conditions are scoped to the repository. A branch name
   * is unique only *within* a repo, and `feature/<issue>-<slug>` naming makes
   * cross-repo collisions likely for exactly the case that produces two
   * requests at once: one program delivered across two repos. Matching on the
   * branch pair alone refused the second repo's request as a duplicate of the
   * first repo's, so that delivery was silently never queued. The same applies
   * to session+title: one agent delivering a program across two repos reuses
   * the title, so that check needs the same scoping.
   */
  async findDuplicate(payload: RequestInput): Promise<MandibleRequest | null> {
    const finishObservation = this.beginObservation();
    try {
      const read = () => ({
        branch: payload.head_branch && payload.base_branch ? this.db.prepare("SELECT * FROM requests WHERE head_branch = ? AND base_branch = ? AND status IN ('pending', 'approved', 'executing') ORDER BY created_at ASC").all(payload.head_branch, payload.base_branch) as Record<string, unknown>[] : [],
        session: payload.session_id && payload.title ? this.db.prepare("SELECT * FROM requests WHERE session_id = ? AND title = ? AND status = 'pending' ORDER BY created_at ASC").all(payload.session_id, payload.title) as Record<string, unknown>[] : [],
      });
      for (let attempt = 0; ; attempt++) {
        const decision = (rows: ReturnType<typeof read>) => JSON.stringify([rows.branch, rows.session].map(group => group.map(row => ["id", "status", "repo", "cwd", "target_repo_root", "head_branch", "base_branch", "session_id", "title", "created_at"].map(key => row[key]))));
        const rows = read();
        const candidates = [...rows.branch, ...rows.session].map(mapRow);
        const identity = await this.observeRequestIdentities([payload, ...candidates]);
        try {
          identity.assertCurrent();
          if (decision(read()) !== decision(rows)) throw new RepoIdentityReadSetChanged("Request queue changed during duplicate observation; retry submission.");
        } catch (error) {
          if (!(error instanceof RepoIdentityReadSetChanged)) throw error;
          if (attempt >= 2) throw new RequestQueueError("lifecycle_conflict", error.message);
          continue;
        }
        for (const row of candidates) if (this.dedupRepoMatches(payload, row, identity)) return row;
        return null;
      }
    } finally { finishObservation(); }
  }

  /**
   * Issue 608d1db — does an existing request live in the same repository as an
   * incoming submission? Deliberately asymmetric about missing evidence:
   *
   * - Both sides resolve to canonical repo keys: duplicate only when those keys
   *   intersect. Two distinct physical repos never dedup against each other,
   *   even when they carry the same branch name or the same repo string.
   * - Otherwise fall back to exact repo-string equality. This keeps two rows
   *   that both predate repo capture (`repo` null on each side) deduping as
   *   they always did, so the 16985e8 retry protection survives on legacy
   *   rows, while a *known* repo never matches an unknown one — a null-repo
   *   row cannot silently swallow submissions from every repo.
   *
   * Evidence is gathered symmetrically from `repo`, `target_repo_root`, and
   * `cwd` so a row identified only by path still matches a payload identified
   * only by name (and vice versa).
   */
  private dedupRepoMatches(payload: Pick<RequestInput, "repo" | "target_repo_root" | "cwd">, row: MandibleRequest, identity: RepoIdentityObservation): boolean {
    const keysA = this.dedupRepoKeys(payload.repo, payload.target_repo_root, payload.cwd, identity);
    const keysB = this.dedupRepoKeys(row.repo, row.target_repo_root, row.cwd, identity);
    if (keysA.size > 0 && keysB.size > 0) {
      for (const key of keysA) {
        if (keysB.has(key)) {
          return true;
        }
      }
      return false;
    }
    return normalizeRepoRef(payload.repo) === normalizeRepoRef(row.repo);
  }

  /** Issue 608d1db — canonical repo keys implied by a request's repo evidence. */
  private dedupRepoKeys(
    repo: string | null | undefined,
    targetRepoRoot: string | null | undefined,
    cwd: string | null | undefined,
    identity: RepoIdentityObservation,
  ): Set<string> {
    const keys = new Set<string>();
    const repoRef = normalizeRepoRef(repo);
    if (repoRef) {
      for (const key of identity.keysForRef(repoRef)) {
        keys.add(key);
      }
    }
    // A recorded checkout path is stronger evidence than the repo string, and
    // survives repos whose name was never registered in the ledger.
    for (const candidate of [targetRepoRoot, cwd]) {
      const key = identity.keyForPath(candidate ?? null);
      if (key) {
        keys.add(key);
      }
    }
    return keys;
  }

  private observeRequestIdentities(requests: readonly Pick<RequestInput, "repo" | "target_repo_root" | "cwd">[]): Promise<RepoIdentityObservation> {
    return observeRepoIdentities(this.db, requests.map(row => normalizeRepoRef(row.repo)), requests.flatMap(row => [row.target_repo_root, row.cwd]), this.phaseAbort.signal);
  }

  async replayCodexThreadArchives(requestId: string): Promise<CodexArchiveReplayResult> {
    const finishObservation = this.beginObservation();
    try {
      this.requireExternalEffects("Codex archive replay");
      const request = this.getRequestReference(requestId);
      if (!request) {
        throw new RequestQueueError("not_found", "Request not found.");
      }
      if (request.type !== "merge" || request.status !== "completed" || request.exit_code !== 0) {
        throw new RequestQueueError(
          "invalid_status",
          "Codex archive replay requires a completed successful merge request.",
          request.status,
        );
      }
      return (await this.archiveCompletedWorkerThreads(request, { logSummary: false }));
    } finally { finishObservation(); }
  }

  /**
   * `withinCreation` runs inside the transaction that inserts the request row,
   * so a write it makes (the request's creation tags) lands with the row or not at all.
   */
  async submit(payload: RequestInput, requestedByUserId?: string, withinCreation?: (requestId: string) => void): Promise<MandibleRequest> {
    const finishObservation = this.beginObservation();
    try {
      if ("depends_on_id" in payload) throw { status: 400, message: "depends_on_id is retired; use depends_on_ids." };
      if (payload.type !== undefined && !REQUEST_TYPES.includes(payload.type)) {
        throw new RequestQueueError("invalid_command", `Unknown request type: ${String(payload.type)}.`);
      }
      if (payload.narrative !== undefined && (
          typeof payload.narrative !== "string" || !payload.narrative.trim()
          || Buffer.byteLength(payload.narrative) > 128 * 1024 || /[\u0000\uD800-\uDFFF]/u.test(payload.narrative))) {
        throw new RequestQueueError("invalid_command", "A review narrative must be nonblank UTF-8 Markdown of at most 128 KiB.");
      }
      const titleError = (payload.type ?? "merge") === "merge" ? commitSubjectRequirement(payload.title, "A merge request title") : null;
      if (titleError) throw { status: 400, message: titleError };
      const canonical = this.resolveReviewText(payload.type ?? "merge", payload.title, payload.head_branch, payload);
      if (!this.allowExternalEffects && (payload.type ?? "merge") === "merge") {
        this.requireExternalEffects("Merge request preparation");
      }
      if (!this.allowExternalEffects && payload.change_report) {
        this.requireExternalEffects("Merge change report submission");
      }
      if (payload.change_report && (payload.type ?? "merge") !== "merge") {
        throw new RequestQueueError(
          "invalid_command",
          "Request change reports belong only to merge requests.",
        );
      }
      if (payload.type === "custody-transfer") throw new RequestQueueError("invalid_command", "Custody-transfer approval is retired; explicitly assume responsibility instead.");
      if (payload.type === "commit") throw new RequestQueueError("invalid_command", "Direct commits are made by the operator with mandible commit, not submitted.");
      if ((payload.type ?? "merge") === "merge") this.assertRepoNamesTarget(payload);
      const requesterUserId = this.resolveRequesterUserId(payload, requestedByUserId);
      const requester: RequestLifecycleActor = {
        user_id: requesterUserId,
        evidence_method: payload.requester_evidence_method ?? "session_claim",
        credential_id: payload.requester_credential_id ?? null,
        session_id: payload.session_id ?? null,
        authority_path: payload.session_id ? "custodian" : "operator",
      };
      const predecessor = payload.supersedes_request_id
        ? this.requireRequest(payload.supersedes_request_id)
        : null;
      const predecessorObservation = predecessor ? this.observationToken(predecessor.id, predecessor) : null;
      if (predecessor && !payload.space_publication_id) payload.space_publication_id = requestPublicationSnapshot(this.db, predecessor.id)?.id;
      const { custody, actor } = predecessor
        ? this.requireRequestCustody(predecessor, requester, payload.expected_revision, payload.expected_custody_generation)
        : this.resolveSubmissionCustody(payload, requester);
      const custodyState = JSON.stringify(this.custodyAuthority({ custody_work_unit_id: custody?.id ?? null }));
      const submissionIdentity = await this.observeRequestIdentities(predecessor ? [payload, predecessor] : [payload]);
      const assertSubmission = () => {
        try { submissionIdentity.assertCurrent(); }
        catch (error) {
          if (error instanceof RepoIdentityReadSetChanged) throw new RequestQueueError("lifecycle_conflict", error.message);
          throw error;
        }
        if (JSON.stringify(this.custodyAuthority({ custody_work_unit_id: custody?.id ?? null })) !== custodyState) {
          throw new RequestQueueError("custody_conflict", "Delivery work-unit authority changed during submission.");
        }
        if (predecessor) this.assertObservation(predecessor.id, predecessorObservation!);
      };
      assertSubmission();
      const mergeCheck: RequestMergeCheckReport = this.allowExternalEffects
        ? (await this.checkMergeIndependence({
            ...payload,
            request_id: predecessor?.id ?? null,
          }, predecessor ? payload.head_branch : undefined))
        : {
            status: "unknown",
            repo: payload.repo ?? null,
            base_branch: payload.base_branch ?? null,
            head_branch: payload.head_branch ?? null,
            checked_requests: 0,
            conflicts: [],
            reason: "Git preflight is unavailable in a copied request preview.",
          };
      if (mergeCheck.status === "conflict") {
        const firstConflict = mergeCheck.conflicts[0];
        const files = firstConflict?.files.length ? ` (${firstConflict.files.join(", ")})` : "";
        throw new RequestQueueError(
          "merge_conflict",
          `Request conflicts with ${firstConflict?.scope === "queue" ? `pending request ${firstConflict.request_id?.slice(0, 8)}` : "the target branch"}${files}. Consolidate the branches onto an integration branch or rebase before submitting.`,
          undefined,
          mergeCheck
        );
      }
      if (mergeCheck.status === "error") {
        throw new RequestQueueError(
          "merge_check_failed",
          `Request merge preflight failed: ${mergeCheck.reason ?? "unknown error"}`,
          undefined,
          mergeCheck
        );
      }

      if (payload.change_report) {
        payload.files_changed = payload.change_report.totals.files;
        payload.additions = payload.change_report.totals.additions;
        payload.deletions = payload.change_report.totals.deletions;
        if ((payload.type ?? "merge") === "merge") {
          const currentHead = payload.cwd && payload.head_branch
            ? (await this.resolveBranchHeadForCheck(payload.cwd, payload.head_branch))
            : null;
          if (
            payload.merge_head_sha !== payload.change_report.comparison.head_sha ||
            currentHead !== payload.change_report.comparison.head_sha ||
            mergeCheck.status !== "clean" ||
            mergeCheck.target_head_sha !== payload.change_report.comparison.base_sha
          ) {
            throw new RequestQueueError(
              "merge_check_failed",
              "The base or head branch moved while its request change report was being captured; retry submission to review one exact candidate.",
              undefined,
              mergeCheck,
            );
          }
        }
      }

      let candidateTreeSha: string | null = null;
      if (
        this.allowExternalEffects && mergeCheck.status === "clean" && payload.cwd && payload.merge_head_sha &&
        mergeCheck.target_head_sha
      ) {
        const candidate = (await this.mergeTree(payload.cwd, mergeCheck.target_head_sha, payload.merge_head_sha));
        if (candidate.status === "clean") candidateTreeSha = candidate.tree;
      }
      if (payload.change_report && (payload.type ?? "merge") === "merge") {
        const baseAfter = payload.cwd && payload.base_branch
          ? (await this.resolveTargetHeadForCheck(payload.cwd, payload.base_branch))
          : null;
        const headAfter = payload.cwd && payload.head_branch
          ? (await this.resolveBranchHeadForCheck(payload.cwd, payload.head_branch))
          : null;
        if (
          baseAfter !== payload.change_report.comparison.base_sha ||
          headAfter !== payload.change_report.comparison.head_sha
        ) {
          throw new RequestQueueError(
            "merge_check_failed",
            "The base or head branch moved during request submission; retry to capture a current immutable report.",
          );
        }
      }

      const accounted = await this.accountSubmissionIssues(payload, mergeCheck, custody);
      const approvalRequired = (payload.type ?? "merge") !== "merge" ||
        this.mergeGated(payload, payload.approval_required === true);
      if (!approvalRequired && (mergeCheck.status !== "clean" || !candidateTreeSha || !payload.merge_head_sha || !canonical.digest)) {
        throw new RequestQueueError(
          "merge_check_failed",
          "A merge that needs no approval executes from its exact candidate, and none could be computed for this request.",
          undefined,
          mergeCheck,
        );
      }

      const now = this.now();
      const requestId = randomUUID();
      let request: MandibleRequest = {
        id: requestId,
        session_id: payload.session_id ?? null,
        requested_by_user_id: requesterUserId,
        requester_evidence_method: payload.requester_evidence_method ?? null,
        requester_credential_id: payload.requester_credential_id ?? null,
        approved_by_user_id: null,
        execution_evidence_id: null,
        space_publication_id: payload.space_publication_id ?? null,
        type: payload.type ?? "merge",
        command: payload.command,
        title: payload.title,
        cwd: payload.cwd ?? null,
        diff_summary: payload.diff_summary ?? null,
        commit_message: canonical.commit_message,
        verification: canonical.verification,
        caveats: canonical.caveats,
        commit_message_digest: canonical.digest,
        // Issue 8ae6b5f — new requests carry no spec; the column holds history.
        spec_content: null,
        narrative: payload.narrative ?? null,
        repo: payload.repo,
        base_branch: payload.base_branch,
        head_branch: payload.head_branch,
        merge_head_sha: payload.merge_head_sha ?? null,
        merge_candidate_tree_sha: candidateTreeSha,
        merge_candidate_pin_sha: null,
        merge_atomic_enabled: false,
        approval_required: approvalRequired,
        merge_preflight_base_sha: mergeCheck.status === "clean" ? mergeCheck.target_head_sha ?? null : null,
        merge_preflight_queue_fingerprint: mergeCheck.status === "clean" ? mergeCheck.queue_fingerprint ?? null : null,
        merge_finalized_at: null,
        change_report: payload.change_report ?? null,
        files_changed: payload.files_changed ?? 0,
        additions: payload.additions ?? 0,
        deletions: payload.deletions ?? 0,
        post_merge_handoff: payload.post_merge_handoff ?? null,
        issue_references: payload.issue_references ?? null,
        issue_closures: accounted?.closures ?? payload.issue_closures ?? null,
        issue_accounting: accounted?.accounting ?? null,
        issue_ids: null,
        issues: null,
        depends_on_ids: canonicalRequestDependencies(this.db, payload.depends_on_ids === undefined ? predecessor?.depends_on_ids ?? [] : payload.depends_on_ids, requestId),
        execution_mode: payload.execution_mode ?? "daemon",
        status: "pending",
        created_at: now,
        updated_at: now,
        last_executed_at: null,
        approved_at: null,
        resolved_at: null,
        skipped_at: null,
        expires_at: now + this.ttlMs,
        exit_code: null,
        output: "",
        error: null,
        target_repo_root: payload.target_repo_root ?? null,
        supersedes_request_id: predecessor?.id ?? null,
        superseded_by_request_id: null,
        custody_work_unit_id: custody?.id ?? null,
      };

      const stmt = this.db.prepare(
        `INSERT INTO requests (
        id,
        session_id,
        requested_by_user_id,
        requester_evidence_method,
        requester_credential_id,
        approved_by_user_id,
        execution_evidence_id,
        type,
        command,
        title,
        cwd,
        diff_summary,
        commit_message,
        verification,
        caveats,
        commit_message_digest,
        spec_content,
        narrative,
        repo,
        base_branch,
        head_branch,
        merge_head_sha,
        merge_candidate_tree_sha,
        space_publication_id,
        merge_candidate_pin_sha,
        merge_atomic_enabled,
        approval_required,
        merge_preflight_base_sha,
        merge_preflight_queue_fingerprint,
        merge_finalized_at,
        change_report_json,
        protected_root_dirty_action_json,
        files_changed,
        additions,
        deletions,
        post_merge_handoff,
        issue_references,
        issue_closures,
        issue_accounting_json,
        issue_ids,
        issues,
        depends_on_id,
        depends_on_ids,
        execution_mode,
        status,
        created_at,
        updated_at,
        last_executed_at,
        approved_at,
        resolved_at,
        skipped_at,
        expires_at,
        exit_code,
        output,
        error,
        target_repo_root,
        supersedes_request_id,
        superseded_by_request_id
        ,custody_work_unit_id
      ) VALUES (
        @id,
        @session_id,
        @requested_by_user_id,
        @requester_evidence_method,
        @requester_credential_id,
        @approved_by_user_id,
        @execution_evidence_id,
        @type,
        @command,
        @title,
        @cwd,
        @diff_summary,
        @commit_message,
        @verification,
        @caveats,
        @commit_message_digest,
        @spec_content,
        @narrative,
        @repo,
        @base_branch,
        @head_branch,
        @merge_head_sha,
        @merge_candidate_tree_sha,
        @space_publication_id,
        @merge_candidate_pin_sha,
        @merge_atomic_enabled,
        @approval_required,
        @merge_preflight_base_sha,
        @merge_preflight_queue_fingerprint,
        @merge_finalized_at,
        @change_report_json,
        @protected_root_dirty_action_json,
        @files_changed,
        @additions,
        @deletions,
        @post_merge_handoff,
        @issue_references,
        @issue_closures,
        @issue_accounting_json,
        @issue_ids,
        @issues,
        NULL,
        @depends_on_ids,
        @execution_mode,
        @status,
        @created_at,
        @updated_at,
        @last_executed_at,
        @approved_at,
        @resolved_at,
        @skipped_at,
        @expires_at,
        @exit_code,
        @output,
        @error,
        @target_repo_root,
        @supersedes_request_id,
        @superseded_by_request_id
        ,@custody_work_unit_id
      )`
      );

      const actions = accounted?.actions ?? normalizeRequestActionInputs(payload.actions);
      const supersessionIdentity = predecessor ? await this.observeRequestIdentities([predecessor, request]) : null;
      if (predecessor) this.assertObservation(predecessor.id, predecessorObservation!);
      const dispositions = predecessor
        ? this.validateSupersession(predecessor, request, actions, payload.superseded_action_dispositions ?? [], supersessionIdentity!)
        : new Map<number, string>();
      const priorDrafts = predecessor ? requestOwnedDrafts(this.db, predecessor.id) : [];
      const priorDraftStamps = canonicalJson(priorDrafts.map(({ actor_user_id, path, generation }) => ({ actor_user_id, path, generation })));
      const carriedDrafts = predecessor && (predecessor.merge_effective_head_sha || priorDrafts.some(draft => draft.text !== null))
        ? await carryRequestDrafts(this.db, predecessor, request, priorDrafts).catch(error => {
          throw new RequestQueueError("lifecycle_conflict", `Unable to carry review edits: ${errorMessage(error) ?? "Git evidence could not be read"}`);
        }) : [];
      let insertionQueue: { requests: MandibleRequest[]; assertCurrent(): void } | undefined;
      const insertRequest = this.db.transaction(() => {
        assertSubmission();
        canonicalRequestDependencies(this.db, request.depends_on_ids ?? [], request.id);
        supersessionIdentity?.assertCurrent();
        if (predecessor) this.assertObservation(predecessor.id, predecessorObservation!);
        if (predecessor && canonicalJson(requestOwnedDraftStamps(this.db, predecessor.id)) !== priorDraftStamps) {
          throw new RequestQueueError("lifecycle_conflict", "The operator's review drafts changed during submission. Retry the revision.");
        }
        if (mergeCheck.status === "clean" && payload.base_branch) {
          insertionQueue!.assertCurrent();
          const pending = insertionQueue!.requests;
          if (this.mergeQueueFingerprint(pending) !== mergeCheck.queue_fingerprint) throw new RequestQueueError("merge_check_failed", "Pending merge queue changed during submission; retry its preflight.");
        }
        if (predecessor) {
          this.assertLifecycleCas(predecessor, custody!, payload.expected_revision, payload.expected_custody_generation);
          const current = this.readRequestByExactId(predecessor.id);
          if (!current || current.status !== predecessor.status || !canSupersedeStatus(current.status)) {
            throw new RequestQueueError(
              "invalid_status",
              `Request is ${current?.status ?? "missing"}, cannot supersede.`,
              current?.status,
            );
          }
        }
        stmt.run({
          ...request,
          depends_on_ids: JSON.stringify(request.depends_on_ids),
          commit_message_digest: request.commit_message_digest ?? null,
          verification: request.verification ?? null,
          caveats: request.caveats ?? null,
          repo: request.repo ?? null,
          base_branch: request.base_branch ?? null,
          head_branch: request.head_branch ?? null,
          merge_head_sha: request.merge_head_sha ?? null,
          merge_candidate_tree_sha: request.merge_candidate_tree_sha ?? null,
          space_publication_id: request.space_publication_id ?? null,
          merge_candidate_pin_sha: request.merge_candidate_pin_sha ?? null,
          merge_atomic_enabled: request.merge_atomic_enabled ? 1 : 0,
          approval_required: request.approval_required ? 1 : 0,
          merge_preflight_base_sha: request.merge_preflight_base_sha ?? null,
          merge_preflight_queue_fingerprint: request.merge_preflight_queue_fingerprint ?? null,
          merge_finalized_at: request.merge_finalized_at,
          change_report_json: request.change_report ? JSON.stringify(request.change_report) : null,
          protected_root_dirty_action_json: request.protected_root_dirty_action
            ? JSON.stringify(request.protected_root_dirty_action)
            : null,
          post_merge_handoff: request.post_merge_handoff ?? null,
          issue_references: request.issue_references ? JSON.stringify(request.issue_references) : null,
          issue_closures: request.issue_closures ? JSON.stringify(request.issue_closures) : null,
          issue_accounting_json: request.issue_accounting ? JSON.stringify(request.issue_accounting) : null,
          issue_ids: request.issue_ids ? JSON.stringify(request.issue_ids) : null,
          issues: request.issues ? JSON.stringify(request.issues) : null
        });
        this.db.prepare("INSERT INTO request_responsibility (request_id, owner_user_id, responsibility_session_id) VALUES (?, ?, ?)").run(request.id, actor.user_id, actor.session_id ?? null);
        insertRequestActions(this.db, request, actions, now);
        withinCreation?.(request.id);
        if (carriedDrafts.length) insertCarriedDrafts(this.db, request.id, carriedDrafts);
        if (payload.space_publication_id) withLedgerMutationActor({ actor_type: "mandible_user",
          attribution: { user_id: actor.user_id, evidence_method: actor.evidence_method, evidence_id: actor.evidence_id } },
          () => bindRequestPublication(this.db, request, payload.space_publication_id!));
        if (custody) {
          const bound = mutateWorkUnit(this.db, custody.id, () => this.db.prepare(
            `UPDATE work_units SET request_id = ?
           WHERE id = ? AND state = 'committed' AND resolved_at IS NULL
             AND owner_user_id = ? AND responsibility_session_id IS ? AND custody_generation = ?
             AND (request_id IS NULL OR request_id = ?)`,
          ).run(request.id, custody.id, custody.owner_user_id, custody.responsibility_session_id, custody.custody_generation, predecessor?.id ?? null));
          if (bound.changes !== 1) {
            throw new RequestQueueError("custody_conflict", "Work-unit custody changed before submission completed.");
          }
        }
        this.appendLifecycleEvent({
          requestId: request.id,
          eventType: "submitted",
          priorStatus: null,
          nextStatus: "pending",
          actor,
          relatedRequestId: predecessor?.id ?? null,
          occurredAt: now,
        });
        if (predecessor) {
          const replacementActions = new Map(listRequestActions(this.db, request.id).map((action) => [supersessionActionKey(action), action]));
          for (const action of listRequestActions(this.db, predecessor.id).filter((item) => item.state === "staged")) {
            const reason = dispositions.get(action.ordinal);
            const replacementAction = replacementActions.get(supersessionActionKey(action));
            this.db.prepare(
              `UPDATE request_actions
             SET state = 'vetoed', outcome_detail = ?, replacement_action_id = ?, updated_at = ?
             WHERE request_id = ? AND ordinal = ? AND state = 'staged'`,
            ).run(
              reason ? `Disposed by replacement: ${reason}` : `Carried to replacement ${request.id.slice(0, 8)} action ${replacementAction?.id.slice(0, 8)}.`,
              replacementAction?.id ?? null,
              now,
              predecessor.id,
              action.ordinal,
            );
          }
          const changed = this.db.prepare(
            `UPDATE requests
           SET status = 'superseded', superseded_by_request_id = ?, resolved_at = ?, updated_at = ?,
               error = ?
           WHERE id = ? AND status = ?`,
          ).run(request.id, now, now, `Superseded by ${request.id.slice(0, 8)}.`, predecessor.id, predecessor.status);
          if (changed.changes !== 1) {
            throw new RequestQueueError("invalid_status", "Predecessor changed before supersession completed.");
          }
          this.appendLifecycleEvent({
            requestId: predecessor.id,
            eventType: "superseded",
            priorStatus: predecessor.status,
            nextStatus: "superseded",
            actor,
            relatedRequestId: request.id,
            reason: dispositions.size > 0
              ? JSON.stringify(Object.fromEntries(dispositions))
              : "All staged actions carried with identical semantics.",
            occurredAt: now,
          });
        }
      });

      if (payload.space_publication_id) {
        this.requireExternalEffects("Publication request binding");
        this.assertPublication(request, payload.space_publication_id);
        request.space_publication_id = payload.space_publication_id;
      }
      const review = request.change_report && request.target_repo_root
        ? { cwd: request.target_repo_root, comparison: request.change_report.comparison }
        : null;
      let retainedReview = false;
      if (review) {
        try { retainedReview = await retainReviewRevision(review.cwd, request.id, review.comparison); }
        catch {
          throw new RequestQueueError("merge_check_failed", "Unable to retain the reviewed Git revision.");
        }
      }
      try {
        request.merge_candidate_pin_sha = this.allowExternalEffects
          ? await this.cacheMergeCandidate(request)
          : null;
        for (let attempt = 0; ; attempt++) {
          if (mergeCheck.status === "clean" && payload.base_branch) insertionQueue = await this.observePendingMergeQueue({ repo: payload.repo ?? null, baseBranch: payload.base_branch, excludeId: predecessor?.id ?? null });
          try { insertRequest(); break; }
          catch (error) {
            if (!(error instanceof RepoIdentityReadSetChanged)) throw error;
            if (attempt >= 2) throw new RequestQueueError("lifecycle_conflict", error.message);
          }
        }
        request = this.requireRequest(request.id);
      } catch (error) {
        await this.dropMergeCandidate(request);
        if (review && retainedReview) {
          try { await releaseUnpublishedReviewRevision(review.cwd, request.id, review.comparison); }
          catch (cleanupError) {
            requestLog("warn", "request_unpublished_review_retained", { request_id: request.id, error: errorMessage(cleanupError) });
          }
        }
        throw error;
      }
      const baseAudit = (await this.refreshBaseAudit(request, false));

      this.syncLedgerLinksForRequest(request, false);

      this.broadcast({
        event: DOMAIN_EVENTS.REQUEST_NEW,
        data: { request: baseAudit ? { ...request, base_audit: baseAudit } : request }
      });
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_LIFECYCLE, data: {
        request_id: request.id, lifecycle: "submitted", related_request_id: predecessor?.id ?? null,
      } });
      if (predecessor) {
        const superseded = this.requireRequest(predecessor.id);
        this.broadcast({ event: DOMAIN_EVENTS.REQUEST_RESOLVED, data: this.buildResolvedPayload(superseded) });
        this.broadcast({ event: DOMAIN_EVENTS.REQUEST_LIFECYCLE, data: {
          request_id: predecessor.id, lifecycle: "superseded", related_request_id: request.id,
        } });
      }
      (await this.startCandidateAcceptanceAutomatically(request.id));

      return request;
    } finally { finishObservation(); }
  }

  /**
   * Issue 9395f25 — account for every issue the merge lands and turn the
   * decisions into the request's staged closures and remainders, closing
   * children before their parents. Refuses a request that leaves a landed
   * issue undecided or names a held issue.
   */
  private async accountSubmissionIssues(
    payload: RequestInput,
    mergeCheck: RequestMergeCheckReport,
    custody: WorkUnitCustody | null,
  ): Promise<{ accounting: IssueAccounting; actions: RequestActionInput[]; closures: string[] } | null> {
    // The submit route resolves every merge's checkout; only a direct queue
    // caller can submit one without, and that request has no Git to account from.
    if ((payload.type ?? "merge") !== "merge" || !payload.head_branch || !payload.base_branch || !payload.cwd) return null;
    if (!mergeCheck.target_head_sha) {
      throw new RequestQueueError("merge_check_failed",
        `A merge request accounts for the issues it lands from its target head, which the merge check did not resolve${mergeCheck.reason ? `: ${mergeCheck.reason}` : ""}.`,
        undefined, mergeCheck);
    }
    const headSha = payload.merge_head_sha ?? (await this.resolveBranchHeadForCheck(payload.cwd, payload.head_branch));
    if (!headSha) throw new RequestQueueError("merge_check_failed", `Head branch ${payload.head_branch} does not resolve to a commit.`);
    const actions = normalizeRequestActionInputs(payload.actions);
    const closeRefs = new Set(actions.filter((action) => action.kind === "issue_close").map((action) => action.target_issue_ref));
    const legacyCloses = (payload.issue_closures ?? []).filter((ref) => !closeRefs.has(ref))
      .map((ref): RequestActionInput => ({ kind: "issue_close", target_issue_ref: ref, payload: {} }));
    const staged = await this.stageIssueDecisions({
      repo: payload.repo ?? null, cwd: payload.cwd, target_repo_root: payload.target_repo_root ?? null,
      baseSha: mergeCheck.target_head_sha, headSha, ownIssueId: custody?.ledger_issue_id ?? null,
    }, [...actions, ...legacyCloses]);
    if (!staged.ok) throw accountingRefusal(staged, SUBMISSION_DECISION_SYNTAX);
    return staged;
  }

  /**
   * Issue 2c30125 — the one rule that turns a merge's actions into its issue
   * accounting and staged actions, shared by submission, decision edits and
   * `request check`. Actions keep their places; the closures fill the closure
   * places children first, and the closures the accounting derives follow.
   * Issue 2927dd8 — the conditional closures of held issues come last,
   * children first, marked `when_released`; only the accounting sets that mark.
   */
  private async stageIssueDecisions(scope: IssueDecisionScope, submitted: readonly RequestActionInput[]): Promise<StagedIssueDecisions> {
    const actions = submitted.map((action): RequestActionInput => {
      if (action.kind !== "issue_close" || !("when_released" in action.payload)) return action;
      const { when_released: _, ...payload } = action.payload;
      return { ...action, payload };
    });
    const project = scope.repo ? resolveProjectRef(this.db, scope.repo) : null;
    const issueIdOf = (ref: string) => {
      const resolved = resolveOperationalIssueRef(this.db, ref, scope.repo ?? undefined);
      return resolved.ok ? resolved.issue_id : null;
    };
    const closeActions = new Map<string, RequestActionInput>();
    const unaccountedCloses = new Set<RequestActionInput>();
    const keepActions = new Map<string, RequestActionInput>();
    const refusals: IssueAccountingRefusal[] = [];
    for (const action of actions) {
      if (action.kind !== "issue_close" && action.kind !== "issue_keep_open") continue;
      const issueId = issueIdOf(action.target_issue_ref);
      const decisions = action.kind === "issue_close" ? closeActions : keepActions;
      if (!issueId) {
        if (action.kind === "issue_keep_open") refusals.push({ kind: "unkeepable", issue: action.target_issue_ref });
        else unaccountedCloses.add(action);
      } else if (!decisions.has(issueId)) {
        decisions.set(issueId, action);
      }
    }
    const result = await accountLandedIssues(this.db, {
      projectId: project?.ok ? project.project!.id : null,
      request: { repo: normalizeRepoRef(scope.repo), cwd: scope.cwd, target_repo_root: scope.target_repo_root },
      gitRoot: scope.cwd,
      signal: this.phaseAbort.signal,
      baseSha: scope.baseSha,
      headSha: scope.headSha,
      ownIssueId: scope.ownIssueId,
      closes: new Set(closeActions.keys()),
      keepsOpen: new Map([...keepActions].map(([issueId, action]) => [issueId, String(action.payload.remainder)])),
    });
    if (!result.ok || refusals.length > 0) {
      return { ok: false, refusals: [...(result.ok ? [] : result.refusals), ...refusals], accounting: result.accounting };
    }
    const { accounting } = result;
    const closingOrder = new Map(accounting.closing.map((issue, index) => [issue.issue_id, index]));
    const conditional = accounting.held.filter((issue) => issue.closes_by !== undefined);
    const conditionalIds = new Set(conditional.map((issue) => issue.issue_id));
    const named = new Set([...closeActions.values()]);
    const staged: RequestActionInput[] = [
      ...actions.filter((action) => action.kind !== "issue_close" || unaccountedCloses.has(action)
        || (named.has(action) && !conditionalIds.has(issueIdOf(action.target_issue_ref)!))),
      ...accounting.closing.filter((issue) => !closeActions.has(issue.issue_id))
        .map((issue): RequestActionInput => ({ kind: "issue_close", target_issue_ref: issue.issue, payload: {} })),
    ];
    const conditionalClosures = conditional.map((issue): RequestActionInput => {
      const action = closeActions.get(issue.issue_id);
      return action
        ? { ...action, payload: { ...action.payload, when_released: true } }
        : { kind: "issue_close", target_issue_ref: issue.issue, payload: { when_released: true } };
    });
    const closingOf = (action: RequestActionInput) => {
      if (action.kind !== "issue_close") return undefined;
      const issueId = issueIdOf(action.target_issue_ref);
      return issueId === null ? undefined : closingOrder.get(issueId);
    };
    const slots = staged.flatMap((action, index) => closingOf(action) === undefined ? [] : [index]);
    const ordered = slots.map((index) => staged[index]!).sort((a, b) => closingOf(a)! - closingOf(b)!);
    slots.forEach((slot, index) => { staged[slot] = ordered[index]!; });
    return {
      ok: true,
      accounting,
      actions: [...staged, ...conditionalClosures],
      closures: staged.filter((action) => action.kind === "issue_close").map((action) => action.target_issue_ref),
    };
  }

  /**
   * Issue 2c30125 — what submission would decide for a branch, for
   * `request check`. Stores nothing; null when the check resolved no target head.
   */
  async previewIssueAccounting(input: RequestMergeCheckInput, report: RequestMergeCheckReport, actions: readonly RequestActionInput[]): Promise<IssueAccountingPreview | null> {
    if (!input.cwd || !input.head_branch || !report.target_head_sha) return null;
    const headSha = await this.resolveBranchHeadForCheck(input.cwd, input.head_branch);
    if (!headSha) return null;
    const staged = await this.stageIssueDecisions({
      repo: input.repo ?? null, cwd: input.cwd, target_repo_root: input.cwd,
      baseSha: report.target_head_sha, headSha, ownIssueId: this.branchDeliveryIssue(input, actions),
    }, actions);
    return staged.ok
      ? { ok: true, issue_accounting: staged.accounting }
      : { ok: false, issue_accounting: staged.accounting, refusals: staged.refusals, message: describeAccountingRefusals(staged.refusals, SUBMISSION_DECISION_SYNTAX) };
  }

  /** The issue of the branch's delivery work unit, as submission would bind it. */
  private branchDeliveryIssue(input: RequestMergeCheckInput, actions: readonly RequestActionInput[]): string | null {
    const project = input.repo ? resolveProjectRef(this.db, input.repo) : null;
    if (!project?.ok) return null;
    const issues = new Set((this.db.prepare(
      `SELECT ledger_issue_id, repo_id FROM work_units
       WHERE state = 'committed' AND resolved_at IS NULL AND branch = ? AND request_id IS NULL AND ledger_issue_id IS NOT NULL`,
    ).all(input.head_branch) as Array<{ ledger_issue_id: string; repo_id: string }>).filter((row) => {
      const unitProject = resolveProjectRef(this.db, row.repo_id);
      return unitProject.ok && unitProject.project.id === project.project!.id;
    }).map((row) => row.ledger_issue_id));
    if (issues.size <= 1) return [...issues][0] ?? null;
    const named = [...this.namedIssueIds({}, actions, input.repo ?? undefined)].filter((id) => issues.has(id));
    return named.length === 1 ? named[0]! : null;
  }

  /**
   * The issues a merge request names: its references and closures, and the
   * targets of its issue decisions. Submission binds the delivery work unit
   * by these, and `request check` previews that binding by the same set.
   */
  private namedIssueIds(
    refs: Pick<RequestInput, "issue_references" | "issue_closures">,
    actions: readonly RequestActionInput[],
    repo: string | undefined,
  ): Set<string> {
    const named = [
      ...(refs.issue_references ?? []),
      ...(refs.issue_closures ?? []),
      ...actions.filter((action) => isIssueDecision(action.kind)).map((action) => action.target_issue_ref),
    ];
    return new Set(named.flatMap((ref) => {
      const resolved = resolveOperationalIssueRef(this.db, ref, repo);
      return resolved.ok ? [resolved.issue_id] : [];
    }));
  }

  /** `mergeGated` of src/merge-target.ts, reading the target's coverage when none is given. */
  mergeGated(target: MergeTarget, asked: boolean, coverage?: BranchCoverage): boolean {
    return mergeGated(target, asked, () => coverage ?? this.coverage(target));
  }

  private coverage(target: MergeTarget): BranchCoverage {
    return mergeTargetCoverage(this.db, target);
  }

  /** Refuse a merge whose `repo` does not name its target (`repoTargetMismatch`). */
  assertRepoNamesTarget(target: MergeTarget): void {
    const mismatch = repoTargetMismatch(this.db, target);
    if (mismatch) throw new RequestQueueError("target_mismatch", mismatch);
  }

  private resolveSubmissionCustody(payload: RequestInput, actor: RequestLifecycleActor): AuthorizedCustody {
    if ((payload.type ?? "merge") !== "merge") return { custody: null, actor };
    if (payload.require_delivery_custody !== true) return { custody: null, actor };
    if (!payload.repo || !payload.head_branch) {
      throw new RequestQueueError("custody_required", "Merge submission requires canonical project and head branch identity.");
    }
    const project = resolveProjectRef(this.db, payload.repo);
    if (!project.ok) {
      throw new RequestQueueError("custody_required", "Merge project does not resolve uniquely in the project registry.");
    }
    const issueIds = this.namedIssueIds(payload, normalizeRequestActionInputs(payload.actions), payload.repo);
    const onBranch = (this.db.prepare(
      `SELECT * FROM work_units
       WHERE state = 'committed' AND resolved_at IS NULL AND branch = ? AND request_id IS NULL`,
    ).all(payload.head_branch) as WorkUnitCustody[]).filter((row) => {
      const wuProject = resolveProjectRef(this.db, row.repo_id);
      return wuProject.ok && wuProject.project.id === project.project!.id;
    });
    const custodian = custodyActor(actor);
    const grants = new Map(onBranch.flatMap((row) => {
      const decision = custodyGate(this.db, row, custodian);
      return decision.allowed ? [[row.id, decision] as const] : [];
    }));
    const owned = onBranch.filter((row) => grants.has(row.id));
    const matches = owned.filter((row) => Boolean(row.ledger_issue_id && issueIds.has(row.ledger_issue_id)));
    if (matches.length !== 1) {
      const where = `branch ${payload.head_branch} of ${payload.repo}`;
      const units = (rows: WorkUnitCustody[]) => rows.map((row) => `${row.id.slice(0, 8)} (issue ${row.issue_id})`).join(", ");
      const reason = matches.length > 1
        ? `${matches.length} committed work units on ${where} match the named issues: ${units(matches)}. Release all but one with \`mandible work-unit release\`.`
        : onBranch.length === 0
          ? `No committed, unbound delivery work unit exists on ${where}. Run \`mandible work-unit activate --issue <id> --repo ${payload.repo} --branch ${payload.head_branch}\` first.`
          : owned.length === 0
            ? `The committed work units on ${where} are held by another session: ${units(onBranch)}. That session submits the request, or hands you responsibility with \`mandible work-unit custody-assume --session\`.`
            : `The request names no issue linked to a committed work unit on ${where}; the branch's units are ${units(owned)}. Pass that issue with --issue, --closes-issue or --keeps-open.`;
      throw new RequestQueueError("custody_required", `Merge request has no single delivery work unit. ${reason}`);
    }
    const match = matches[0]!;
    return { custody: match, actor: authorizedActor(actor, grants.get(match.id)!) };
  }

  private requireRequestCustody(
    request: MandibleRequest,
    actor: RequestLifecycleActor,
    expectedRevision?: number,
    expectedGeneration?: number,
  ): AuthorizedCustody {
    const { custody, grant } = this.requestCustodyDecision(request, custodyActor(actor));
    this.assertLifecycleCas(request, custody, expectedRevision, expectedGeneration);
    return { custody, actor: authorizedActor(actor, grant) };
  }

  private requestCustodyForActor(request: MandibleRequest, actor: RequestLifecycleActor): WorkUnitCustody | null {
    return this.requestCustodyDecision(request, custodyActor(actor)).custody;
  }

  private requestCustodyDecision(request: MandibleRequest, actor: ResponsibilityActor): { custody: WorkUnitCustody | null; grant: CustodyGrant } {
    const custody = request.custody_work_unit_id ? this.db.prepare("SELECT * FROM work_units WHERE id = ?")
      .get(request.custody_work_unit_id) as WorkUnitCustody | undefined : null;
    if (request.custody_work_unit_id && !custody) throw new RequestQueueError("custody_required", "The bound delivery work unit is missing.");
    const decision = custodyGate(this.db, custody ?? this.requestResponsibility(request), actor);
    if (!decision.allowed) {
      throw new RequestQueueError("custody_required", "Another session is responsible for this request; only it, or a session it hands responsibility to, may change it.");
    }
    return { custody: custody ?? null, grant: decision };
  }

  /** The holder the actor passes over by acting on the request, or null. */
  custodyPassedOver(requestId: string, actor: ResponsibilityActor): ResponsibilityHolder | null {
    if (actor.kind !== "user") return null;
    return this.requestCustodyDecision(this.requireRequest(requestId), actor).grant.passed_over;
  }

  /** A revision that passed over the holder continues the holder's notice. */
  private noticePassedOverHolder(request: MandibleRequest, actor: RequestLifecycleActor | undefined): void {
    if (actor && this.custodyPassedOver(request.id, custodyActor(actor))) this.raiseNotice(request.id, { kind: "passed_over" });
  }

  /** The status transition writer; a transition into `NOTICE_STATUSES` raises its notice. */
  private appendLifecycleEvent(input: Parameters<typeof appendRequestLifecycleEvent>[1]): RequestLifecycleEvent {
    const event = appendRequestLifecycleEvent(this.db, input);
    if (input.nextStatus !== input.priorStatus && (NOTICE_STATUSES as readonly string[]).includes(input.nextStatus)) {
      const actor = input.actor?.authority_path === "system" ? null : input.actor;
      const cause = { kind: "transition" as const, actor: actor ? { user_id: actor.user_id, session_id: actor.session_id ?? null } : null };
      if (input.eventType === "returned") this.notices?.raise(input.requestId, cause);
      else this.raiseNotice(input.requestId, cause);
    }
    return event;
  }

  /**
   * A notice that cannot be raised never fails the write that raised it: the
   * failure is a daemon incident, resolved by the next notice raised.
   */
  raiseNotice(requestId: string, cause: NoticeCause = { kind: "change" }): void {
    if (!this.notices) return;
    try {
      this.notices.raise(requestId, cause);
    } catch (error) {
      requestLog("error", "request_notice_raise_failed", { subsystem: "request", request_id: requestId, error: errorMessage(error) ?? String(error) });
      try { this.noticeIncident = raiseDaemonIncident(this.db, { task: "request-notice-raise", exitClass: "runner" }).incident_id; }
      catch (incidentError) { requestLog("error", "request_notice_incident_failed", { subsystem: "request", error: errorMessage(incidentError) ?? String(incidentError) }); }
      return;
    }
    const incidentId = this.noticeIncident;
    if (!incidentId) return;
    this.noticeIncident = null;
    try { resolveDaemonIncident(this.db, { incidentId, task: "request-notice-raise" }); }
    catch (incidentError) { requestLog("error", "request_notice_incident_failed", { subsystem: "request", error: errorMessage(incidentError) ?? String(incidentError) }); }
  }

  requestResponsibility(request: MandibleRequest): { owner_user_id: string | null; responsibility_session_id: string | null; custody_generation: number } {
    if (request.custody_work_unit_id) return this.db.prepare("SELECT owner_user_id, responsibility_session_id, custody_generation FROM work_units WHERE id = ?")
      .get(request.custody_work_unit_id) as ReturnType<RequestQueue["requestResponsibility"]>;
    return (this.db.prepare("SELECT * FROM request_responsibility WHERE request_id = ?").get(request.id) as ReturnType<RequestQueue["requestResponsibility"]> | undefined)
      ?? { owner_user_id: null, responsibility_session_id: null, custody_generation: 0 };
  }

  assumeRequestResponsibility(id: string, actor: ResponsibilityActor, reason: string, expectedRevision: number, expectedGeneration: number, successor?: ResponsibilityActor | null): void {
    const request = this.requireRequest(id);
    if (request.custody_work_unit_id) throw new RequestQueueError("custody_required", "Transfer the request's bound work-unit responsibility instead.");
    if (!reason.trim()) throw new RequestQueueError("lifecycle_precondition_required", "A transfer reason is required.");
    const ancestorHolds = this.requestAncestorRefusal(request, actor);
    if (ancestorHolds) throw new RequestQueueError("custody_required", ancestorHolds.error, undefined, ancestorHolds);
    this.db.transaction(() => {
      this.assertLifecycleCas(request, null, expectedRevision, expectedGeneration);
      const prior = this.requestResponsibility(request);
      if (successor !== undefined) this.requestCustodyDecision(request, actor);
      const next = successor === undefined ? actorHolder(actor) : successor && actorHolder(successor);
      this.db.prepare(`INSERT INTO request_responsibility (request_id, owner_user_id, responsibility_session_id, custody_generation)
        VALUES (?, ?, ?, ?) ON CONFLICT(request_id) DO UPDATE SET owner_user_id=excluded.owner_user_id,
        responsibility_session_id=excluded.responsibility_session_id, custody_generation=excluded.custody_generation`)
        .run(id, next?.user_id ?? null, next?.session_id ?? null, expectedGeneration + 1);
      recordResponsibilityTransfer(this.db, { kind: "request", id,
        prior: prior.owner_user_id ? { user_id: prior.owner_user_id, session_id: prior.responsibility_session_id } : null,
        next, generation: expectedGeneration + 1, reason });
      this.raiseNotice(id);
    })();
  }

  /** The refusal of a known descendant of an unbound request's holder trying to take it, or null when the caller is not one. */
  private requestAncestorRefusal(request: MandibleRequest, actor: ResponsibilityActor): AncestorRefusal | null {
    const responsibility = this.requestResponsibility(request);
    const ancestor = ancestorHolderSession(this.db, responsibility, actor);
    if (!ancestor || actor.kind !== "agent") return null;
    const revision = (this.db.prepare("SELECT max(revision) AS revision FROM request_lifecycle_events WHERE request_id = ?")
      .get(request.id) as { revision: number | null }).revision ?? 0;
    return ancestorRefusal("request", ancestor, [
      `mandible request responsibility assume ${shortRef(this.db, "request", request.id)}`,
      `--reason ${shellQuote("Hand the request to a descendant.")}`,
      `--expected-revision ${revision}`,
      `--expected-custody-generation ${responsibility.custody_generation}`,
      `--session ${shellQuote(actor.session_id)}`,
    ].join(" "));
  }

  private assertLifecycleCas(
    request: MandibleRequest,
    custody: WorkUnitCustody | null,
    expectedRevision?: number,
    expectedGeneration?: number,
  ): void {
    if (!Number.isInteger(expectedRevision) || !Number.isInteger(expectedGeneration)) {
      throw new RequestQueueError("lifecycle_precondition_required", "Expected lifecycle revision and custody generation are required.");
    }
    const latest = this.db.prepare(
      `SELECT revision, snapshot_sha256 FROM request_lifecycle_events
       WHERE request_id = ? ORDER BY revision DESC LIMIT 1`,
    ).get(request.id) as { revision: number; snapshot_sha256: string } | undefined;
    const currentDigest = requestSnapshotDigest(requestSnapshot(this.db, request.id));
    if (!latest || latest.revision !== expectedRevision || latest.snapshot_sha256 !== currentDigest ||
        (custody?.custody_generation ?? this.requestResponsibility(request).custody_generation) !== expectedGeneration ||
        (custody !== null && custody.request_id !== request.id)) {
      throw new RequestQueueError("lifecycle_conflict", "Request lifecycle or work-unit custody changed; refresh and retry.");
    }
  }

  private currentLifecycleSnapshot(requestId: string): string {
    const snapshot = requestSnapshot(this.db, requestId);
    const latest = this.db.prepare(
      `SELECT snapshot_sha256 FROM request_lifecycle_events
       WHERE request_id = ? ORDER BY revision DESC LIMIT 1`,
    ).get(requestId) as { snapshot_sha256: string } | undefined;
    if (!latest || latest.snapshot_sha256 !== requestSnapshotDigest(snapshot)) {
      throw new RequestQueueError("lifecycle_conflict", "Request lifecycle snapshot changed; refresh and retry.");
    }
    return snapshot;
  }

  async inspectPendingCandidateSnapshotRepair(requestId: string, actor: RequestLifecycleActor): Promise<{
    request_id: string;
    lifecycle_revision: number;
    custody_generation: number;
    current_snapshot_sha256: string;
    prior_base_sha: string;
    current_base_sha: string;
  }> {
    const finishObservation = this.beginObservation();
    try {
      this.requireExternalEffects("Candidate snapshot inspection");
      const request = this.requireRequest(requestId);
      this.requestCustodyForActor(request, actor);
      if (request.status !== "pending" || request.type !== "merge" || request.execution_mode === "remote") {
        throw new RequestQueueError("invalid_status", "Only a pending local merge candidate can be repaired.", request.status);
      }
      const custody = request.custody_work_unit_id
        ? this.db.prepare("SELECT * FROM work_units WHERE id = ?").get(request.custody_work_unit_id) as WorkUnitCustody | undefined
        : undefined;
      if (!custody || custody.request_id !== request.id || custody.state !== "committed") {
        throw new RequestQueueError("custody_conflict", "The exact committed delivery work unit must still own this request.");
      }
      const latest = this.db.prepare(
        `SELECT revision, next_status, snapshot_json, snapshot_sha256 FROM request_lifecycle_events
       WHERE request_id = ? ORDER BY revision DESC LIMIT 1`,
      ).get(request.id) as {
        revision: number; next_status: string; snapshot_json: string; snapshot_sha256: string;
      } | undefined;
      if (!latest || latest.next_status !== "pending" ||
          requestSnapshotDigest(latest.snapshot_json) !== latest.snapshot_sha256) {
        throw new RequestQueueError("lifecycle_conflict", "The prior pending lifecycle snapshot is unavailable or invalid.");
      }
      const currentSnapshot = requestSnapshot(this.db, request.id);
      const currentDigest = requestSnapshotDigest(currentSnapshot);
      if (currentDigest === latest.snapshot_sha256) {
        throw new RequestQueueError("lifecycle_conflict", "The lifecycle snapshot is already current.");
      }
      const prior = JSON.parse(latest.snapshot_json) as {
        request: Record<string, unknown>; actions: unknown;
      };
      const current = JSON.parse(currentSnapshot) as {
        request: Record<string, unknown>; actions: unknown;
      };
      const derivedFields = [
        "merge_preflight_base_sha", "merge_preflight_queue_fingerprint",
        "merge_candidate_tree_sha", "merge_candidate_pin_sha",
        "frozen_change_report_json", "merge_atomic_enabled", "updated_at",
      ];
      for (const field of derivedFields) {
        delete prior.request[field];
        delete current.request[field];
      }
      if (JSON.stringify(prior) !== JSON.stringify(current)) {
        throw new RequestQueueError("lifecycle_conflict", "Reviewed request content, actions, or non-candidate fields changed.");
      }
      const priorRow = (JSON.parse(latest.snapshot_json) as { request: Record<string, unknown> }).request;
      const priorBase = priorRow.merge_preflight_base_sha;
      if (typeof priorBase !== "string" || !request.merge_preflight_base_sha ||
          priorBase === request.merge_preflight_base_sha ||
          priorRow.merge_candidate_pin_sha === request.merge_candidate_pin_sha ||
          request.merge_atomic_enabled !== false ||
          Number(request.updated_at) < Number(priorRow.updated_at) ||
          !request.cwd || !request.merge_head_sha ||
          !(await this.mergeCandidatePinIsValid(request)) ||
          !(await this.baseTransitionAccountedFor(request, priorBase, request.merge_preflight_base_sha)).accounted) {
        throw new RequestQueueError("lifecycle_conflict", "The candidate refresh cannot be proven from the reviewed merge range.");
      }
      // This proves the frozen candidate at its recorded historical base/head.
      // The branch, protected base, and queue may legitimately have advanced
      // again; ordinary supersession and approval revalidate those live inputs.
      const candidate = (await this.mergeTree(request.cwd, request.merge_preflight_base_sha, request.merge_effective_head_sha ?? request.merge_head_sha));
      if (candidate.status !== "clean" || candidate.tree !== request.merge_candidate_tree_sha) {
        throw new RequestQueueError("lifecycle_conflict", "The recorded candidate bytes do not rederive exactly.");
      }
      if (request.merge_effective_head_sha) {
        const report = await this.collectFrozenChangeReport(request.target_repo_root!, request.merge_preflight_base_sha,
          request.merge_head_sha, request.merge_effective_head_sha, request.merge_candidate_pin_sha!);
        if (canonicalJson(request.change_report) !== canonicalJson(report)) {
          throw new RequestQueueError("lifecycle_conflict", "The frozen change inventory does not rederive exactly.");
        }
      }
      return {
        request_id: request.id, lifecycle_revision: latest.revision,
        custody_generation: custody.custody_generation,
        current_snapshot_sha256: currentDigest,
        prior_base_sha: priorBase, current_base_sha: request.merge_preflight_base_sha,
      };
    } finally { finishObservation(); }
  }

  async repairPendingCandidateSnapshot(
    requestId: string,
    actor: RequestLifecycleActor,
    expectedRevision: number,
    expectedGeneration: number,
    expectedCurrentSnapshotSha256: string,
  ): Promise<MandibleRequest> {
    const finishObservation = this.beginObservation();
    try {
      await this.reconcilePending();
      this.requireExternalEffects("Candidate snapshot repair");
      const observed = this.observationToken(requestId);
      const proof = await this.inspectPendingCandidateSnapshotRepair(requestId, actor);
      const repaired = this.db.transaction(() => {
        this.assertObservation(requestId, observed);
        if (proof.lifecycle_revision !== expectedRevision ||
            proof.custody_generation !== expectedGeneration ||
            proof.current_snapshot_sha256 !== expectedCurrentSnapshotSha256) {
          throw new RequestQueueError("lifecycle_conflict", "Repair preconditions changed; inspect again.");
        }
        const priorSnapshot = requestSnapshot(this.db, requestId);
        this.appendLifecycleEvent({
          requestId, eventType: "revised", priorStatus: "pending", nextStatus: "pending",
          actor, priorSnapshot, reason: "Guarded recovery of an independently rederived candidate-only snapshot drift.",
          occurredAt: this.now(),
        });
        return this.requireRequest(requestId);
      })();
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_LIFECYCLE, data: { request_id: repaired.id, lifecycle: "revised" } });
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request: repaired } });
      return repaired;
    } finally { finishObservation(); }
  }

  private validateSupersession(
    predecessor: MandibleRequest,
    replacement: MandibleRequest,
    replacementActions: readonly RequestActionInput[],
    rawDispositions: readonly { ordinal: number; reason: string }[],
    identity: RepoIdentityObservation,
  ): Map<number, string> {
    if (!canSupersedeStatus(predecessor.status)) {
      throw new RequestQueueError("invalid_status", `Request is ${predecessor.status}, cannot supersede.`, predecessor.status);
    }
    if (predecessor.base_branch !== replacement.base_branch ||
        predecessor.head_branch !== replacement.head_branch ||
        predecessor.custody_work_unit_id !== replacement.custody_work_unit_id ||
        !this.dedupRepoMatches(replacement, predecessor, identity)) {
      throw new RequestQueueError(
        "target_mismatch",
        "A replacement must use the same delivery work unit, canonical project, head branch, and protected target as its predecessor.",
      );
    }
    const dispositions = new Map<number, string>();
    for (const item of rawDispositions) {
      if (!Number.isInteger(item.ordinal) || item.ordinal < 1 || !item.reason?.trim() || dispositions.has(item.ordinal)) {
        throw new RequestQueueError("action_disposition_required", "Each dropped action needs one unique ordinal and non-empty reason.");
      }
      dispositions.set(item.ordinal, item.reason.trim());
    }
    const staged = listRequestActions(this.db, predecessor.id).filter((action) => action.state === "staged");
    const replacementKeys = new Set((replacementActions ?? []).map((action) =>
      supersessionActionKey(action)));
    for (const action of staged) {
      const key = supersessionActionKey(action);
      if (!replacementKeys.has(key) && !dispositions.has(action.ordinal)) {
        throw new RequestQueueError(
          "action_disposition_required",
          `Staged predecessor action ${action.ordinal} must be carried identically or explicitly disposed with a reason.`,
        );
      }
      if (replacementKeys.has(key) && dispositions.has(action.ordinal)) {
        throw new RequestQueueError("action_disposition_required", `Action ${action.ordinal} cannot be both carried and disposed.`);
      }
    }
    const stagedOrdinals = new Set(staged.map((action) => action.ordinal));
    for (const ordinal of dispositions.keys()) {
      if (!stagedOrdinals.has(ordinal)) {
        throw new RequestQueueError("action_disposition_required", `Action ${ordinal} is not a staged predecessor action.`);
      }
    }
    return dispositions;
  }

  private resolveRequesterUserId(
    payload: RequestInput,
    requestedByUserId?: string,
  ): string {
    const explicit = requestedByUserId?.trim();
    if (explicit) {
      const user = getUserById(this.db, explicit);
      if (!user || user.status !== "active") {
        throw new Error(`Requester user '${explicit}' is not active.`);
      }
      return user.id;
    }
    if (payload.session_id) {
      const resolved = resolveSessionIdAttributionResult(this.db, payload.session_id);
      if (resolved.status === "conflict") {
        throw new Error("Requester session claims resolve to conflicting users.");
      }
      if (resolved.status === "resolved") return resolved.attribution.user_id;
    }
    // This fallback is unreachable over HTTP (issue a64d2de execution-context
    // determination): the transport route resolveRequester REJECTS a request
    // with 401 when it can neither authenticate a bearer identity nor resolve an
    // unambiguous session binding, and otherwise passes the resolved principal
    // (a managed agent included) here as `requestedByUserId`. So a managed-agent
    // request can never silently become the operator through this seam — it is
    // resolved to the agent or refused. Only a trusted IN-PROCESS caller (a
    // daemon-internal submission with no explicit requester and no session) lands
    // here, which is a genuine local-operator context; the env-marker gate used
    // for the process-local CLI lanes deliberately does NOT apply, since it would
    // read the daemon's own env rather than any per-request context.
    return localDefaultAttribution(this.db).user_id;
  }

  private resolveApproverUserId(candidate?: string): string {
    const operator = getOperator(this.db);
    if (!operator || operator.status !== "active") {
      throw new RequestQueueError("operator_required", "Request approval requires an active configured operator.");
    }
    const userId = candidate?.trim() || operator.id;
    if (userId !== operator.id) {
      throw new RequestQueueError("operator_required", "Only the configured operator can approve requests.");
    }
    return operator.id;
  }

  listActions(requestId: string): RequestAction[] {
    const request = this.requireRequest(requestId);
    return listRequestActions(this.db, request.id);
  }

  countActions(requestId: string): number {
    const request = this.requireRequest(requestId);
    return countRequestActions(this.db, request.id);
  }

  async addAction(requestId: string, input: unknown, actor?: RequestLifecycleActor, expectedRevision?: number, expectedGeneration?: number): Promise<RequestAction> {
    const request = this.requireActionEditableRequest(requestId);
    const added = normalizeRequestActionInput(input);
    if (this.editsIssueDecisions(request, [added.kind])) {
      return this.editIssueDecisions(request, null, added, actor, expectedRevision, expectedGeneration);
    }
    const action = this.withActionCustody(request, actor, expectedRevision, expectedGeneration,
      () => addRequestAction(this.db, request, input, this.now()));
    this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request, action } });
    return action;
  }

  async updateAction(requestId: string, actionId: string, input: unknown, actor?: RequestLifecycleActor, expectedRevision?: number, expectedGeneration?: number): Promise<RequestAction> {
    const request = this.requireActionEditableRequest(requestId);
    const replacement = normalizeRequestActionInput(input);
    if (this.editsIssueDecisions(request, [this.stagedActionKind(request, actionId), replacement.kind])) {
      return this.editIssueDecisions(request, actionId, replacement, actor, expectedRevision, expectedGeneration);
    }
    const action = this.withActionCustody(request, actor, expectedRevision, expectedGeneration,
      () => updateRequestAction(this.db, request, actionId, input, this.now()));
    this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request, action } });
    return action;
  }

  async deleteAction(requestId: string, actionId: string, actor?: RequestLifecycleActor, expectedRevision?: number, expectedGeneration?: number): Promise<RequestAction> {
    const request = this.requireActionEditableRequest(requestId);
    if (this.editsIssueDecisions(request, [this.stagedActionKind(request, actionId)])) {
      return this.editIssueDecisions(request, actionId, null, actor, expectedRevision, expectedGeneration);
    }
    const action = this.withActionCustody(request, actor, expectedRevision, expectedGeneration,
      () => deleteRequestAction(this.db, request.id, actionId));
    this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request, deleted_action_id: action.id } });
    return action;
  }

  /** Whether an action edit changes the issue decisions of a request that accounted for the issues it lands. */
  private editsIssueDecisions(request: MandibleRequest, kinds: Array<StoredRequestActionKind | null>): boolean {
    return Boolean(request.issue_accounting) && kinds.some((kind) => kind !== null && isIssueDecision(kind));
  }

  /**
   * Issue 2c30125 — replace the action `replacedId` (none for an addition)
   * with `decision` (none for a removal), re-run the accounting on the
   * request's unchanged candidate, and store the result as one revision. A
   * refused accounting writes nothing. One decision per issue: a decision for
   * an issue that already has one replaces it.
   */
  private async editIssueDecisions(
    request: MandibleRequest,
    replacedId: string | null,
    decision: RequestActionInput | null,
    actor: RequestLifecycleActor | undefined,
    expectedRevision: number | undefined,
    expectedGeneration: number | undefined,
  ): Promise<RequestAction> {
    if (request.status !== "pending") {
      throw new RequestQueueError("invalid_status", `Request is ${request.status}; only a pending request's issue decisions change.`, request.status);
    }
    if (!actor) throw new RequestQueueError("lifecycle_precondition_required", "Changing a request's issue decisions requires the requester's custody.");
    if (!request.cwd || !request.merge_head_sha || !request.merge_preflight_base_sha) {
      throw new RequestQueueError("merge_check_failed", "The request records no candidate head and base to account from.");
    }
    const replaced = replacedId ? requireRequestAction(this.db, request.id, replacedId) : null;
    const issueOf = (ref: string) => {
      const resolved = resolveOperationalIssueRef(this.db, ref, request.repo ?? undefined);
      return resolved.ok ? resolved.issue_id : ref;
    };
    const decidedIssue = decision && isIssueDecision(decision.kind) ? issueOf(decision.target_issue_ref) : null;
    const rows = listRequestActions(this.db, request.id);
    const entries: Array<{ id: string | null; input: Pick<RequestAction, "kind" | "target_issue_ref" | "payload"> }> = [];
    const undecided = new Set<string>();
    let slot: { index: number; id: string } | null = null;
    for (const row of rows) {
      const decidesSame = decidedIssue !== null && isIssueDecision(row.kind) && issueOf(row.target_issue_ref) === decidedIssue;
      if (row.id !== replaced?.id && !decidesSame) {
        entries.push({ id: row.id, input: { kind: row.kind, target_issue_ref: row.target_issue_ref, payload: row.payload } });
        continue;
      }
      if (row.kind === "issue_close") undecided.add(issueOf(row.target_issue_ref));
      slot ??= { index: entries.length, id: row.id };
    }
    if (decision) entries.splice(slot?.index ?? entries.length, 0, { id: slot?.id ?? null, input: decision });
    if (decidedIssue) undecided.delete(decidedIssue);

    // A closure the accounting derived is derived again, so it keeps its reason.
    const derivedClosures = (accounting: IssueAccounting) => [
      ...accounting.closing.map((issue) => ({ ...issue, conditional: false })),
      ...accounting.held.flatMap((issue) => issue.closes_by ? [{ ...issue, by: issue.closes_by, conditional: true }] : []),
    ].filter((issue) => issue.by !== "closes_issue");
    const derived = new Set(derivedClosures(request.issue_accounting!).map((issue) => issue.issue_id));
    const derivedClosure = (entry: (typeof entries)[number]) =>
      entry.input !== decision && entry.input.kind === "issue_close" && derived.has(issueOf(entry.input.target_issue_ref));
    const custody = request.custody_work_unit_id
      ? this.db.prepare("SELECT ledger_issue_id FROM work_units WHERE id = ?").get(request.custody_work_unit_id) as { ledger_issue_id: string | null } | undefined
      : undefined;
    const staged = await this.stageIssueDecisions({
      repo: request.repo ?? null, cwd: request.cwd, target_repo_root: request.target_repo_root ?? null,
      baseSha: request.merge_preflight_base_sha, headSha: request.merge_head_sha, ownIssueId: custody?.ledger_issue_id ?? null,
    }, entries.filter((entry) => !derivedClosure(entry)).map((entry) => entry.input as RequestActionInput));
    const syntax = this.decisionEditSyntax(request);
    if (!staged.ok) throw accountingRefusal(staged, syntax);
    const stillClosing = derivedClosures(staged.accounting).filter((issue) => undecided.has(issue.issue_id));
    if (stillClosing.length > 0) {
      throw new RequestQueueError("issue_accounting_refused", stillClosing.map((issue) =>
        `${issue.issue} closes ${issue.conditional ? "once released" : "with this merge"} without a named closure, because ${issue.by === "done" ? "its worker status is done" : "a closing issue fixes it"}; to keep it open: ${syntax.decide("keep_open", issue.issue)}`).join("\n"),
      undefined, { refusals: [], accounting: staged.accounting });
    }

    // Staged decisions reuse the rows that decided the same issue, so a row
    // another request's supersession references keeps its identity.
    const rowOfIssue = new Map(entries.flatMap((entry) => entry.id && isIssueDecision(entry.input.kind) ? [[issueOf(entry.input.target_issue_ref), entry.id] as const] : []));
    const claimed = new Set<string>();
    const next = staged.actions.map((input) => {
      const known = entries.find((entry) => entry.input === input);
      const id = known ? known.id : isIssueDecision(input.kind) ? rowOfIssue.get(issueOf(input.target_issue_ref)) ?? null : null;
      if (id && claimed.has(id)) return { id: null, input };
      if (id) claimed.add(id);
      return { id, input };
    });
    this.withActionCustody(request, actor, expectedRevision, expectedGeneration, () => {
      replaceRequestActionsLocked(this.db, request, next, this.now());
      this.db.prepare("UPDATE requests SET issue_closures = ?, issue_accounting_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(staged.closures), JSON.stringify(staged.accounting), this.now(), request.id);
    });
    const updated = this.requireRequest(request.id);
    const actions = listRequestActions(this.db, request.id);
    const result = decision
      ? actions.find((action) => action.kind === decision.kind && issueOf(action.target_issue_ref) === issueOf(decision.target_issue_ref))!
      : replaced!;
    this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: decision ? { request: updated, action: result } : { request: updated, deleted_action_id: result.id } });
    return result;
  }

  /** The commands that decide an issue of a pending request, at its current revision. */
  private decisionEditSyntax(request: MandibleRequest): DecisionSyntax {
    const ref = shortRef(this.db, "request", request.id);
    const precondition = `--expected-revision ${this.lifecycleRevision(request.id) ?? 0} --expected-custody-generation ${this.requestResponsibility(request).custody_generation}`;
    return {
      decide: (decision, issue) => decision === "close"
        ? `mandible request action add ${ref} --kind issue_close --issue ${issue} ${precondition}`
        : `mandible request action add ${ref} --kind issue_keep_open --issue ${issue} --remainder '<what remains>' ${precondition}`,
      name: (decision, issue) => `${decision === "close" ? "issue_close" : "issue_keep_open"} ${issue}`,
    };
  }

  private decisionEditMessage(request: MandibleRequest): string {
    const ref = shortRef(this.db, "request", request.id);
    return `Request ${ref}'s closures and remainders are its issue_close and issue_keep_open actions, which its requester changes with mandible request action add|edit|rm ${ref}; what it merges changes only by superseding.`;
  }

  private stagedActionKind(request: MandibleRequest, actionId: string): StoredRequestActionKind | null {
    const row = this.db.prepare("SELECT kind FROM request_actions WHERE request_id = ? AND id = ?").get(request.id, actionId) as
      { kind: StoredRequestActionKind } | undefined;
    return row?.kind ?? null;
  }

  setActionVeto(requestId: string, actionId: string, vetoed: boolean, actor?: RequestLifecycleActor, expectedRevision?: number, expectedGeneration?: number): RequestAction {
    const request = this.requireActionVetoableRequest(requestId);
    if (this.editsIssueDecisions(request, [this.stagedActionKind(request, actionId)])) {
      throw new RequestQueueError("invalid_command", `An issue decision is not vetoed, since the decisions of the issues a merge lands depend on each other. ${this.decisionEditMessage(request)}`);
    }
    const action = this.withActionCustody(request, actor, expectedRevision, expectedGeneration,
      () => setRequestActionVeto(this.db, request.id, actionId, vetoed, this.now()));
    this.broadcastActions(request.id, { action });
    return action;
  }

  private withActionCustody<T>(
    request: MandibleRequest,
    actor: RequestLifecycleActor | undefined,
    expectedRevision: number | undefined,
    expectedGeneration: number | undefined,
    mutate: () => T,
  ): T {
    if (!actor) return this.db.transaction(mutate).immediate();
    const authorized = this.requireRequestCustody(request, actor, expectedRevision, expectedGeneration);
    const priorSnapshot = requestSnapshot(this.db, request.id);
    let result!: T;
    this.db.transaction(() => {
      this.assertLifecycleCas(request, authorized.custody, expectedRevision, expectedGeneration);
      result = mutate();
      this.appendLifecycleEvent({
        requestId: request.id, eventType: "revised", priorStatus: request.status,
        nextStatus: request.status, actor: authorized.actor, priorSnapshot, occurredAt: this.now(),
      });
    })();
    this.noticePassedOverHolder(request, actor);
    return result;
  }

  /** The submit preflight, a projection: it reads the checkout only while the repo's chain is idle. */
  async checkMergeIndependence(input: RequestMergeCheckInput, proposedHead?: string): Promise<RequestMergeCheckReport> {
    return this.checkEffectiveMergeIndependence(input, proposedHead, { kind: "projection", requestId: input.request_id ?? null });
  }

  private async checkEffectiveMergeIndependence(input: RequestMergeCheckInput, proposedEdit: string | undefined, checkoutScope: CheckoutReadScope): Promise<RequestMergeCheckReport> {
    const finishObservation = this.beginObservation();
    try {
      this.requireExternalEffects("Git merge preflight");
      const repo = input.repo ?? null;
      const baseBranch = input.base_branch ?? null;
      const headBranch = input.head_branch ?? null;
      const cwd = input.cwd ?? null;

      if (!baseBranch || !headBranch || !cwd) {
        return {
          status: "unknown",
          repo,
          base_branch: baseBranch,
          head_branch: headBranch,
          checked_requests: 0,
          conflicts: [],
          reason: "base_branch, head_branch, and cwd are required for merge checks"
        };
      }

      if (repo === 'mandible' && process.env.MANDIBLE_PRODUCTION_ROOT) {
        const context = (await resolveRequestMergeExecutionContext(this.db, input));
        const readiness = (await validateRuntimeSource(this.db, process.env.MANDIBLE_PRODUCTION_ROOT, context.targetRepoRoot));
        if (!readiness.ok) return { status: 'error', repo, base_branch: baseBranch, head_branch: headBranch, checked_requests: 0, conflicts: [], reason: readiness.reason };
      }
      const publicationBlocker = this.hookManager.selfUpdatesRuntime(repo) ? await this.hookManager.publicationBlocker(true) : null;
      const worktreeReady = (await this.readCheckout(cwd, undefined, checkoutScope));
      if (worktreeReady.status === "error") {
        return {
          status: "error",
          repo,
          base_branch: baseBranch,
          head_branch: headBranch,
          checked_requests: 0,
          conflicts: [],
          reason: worktreeReady.message
        };
      }

      const targetHeadSha = (await this.resolveTargetHeadForCheck(cwd, baseBranch));
      if (!targetHeadSha) {
        return {
          status: "error",
          repo,
          base_branch: baseBranch,
          head_branch: headBranch,
          checked_requests: 0,
          conflicts: [],
          reason: `could not resolve target branch head for ${baseBranch}`
        };
      }

      const pending = await this.pendingMergeRequestsForCheck({
        repo,
        baseBranch,
        excludeId: input.request_id ?? null,
      });
      const queueFingerprint = this.mergeQueueFingerprint(pending);

      const reviewed = input.request_id ? this.readRequestByExactId(input.request_id) : null;
      const effective = proposedEdit ?? (reviewed?.head_branch === headBranch ? reviewed.merge_effective_head_sha : null) ?? headBranch;
      const candidateTarget = (await this.mergeTree(cwd, targetHeadSha, effective));
      if (candidateTarget.status === "error") {
        return {
          status: "error",
          repo,
          base_branch: baseBranch,
          head_branch: headBranch,
          checked_requests: 0,
          conflicts: [],
          target_head_sha: targetHeadSha,
          queue_fingerprint: queueFingerprint,
          reason: candidateTarget.message
        };
      }
      if (candidateTarget.status === "conflict") {
        return {
          status: "conflict",
          repo,
          base_branch: baseBranch,
          head_branch: headBranch,
          checked_requests: 0,
          conflicts: [{
            scope: "target",
            request_id: null,
            head_branch: headBranch,
            files: candidateTarget.files,
            message: candidateTarget.message
          }],
          target_head_sha: targetHeadSha,
          queue_fingerprint: queueFingerprint
        };
      }

      const checkoutSync = (await this.readCheckout(cwd, { baseBranch, base: targetHeadSha, target: candidateTarget.tree }, checkoutScope));
      if (checkoutSync.status === "error") {
        return {
          status: "error",
          repo,
          base_branch: baseBranch,
          head_branch: headBranch,
          checked_requests: 0,
          conflicts: [],
          target_head_sha: targetHeadSha,
          queue_fingerprint: queueFingerprint,
          reason: checkoutSync.message
        };
      }

      let simulatedBase = targetHeadSha;
      let checked = 0;
      const staleRequests: RequestMergeStaleRequest[] = [];

      for (const request of pending) {
        if (!request.head_branch) {
          continue;
        }
        // Issue fbf2a58 — a queued request whose head branch ref no longer exists
        // (already merged and torn down, or manually deleted) contributes no bytes
        // and cannot be simulated. `git merge-tree` against a missing ref fails and
        // would otherwise read as a conflict/dirty-tree error, poisoning preflight
        // for every other request. Classify it as a stale-request condition with a
        // clear remediation hint instead, skip it, and keep checking the rest.
        if ((await this.resolveBranchHeadForCheck(cwd, request.head_branch)) === null) {
          staleRequests.push({
            request_id: request.id,
            head_branch: request.head_branch,
            message:
              `Queued request ${request.id} references head branch ` +
              `'${request.head_branch}', which no longer exists in ${cwd} ` +
              `(already merged and torn down, or deleted). Reconcile the request ` +
              `queue or dismiss the stale request before rechecking.`,
          });
          continue;
        }
        checked += 1;
        const pendingHead = request.merge_effective_head_sha ?? request.head_branch;
        const pendingResult = (await this.mergeTree(cwd, simulatedBase, pendingHead));
        if (pendingResult.status === "error") {
          return {
            status: "error",
            repo,
            base_branch: baseBranch,
            head_branch: headBranch,
            checked_requests: checked,
            conflicts: [],
            target_head_sha: targetHeadSha,
            queue_fingerprint: queueFingerprint,
            reason: pendingResult.message
          };
        }
        if (pendingResult.status === "conflict") {
          return {
            status: "conflict",
            repo,
            base_branch: baseBranch,
            head_branch: headBranch,
            checked_requests: checked,
            conflicts: [{
              scope: "queue",
              request_id: request.id,
              head_branch: request.head_branch,
              files: pendingResult.files,
              message: pendingResult.message
            }],
            target_head_sha: targetHeadSha,
            queue_fingerprint: queueFingerprint
          };
        }
        simulatedBase = (await this.createSyntheticMergeCommit(
          cwd,
          pendingResult.tree!,
          simulatedBase,
          pendingHead
        ));
        const candidateAfterPending = (await this.mergeTree(cwd, simulatedBase, effective));
        if (candidateAfterPending.status === "error") {
          return {
            status: "error",
            repo,
            base_branch: baseBranch,
            head_branch: headBranch,
            checked_requests: checked,
            conflicts: [],
            target_head_sha: targetHeadSha,
            queue_fingerprint: queueFingerprint,
            reason: candidateAfterPending.message
          };
        }
        if (candidateAfterPending.status === "conflict") {
          return {
            status: "conflict",
            repo,
            base_branch: baseBranch,
            head_branch: headBranch,
            checked_requests: checked,
            conflicts: [{
              scope: "queue",
              request_id: request.id,
              head_branch: request.head_branch,
              files: candidateAfterPending.files,
              message: candidateAfterPending.message
            }],
            target_head_sha: targetHeadSha,
            queue_fingerprint: queueFingerprint
          };
        }
      }

      // Issue fbf2a58 — a genuine conflict among live queued requests already
      // returned above and takes precedence. If the only anomaly is queued
      // requests whose head branch was torn down, surface that as a stale-request
      // condition (with remediation) rather than falsely reporting "clean".
      if (staleRequests.length > 0) {
        return {
          status: "stale_request",
          repo,
          base_branch: baseBranch,
          head_branch: headBranch,
          checked_requests: checked,
          conflicts: [],
          stale_requests: staleRequests,
          target_head_sha: targetHeadSha,
          queue_fingerprint: queueFingerprint,
          reason:
            `${staleRequests.length} queued request(s) reference a head branch ` +
            `that no longer exists; reconcile the approvals queue or dismiss them.`,
        };
      }

      return {
        status: "clean",
        repo,
        base_branch: baseBranch,
        head_branch: headBranch,
        checked_requests: checked,
        conflicts: [],
        target_head_sha: targetHeadSha,
        queue_fingerprint: queueFingerprint,
        publication_blocker: publicationBlocker,
      };
    } finally { finishObservation(); }
  }

  getRequestExact(id: string): MandibleRequest | null { return this.getRequestById(id); }

  async getRequest(id: string): Promise<MandibleRequest | null> {
    const finishObservation = this.beginObservation();
    try {
      (await this.reconcilePending());
      return this.getRequestReference(id);
    } finally { finishObservation(); }
  }

  /** Ambiguity-safe public reference lookup without lifecycle mutations. */
  getRequestReference(id: string): MandibleRequest | null {
    // Bug: caa157e — support UUID prefix matching
    const resolved = resolveId(this.db, "request", id);
    if (!resolved.ok) {
      return null;
    }
    return this.readRequestByExactId(resolved.id);
  }

  dependenciesForRequest(request: Pick<MandibleRequest, "depends_on_ids">): RequestDependencyProjection[] {
    return [...requestDependencies(this.db, request.depends_on_ids ?? []).values()];
  }

  private enforceDependencyReadiness(request: MandibleRequest): void {
    const dependency = this.dependenciesForRequest(request).find(dependency => !isRequestDependencyReady(dependency));
    if (!dependency) return;
    throw new RequestQueueError("invalid_status",
      `Dependency ${dependency.requested_id} is ${dependency.state}; approval requires a successful dependency.`,
      request.status, dependency);
  }

  getSignatureVerification(id: string): Record<string, unknown> | null {
    const request = this.requireRequest(id);
    return this.signatureVerificationForRequest(request);
  }

  private readRequestByExactId(id: string): MandibleRequest | null {
    const row = this.db
      .prepare("SELECT * FROM requests WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapRow(row) : null;
  }

  /**
   * Issue 426056c — the stored review text of a request and the digest of its
   * Git message. A merge's Description, Verification and Caveats are stored in
   * canonical form, and the digest binds the exact bytes composeMergeMessage
   * generates from them with the title and head branch. Any other request's
   * Description is explanatory Markdown, stored verbatim with no digest.
   */
  private resolveReviewText(
    type: string,
    title: string,
    headBranch: string | null | undefined,
    fields: { commit_message?: string | null; verification?: string | null; caveats?: string | null },
  ): { commit_message: string | null; verification: string | null; caveats: string | null; digest: string | null } {
    const descriptionError = requestDescriptionRequirement({ ...fields, type });
    if (descriptionError) throw { status: 400, message: descriptionError };
    if (type !== "merge") return { commit_message: fields.commit_message ?? null, verification: null, caveats: null, digest: null };
    const stored = {
      commit_message: canonicalReviewField(fields.commit_message),
      verification: canonicalReviewField(fields.verification),
      caveats: canonicalReviewField(fields.caveats),
    };
    const message = composeMergeMessage({ title, head_branch: headBranch, ...stored });
    return { ...stored, digest: changeMessageDigest(message) };
  }

  private signatureVerificationForRequest(request: MandibleRequest): Record<string, unknown> | null {
    if (!request.execution_evidence_id) return null;
    const evidence = getAttributionEvidence(this.db, request.execution_evidence_id);
    if (!evidence || evidence.evidence_method !== "credential_signature") return null;
    return {
      evidence_id: evidence.id,
      verified_at: evidence.verified_at,
      verified: evidence.details.verified === true,
      commit_sha: evidence.details.commit_sha ?? null,
      target_head_sha: evidence.details.target_head_sha ?? null,
      fingerprint: evidence.details.fingerprint ?? null,
      credential_id: evidence.credential_id,
      user_id: evidence.details.signer_user_id ?? null,
      reason: evidence.details.reason ?? null,
      authorization_evidence_id: evidence.details.authorization_evidence_id ?? null,
      authorization_evidence_method: evidence.details.authorization_evidence_method ?? null,
    };
  }

  async update(
    id: string,
    fields: Partial<RequestInput> & { status?: "pending" },
    actor?: RequestLifecycleActor,
    expectedRevision?: number,
    expectedGeneration?: number,
  ): Promise<MandibleRequest> {
    const finishObservation = this.beginObservation();
    try {
      if ("depends_on_id" in fields) throw { status: 400, message: "depends_on_id is retired; use depends_on_ids." };
      await this.reconcilePending();
      const resolved = resolveId(this.db, "request", id);
      if (!resolved.ok && resolved.error === "ambiguous") {
        throw {
          status: 409,
          message: `Ambiguous prefix '${id}' names more than one request (${resolved.matches.join(", ")}); pass a longer prefix.`,
        };
      }
      if (!resolved.ok) {
        throw { status: 404, message: "Not found" };
      }
      const request = this.readRequestByExactId(resolved.id);
      if (!request) {
        throw { status: 404, message: "Not found" };
      }
      const requestId = request.id;

      if (request.status !== "pending") {
        throw {
          status: 409,
          message: "Only pending requests can be revised; submit an explicit replacement for new reviewed bytes."
        };
      }
      const immutableCandidateFields = [
        "type", "command", "cwd", "diff_summary", "repo", "base_branch", "head_branch",
        "merge_head_sha", "files_changed", "additions", "deletions",
      ];
      if (request.change_report && immutableCandidateFields.some((field) => field in fields)) {
        throw {
          status: 409,
          message:
            "The captured merge candidate and its change report are immutable; submit a guarded supersession for changed candidate bytes.",
        };
      }
      // Issue 9395f25 — the accounting decided every landed issue from these
      // fields; closures and the merge that lands follow only from it.
      const accountedFields = ["issue_closures", "repo", "cwd", "base_branch", "head_branch", "merge_head_sha"];
      if (request.issue_accounting && accountedFields.some((field) => field in fields)) {
        throw { status: 409, message: this.decisionEditMessage(request) };
      }
      const priorSnapshot = requestSnapshot(this.db, request.id);
      const authorized = actor ? this.requireRequestCustody(request, actor, expectedRevision, expectedGeneration) : null;
      const custody = authorized?.custody ?? null;

      // Issue 7d64d8f — `commit_message` is handled explicitly below because a
      // canonical change message must keep its digest in step with its bytes.
      const allowedFields = [
        "type",
        "title",
        "diff_summary",
        "post_merge_handoff",
        "repo",
        "base_branch",
        "head_branch",
        "merge_head_sha",
        "files_changed",
        "additions",
        "deletions",
        "command",
        "cwd",
        "depends_on_ids"
      ];
      const updates: string[] = [];
      const values: unknown[] = [];
      const payload = fields as Record<string, unknown>;

      // A merge executes from its head and base branches, so a merge request
      // cannot shed them. Branches may be retargeted, never removed.
      const effectiveType = (payload.type as string | undefined) ?? request.type;
      if (effectiveType === "merge") {
        for (const field of ["head_branch", "base_branch"] as const) {
          if (
            field in payload &&
            payload[field] !== undefined &&
            (payload[field] == null || payload[field] === "") &&
            request[field] != null
          ) {
            throw {
              status: 400,
              message: `Cannot clear ${field} on a merge request; submit a new request instead.`,
            };
          }
        }
      }

      if (effectiveType === "merge" && ["repo", "cwd", "type"].some((field) => payload[field] !== undefined)) {
        this.assertRepoNamesTarget({ ...request, ...(payload as Partial<RequestInput>) });
      }

      if (effectiveType === "merge" && ("title" in payload || "type" in payload)) {
        const titleError = commitSubjectRequirement(payload.title ?? request.title, "A merge request title");
        if (titleError) throw { status: 400, message: titleError };
      }

      for (const field of allowedFields) {
        if (field in payload && payload[field] !== undefined) {
          updates.push(`${field} = ?`);
          if (field === "depends_on_ids") {
            updates.push("depends_on_id = NULL");
            values.push(JSON.stringify(canonicalRequestDependencies(this.db, payload[field] as string[], request.id)));
          } else values.push(payload[field]);
        }
      }

      // Issue 426056c — the Git message of a merge is a function of its title,
      // head branch, Description, Verification and Caveats, so a revision of any
      // of them recomputes its digest. The reviewed bytes are frozen once the
      // request leaves pending (the UPDATE below is guarded on pending too).
      const textFields = ["commit_message", "verification", "caveats"] as const;
      const touchesText = textFields.some((field) => payload[field] !== undefined);
      const touchesComposer = touchesText || (effectiveType === "merge" &&
        (["title", "head_branch", "type"] as const).some((field) => payload[field] !== undefined));
      if (touchesComposer) {
        if (request.status !== "pending") {
          throw {
            status: 409,
            message: "A request's reviewed text is immutable once it leaves pending; requeue it to pending before editing it.",
          };
        }
        if (effectiveType === "merge" && request.commit_message_digest != null && request.verification == null &&
            (payload.commit_message === undefined || payload.verification === undefined)) {
          throw {
            status: 400,
            message: "This merge request's Git message predates separate fields; revise its Description and Verification together.",
          };
        }
        const next = Object.fromEntries(textFields.map((field) =>
          [field, payload[field] !== undefined ? payload[field] as string | null : request[field] ?? null]));
        const resolved = this.resolveReviewText(
          effectiveType,
          (payload.title as string | undefined) ?? request.title,
          (payload.head_branch as string | undefined) ?? request.head_branch,
          next,
        );
        for (const field of textFields) {
          updates.push(`${field} = ?`);
          values.push(resolved[field]);
        }
        updates.push("commit_message_digest = ?");
        values.push(resolved.digest);
      }
      // Issue 08a5f04 (review F2) — `command` is part of the reviewed merge
      // inputs: a mutated command (e.g. source injection) must drop the
      // retained candidate exactly like a branch or SHA change.
      const invalidatesMergeCandidate = ["repo", "base_branch", "head_branch", "merge_head_sha", "cwd", "command"]
        .some((field) => field in payload);
      if (invalidatesMergeCandidate) {
        updates.push("merge_preflight_base_sha = NULL");
        updates.push("merge_preflight_queue_fingerprint = NULL");
        updates.push("merge_candidate_tree_sha = NULL");
        updates.push("merge_candidate_pin_sha = NULL");
        updates.push("merge_atomic_enabled = 0");
      }

      if ("issue_references" in payload) {
        const refs = payload.issue_references as string[] | null | undefined;
        updates.push("issue_references = ?");
        values.push(refs && Array.isArray(refs) ? JSON.stringify(refs) : null);
      }

      if ("issue_closures" in payload) {
        const closures = payload.issue_closures as string[] | null | undefined;
        updates.push("issue_closures = ?");
        values.push(closures && Array.isArray(closures) ? JSON.stringify(closures) : null);
      }

      if (updates.length === 0) {
        throw { status: 400, message: "No fields to update" };
      }

      updates.push("updated_at = ?");
      values.push(this.now());
      values.push(requestId);

      let updated!: MandibleRequest;
      this.db.transaction(() => {
        if (actor && custody) this.assertLifecycleCas(request, custody, expectedRevision, expectedGeneration);
        if (fields.depends_on_ids !== undefined) canonicalRequestDependencies(this.db, fields.depends_on_ids, request.id);
        const result = this.db
          .prepare(`UPDATE requests SET ${updates.join(", ")} WHERE id = ? AND status = 'pending'`)
          .run(...values);
        if (result.changes !== 1) {
          throw {
            status: 409,
            message: "Request changed before the update could be applied; retry.",
          };
        }
        updated = this.readRequestByExactId(requestId)!;
        this.appendLifecycleEvent({
          requestId,
          eventType: "revised",
          priorStatus: "pending",
          nextStatus: "pending",
          actor: authorized?.actor ?? {
            user_id: request.requested_by_user_id!, evidence_method: "legacy",
            credential_id: null, session_id: request.session_id, authority_path: "legacy",
          },
          priorSnapshot,
          occurredAt: updated.updated_at,
        });
      })();
      if (invalidatesMergeCandidate) {
        // The guarded UPDATE above already cleared the candidate columns and
        // its lifecycle receipt snapshots that exact row. Only remove the Git
        // pin here; a second row write would invalidate the new snapshot.
        this.queueCandidateCleanup(request, { clearRequestFields: false });
      }
      this.syncLedgerLinksForRequest(updated, false);
      this.noticePassedOverHolder(updated, actor);
      this.broadcast({
        event: DOMAIN_EVENTS.REQUEST_UPDATED,
        data: { request: updated }
      });
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_LIFECYCLE, data: { request_id: requestId, lifecycle: "revised" } });
      return updated;
    } finally { finishObservation(); }
  }

  async listPending(): Promise<MandibleRequest[]> {
    const finishObservation = this.beginObservation();
    try {
      (await this.reconcilePending());
      const rows = this.db
        .prepare(
          "SELECT * FROM requests WHERE status = 'pending' " +
            "ORDER BY COALESCE(skipped_at, created_at) ASC, created_at ASC"
        )
        .all() as Record<string, unknown>[];
      return rows.map((row) => mapRow(row));
    } finally { finishObservation(); }
  }

  /** Return pending + approved + failed/expired + recent history for the UI. */
  async listActive(): Promise<MandibleRequest[]> {
    const finishObservation = this.beginObservation();
    try {
      (await this.reconcilePending());
      return listActiveRequests(this.db, this.activeCutoff());
    } finally { finishObservation(); }
  }

  /** Resolved requests stay in the active list until this time. */
  activeCutoff(): number {
    return this.now() - RECENT_RESOLVED_MS;
  }

  /** Return terminal items ordered by most recent first. */
  listHistory(limit = 50): MandibleRequest[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM requests WHERE status IN ('completed', 'failed', 'rejected', 'withdrawn', 'superseded', 'dismissed', 'returned') " +
          "ORDER BY resolved_at DESC LIMIT ?"
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((row) => mapRow(row));
  }

  /**
   * List projection for the history sidebar: resolved items without the
   * unbounded body blobs (`diff_summary`, `spec_content`, `output`) and with
   * `action_count` resolved in a single batched query instead of one COUNT
   * per row. The detail route serves the full body on selection.
   */
  listHistorySummaries(limit = 50): RequestSummary[] {
    return listRequestHistorySummaries(this.db, { limit });
  }

  async retry(id: string): Promise<MandibleRequest> {
    const finishObservation = this.beginObservation();
    try {
      await this.reconcilePending();
      const request = this.requireRequest(id);
      if (!requestHasRetryableStatus(request)) {
        throw new RequestQueueError(
          "invalid_status",
          `Request is ${request.status}, cannot retry.`,
          request.status
        );
      }

      if (!requestCanRepeatExecution(request, this.hookManager.runtimeHandoffOwnsRequest(request.id))) {
        throw new RequestQueueError("invalid_status", "Prepared publication state is retained for recovery; this request cannot repeat execution.");
      }
      const now = this.now();
      this.db.transaction(() => {
        this.writeResolvedRequest(
          request,
          `UPDATE requests SET ${RETURN_TO_PENDING_ASSIGNMENTS} WHERE id = ?`,
          [now + this.ttlMs, now]
        );
        this.appendLifecycleEvent({
          requestId: request.id, eventType: "revised", priorStatus: request.status,
          nextStatus: "pending", actor: systemAction(), reason: "Explicit retry.", occurredAt: now,
        });
      })();

      const retried = this.requireRequest(request.id);
      this.broadcast({
        event: DOMAIN_EVENTS.REQUEST_NEW,
        data: { request: retried }
      });
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_LIFECYCLE, data: {
        request_id: retried.id, lifecycle: "revised", reason: "Explicit retry.",
      } });

      return retried;
    } finally { finishObservation(); }
  }

  async requeue(id: string): Promise<MandibleRequest> {
    const finishObservation = this.beginObservation();
    try {
      await this.reconcilePending();
      const request = this.requireRequest(id);
      if (!requestHasRetryableStatus(request)) {
        throw new RequestQueueError(
          "invalid_status",
          `Request is ${request.status}, cannot requeue.`,
          request.status
        );
      }

      if (!requestCanRepeatExecution(request, this.hookManager.runtimeHandoffOwnsRequest(request.id))) {
        throw new RequestQueueError("invalid_status", "Prepared publication state is retained for recovery; this request cannot repeat execution.");
      }
      const now = this.now();
      this.db.transaction(() => {
        this.writeResolvedRequest(
          request,
          `UPDATE requests SET ${RETURN_TO_PENDING_ASSIGNMENTS} WHERE id = ?`,
          [now + this.ttlMs, now]
        );
        this.appendLifecycleEvent({
          requestId: request.id, eventType: "revised", priorStatus: request.status,
          nextStatus: "pending", actor: systemAction(), reason: "Explicit requeue.", occurredAt: now,
        });
      })();

      const requeued = this.requireRequest(request.id);
      this.broadcast({
        event: DOMAIN_EVENTS.REQUEST_NEW,
        data: { request: requeued }
      });
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_LIFECYCLE, data: {
        request_id: requeued.id, lifecycle: "revised", reason: "Explicit requeue.",
      } });

      return requeued;
    } finally { finishObservation(); }
  }

  async withdraw(id: string, reason: string, actor: RequestLifecycleActor, expectedRevision?: number, expectedGeneration?: number): Promise<MandibleRequest> {
    const finishObservation = this.beginObservation();
    try {
      await this.reconcilePending();
      const request = this.requireRequest(id);
      if (request.status !== "pending" && !this.restartQueuedApproval(request)) {
        throw new RequestQueueError(
          "invalid_status",
          `Request is ${request.status}, cannot withdraw.`,
          request.status
        );
      }
      if (!reason.trim()) {
        throw new RequestQueueError("invalid_command", "Withdrawal reason is required.");
      }
      const { custody, actor: lifecycleActor } = this.requireRequestCustody(request, actor, expectedRevision, expectedGeneration);

      const now = this.now();
      this.db.transaction(() => {
        this.assertLifecycleCas(request, custody, expectedRevision, expectedGeneration);
        this.db.prepare(
          `UPDATE request_actions SET state = 'vetoed', outcome_detail = ?, updated_at = ?
         WHERE request_id = ? AND state = 'staged'`,
        ).run(`Vetoed by withdrawal: ${reason.trim()}`, now, request.id);
        const result = this.db.prepare(
          `UPDATE requests SET status = 'withdrawn', resolved_at = ?, updated_at = ?, error = ?,
             approved_at = NULL, approved_by_user_id = NULL, execution_evidence_id = NULL
         WHERE id = ? AND status = ?`,
        ).run(now, now, reason.trim(), request.id, request.status);
        if (result.changes !== 1) {
          throw new RequestQueueError("invalid_status", "Request changed before withdrawal completed.");
        }
        if (custody) {
          const released = mutateWorkUnit(this.db, custody.id, () => this.db.prepare(
            `UPDATE work_units SET request_id = NULL
             WHERE id = ? AND request_id = ?
               AND owner_user_id IS ? AND responsibility_session_id IS ? AND custody_generation = ?`,
          ).run(custody.id, request.id, custody.owner_user_id, custody.responsibility_session_id, custody.custody_generation));
          if (released.changes !== 1) {
            throw new RequestQueueError("custody_conflict", "Work-unit custody changed before withdrawal completed.");
          }
        }
        this.appendLifecycleEvent({
          requestId: request.id,
          eventType: "withdrawn",
          priorStatus: request.status,
          nextStatus: "withdrawn",
          actor: lifecycleActor,
          reason,
          occurredAt: now,
        });
      })();
      this.queueCandidateCleanup(request);

      const withdrawn = this.requireRequest(request.id);
      this.broadcast({
        event: DOMAIN_EVENTS.REQUEST_RESOLVED,
        data: this.buildResolvedPayload(withdrawn)
      });
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_LIFECYCLE, data: {
        request_id: withdrawn.id, lifecycle: "withdrawn", reason: reason.trim(),
      } });

      return withdrawn;
    } finally { finishObservation(); }
  }

  /** The request's latest lifecycle revision. */
  lifecycleRevision(id: string): number | null {
    const row = this.db.prepare("SELECT MAX(revision) AS revision FROM request_lifecycle_events WHERE request_id = ?").get(this.requireRequest(id).id) as { revision: number | null };
    return row.revision;
  }

  listLifecycleEvents(id: string) {
    const request = this.requireRequest(id);
    return listRequestLifecycleEvents(this.db, request.id);
  }

  private custodyAuthority(request: Pick<MandibleRequest, "custody_work_unit_id">): unknown {
    return request.custody_work_unit_id ? this.db.prepare(
      "SELECT id, issue_id, ledger_issue_id, request_id, repo_id, branch, kind, state, owner_user_id, responsibility_session_id, custody_generation, resolved_at FROM work_units WHERE id = ?",
    ).get(request.custody_work_unit_id) : null;
  }

  reviewApprovalProof(request: MandibleRequest): string {
    return requestSnapshotDigest(JSON.stringify({
      revision: this.lifecycleRevision(request.id), snapshot: requestSnapshot(this.db, request.id),
      round: requestReviewRound(request).id,
    }));
  }

  private assertReviewApproval(request: MandibleRequest, userId: string, review: ReviewDecisionInput): void {
    const round = requestReviewRound(request);
    const annotations = effectiveReviewAnnotations(this.db, round.id, userId);
    const shown = new Set(review.annotation_event_ids);
    if (round.id !== review.round_id || shown.size !== review.annotation_event_ids.length ||
        annotations.length !== shown.size || annotations.some(note => !shown.has(note.annotation_event_id))) {
      throw new RequestQueueError("lifecycle_conflict", "The review changed. Open the current revision before approving.");
    }
    requestNarrativeAnswerMembers(this.db, request, round, userId, review.answer_event_ids ?? []);
    if (requestOwnedDrafts(this.db, request.id).some(draft => draft.text !== null || draft.conflict !== null)) {
      throw new RequestQueueError("lifecycle_conflict", "Freeze the review drafts before approving.");
    }
  }

  private approvalDigest(request: MandibleRequest, review: ApprovalReview, revision: number): string {
    const custody = this.custodyAuthority(request);
    const hooks = this.frozenApprovalHooks(request.id);
    return createHash("sha256").update(JSON.stringify({ request: requestSnapshot(this.db, request.id), hooks, custody, review, revision })).digest("hex");
  }

  private frozenApprovalHooks(requestId: string) {
    return this.hookManager.listRuns(requestId).map(({ hook_id, command_digest, command, required, position }) => (
      { hook_id, command_digest, command, required, position }
    )) ?? [];
  }

  private restartQueueContext(request: MandibleRequest): string {
    return requestSnapshotDigest(JSON.stringify({
      hooks: this.frozenApprovalHooks(request.id),
      configuredHooks: this.hookManager.configuredApprovalHooks?.(request),
      custody: this.custodyAuthority(request),
      responsibility: this.requestResponsibility(request),
    }));
  }

  /**
   * Plan the hooks every landing runs, whatever its approval tier: the
   * configured hooks and the target checkout's native post-commit and
   * post-merge, which publication by ref update does not fire. Like Git, a
   * native hook runs once; a non-zero exit fails it.
   */
  private async planLandingHooks(request: MandibleRequest): Promise<void> {
    const observed = this.observationToken(request.id, request);
    const nativeHooks: PlannedRequestHook[] = [];
    if (request.type === "merge") {
      if (!request.cwd) throw new RequestQueueError("merge_check_failed", "Landing hook context is unavailable.");
      const quote = (value: string) => "'" + value.replace(/'/g, "'\"'\"'") + "'";
      const names = ["post-commit", "post-merge"] as const;
      const paths = (await this.nativeHookPaths(request.cwd, names));
      for (const [index, name] of names.entries()) {
        const args = name === "post-merge" ? " 0" : "";
        const hookPath = paths[index]!;
        try { accessSync(hookPath, fsConstants.X_OK); }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "EACCES") continue;
          throw error;
        }
        const digest = createHash("sha256").update(readFileSync(hookPath)).digest("hex");
        const command = `current=$(/usr/bin/git rev-parse HEAD) || exit 1; [ "$current" = "$MANDIBLE_REQUEST_MERGE_COMMIT_SHA" ] || { echo 'Native ${name} recovery requires its published checkout; later protected bytes will not be changed.' >&2; exit 1; }; actual=$(/usr/bin/shasum -a 256 ${quote(hookPath)}) || exit 1; [ "\${actual%% *}" = ${quote(digest)} ] || { echo 'Reviewed native ${name} hook changed; operator inspection is required.' >&2; exit 1; }; exec ${quote(hookPath)}${args}`;
        nativeHooks.push({ id: `native-git-${name}`, repo_pattern: request.repo ?? "", request_type: "merge", command,
          label: `Git ${name}`, enabled: true, builtin: true, required: true, position: name === "post-commit" ? -2 : -1,
          max_attempts: 1, created_at: this.now(), updated_at: this.now() });
      }
    }
    this.assertObservation(request.id, observed);
    this.hookManager.planRuns?.(request, nativeHooks);
  }

  private assertPublication(request: MandibleRequest, publicationId?: string, baseSha?: string): void {
    try { assertRequestPublication(this.db, request, publicationId, baseSha); }
    catch (error) { throw new RequestQueueError("merge_check_failed", error instanceof Error ? error.message : String(error)); }
  }

  /**
   * The checks every approval path shares, in order. Returns the request as it
   * will be approved: its execution context recorded, a merge's candidate
   * exact for the current base (recomputed when `recompute` allows), and,
   * for a runtime self-update, the handoff lock free and acceptance of exactly
   * that candidate passed.
   */
  private async prepareMergeApproval(request: MandibleRequest, recompute: boolean, shownBaseAudit: ProtectedBaseAudit | null): Promise<MandibleRequest> {
    let observed = this.observationToken(request.id, request);
    this.assertPublication(request);
    this.enforceDependencyReadiness(request);
    if (request.type === "merge" && this.hookManager.selfUpdatesRuntime(request.repo)) {
      const predecessor = await this.hookManager.prepareRuntimePublication({ kind: 'successor_admission', requestId: request.id, pid: process.pid });
      this.assertObservation(request.id, observed);
      if (predecessor) throw new RequestQueueError("merge_check_failed", `${predecessor.message} No protected state changed.`);
    }
    const lock = request.type === "merge" && this.hookManager.selfUpdatesRuntime(request.repo) ? this.runtimeHandoffLock() : null;
    if (lock) throw new RequestQueueError("merge_check_failed", `${runtimeHandoffLockRefusal(lock)} No protected state changed.`);
    // Bug: 58d93ee — guard against null/empty command before spawning execution
    if (request.type !== "merge" && !request.command?.trim()) {
      throw new RequestQueueError("invalid_command", "Request has no command set — update the request with a valid command before approving");
    }
    const contextUpdate = (await this.resolveExecutionContextBeforeApproval(request));
    this.assertObservation(request.id, observed);
    if (contextUpdate) {
      if (request.merge_effective_head_sha && this.approvalContextChanged(request, contextUpdate)) {
        throw new RequestQueueError("lifecycle_conflict", "The frozen revision's protected checkout changed.");
      }
      request = this.recordApprovalContextUpdate(request, contextUpdate, this.now());
      observed = this.observationToken(request.id, request);
    }
    const exact = request.type !== "merge" || await this.mergeCandidateExact(request);
    this.assertObservation(request.id, observed);
    if (!exact) {
      if (request.merge_effective_head_sha && recompute) {
        const refreshed = await this.recomputeStaleCandidateInPhase(request, "approve");
        this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request: refreshed } });
        throw new RequestQueueError("lifecycle_conflict", `${request.base_branch ?? "The base branch"} advanced. Review the refreshed candidate before approving.`);
      }
      // Issue 08a5f04 — when only the base advanced, the reviewed content is
      // unchanged, so the candidate is recomputed against the current base
      // within this approval.
      if (!recompute) throw recomputeRefused({ reason: "candidate_stale_after_signing" });
      this.broadcastApprovalPhase(request.id, "updating_candidate");
      request = (await this.recomputeStaleCandidateInPhase(request, "approve"));
      observed = this.observationToken(request.id, request);
    }
    this.assertObservation(request.id, observed);
    request = (await this.ensureOriginalMergeRangeForApproval(request));
    observed = this.observationToken(request.id, request);
    (await this.assertBaseAuditShown(request, shownBaseAudit));
    this.assertObservation(request.id, observed);
    const publicationBlocker = await this.publicationBlockerForRequest(request, "exclusive");
    this.assertObservation(request.id, observed);
    if (publicationBlocker) throw new RequestQueueError("merge_check_failed", `${publicationBlocker.message} No protected state changed.`);
    let acceptance = this.candidateAcceptanceForRequest(request);
    const candidate = this.acceptanceCandidate(request);
    if (acceptance?.state === "stale" && acceptance.reason === ACCEPTED_PACKAGE_RELEASED && candidate && this.acceptanceRuns) {
      requestLog("info", "request_candidate_acceptance_started", { subsystem: "request", request_id: request.id, pin_sha: candidate.pin_sha });
      this.acceptanceRuns.enqueue(request.id, candidate, () => this.acceptanceInput(this.requireRequest(request.id), candidate.pin_sha));
      acceptance = this.candidateAcceptanceForRequest(request);
    }
    const refusal = acceptance && candidateAcceptanceRefusal(acceptance, request.id);
    if (refusal) throw new RequestQueueError("merge_check_failed", `${refusal} No protected state changed.`);
    if (acceptance) {
      try { acceptedReleaseSelection(this.db, request, listRequestActions(this.db, request.id), false); }
      catch (error) { throw new RequestQueueError('merge_check_failed', `Accepted package selection is not ready: ${error instanceof Error ? error.message : String(error)}`); }
    }
    return request;
  }

  private readonly operatorSigning: OperatorSigningAuthority | null;

  get operatorSigningAuthority(): OperatorSigningAuthority | null {
    return this.operatorSigning;
  }
  /** In-place progress of a click-to-sheet approval; nothing about it is stored. */
  private broadcastApprovalPhase(requestId: string, phase: ApprovalPhase): void {
    this.broadcast({ event: DOMAIN_EVENTS.REQUEST_APPROVAL_PHASE, data: { request_id: requestId, phase } });
  }

  private readonly operatorProofs = new Map<string, {
    digest: string; evidenceId: string; credentialId: string; userId: string; expiresAt: number; review: ApprovalReview; revision: number;
    submission: PreparedRequestSubmission; attestation: SubmissionAttestationClaim; mergeSha?: string;
  }>();

  /**
   * The exact merge commit an approval signs: the retained submit-time tree,
   * the reviewed base and head, the reviewed message with the trailer that
   * binds the approval's review statement, and the time of the click.
   */
  private async buildReviewedMergeCommit(request: MandibleRequest, at: number, reviewDigest: string): Promise<Buffer> {
    const { cwd, merge_candidate_tree_sha: tree, merge_preflight_base_sha: base, head_branch: branch } = request;
    const head = request.merge_effective_head_sha ?? request.merge_head_sha;
    if (!cwd || !tree || !base || !head || !branch) {
      throw new RequestQueueError("merge_check_failed", "The request has no retained merge candidate. No protected state changed.");
    }
    const identity = this.operatorCommitIdentity();
    const message = request.commit_message_digest ? this.reviewedChangeMessage(request) : await defaultMergeMessage(cwd, request.merge_head_sha ?? head, branch);
    return buildCommit({ tree, parents: mergeParents(base, head), message: withReviewTrailer(message, reviewDigest), identity, time: commitTime(at) });
  }

  private reviewedChangeMessage(request: MandibleRequest): string {
    const message = composeMergeMessage(request);
    if (!message || !isCanonicalChangeMessage(message) || changeMessageDigest(message) !== request.commit_message_digest) {
      throw new RequestQueueError("merge_check_failed", "The reviewed change message does not match its digest; requeue and reapprove. No protected state changed.");
    }
    return message;
  }
  private readonly operatorProofInFlight = new Map<string, AbortController>();

  cancelOperatorProof(id: string, userId: string): void {
    this.resolveApproverUserId(userId);
    const request = this.requireRequest(id);
    this.operatorProofInFlight.get(request.id)?.abort();
  }

  /**
   * The operator's manual approval of the request at `reviewedRevision`, the
   * lifecycle revision the approver was shown; any other revision is refused
   * before signing. Every approval is a signed action with one touch: the
   * enrolled approval key signs the `review_submission` statement, outcome
   * `approve`. For a protected merge it signs the reviewed merge commit, whose
   * `Mandible-Review` trailer carries the statement's digest; for any other
   * request it signs the statement itself.
   */
  async approveAsOperator(id: string, caller: ApprovalCaller, reviewedRevision: number, shown?: ApprovalReview): Promise<MandibleRequest> {
    const finishObservation = this.beginObservation();
    try {
      this.requireExternalEffects("Operator approval");
      let request = this.requireRequest(id);
      if (request.type === "custody-transfer") throw new RequestQueueError("invalid_command", "Custody-transfer approval is retired; explicitly assume responsibility instead.");
      if (request.status !== "pending") throw new RequestQueueError("invalid_status", "Only pending requests can be approved.");
      if (request.approval_required === false) throw new RequestQueueError("invalid_status", "This merge needs no approval; its submitter executes it.");
      if (this.operatorProofInFlight.has(request.id)) throw new RequestQueueError("invalid_status", "Operator signing is already in progress.");
      if (this.lifecycleRevision(request.id) !== reviewedRevision) {
        throw new RequestQueueError("lifecycle_conflict", "The request changed since it was shown; review it again before approving.");
      }
      const operatorId = this.resolveApproverUserId(caller.user_id);
      if (request.merge_effective_head_sha) this.currentLifecycleSnapshot(request.id);
      const proof_digest = this.reviewApprovalProof(request);
      if ((!shown && request.merge_effective_head_sha) || (shown && shown.proof_digest !== proof_digest)) {
        throw new RequestQueueError("lifecycle_conflict", "The reviewed candidate proof changed. Review the current revision before approving.");
      }
      const review = shown ?? { proof_digest, round_id: requestReviewRound(request).id, annotation_event_ids: [] };
      const shownSnapshot = requestSnapshot(this.db, request.id);
      const shownBaseAudit = this.baseAuditForRequest(request);
      const controller = new AbortController();
      this.operatorProofInFlight.set(request.id, controller);
      try {
        await this.reconcilePending();
        if (this.requireRequest(id).status !== "pending") throw new RequestQueueError("invalid_status", "Only pending requests can be approved.");
        if (!this.operatorSigning) throw new SignedActionRefused({ code: "approval_key_required", detail: "This daemon has no approval signer." });
        const signing = this.operatorSigning;
        const ready = await signing.readyToSign();
        if (!ready.ok) throw new SignedActionRefused(ready.error);
        const admission = this.observationToken(request.id, request);
        await this.assertRequestRepoExecutionCertain(request);
        if (this.disposed || !this.isDbOpen() || controller.signal.aborted) throw new SignedActionRefused({ code: "cancelled", detail: "Signing was cancelled." });
        this.assertObservation(request.id, admission);
        return await this.onApprovalTurn(request, controller.signal, async turn => {
          if (this.disposed || !this.isDbOpen() || controller.signal.aborted) throw new SignedActionRefused({ code: "cancelled", detail: "Signing was cancelled." });
          request = this.requireRequest(id);
          if (request.status !== "pending") throw new RequestQueueError("invalid_status", "Only pending requests can be approved.");
          this.assertShownAfterWait(request, reviewedRevision, shownSnapshot);
          this.assertReviewApproval(request, operatorId, review);
          request = (await this.prepareMergeApproval(request, true, shownBaseAudit));
          if (request.type === "merge" && (request.execution_mode === "remote" || (await this.hasNativeMergeHooks(request.cwd)))) {
            throw new RequestQueueError("merge_check_failed", "Protected candidate publication requires a local checkout without unsupported native hooks. No protected state changed.");
          }
          (await this.planLandingHooks(request));
          const observed = this.observationToken(request.id, request);
          if (request.merge_effective_head_sha) await this.approveTimePreflightEnv(request);
          await this.assertReviewedCandidateCurrent(request);
          this.assertObservation(request.id, observed);
          const revision = this.lifecycleRevision(request.id)!;
          this.assertReviewApproval(request, operatorId, review);
          const digest = this.approvalDigest(request, review, revision);
          const issuedAt = this.now();
          const expiresAt = issuedAt + OPERATOR_PROOF_WINDOW_MS;
          const submission = this.db.transaction(() =>
            this.prepareRequestSubmission(request, operatorId, review, this.frozenRequestChangeEdit(request))).deferred();
          const decision = this.requestDecision(request, { kind: "approve", approval_digest: digest }, review.proof_digest);
          const statement = statementBytes(operatorId, { kind: "review_submission", content: reviewSubmissionStatement(submission.content, decision) },
            issuedAt, randomUUID());
          const merge = request.type === "merge";
          const unsigned = merge ? await this.buildReviewedMergeCommit(request, issuedAt, reviewStatementDigest(statement)) : null;
          if (merge) await this.assertReviewedCandidateCurrent(request);
          this.assertObservation(request.id, observed);
          this.assertReviewApproval(request, operatorId, review);
          if (controller.signal.aborted) throw new SignedActionRefused({ code: "cancelled", detail: "Signing was cancelled." });
          this.broadcastApprovalPhase(request.id, "awaiting_signature");
          let expired = false;
          const expiry = setTimeout(() => { expired = true; controller.abort(); }, OPERATOR_PROOF_WINDOW_MS);
          const subject = merge ? `merging ${request.head_branch} into ${request.base_branch} of ${request.repo ?? request.cwd}` : `"${request.title}"`;
          const reason = `approve ${subject} (request ${request.id.slice(0, 8)})`;
          const signed = await (unsigned
            ? signing.commitSigner(reason).sign(unsigned, "git", controller.signal)
            : signing.signWithApprovalKey(OPERATOR_STATEMENT_NAMESPACE, statement, reason, controller.signal)).finally(() => clearTimeout(expiry));
          if (expired) throw new SignedActionRefused(TOUCH_ID_TIMED_OUT);
          if (this.disposed || !this.isDbOpen() || controller.signal.aborted) throw new SignedActionRefused({ code: "cancelled", detail: "Signing was cancelled." });
          if (!signed.ok) throw new SignedActionRefused(signed.error);
          if (this.now() >= expiresAt || this.approvalDigest(request, review, revision) !== digest ||
            !authorizedMergeSignerLines(this.db, operatorId, signed.value.credential_id).length) {
            throw new RequestQueueError("invalid_status", "Operator proof expired or the reviewed request changed; approve the current request again.");
          }
          const commitSha = unsigned ? await writeCommitObject(request.cwd!, signedCommitObject(unsigned, signed.value.signature)) : null;
          const evidence = addAttributionEvidence(this.db, {
            evidence_method: "credential_signature", credential_id: signed.value.credential_id,
            details: { auth_request_id: request.id, signer_user_id: operatorId, authorizer_user_id: operatorId, verified: true,
              signature: signed.value.signature, statement, action_digest: digest,
              restart_queue_context: this.restartQueueContext(request),
              reviewed_revision: reviewedRevision, reviewed_proof_digest: review.proof_digest,
              ...(unsigned
                ? { namespace: "git", signed_commit_sha: commitSha, commit_payload: unsigned.toString("utf8") }
                : { namespace: OPERATOR_STATEMENT_NAMESPACE }) },
          }, this.now());
          const attestation: SubmissionAttestationClaim = commitSha
            ? { kind: "merge_commit", evidence_id: evidence.id, commit_sha: commitSha, decision }
            : { kind: "operator_statement", evidence_id: evidence.id, decision };
          this.operatorProofs.set(request.id, { digest, evidenceId: evidence.id, credentialId: signed.value.credential_id, userId: operatorId,
            expiresAt, review, revision, submission, attestation, ...(commitSha ? { mergeSha: commitSha } : {}) });
          return (await this.approve(request.id, operatorId, turn));
        });
      } finally {
        this.operatorProofInFlight.delete(request.id);
        this.operatorProofs.delete(request.id);
      }
    } finally { finishObservation(); }
  }

  /**
   * Issue 91e9c23 — what an approval may find changed after waiting for its
   * turn: nothing but the base-derived pin of an unfrozen request (issue
   * 08a5f04), whoever re-pinned it.
   */
  private assertShownAfterWait(request: MandibleRequest, reviewedRevision: number, shownSnapshot: string): void {
    if (this.lifecycleRevision(request.id) === reviewedRevision) return;
    const basePinOnly = (snapshot: string) => {
      const { request: row, ...rest } = JSON.parse(snapshot) as { request: Record<string, unknown> };
      return JSON.stringify({ ...rest, request: Object.fromEntries(Object.entries(row).filter(([key]) => !BASE_PIN_FIELDS.has(key))) });
    };
    if (request.merge_effective_head_sha || basePinOnly(requestSnapshot(this.db, request.id)) !== basePinOnly(shownSnapshot)) {
      throw new RequestQueueError("lifecycle_conflict", "The request changed since it was shown; review it again before approving.");
    }
  }

  /**
   * Issue 91e9c23 — runs a merge approval as one turn of its repo's execution
   * chain: it starts once every publication chained before it settles, and
   * the execution it starts runs within the same turn, so the base it signs
   * is the base it publishes on. While it waits it reports
   * `awaiting_publication`, and `signal` rejects it at once and leaves the
   * turn empty. A request that candidate acceptance applies to does not wait:
   * the in-flight publication will re-pin its candidate, which acceptance
   * must pass again before approval.
   */
  private onApprovalTurn<T>(request: MandibleRequest, signal: AbortSignal, task: (turn: ApprovalTurn | undefined) => Promise<T>): Promise<T> {
    if (request.type !== "merge") return task(undefined);
    return this.reserveRepoAdmission(request, key => {
      const publishing = this.chainPublications.get(key)?.values().next().value;
      if (publishing && this.candidateAcceptanceApplies(request)) {
        throw new RequestQueueError("merge_check_failed",
          `Request ${publishing.slice(0, 8)} is publishing to this repository; its merge re-pins this candidate, which needs candidate acceptance again before approval. No protected state changed.`);
      }
      if (this.executionChains.has(key)) this.broadcastApprovalPhase(request.id, "awaiting_publication");
      const settled = this.admitPublication(key, request.id);
      let resolve!: (value: T) => void;
      let reject!: (error: unknown) => void;
      const result = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
      const executions: Promise<void>[] = [];
      const cancel = () => reject(new SignedActionRefused({ code: "cancelled", detail: "Signing was cancelled." }));
      signal.addEventListener("abort", cancel, { once: true });
      const approval = this.runOnRepoChain(key, async () => {
        signal.removeEventListener("abort", cancel);
        if (signal.aborted) return;
        try { resolve(await task({ key, adopt: execution => { executions.push(execution); } })); }
        catch (error) { reject(error); }
      }).catch(error => { signal.removeEventListener("abort", cancel); reject(error); });
      // The adopted execution holds the chain as its own turn would, without joining the approval's phase run.
      const tail = approval.then(() => Promise.all(executions)).then(() => undefined);
      this.executionChains.set(key, tail);
      void tail.finally(() => {
        settled();
        if (this.executionChains.get(key) === tail) this.executionChains.delete(key);
      });
      return result;
    });
  }

  /**
   * Issue 91e9c23 — records a publication admitted to a repo chain, an
   * approval's turn or an execution; returns the call that settles it.
   */
  private admitPublication(key: string, requestId: string): () => void {
    const publications = this.chainPublications.get(key) ?? new Map<symbol, string>();
    const admission = Symbol(requestId);
    publications.set(admission, requestId);
    this.chainPublications.set(key, publications);
    return () => {
      publications.delete(admission);
      if (!publications.size && this.chainPublications.get(key) === publications) this.chainPublications.delete(key);
    };
  }

  /**
   * Issue a7cc881 — the operator's direct commit of `cwd`'s staged changes onto
   * its protected branch: a signed action of its own kind. The approval key
   * signs the commit after one touch on a sheet naming it; the branch then
   * moves by compare-and-swap from the tip the commit was built on. The request
   * is recorded only once the commit is published, with its message, diff
   * summary and resulting commit, so a refusal or a cancelled sheet leaves no
   * request and no ref changed.
   */
  async commitAsOperator(input: { cwd: string; message: string }, caller: ApprovalCaller, signal?: AbortSignal): Promise<{ request: MandibleRequest; commitSha: string }> {
    const finishObservation = this.beginObservation();
    try {
      this.requireExternalEffects("Direct commit");
      const operatorId = this.resolveApproverUserId(caller.user_id);
      const message = cleanCommitMessage(input.message);
      if (!message) throw new RequestQueueError("invalid_command", "The commit message is empty. Nothing was committed.");
      const messageError = commitMessageRequirement(message);
      if (messageError) throw new RequestQueueError("invalid_command", `${messageError} Nothing was committed.`);
      if (!this.operatorSigning) throw new SignedActionRefused({ code: "approval_key_required", detail: "This daemon has no approval signer." });
      const ready = await this.operatorSigning.readyToSign();
      if (!ready.ok) throw new SignedActionRefused(ready.error);
      const read = await readStagedCommit(this.db, input.cwd);
      if (!read.ok) throw new RequestQueueError("invalid_command", read.error);
      const staged = read.value;
      const at = this.now();
      const unsigned = buildCommit({ tree: staged.tree, parents: [staged.parent], message, identity: this.operatorCommitIdentity(), time: commitTime(at) });
      const controller = new AbortController();
      const cancel = () => controller.abort();
      signal?.addEventListener("abort", cancel, { once: true });
      let expired = false;
      const expiry = setTimeout(() => { expired = true; controller.abort(); }, OPERATOR_PROOF_WINDOW_MS);
      const signed = await this.operatorSigning.commitSigner(directCommitReason(staged, message))
        .sign(unsigned, "git", controller.signal)
        .finally(() => { clearTimeout(expiry); signal?.removeEventListener("abort", cancel); });
      if (expired) throw new SignedActionRefused(TOUCH_ID_TIMED_OUT);
      if (this.disposed || !this.isDbOpen() || controller.signal.aborted) throw new SignedActionRefused({ code: "cancelled", detail: "Signing was cancelled." });
      if (!signed.ok) throw new SignedActionRefused(signed.error);
      const credentialId = signed.value.credential_id;
      if (!authorizedMergeSignerLines(this.db, operatorId, credentialId).length) {
        throw new RequestQueueError("invalid_status", "The approval key changed during signing. Nothing was committed.");
      }
      const commitSha = await writeCommitObject(staged.checkout, signedCommitObject(unsigned, signed.value.signature));
      const verification = await verifyMergeCommitSignature(this.db, staged.checkout, commitSha);
      if (!verification.verified || verification.user_id !== operatorId || verification.credential_id !== credentialId) {
        throw new RequestQueueError("invalid_status", `The signed commit does not verify against the approval key (${verification.reason}). Nothing was committed.`);
      }
      const id = randomUUID();
      const changes = { ...staged.changes, comparison: { ...staged.changes.comparison, head_sha: commitSha } };
      await retainReviewRevision(staged.checkout, id, changes.comparison);
      const published = await publishDirectCommit(staged, commitSha, message);
      if (!published.ok) {
        await releaseUnpublishedReviewRevision(staged.checkout, id, changes.comparison);
        throw new RequestQueueError("invalid_status", published.error);
      }
      const request = this.recordDirectCommit({ id, changes, staged, message, commitSha, operatorId, caller, credentialId, signature: signed.value.signature, fingerprint: verification.fingerprint, at });
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request } });
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_RESOLVED, data: this.buildResolvedPayload(request) });
      return { request, commitSha };
    } finally { finishObservation(); }
  }

  /** The completed record of a published direct commit, with the same evidence chain as a signed merge. */
  private recordDirectCommit(input: {
    id: string; changes: RequestChangeReport;
    staged: StagedCommit; message: string; commitSha: string; operatorId: string; caller: ApprovalCaller;
    credentialId: string; signature: string; fingerprint: string | null; at: number;
  }): MandibleRequest {
    const { id, changes, staged, message, commitSha, operatorId, caller, credentialId, at } = input;
    const now = this.now();
    return this.db.transaction(() => {
      this.db.prepare(
        `INSERT INTO requests (id, session_id, requested_by_user_id, requester_evidence_method, type, command, title, cwd,
          change_report_json, commit_message, repo, base_branch, files_changed, additions, deletions, execution_mode, status,
          created_at, updated_at, expires_at, output, target_repo_root)
        VALUES (?, NULL, ?, ?, 'commit', 'mandible commit', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'daemon', 'pending', ?, ?, ?, '', ?)`,
      ).run(id, operatorId, caller.evidence_method, message.split("\n", 1)[0]!, staged.checkout, JSON.stringify(changes), message, staged.repo,
        staged.branch, changes.totals.files, changes.totals.additions, changes.totals.deletions, at, at, at, staged.repoRoot);
      this.appendLifecycleEvent({ requestId: id, eventType: "submitted", priorStatus: null, nextStatus: "pending",
        actor: { user_id: operatorId, evidence_method: caller.evidence_method, credential_id: caller.credential_id }, occurredAt: at });
      const approval = addAttributionEvidence(this.db, {
        evidence_method: "credential_signature", credential_id: credentialId,
        details: { auth_request_id: id, signer_user_id: operatorId, authorizer_user_id: operatorId, verified: true,
          signed_commit_sha: commitSha, signature: input.signature },
      }, now);
      const actor: RequestLifecycleActor = { user_id: operatorId, evidence_method: "credential_signature", evidence_id: approval.id, credential_id: credentialId };
      this.db.prepare("UPDATE requests SET status = 'approved', approved_at = ?, updated_at = ?, approved_by_user_id = ?, execution_evidence_id = ? WHERE id = ?")
        .run(now, now, operatorId, approval.id, id);
      this.appendLifecycleEvent({ requestId: id, eventType: "approved", priorStatus: "pending", nextStatus: "approved", actor, occurredAt: now });
      const publication = addAttributionEvidence(this.db, {
        evidence_method: "credential_signature", credential_id: credentialId,
        details: { auth_request_id: id, authorizer_user_id: operatorId, executor_user_id: operatorId, verified: true,
          publication_verified: true, commit_sha: commitSha, target_head_sha: commitSha, fingerprint: input.fingerprint,
          signer_user_id: operatorId, reason: null, authorization_evidence_id: approval.id, authorization_evidence_method: "credential_signature" },
      }, now);
      this.db.prepare(
        "UPDATE requests SET status = 'completed', exit_code = 0, output = ?, resolved_at = ?, last_executed_at = ?, updated_at = ?, execution_evidence_id = ? WHERE id = ?",
      ).run(`Committed ${commitSha} to ${staged.branch}.\n`, now, now, now, publication.id, id);
      this.appendLifecycleEvent({ requestId: id, eventType: "completed", priorStatus: "approved", nextStatus: "completed", actor, occurredAt: now });
      return this.requireRequest(id);
    })();
  }

  /** Completes an operator approval inside `approveAsOperator`; a merge's `turn` is the approval's repo chain turn. */
  async approve(id: string, approvedByUserId?: string, turn?: ApprovalTurn): Promise<MandibleRequest> {
    const finishObservation = this.beginObservation();
    try {
      await this.reconcilePending();
      this.requireExternalEffects("Request approval and execution");
      let request = this.requireRequest(id);
      if (request.type === "custody-transfer") throw new RequestQueueError("invalid_command", "Custody-transfer approval is retired; explicitly assume responsibility instead.");
      if (request.approval_required === false) throw new RequestQueueError("invalid_status", "This merge needs no approval; its submitter executes it.");
      if (request.status !== "pending") {
        throw new RequestQueueError(
          "invalid_status",
          `Request is ${request.status}, cannot approve.`,
          request.status
        );
      }
      if (this.inFlight.has(request.id)) throw new RequestQueueError("invalid_status", "An earlier execution of this request is still settling.");
      const admission = this.observationToken(request.id, request);
      await this.assertRequestRepoExecutionCertain(request);
      if (this.operatorProofInFlight.get(request.id)?.signal.aborted) throw new SignedActionRefused({ code: "cancelled", detail: "Signing was cancelled." });
      this.assertObservation(request.id, admission);
      const operatorProof = this.operatorProofs.get(request.id);
      this.operatorProofs.delete(request.id);
      if ((!operatorProof || operatorProof.userId !== approvedByUserId || this.now() >= operatorProof.expiresAt ||
        operatorProof.digest !== this.approvalDigest(request, operatorProof.review, operatorProof.revision))) {
        throw new RequestQueueError("invalid_status", "A fresh operator approval is required.");
      }
      const approverUserId = this.resolveApproverUserId(approvedByUserId);
      const exactCredentialId = operatorProof!.credentialId;
      const signerLines = authorizedMergeSignerLines(this.db, approverUserId, exactCredentialId);
      // The operator proof signed the candidate approveAsOperator prepared,
      // so this approval must not recompute it.
      request = (await this.prepareMergeApproval(request, false, this.baseAuditForRequest(request)));
      const observed = this.observationToken(request.id, request);
      let mergeHookPaths = request.type === "merge" ? await this.observedNativeMergeHookPaths(request.cwd) : null;
      const atomicEnabled = Boolean(
        request.execution_mode !== "remote" &&
        request.type === "merge" &&
        !this.nativeMergeHooksPresent(mergeHookPaths) &&
        signerLines.length > 0
      );
      if (request.type === "merge" && !atomicEnabled) {
        throw new RequestQueueError("merge_check_failed", "Protected merges require a local exact candidate, an authorized signer, and no unsupported native merge hooks. No protected state changed.");
      }
      const executionEnv = await this.approveTimePreflightEnv(request);
      if (atomicEnabled) {
        executionEnv.MANDIBLE_REQUEST_ATOMIC = "1";
        executionEnv.MANDIBLE_REQUEST_ALLOWED_SIGNERS = signerLines.join("\n");
        if (operatorProof?.mergeSha) executionEnv.MANDIBLE_REQUEST_SIGNED_MERGE_SHA = operatorProof.mergeSha;
      }
      if (request.type === "merge") mergeHookPaths = await this.observedNativeMergeHookPaths(request.cwd);
      await this.assertReviewedCandidateCurrent(request);
      if (request.type === "merge" && this.nativeMergeHooksPresent(mergeHookPaths)) throw new RequestQueueError("merge_check_failed", "Unsupported native merge hooks changed during approval.");
      this.assertObservation(request.id, observed);
      if ((this.now() >= operatorProof!.expiresAt || operatorProof!.digest !== this.approvalDigest(request, operatorProof!.review, operatorProof!.revision))) throw new RequestQueueError("invalid_status", "Operator proof expired or the reviewed request changed.");
      if (signerLines.join("\n") !== authorizedMergeSignerLines(this.db, approverUserId, exactCredentialId).join("\n")) throw new RequestQueueError("invalid_status", "Signing authority changed during approval.");
      const now = this.now();
      const queuedFor = request.execution_mode === "remote" ? null : this.restartAdmissionOwner;
      this.db.transaction(() => {
        this.enforceDependencyReadiness(request);
        this.assertReviewApproval(request, approverUserId, operatorProof!.review);
        const reviewSubmissionId = this.commitRequestSubmission(operatorProof!.submission, operatorProof!.attestation);
        this.writeResolvedRequest(
          request,
          "UPDATE requests SET status = 'approved', approved_at = ?, updated_at = ?, approved_by_user_id = ?, execution_evidence_id = NULL, merge_atomic_enabled = ?, error = NULL WHERE id = ?",
          [
            now,
            now,
            approverUserId,
            atomicEnabled ? 1 : 0,
          ]
        );
        this.db.prepare("UPDATE requests SET execution_evidence_id = ? WHERE id = ?").run(operatorProof!.evidenceId, request.id);
        const approvalActor: RequestLifecycleActor = {
          user_id: approverUserId,
          evidence_method: "credential_signature",
          evidence_id: operatorProof!.evidenceId,
          credential_id: exactCredentialId,
        };
        this.appendLifecycleEvent({
          requestId: request.id, eventType: "approved", priorStatus: "pending",
          nextStatus: "approved", actor: approvalActor, reviewSubmissionId, relatedRequestId: queuedFor ?? undefined,
          reason: queuedFor ? "Queued for the Mandible update." : undefined, occurredAt: now,
        });
        if (queuedFor) return;
        this.db.prepare(
          "UPDATE requests SET status = 'executing', updated_at = ? WHERE id = ? AND status = 'approved'",
        ).run(now, request.id);
        this.appendLifecycleEvent({
          requestId: request.id, eventType: "executing", priorStatus: "approved",
          nextStatus: "executing", actor: approvalActor, occurredAt: now,
        });
      })();

      const approved = this.requireRequest(request.id);
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_LIFECYCLE, data: {
        request_id: approved.id, lifecycle: approved.status, approved_by_user_id: approverUserId,
      } });
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request: approved } });
      if (queuedFor) return approved;
      if (Object.keys(executionEnv).length > 0) {
        this.executionEnvs.set(approved.id, executionEnv);
      }
      await this.executeInBackground(approved, false, turn);
      const current = this.getRequestById(approved.id);
      return current && (current.status === "approved" || current.status === "pending") ? current : approved;
    } finally { finishObservation(); }
  }

  /**
   * Issue 672154b — the execution of a merge that needs no approval, beside
   * approve(). The submitter's own process made `mergeSha` over the admitted
   * candidate; it is published through the same compare-and-swap routine and
   * finalized like an approved merge. No operator proof or approval key is
   * involved. A target that has become protected leaves the request pending,
   * now gated.
   */
  async executeUngated(id: string, mergeSha: string, actor: RequestLifecycleActor, expectedRevision?: number, expectedGeneration?: number): Promise<MandibleRequest> {
    const finishObservation = this.beginObservation();
    try {
      await this.reconcilePending();
      this.requireExternalEffects("Ungated merge execution");
      const request = this.requireRequest(id);
      if (request.approval_required !== false) throw new RequestQueueError("invalid_status", "This merge waits for approval; it cannot be executed by its submitter.");
      if (request.status !== "pending") throw new RequestQueueError("invalid_status", `Request is ${request.status}, cannot execute.`, request.status);
      if (this.inFlight.has(request.id)) throw new RequestQueueError("invalid_status", "An earlier execution of this request is still settling.");
      const { custody, actor: lifecycleActor } = this.requireRequestCustody(request, actor, expectedRevision, expectedGeneration);
      const observed = this.observationToken(request.id, request);
      await this.assertRequestRepoExecutionCertain(request);
      const mismatch = await this.ungatedCommitMismatch(request, mergeSha);
      if (mismatch) throw new RequestQueueError("invalid_command", `${mismatch} No ref or worktree was changed.`);
      if (this.restartAdmissionOwner || this.hookManager.selfUpdatesRuntime(request.repo) || (await this.publicationBlockerForRequest(request, "projection"))) {
        throw new RequestQueueError("lifecycle_conflict", "A Mandible update holds publication into this repository; retry the merge after it.");
      }
      this.assertObservation(request.id, observed);
      await this.planLandingHooks(request);
      const now = this.now();
      const gated = this.db.transaction(() => {
        this.assertLifecycleCas(request, custody, expectedRevision, expectedGeneration);
        this.enforceDependencyReadiness(request);
        if (this.mergeGated(request, false)) {
          const priorSnapshot = this.currentLifecycleSnapshot(request.id);
          this.db.prepare("UPDATE requests SET approval_required = 1, updated_at = ? WHERE id = ? AND status = 'pending'").run(now, request.id);
          this.appendLifecycleEvent({
            requestId: request.id, eventType: "revised", priorStatus: "pending", nextStatus: "pending",
            actor: systemAction(), priorSnapshot, reason: `${request.base_branch} became protected; the merge waits for approval.`, occurredAt: now,
          });
          return true;
        }
        const evidence = addAttributionEvidence(this.db, {
          evidence_method: (request.requester_evidence_method ?? lifecycleActor.evidence_method) as EvidenceMethod,
          credential_id: request.requester_credential_id ?? null,
          details: { auth_request_id: request.id, authorizer_user_id: request.requested_by_user_id, gate: "none", commit_sha: mergeSha },
        }, now);
        const moved = this.db.prepare(
          `UPDATE requests SET status = 'executing', last_executed_at = ?, updated_at = ?, merge_atomic_enabled = 1,
             execution_evidence_id = ?, error = NULL WHERE id = ? AND status = 'pending' AND approval_required = 0`,
        ).run(now, now, evidence.id, request.id);
        if (moved.changes !== 1) throw new RequestQueueError("invalid_status", "Request changed before execution started.");
        this.appendLifecycleEvent({
          requestId: request.id, eventType: "executing", priorStatus: "pending", nextStatus: "executing",
          actor: lifecycleActor, occurredAt: now,
        });
        return false;
      })();
      const current = this.requireRequest(request.id);
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request: current } });
      if (gated) throw new RequestQueueError("approval_required", `${request.base_branch} became protected; the merge now waits for approval.`, "pending");
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_LIFECYCLE, data: { request_id: current.id, lifecycle: "executing", approved_by_user_id: null } });
      this.executionEnvs.set(current.id, {
        MANDIBLE_REQUEST_UNGATED: "1",
        MANDIBLE_REQUEST_MERGE_SHA: mergeSha,
        MANDIBLE_REQUEST_EXPECTED_HEAD_SHA: current.merge_head_sha!,
        MANDIBLE_REQUEST_CANDIDATE_BASE_SHA: current.merge_preflight_base_sha!,
        MANDIBLE_REQUEST_CANDIDATE_HEAD_SHA: current.merge_head_sha!,
        MANDIBLE_REQUEST_CANDIDATE_TREE_SHA: current.merge_candidate_tree_sha!,
      });
      await this.executeInBackground(current);
      await this.inFlight.get(current.id)?.catch(() => undefined);
      return this.requireRequest(current.id);
    } finally { finishObservation(); }
  }

  /** Who authorized a merge's publication: its approver, or for a merge that needs no approval, its submitter. */
  private mergeAuthorizer(request: MandibleRequest): string | null {
    return request.approval_required === false ? request.requested_by_user_id : request.approved_by_user_id;
  }

  /**
   * Issue 672154b — the publication check of a merge commit beyond its tree and
   * parents: an approved merge carries its approver's signature; a merge that
   * needs no approval carries its admitted change message.
   */
  private async publicationAuthority(request: MandibleRequest, cwd: string, mergeSha: string, at?: number | null): Promise<MergeSignatureVerification> {
    if (request.approval_required !== false) return verifyApprovedMerge(this.db, cwd, request, mergeSha, at);
    const mismatch = await this.ungatedCommitMismatch({ ...request, target_repo_root: cwd }, mergeSha);
    return { verified: mismatch === null, commit_sha: mergeSha, fingerprint: null, credential_id: null, user_id: request.requested_by_user_id, reason: mismatch };
  }

  /** Why `mergeSha` is not the admitted candidate of an ungated request, or null when it is. */
  private async ungatedCommitMismatch(request: MandibleRequest, mergeSha: string): Promise<string | null> {
    const cwd = request.target_repo_root ?? request.cwd;
    if (!cwd || !request.merge_preflight_base_sha || !request.merge_head_sha || !request.merge_candidate_tree_sha) return "The request has no admitted candidate.";
    let facts: Awaited<ReturnType<typeof readGitCommitFacts>>;
    try { facts = await readGitCommitFacts(cwd, mergeSha, { timeout: 5_000, env: requestGitEnv() }); }
    catch { return `Merge commit ${mergeSha} is not an available commit in ${cwd}.`; }
    if (facts.tree !== request.merge_candidate_tree_sha) return "The merge commit's tree is not the admitted candidate tree.";
    if (facts.parents.join(" ") !== mergeParents(request.merge_preflight_base_sha, request.merge_head_sha).join(" ")) return "The merge commit's parents are not the admitted base and head.";
    if (canonicalizeChangeMessage(facts.message) !== composeMergeMessage(request)) return "The merge commit's message is not the admitted change message.";
    return null;
  }

  private async resolveExecutionContextBeforeApproval(
    request: MandibleRequest
  ): Promise<ApprovalExecutionContext | null> {
    if (request.execution_mode === "remote" || request.type !== "merge") {
      return null;
    }
    try {
      const resolved = (await resolveRequestMergeExecutionContext(this.db, request));
      if (request.merge_head_sha && request.merge_head_sha !== resolved.headSha) {
        throw new RequestExecutionContextError(
          `Head branch ${resolved.headBranch} moved from reviewed commit ${request.merge_head_sha} to ${resolved.headSha}.`,
        );
      }
      return {
        cwd: resolved.executionCwd,
        target_repo_root: resolved.targetRepoRoot,
        repo: request.repo ?? resolved.repoName,
        merge_head_sha: resolved.headSha,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid merge execution context.";
      throw new RequestQueueError(
        "invalid_command",
        `Merge request cannot be approved: ${message}`
      );
    }
  }

  private approvalContextChanged(request: MandibleRequest, context: ApprovalExecutionContext): boolean {
    return request.cwd !== context.cwd || request.target_repo_root !== context.target_repo_root ||
      (request.repo ?? null) !== context.repo || request.merge_head_sha !== context.merge_head_sha;
  }

  private recordApprovalContextUpdate(request: MandibleRequest, context: ApprovalExecutionContext, at: number): MandibleRequest {
    if (!this.approvalContextChanged(request, context)) return request;
    this.db.transaction(() => {
      const priorSnapshot = this.currentLifecycleSnapshot(request.id);
      this.writeResolvedRequest(request,
        "UPDATE requests SET cwd = ?, target_repo_root = ?, repo = ?, merge_head_sha = COALESCE(merge_head_sha, ?), updated_at = ? WHERE id = ?",
        [context.cwd, context.target_repo_root, context.repo, context.merge_head_sha, at]);
      this.appendLifecycleEvent({
        requestId: request.id, eventType: "revised", priorStatus: "pending", nextStatus: "pending",
        actor: systemAction(), priorSnapshot,
        reason: "Execution context derived before approval.", occurredAt: at,
      });
    })();
    return this.requireRequest(request.id);
  }

  private async approveTimePreflightEnv(request: MandibleRequest): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = {};
    // Issue 08a5f04 (review F3) — every daemon-started merge carries the
    // reviewed head SHA. cli/request-land.sh refuses to merge a source ref that
    // is not exactly at this commit (and merges the exact reviewed object on
    // the non-atomic path), closing the verify-then-merge TOCTOU window on
    // Verify the named requester ref throughout execution. The retained
    // candidate can have a separate effective parent from a frozen review.
    if (request.type === "merge" && request.merge_head_sha) {
      env.MANDIBLE_REQUEST_EXPECTED_HEAD_SHA = request.merge_head_sha;
    }
    if (
      request.merge_candidate_tree_sha &&
      request.merge_candidate_pin_sha &&
      request.merge_preflight_base_sha &&
      request.merge_head_sha
    ) {
      env.MANDIBLE_REQUEST_CANDIDATE_TREE_SHA = request.merge_candidate_tree_sha;
      env.MANDIBLE_REQUEST_CANDIDATE_PIN_SHA = request.merge_candidate_pin_sha;
      env.MANDIBLE_REQUEST_CANDIDATE_BASE_SHA = request.merge_preflight_base_sha;
      env.MANDIBLE_REQUEST_CANDIDATE_HEAD_SHA = request.merge_effective_head_sha ?? request.merge_head_sha;
      if (request.merge_effective_head_sha) env.MANDIBLE_REQUEST_CHANGE_EDIT_REF = changeEditRef(request.id, request.merge_effective_head_sha);
      env.MANDIBLE_REQUEST_CANDIDATE_REF = this.mergeCandidateRef(request.id);
    }
    if (
      request.execution_mode !== "remote" &&
      request.type === "merge" &&
      request.merge_preflight_base_sha
    ) {
      env.MANDIBLE_REQUEST_PREFLIGHT_BASE_SHA = request.merge_preflight_base_sha!;
      if (request.merge_effective_head_sha) {
        const check = await this.checkEffectiveMergeIndependence({ request_id: request.id, repo: request.repo,
          cwd: request.cwd, base_branch: request.base_branch, head_branch: request.head_branch }, undefined, EXCLUSIVE_READ);
        if (check.status !== "clean" || check.target_head_sha !== request.merge_preflight_base_sha) {
          throw new RequestQueueError("merge_check_failed", check.reason ?? check.conflicts[0]?.message ?? "The frozen merge preflight changed.");
        }
        env.MANDIBLE_REQUEST_SKIP_MERGE_PREFLIGHT = "1";
      } else if ((await this.canReuseSubmitPreflight(request))) {
        env.MANDIBLE_REQUEST_SKIP_MERGE_PREFLIGHT = "1";
        env.MANDIBLE_REQUEST_PREFLIGHT_QUEUE_FINGERPRINT = request.merge_preflight_queue_fingerprint ?? "";
      }
    }
    return env;
  }

  private assertRestartApproval(request: MandibleRequest, queued: RequestLifecycleEvent) {
    if (queued.revision !== this.lifecycleRevision(request.id) || queued.snapshot_sha256 !== requestSnapshotDigest(requestSnapshot(this.db, request.id))) {
      throw new RequestQueueError("lifecycle_conflict", "The request or its reviewed revision changed.");
    }
    const evidence = request.execution_evidence_id ? getAttributionEvidence(this.db, request.execution_evidence_id) : null;
    if (!request.approved_by_user_id || !evidence || evidence.details.auth_request_id !== request.id
        || evidence.details.authorizer_user_id !== request.approved_by_user_id || queued.actor_user_id !== request.approved_by_user_id) {
      throw new RequestQueueError("invalid_status", "The recorded approval is unavailable.");
    }
    this.resolveApproverUserId(request.approved_by_user_id);
    if (evidence.details.restart_queue_context !== this.restartQueueContext(request)) {
      throw new RequestQueueError("lifecycle_conflict", "The reviewed hook plan or request custody changed.");
    }
    this.assertPublication(request);
    this.enforceDependencyReadiness(request);
    return evidence;
  }

  private async restoreRestartApproval(request: MandibleRequest, queued: RequestLifecycleEvent): Promise<NodeJS.ProcessEnv> {
    const evidence = this.assertRestartApproval(request, queued);
    if (request.type !== "merge") return {};
    const signed = evidence.details.signed_commit_sha;
    if (!request.merge_atomic_enabled || evidence.evidence_method !== "credential_signature" ||
        !evidence.credential_id || !isValidCommitSha(signed)) {
      throw new RequestQueueError("invalid_status", "The exact signed merge is unavailable.");
    }
    if (!await this.mergeCandidateExact(request) || await this.hasNativeMergeHooks(request.cwd)) {
      throw new RequestQueueError("merge_check_failed", "The reviewed merge candidate or native hooks changed.");
    }
    const checkout = await this.readCheckout(request.target_repo_root ?? request.cwd!, {
      baseBranch: request.base_branch!, base: request.merge_preflight_base_sha!, target: request.merge_candidate_tree_sha!,
    }, EXCLUSIVE_READ);
    if (checkout.status === "error") throw new RequestQueueError("merge_check_failed", checkout.message);
    const signature = await verifyApprovedMerge(this.db, request.cwd, request, signed);
    if (!signature.verified || signature.credential_id !== evidence.credential_id) {
      throw new RequestQueueError("merge_check_failed", "The approval's exact merge signature is no longer valid.");
    }
    const acceptance = this.candidateAcceptanceForRequest(request);
    const refusal = acceptance && candidateAcceptanceRefusal(acceptance, request.id);
    if (refusal) throw new RequestQueueError("merge_check_failed", refusal);
    if (acceptance) acceptedReleaseSelection(this.db, request, listRequestActions(this.db, request.id), false);
    const env = await this.approveTimePreflightEnv(request);
    await this.assertReviewedCandidateCurrent(request);
    this.assertRestartApproval(request, queued);
    const signers = authorizedMergeSignerLines(this.db, request.approved_by_user_id!, evidence.credential_id);
    if (!signers.length) throw new RequestQueueError("merge_check_failed", "The approval credential is no longer authorized.");
    return {
      ...env,
      MANDIBLE_REQUEST_ATOMIC: "1",
      MANDIBLE_REQUEST_ALLOWED_SIGNERS: signers.join("\n"),
      MANDIBLE_REQUEST_SIGNED_MERGE_SHA: signed,
    };
  }

  private localMergeArguments(request: MandibleRequest): string[] | undefined {
    if (request.execution_mode === "remote" || request.type !== "merge") return undefined;
    if (!request.head_branch || !request.base_branch) {
      throw new RequestQueueError("invalid_command", "A merge request executes from its head and base branches, and this one lacks them.");
    }
    return ["request", "land", request.head_branch, "--into", request.base_branch];
  }

  /**
   * Issue 6947631 — an update to reviewed merge identity deliberately clears
   * every retained candidate field. Native-hook/non-atomic requests may have
   * no candidate pin to drive the stale-candidate refresh path, but their
   * post-success hooks still require the exact base/head range used by the
   * merge. Re-run the authoritative independence check after approval has
   * resolved and strictly validated the reviewed head, then persist that
   * exact base before execution. Conflicts, stale queue entries, and check
   * errors all fail closed; no later merge-parent inference is permitted.
   */
  private async ensureOriginalMergeRangeForApproval(request: MandibleRequest): Promise<MandibleRequest> {
    const observed = this.observationToken(request.id, request);
    if (request.execution_mode === "remote" || request.type !== "merge") {
      this.assertObservation(request.id, observed);
      return request;
    }
    if (request.merge_preflight_base_sha) {
      const currentBase = request.cwd && request.base_branch
        ? (await this.resolveTargetHeadForCheck(request.cwd, request.base_branch))
        : null;
      if (currentBase !== request.merge_preflight_base_sha) {
        throw new RequestQueueError(
          "merge_check_failed",
          `Target ${request.base_branch ?? "branch"} moved from reviewed base ` +
            `${request.merge_preflight_base_sha} to ${currentBase ?? "unknown"}; ` +
            "requeue and reapprove before merging.",
        );
      }
      this.assertObservation(request.id, observed);
      return request;
    }
    if (!request.merge_head_sha) {
      throw new RequestQueueError(
        "merge_check_failed",
        "Reviewed merge range is incomplete: the reviewed head revision is unavailable.",
      );
    }

    const report = (await this.checkEffectiveMergeIndependence({
      request_id: request.id,
      repo: request.repo ?? null,
      base_branch: request.base_branch,
      head_branch: request.head_branch,
      cwd: request.cwd,
    }, undefined, EXCLUSIVE_READ));
    if (report.status !== "clean" || !report.target_head_sha) {
      const conflict = report.conflicts[0];
      const files = conflict?.files.length ? ` (${conflict.files.join(", ")})` : "";
      const reason = report.status === "conflict"
        ? `conflicts with ${conflict?.scope === "queue" ? `pending request ${conflict.request_id?.slice(0, 8)}` : "the target branch"}${files}`
        : report.reason ?? `merge check returned ${report.status}`;
      throw new RequestQueueError(
        "merge_check_failed",
        `Reviewed merge range could not be established: ${reason}. Requeue and reapprove after resolving the merge check.`,
        undefined,
        report,
      );
    }

    this.assertObservation(request.id, observed);
    this.db.prepare(
      `UPDATE requests SET merge_preflight_base_sha = ?,
        merge_preflight_queue_fingerprint = ?, updated_at = ? WHERE id = ?`,
    ).run(
      report.target_head_sha,
      report.queue_fingerprint ?? null,
      this.now(),
      request.id,
    );
    return this.requireRequest(request.id);
  }

  private async mergeCandidatePinIsValid(request: MandibleRequest, refs: CommitRefReader = liveCommitRefReader(request.cwd)): Promise<boolean> {
    if (
      !request.cwd ||
      !request.merge_candidate_tree_sha ||
      !request.merge_candidate_pin_sha ||
      !request.merge_preflight_base_sha ||
      !request.merge_head_sha
    ) return false;
    try {
      const options = { timeout: 5_000, env: requestGitEnv() };
      const pin = await readGitCommitFacts(request.cwd, request.merge_candidate_pin_sha, options);
      if (request.merge_effective_head_sha) {
        const edit = await readGitCommitFacts(request.cwd, request.merge_effective_head_sha, options);
        const comparison = request.change_report?.comparison;
        if (edit.parents.length !== 1 || edit.parents[0] !== request.merge_head_sha
            || comparison?.base_sha !== request.merge_preflight_base_sha || comparison.head_sha !== request.merge_candidate_pin_sha) return false;
      }
      return (
        pin.tree === request.merge_candidate_tree_sha &&
        pin.parents.join(" ") === mergeParents(request.merge_preflight_base_sha, request.merge_effective_head_sha ?? request.merge_head_sha).join(" ") &&
        (await refs(this.mergeCandidateRef(request.id))) === request.merge_candidate_pin_sha
      );
    } catch {
      return false;
    }
  }

  private mergeCandidateRef(requestId: string): string {
    return `refs/mandible/request-candidates/${requestId}`;
  }

  private async nativeHookPaths(cwd: string, names: readonly string[]): Promise<string[]> {
    const directory = (await childOutput("git", ["rev-parse", "--path-format=absolute", "--git-path", "hooks"], {
      cwd, encoding: "utf8", timeout: 5_000, env: checkoutGitEnv(),
    })).replace(/\n$/, "");
    return names.map(name => join(directory, name));
  }

  private async observedNativeMergeHookPaths(cwd: string | null): Promise<string[] | null> {
    if (!cwd) return null;
    try { return await this.nativeHookPaths(cwd, ["pre-merge-commit", "prepare-commit-msg", "commit-msg"]); }
    catch { return null; }
  }

  private nativeMergeHooksPresent(paths: readonly string[] | null): boolean {
    if (!paths) return true;
    for (const hookPath of paths) {
      try { accessSync(hookPath, fsConstants.X_OK); return true; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "EACCES") return true;
      }
    }
    return false;
  }

  private async hasNativeMergeHooks(cwd: string | null): Promise<boolean> {
    return this.nativeMergeHooksPresent(await this.observedNativeMergeHookPaths(cwd));
  }

  /** The merge commit's author and committer: the operator as Mandible records them, never Git configuration. */
  private operatorCommitIdentity(): { name: string; email: string } {
    const operator = getOperator(this.db);
    if (!operator?.email?.trim()) {
      throw new RequestQueueError("invalid_command", "Set the operator's email in Settings; it is the author of every protected merge. No protected state changed.");
    }
    return { name: operator.display_name, email: operator.email.trim() };
  }

  private async cacheMergeCandidate(request: MandibleRequest): Promise<string | null> {
    if (
      request.type !== "merge" ||
      !request.cwd ||
      !request.merge_candidate_tree_sha ||
      !request.merge_preflight_base_sha ||
      !request.merge_head_sha
    ) return null;
    try {
      const pinSha = (await this.createMergeCandidatePin(request));
      (await childOutput(
        "git",
        ["update-ref", this.mergeCandidateRef(request.id), pinSha, ""],
        {
          cwd: request.cwd,
          timeout: 5_000,
          env: requestGitEnv(),
          stdio: "ignore",
        },
      ));
      return pinSha;
    } catch (error) {
      requestLog("warn", "request_merge_candidate_cache_unavailable", {
        subsystem: "request",
        request_id: request.id,
        error: errorMessage(error) ?? "git object cache failure",
      });
      return null;
    }
  }

  private async createMergeCandidatePin(request: MandibleRequest): Promise<string> {
    if (
      !request.cwd ||
      !request.merge_candidate_tree_sha ||
      !request.merge_preflight_base_sha ||
      !request.merge_head_sha
    ) throw new Error("merge candidate pin inputs are incomplete");
    const env = requestGitEnv();
    (await childOutput("git", ["cat-file", "-e", `${request.merge_candidate_tree_sha}^{tree}`], {
      cwd: request.cwd,
      env,
      timeout: 5_000,
      stdio: "ignore",
    }));
    const pinSha = (await childOutput(
      "git",
      [
        "commit-tree",
        request.merge_candidate_tree_sha,
        ...mergeParents(request.merge_preflight_base_sha, request.merge_effective_head_sha ?? request.merge_head_sha).flatMap((parent) => ["-p", parent]),
        "-m",
        `mandible request candidate pin ${request.id}`,
      ],
      {
        cwd: request.cwd,
        env: {
          ...env,
          GIT_AUTHOR_NAME: "Mandible",
          GIT_AUTHOR_EMAIL: "mandible@localhost",
          GIT_COMMITTER_NAME: "Mandible",
          GIT_COMMITTER_EMAIL: "mandible@localhost",
          GIT_AUTHOR_DATE: "1970-01-01T00:00:00 +0000",
          GIT_COMMITTER_DATE: "1970-01-01T00:00:00 +0000",
        },
        encoding: "utf8",
        timeout: 5_000,
      },
    )).trim();
    if (!GIT_OID_RE.test(pinSha)) throw new Error("git commit-tree did not return a pin commit");
    return pinSha;
  }

  private queueCandidateCleanup(request: MandibleRequest, options: { clearRequestFields?: boolean } = {}): void {
    if (options.clearRequestFields !== false) this.clearMergeCandidateFields(request);
    if (!request.merge_candidate_pin_sha || !this.allowExternalEffects) return;
    void this.runOnCandidateChain(request.id, () => this.dropMergeCandidateInPhase(request))
      .catch(error => requestLog("warn", "request_merge_candidate_cleanup_failed", { subsystem: "request", request_id: request.id, error: errorMessage(error) }));
  }

  private clearMergeCandidateFields(request: MandibleRequest): void {
      if ( !extractAtomicMergeState(request.output).prepared) {
        this.db.prepare(
          `UPDATE requests SET merge_candidate_tree_sha = NULL,
            merge_candidate_pin_sha = NULL, merge_atomic_enabled = 0, updated_at = ? WHERE id = ? AND merge_candidate_pin_sha = ?`,
        ).run(this.now(), request.id, request.merge_candidate_pin_sha);
      }
  }

  private async dropMergeCandidate(request: MandibleRequest, options: { clearRequestFields?: boolean } = {}): Promise<void> {
    if (options.clearRequestFields !== false) this.clearMergeCandidateFields(request);
    await this.runOnCandidateChain(request.id, () => this.dropMergeCandidateInPhase(request));
  }

  private async dropMergeCandidateInPhase(request: MandibleRequest): Promise<void> {
    if (!request.merge_candidate_pin_sha) return;
    // The preview database may contain a pin that belongs to the source repo.
    // A local status change must never remove that source ref or inspect Git.
    if (!this.allowExternalEffects) return;
    try {
      if (request.cwd) {
        (await childOutput(
          "git",
          ["update-ref", "-d", this.mergeCandidateRef(request.id), request.merge_candidate_pin_sha],
          {
            cwd: request.cwd,
            timeout: 5_000,
            env: requestGitEnv(),
            stdio: "ignore",
          },
        ));
      }
    } catch (error) {
      requestLog("warn", "request_merge_candidate_cleanup_failed", {
        subsystem: "request",
        request_id: request.id,
        error: errorMessage(error) ?? String(error),
      });
    }
  }

  private async reviewedCandidateRefMismatch(request: MandibleRequest): Promise<
    { kind: "edit" | "pin" | "base" } | { kind: "head"; head: string | null } | null> {
    if (!request.cwd || !request.base_branch || !request.head_branch) return { kind: "pin" };
    const edit = request.merge_effective_head_sha ? changeEditRef(request.id, request.merge_effective_head_sha) : null;
    const refs = await readCommitRefs(request.cwd, [
      `refs/heads/${request.base_branch}`, `refs/heads/${request.head_branch}`, this.mergeCandidateRef(request.id), ...(edit ? [edit] : []),
    ]);
    const head = provenHead(refs, request);
    if (head === undefined) throw new Error(`The ref read in ${request.cwd} did not list base branch ${request.base_branch}`);
    if (head !== request.merge_head_sha) return { kind: "head", head };
    if (edit && refs.get(edit) !== request.merge_effective_head_sha) return { kind: "edit" };
    if (refs.get(this.mergeCandidateRef(request.id)) !== request.merge_candidate_pin_sha) return { kind: "pin" };
    if (targetRefValue(refs.get(`refs/heads/${request.base_branch}`), request.merge_preflight_base_sha) !== request.merge_preflight_base_sha) return { kind: "base" };
    return null;
  }

  /** Why a pending merge's daemon-owned review refs cannot be approved; a moved head returns the request instead. */
  async reviewCandidateBlocker(request: MandibleRequest): Promise<string | null> {
    if (request.status !== "pending" || !request.merge_candidate_pin_sha || request.type !== "merge" ||
        request.execution_mode === "remote" || !this.externalEffectsAllowed) return null;
    let mismatch: Awaited<ReturnType<RequestQueue["reviewedCandidateRefMismatch"]>>;
    try { mismatch = await this.reviewedCandidateRefMismatch(request); }
    catch { return "The reviewed Git references are unavailable"; }
    switch (mismatch?.kind) {
      case "edit": return "The reviewed edits changed";
      case "pin": return "The reviewed candidate changed";
      case "head": this.returnHeadMoved(request, mismatch.head); return null;
      case "base": return null; // Approval can refresh a base-only change.
      case undefined: return null;
    }
  }

  private async assertReviewedCandidateCurrent(request: MandibleRequest): Promise<void> {
    if (request.type !== "merge" || request.execution_mode === "remote") return;
    const mismatch = await this.reviewedCandidateRefMismatch(request);
    if (mismatch?.kind === "head") {
      if (this.returnHeadMoved(request, mismatch.head)) {
        throw new RequestQueueError("invalid_status", "The head branch moved off the reviewed head; the request returned to its agent.", "returned");
      }
      throw new RequestQueueError("merge_check_failed", "The reviewed head branch moved.");
    }
    if (!await this.mergeCandidatePinIsValid(request)) {
      throw new RequestQueueError("merge_check_failed", "Reviewed candidate pin is no longer available.");
    }
    if (mismatch?.kind === "edit") {
      throw new RequestQueueError("merge_check_failed", "The frozen change edit ref changed during approval.");
    }
    if (mismatch) {
      throw new RequestQueueError("merge_check_failed", "Reviewed base or candidate pin changed during approval.");
    }
  }

  private async canReuseSubmitPreflight(request: MandibleRequest): Promise<boolean> {
    if (request.type !== "merge" || !request.cwd || !request.base_branch) {
      return false;
    }
    if (!request.merge_preflight_base_sha || !request.merge_preflight_queue_fingerprint) {
      return false;
    }
    const currentBaseSha = (await this.resolveTargetHeadForCheck(request.cwd, request.base_branch));
    if (currentBaseSha !== request.merge_preflight_base_sha) {
      return false;
    }
    const currentQueueFingerprint = this.mergeQueueFingerprint(await this.pendingMergeRequestsForCheck({
      repo: request.repo ?? null,
      baseBranch: request.base_branch,
      excludeId: request.id,
    }));
    return currentQueueFingerprint === request.merge_preflight_queue_fingerprint;
  }

  /**
   * Issue 08a5f04 — the reviewed candidate matches current repository state
   * exactly: pinned, base branch unmoved from the preflighted base, and the
   * retained pin commit intact.
   */
  private async mergeCandidateExact(request: MandibleRequest, refs?: CommitRefReader): Promise<boolean> {
    if (!refs) {
      if (!request.cwd || !request.base_branch) return false;
      try {
        const snapshot = (await readCommitRefs(request.cwd, [`refs/heads/${request.base_branch}`, this.mergeCandidateRef(request.id)]));
        refs = ref => snapshot.get(ref) ?? null;
      } catch { return false; }
    }
    return Boolean(
      request.merge_candidate_pin_sha &&
      request.cwd &&
      request.base_branch &&
      request.merge_preflight_base_sha === targetRefValue(await refs(`refs/heads/${request.base_branch}`), request.merge_preflight_base_sha) &&
      (await this.mergeCandidatePinIsValid(request, refs))
    );
  }

  /**
   * `mergeCandidateExact` over refs read without blocking the event loop.
   * Candidate refresh uses it to pass over unchanged candidates; any path that acts on
   * a candidate rechecks it against live refs.
   */
  private async mergeCandidateExactUnblocking(request: MandibleRequest): Promise<boolean> {
    if (!request.cwd || !request.base_branch) return false;
    const refs = await readCommitRefs(request.cwd, [`refs/heads/${request.base_branch}`, this.mergeCandidateRef(request.id)]).catch(() => null);
    return refs !== null && (await this.mergeCandidateExact(request, (ref) => refs.get(ref) ?? null));
  }

  /**
   * Issue 08a5f04 — per-request opt-out that restores strict pin behavior
   * (block on ANY reviewed-input change, including pure base drift) for
   * high-stakes merges. requests has no metadata/flags column today, so
   * persisting a `strict_pin` flag would require a schema migration; the flag
   * is deferred. This seam is the single gate both recompute paths consult,
   * so wiring a persisted flag in later only touches this method.
   */
  private strictPinRequested(request: MandibleRequest): boolean {
    void request;
    return false;
  }

  /**
   * Issue 08a5f04 — re-pin a pending merge's candidate onto the current base
   * when only the base moved, and return the refreshed request. Every other
   * case refuses with merge_check_failed naming the guard (issue 2205073):
   * head drift, an unaccounted base transition, a corrupted retained pin,
   * remote mode, a strict pin, a busy repo execution chain, a conflicting or
   * unavailable preflight, or a failed re-pin (review F4 — never proceed
   * unpinned). `preflight` is the independence report of a caller already
   * serialized on the repo's execution chain; without one the chain must be
   * idle and the preflight runs here.
   */
  private async recomputeStaleCandidate(request: MandibleRequest, trigger: string, preflight?: RequestMergeCheckReport): Promise<MandibleRequest> {
    const finishObservation = this.beginObservation();
    try {
      if (preflight) return (await this.recomputeStaleCandidateInPhase(request, trigger, preflight));
      return await this.reserveRepoAdmission(request, key => {
        if (this.executionChains.has(key)) throw recomputeRefused({ reason: "execution_chain_busy" });
        return this.recomputeStaleCandidateInPhase(request, trigger);
      });
    } finally { finishObservation(); }
  }

  private async recomputeStaleCandidateInPhase(request: MandibleRequest, trigger: string, preflight?: RequestMergeCheckReport): Promise<MandibleRequest> {
    const observed = this.observationToken(request.id, request);
    const refuse: (reason: string, detail?: Record<string, unknown>) => never = (reason, detail) => {
      throw recomputeRefused({ reason, ...(detail ? { detail } : {}) });
    };
    if (this.strictPinRequested(request)) refuse("strict_pin_requested");
    const missing = [
      request.execution_mode === "remote" && "execution_mode=remote",
      request.type !== "merge" && "not a merge request",
      ...(["cwd", "base_branch", "head_branch", "merge_head_sha", "merge_preflight_base_sha", "merge_candidate_pin_sha"] as const)
        .filter((field) => !request[field]),
    ].filter((entry): entry is string => Boolean(entry));
    const { cwd, base_branch: baseBranch, head_branch: headBranch } = request;
    if (missing.length || !cwd || !baseBranch || !headBranch) refuse("not_recomputable_request", { missing });
    // Review F5 — recompute rescues *pure base drift* only: the retained pin
    // must still be exactly the reviewed candidate. A deleted, corrupted, or
    // re-pointed pin is tamper evidence, not drift.
    if (!(await this.mergeCandidatePinIsValid(request))) refuse("retained_candidate_invalid", { pin_sha: request.merge_candidate_pin_sha });
    const currentHead = (await this.resolveBranchHeadForCheck(cwd, headBranch));
    if (currentHead !== request.merge_head_sha) {
      refuse("head_branch_moved", { head_branch: headBranch, reviewed_head: request.merge_head_sha, current_head: currentHead });
    }
    // Never run a preflight against a repo whose execution chain is busy.
    const currentBase = (await this.resolveTargetHeadForCheck(cwd, baseBranch));
    if (!currentBase) refuse("base_head_unresolvable", { base_branch: baseBranch, cwd });
    if (currentBase === request.merge_preflight_base_sha) refuse("base_unchanged", { base_sha: currentBase });
    // Review F1 — the base transition must be accounted for before any
    // recompute (issue 45570ad: on an unprotected target, by ancestry alone).
    const transition = (await this.baseTransitionAccountedFor(request, request.merge_preflight_base_sha!, currentBase));
    if (!transition.accounted) {
      const detail = { old_base: request.merge_preflight_base_sha, new_base: currentBase, ...transition.detail };
      if (transition.protected_target) refuse("base_transition_unaccounted", { ...detail, transition_reason: transition.reason });
      refuse(transition.reason, detail);
    }
    const report = preflight ?? (await this.checkEffectiveMergeIndependence({
      request_id: request.id, repo: request.repo ?? null, base_branch: baseBranch, head_branch: headBranch, cwd,
    }, undefined, EXCLUSIVE_READ));
    if (report.status === "conflict") {
      const conflict = report.conflicts[0];
      const files = conflict?.files.length ? ` (${conflict.files.join(", ")})` : "";
      throw new RequestQueueError(
        "merge_check_failed",
        `Reviewed merge candidate is stale and the recomputed merge conflicts with ${conflict?.scope === "queue" ? `pending request ${conflict.request_id?.slice(0, 8)}` : "the target branch"}${files}. Rebase the branch and resubmit.`,
        undefined,
        report,
      );
    }
    if (report.status !== "clean") refuse("recomputed_preflight_unavailable", { status: report.status, reason: report.reason });
    // Review F1/F6 — the preflight must have run against exactly the base
    // whose transition provenance was just verified.
    if (report.target_head_sha !== currentBase) refuse("base_moved_again", { verified_base: currentBase, preflight_base: report.target_head_sha });
    this.assertObservation(request.id, observed);
    const refreshed = (await this.repinMergeCandidate(request, currentBase, report.queue_fingerprint ?? null));
    requestLog("info", "request_merge_candidate_recomputed", {
      subsystem: "request", request_id: request.id, trigger, base_sha: currentBase, pin_sha: refreshed.merge_candidate_pin_sha,
    });
    return refreshed;
  }

  /**
   * Issue 08a5f04 (review F1) — is the base transition `oldBase..newBase`
   * accounted for?
   *
   * Issue 45570ad — an unprotected target (protection read now) has no
   * history property to attest: anything may land there. Its transition is
   * accounted for when `oldBase` is an ancestor of `newBase`; with the
   * recompute's head, preflight and pin guards, that bounds the re-pinned
   * merge to the reviewed head's commits. Otherwise `base_not_descendant`.
   *
   * A protected target's transition is fully accounted for by recorded
   * Mandible landings and by the owner's protection signature. Verified, all of:
   *  1. `newBase` is reachable from `oldBase` along first parents only: the
   *     first-parent chain from `newBase` ends exactly at `oldBase`, with at
   *     most MAX_BASE_TRANSITION_COMMITS commits above the signed tips (this
   *     subsumes the ancestor check and refuses history rewrites and
   *     merged-away bases).
   *  2. A chain commit at or below a tip signed when the branch was protected
   *     (issue 2ee4a7a) is history the owner protected and needs nothing more.
   *     Every other commit on that chain is a two-parent merge commit recorded by a
   *     distinct successfully completed merge request for this repo and
   *     base branch, or a one-parent commit recorded by a completed direct
   *     commit (issue a7cc881) — matched against non-forgeable recorded provenance
   *     (recordedMergeCommitSha: structured signature evidence, or the
   *     lifecycle-locked single-occurrence output marker for legacy rows),
   *     with duplicate SHA claims across requests refused as reuse — and the
   *     commit's second parent is exactly that request's reviewed
   *     `merge_head_sha`.
   *  3. Every such commit is the approved merge of that request
   *     (verifyApprovedMerge): the commit its approval signed, verifying
   *     against the approving credential.
   *
   * Anything else — non-descendant rewrites, unrecorded direct commits to the
   * protected branch, unsigned or unrecorded merges (including legacy multi-source
   * merge transitions, whose intermediate commits have no per-commit record),
   * or transitions longer than the cap — returns false and keeps the strict
   * requeue error.
   */
  private async baseTransitionAccountedFor(
    request: MandibleRequest,
    oldBase: string,
    newBase: string,
  ): Promise<BaseTransitionResult> {
    const cwd = request.cwd;
    const baseBranch = request.base_branch;
    // Issue 2205073 — the reason and its context are returned, not only
    // logged, so the approval error can name the guard and the human fix.
    const protectedTarget = this.mergeGated(request, false);
    const refuse = (reason: string, extra: Record<string, unknown> = {}): BaseTransitionResult => {
      requestLog("warn", "request_merge_base_transition_unaccounted", {
        subsystem: "request",
        request_id: request.id,
        old_base: oldBase,
        new_base: newBase,
        protected_target: protectedTarget,
        reason,
        ...extra,
      });
      return { accounted: false, protected_target: protectedTarget, reason, detail: extra };
    };
    if (!cwd || !baseBranch) {
      return refuse("missing_repo_context");
    }
    if (!protectedTarget) {
      if (isUnbornBase(oldBase)) return refuse("reviewed_base_unborn", { base_branch: baseBranch });
      const ancestry = await gitIsAncestor(cwd, oldBase, newBase);
      if (!ancestry.ok) return refuse("base_history_unresolvable", { base_branch: baseBranch, error: ancestry.error });
      return ancestry.value ? { accounted: true } : refuse("base_not_descendant", { base_branch: baseBranch });
    }
    const git = async (args: string[]): Promise<string> => (await childOutput("git", args, {
      cwd,
      encoding: "utf8",
      env: historyGitEnv({ ...process.env, GIT_OPTIONAL_LOCKS: "0" }),
    })).trim();
    let chainParents: string[][];
    let aboveTips: Set<string>;
    try {
      chainParents = (await git(["rev-list", "--first-parent", "--parents", newBase, "--not", oldBase]))
        .split("\n").filter(Boolean).map((line) => line.split(" "));
      // Issue 2ee4a7a — chain commits at or below a tip the owner signed when
      // protecting the branch are history the owner protected.
      const tips = await heldCommits(cwd, coverageProtection(this.coverage(request))?.tips ?? []);
      aboveTips = new Set(tips.length
        ? (await git(["rev-list", "--first-parent", newBase, "--not", oldBase, ...tips])).split(/\s+/).filter(Boolean)
        : chainParents.map(([sha]) => sha!));
    } catch {
      return refuse("first_parent_chain_unresolvable");
    }
    const chain = chainParents.map(([sha]) => sha!);
    if (chain.length === 0) {
      return refuse("empty_transition");
    }
    if (aboveTips.size > MAX_BASE_TRANSITION_COMMITS) {
      return refuse("transition_too_long", { commits: aboveTips.size });
    }
    if (chain[0] !== newBase) {
      return refuse("first_parent_chain_mismatch");
    }
    const { recorded, reused, assertCurrent } = await this.recordedQueueMerges(request);
    for (let index = 0; index < chain.length; index += 1) {
      const commit = chain[index]!;
      const expectedFirstParent = chain[index + 1] ?? oldBase;
      if (!aboveTips.has(commit)) {
        if (chainParents[index]![1] !== expectedFirstParent) return refuse("first_parent_chain_broken", { commit });
        continue;
      }
      let parents: string[];
      try {
        parents = [...(await readGitCommitFacts(cwd, commit, { timeout: 5_000, env: requestGitEnv() })).parents];
      } catch {
        return refuse("parents_unresolvable", { commit });
      }
      // Review F1 — exactly two parents for a queue merge. The previous ^1/^2
      // probes would have accepted an octopus merge whose extra parents
      // smuggle unreviewed history. Exactly one for the operator's recorded
      // direct commit (issue a7cc881); any other 1-parent commit is refused.
      const record = recorded.get(commit);
      const directCommit = record?.type === "commit";
      if (parents.length !== (directCommit ? 1 : 2)) {
        return refuse("not_a_two_parent_merge", { commit, parent_count: parents.length });
      }
      if (parents[0] !== expectedFirstParent) {
        return refuse("first_parent_chain_broken", { commit });
      }
      if (reused.has(commit)) {
        return refuse("merge_provenance_reused", { commit });
      }
      if (!record) {
        return refuse("commit_not_a_recorded_queue_merge", { commit });
      }
      if (!directCommit && !record.merge_head_sha) {
        return refuse("recorded_merge_missing_reviewed_head", {
          commit,
          recorded_request_id: record.id,
        });
      }
      if (!directCommit && parents[1] !== (record.merge_effective_head_sha ?? record.merge_head_sha)) {
        return refuse("merge_second_parent_not_reviewed_head", {
          commit,
          recorded_request_id: record.id,
        });
      }
      // Review F1 — the signature must verify specifically against a signing
      // credential of the user who approved the matched request that counted
      // when the merge was recorded, not any registered credential. A recorded merge without an approving user
      // cannot qualify.
      if (!record.approved_by_user_id) {
        return refuse("recorded_merge_missing_approver", {
          commit,
          recorded_request_id: record.id,
        });
      }
      const signature = (await verifyApprovedMerge(this.db, cwd, record, commit, record.resolved_at ?? null));
      if (!signature.verified) {
        return refuse("signature_not_authorized", {
          commit,
          recorded_request_id: record.id,
          signature_reason: signature.reason,
          // Issue 2205073 — the fingerprint is the actionable half: it names
          // the key the operator must register as a signing credential.
          signature_fingerprint: signature.fingerprint,
        });
      }
    }
    assertCurrent();
    return { accounted: true };
  }

  /**
   * Recorded evidence: completed successful queue merges and operator direct
   * commits into the request's repo and base branch, keyed by the commit their
   * execution recorded
   * (recordedMergeCommitSha — structured signature evidence preferred, with
   * the hardened output marker as legacy fallback). A merge SHA claimed by
   * more than one completed request is reuse/forgery evidence: it is moved to
   * `reused` and never counts as recorded (review F1).
   */
  private async recordedQueueMerges(request: MandibleRequest): Promise<{ recorded: Map<string, MandibleRequest>; reused: Set<string>; assertCurrent(): void }> {
    const read = () => this.db.prepare(
      "SELECT * FROM requests WHERE type IN ('merge', 'commit') AND status = 'completed' AND exit_code = 0 AND base_branch = ? AND id != ? ORDER BY id",
    ).all(request.base_branch, request.id) as Record<string, unknown>[];
    const decision = (rows: Record<string, unknown>[]) => JSON.stringify(rows.map(raw => {
      const row = mapRow(raw);
      const evidence = row.execution_evidence_id ? getAttributionEvidence(this.db, row.execution_evidence_id) : null;
      return [row.id, row.type, row.status, row.exit_code, row.base_branch, row.repo, row.cwd, row.target_repo_root,
        row.merge_head_sha, row.approved_by_user_id, row.resolved_at, row.execution_evidence_id,
        evidence?.evidence_method ?? null, evidence?.details.commit_sha ?? null, this.recordedMergeCommitSha(row)];
    }));
    const completedRows = read();
    const snapshot = decision(completedRows);
    const observed = this.observationToken(request.id, request);
    const identity = await observeRepoIdentities(this.db, [request.repo, ...completedRows.map(row => row.repo as string | null)], [], this.phaseAbort.signal);
    const assertCurrent = () => {
      identity.assertCurrent();
      this.assertObservation(request.id, observed);
      if (decision(read()) !== snapshot) throw new RepoIdentityReadSetChanged("Recorded merge evidence changed during identity observation");
    };
    assertCurrent();
    const repoKeys = identity.keysForRef(request.repo);
    const recorded = new Map<string, MandibleRequest>();
    const reused = new Set<string>();
    for (const row of completedRows.map((raw) => mapRow(raw))) {
      if (request.repo) {
        if (!this.repoRefsMatch(request.repo, repoKeys, row.repo ?? null, identity)) continue;
      } else if (row.cwd !== request.cwd && row.target_repo_root !== request.cwd) {
        continue;
      }
      const mergeSha = this.recordedMergeCommitSha(row);
      if (!mergeSha) continue;
      if (recorded.has(mergeSha)) {
        reused.add(mergeSha);
        continue;
      }
      recorded.set(mergeSha, row);
    }
    for (const sha of reused) recorded.delete(sha);
    return { recorded, reused, assertCurrent };
  }

  /**
   * Issue 117ba80 — the request's latest protected-base audit, or null when
   * none has run or the target is not protected now (issue 45570ad).
   */
  baseAuditForRequest(request: MergeTarget & Pick<MandibleRequest, "id">): ProtectedBaseAudit | null {
    return protectedBaseAuditFor(this.db, request, target => this.coverage(target));
  }

  /**
   * Issue 60e5e03 — a pending merge's target protection, and the target's work repository when it is a registered
   * checkout, so the request page can point at a branch whose protection is not confirmed. Null for anything else.
   */
  baseCoverageForRequest(request: MandibleRequest): { kind: BranchCoverage["kind"]; repo: string | null } | null {
    if (request.type !== "merge" || request.status !== "pending" || !request.base_branch) return null;
    const root = request.target_repo_root ?? request.cwd;
    const repo = root
      ? this.db.prepare(`SELECT w.id FROM ledger_project_checkouts c JOIN work_repos w ON w.root = c.root
          WHERE c.root = ? AND w.excluded = 0`).get(root) as { id: string } | undefined
      : undefined;
    return { kind: this.coverage(request).kind, repo: repo?.id ?? null };
  }

  /**
   * Issue 117ba80 — audit the request's current protected base and store the
   * result on the request. Called only where Mandible has just read that base:
   * submission, candidate refresh, and approval. Null when the request has no
   * local reviewed base to audit, or its target is not protected (issue
   * 45570ad: an unprotected branch has no history property to audit).
   */
  private async refreshBaseAudit(request: MandibleRequest, announce = true): Promise<ProtectedBaseAudit | null> {
    if (!this.allowExternalEffects || request.execution_mode === "remote" || request.type !== "merge" ||
      !request.cwd || !request.base_branch || !request.merge_preflight_base_sha) return null;
    const coverage = this.coverage(request);
    if (!this.mergeGated(request, false, coverage)) return null;
    const observed = this.observationToken(request.id, request);
    const evidence = await this.recordedQueueMerges(request);
    const recordedMerges = new Map(
      [...evidence.recorded].map(([sha, row]) => [sha, { request_id: row.id, resolved_at: row.resolved_at ?? 0 }]),
    );
    const audit = (await auditProtectedBase(this.db, {
      cwd: request.cwd, baseSha: request.merge_preflight_base_sha, recordedMerges, now: this.now(),
      protection: coverageProtection(coverage),
      isApprovedMerge: async (sha) => {
        const record = evidence.recorded.get(sha)!;
        return (await verifyApprovedMerge(this.db, request.cwd, record, sha, record.resolved_at ?? null)).verified;
      },
    }));
    this.assertObservation(request.id, observed);
    evidence.assertCurrent();
    saveProtectedBaseAudit(this.db, request.id, audit);
    if (announce) this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request: { ...request, base_audit: audit } } });
    if (audit.status === "unexpected" || audit.status === "error") {
      requestLog("warn", "request_protected_base_audit", {
        subsystem: "request", request_id: request.id, base_sha: audit.base_sha, status: audit.status,
        unexpected: audit.unexpected.map((commit) => commit.sha), missing_merges: audit.missing_merges.map((merge) => merge.sha), error: audit.error,
      });
    }
    return audit;
  }

  /**
   * Issue 117ba80 — execution never relies on a base audit the approver was
   * not shown. The reviewed candidate binds its base, and cli/request-land.sh
   * refuses to merge onto any other, so a base whose audit was stored before
   * this approval began needs no further check: its findings were on the
   * request. When approval itself established or moved the base, the base is
   * audited now and any finding not already shown refuses with their counts.
   * The refusal stores and announces the audit, so the operator sees the list
   * on the request and decides by approving again.
   */
  private async assertBaseAuditShown(request: MandibleRequest, shown: ProtectedBaseAudit | null): Promise<void> {
    if (shown && shown.base_sha === request.merge_preflight_base_sha) return;
    const current = (await this.refreshBaseAudit(request));
    if (!current) return;
    const unseen = unseenBaseAuditFindings(shown, current);
    if (unseen.unexpected.length === 0 && unseen.missing_merges.length === 0) return;
    throw new RequestQueueError(
      "merge_check_failed",
      `Protected ${request.base_branch} has history this approval had not shown: ${summarizeBaseAuditFindings(unseen)}. ` +
        "Review the base history on the request and approve again to proceed. No protected state changed.",
    );
  }

  /**
   * Issue 08a5f04 (review F1) — the merge commit a completed successful queue
   * merge recorded, from non-forgeable sources only. Prefers the immutable
   * `credential_signature` attribution-evidence row written at finalization
   * (attachSuccessfulSignatureEvidence stores `details.commit_sha` in the
   * insert-only attribution_evidence table); when that structured record
   * exists it is authoritative — an invalid or missing SHA there yields null
   * rather than falling back. Rows finalized before structured signature
   * evidence existed fall back to the hardened single-occurrence
   * MANDIBLE_MERGE_RESULT marker, which is trustworthy because output/result
   * writes are lifecycle-locked to executing requests.
   */
  private recordedMergeCommitSha(row: MandibleRequest): string | null {
    if (row.execution_evidence_id) {
      const evidence = getAttributionEvidence(this.db, row.execution_evidence_id);
      if (evidence?.evidence_method === "credential_signature") {
        const sha = evidence.details.commit_sha;
        return isValidCommitSha(sha) ? sha : null;
      }
    }
    return extractSuccessfulMergeCommitSha(row.output);
  }

  /**
   * Issue 08a5f04 — recompute and re-pin a merge candidate against the current
   * base. Fully synchronous (no awaits): callers rely on the sequence being
   * atomic with respect to the event loop.
   *
   * Fail-closed ordering (review F4): the replacement pin commit is created
   * *before* any recorded state changes, the retained candidate ref is then
   * swapped old → new with a compare-and-swap, and only then are the preflight
   * fields and pin updated in a single statement. Any failure leaves the
   * previous (strictly blocking) pin state fully intact, and throws the
   * strict requeue error naming the pin failure, so a previously-pinned
   * request can never proceed unpinned.
   */
  private async repinMergeCandidate(request: MandibleRequest, targetHeadSha: string, queueFingerprint: string | null): Promise<MandibleRequest> {
    const observed = this.observationToken(request.id, request);
    const refreshed = await this.runOnCandidateChain(request.id, () => {
      this.assertObservation(request.id, observed);
      return this.repinMergeCandidateInPhase(request, targetHeadSha, queueFingerprint);
    });
    await this.startCandidateAcceptanceAutomatically(request.id);
    await this.refreshBaseAudit(refreshed);
    return this.requireRequest(request.id);
  }

  private async collectFrozenChangeReport(root: string, base: string, requester: string, edit: string, candidate: string) {
    const comparison = { base_sha: base, head_sha: candidate,
      merge_base_sha: isUnbornBase(base) ? await baseTree(root, base) : base };
    const [inventory, edited] = await Promise.all([
      collectRequestMergeReview(root, comparison),
      collectRequestMergeReview(root, { base_sha: requester, merge_base_sha: requester, head_sha: edit }),
    ]);
    if (!inventory.ok) throw new RequestQueueError("merge_check_failed", inventory.error.message);
    if (!edited.ok) throw new RequestQueueError("merge_check_failed", edited.error.message);
    const edits = new Set(edited.value.report.files.flatMap(file => file.new_path ?? []));
    const report = inventory.value.report;
    const shownPaths = new Set(report.files.flatMap(file => [file.old_path, file.new_path]));
    if ([...edits].some(path => !shownPaths.has(path))) {
      const moves = await collectRequestMergeReview(root, { base_sha: edit, merge_base_sha: edit, head_sha: candidate });
      if (!moves.ok) throw new RequestQueueError("merge_check_failed", moves.error.message);
      for (const file of moves.value.report.files) {
        if (file.change_kind === "renamed" && file.old_path && file.new_path && edits.has(file.old_path)) edits.add(file.new_path);
      }
    }
    for (const file of report.files) {
      if ((file.new_path && edits.has(file.new_path)) || (file.old_path && edits.has(file.old_path))) file.operator_edited = true;
    }
    return report;
  }

  private async repinMergeCandidateInPhase(
    request: MandibleRequest, targetHeadSha: string, queueFingerprint: string | null,
    freeze?: { context: ApprovalExecutionContext; effectiveHead: string; actor: RequestLifecycleActor; generation: number; freezeSubmission(): string },
  ): Promise<MandibleRequest> {
    const observed = this.observationToken(request.id, request);
    const fail = (reason: string): never => {
      requestLog("warn", "request_merge_candidate_repin_failed", {
        subsystem: "request", request_id: request.id, base_sha: targetHeadSha, reason,
      });
      throw recomputeRefused({ reason: "repin_failed", detail: { repin_reason: reason } });
    };
    const context = { cwd: request.cwd, target_repo_root: request.target_repo_root, repo: request.repo, ...freeze?.context };
    const { cwd, target_repo_root: root } = context;
    const { merge_head_sha: requesterHead, merge_candidate_pin_sha: priorPin } = request;
    if (!cwd || !requesterHead || !priorPin) return fail("missing_repin_inputs");
    const priorSnapshot = this.currentLifecycleSnapshot(request.id);
    const frozenHead = freeze?.effectiveHead ?? request.merge_effective_head_sha ?? null;
    if (frozenHead && !root) return fail("missing_review_object_store");
    const effectiveHead = frozenHead ?? requesterHead;
    const editRef = frozenHead ? changeEditRef(request.id, frozenHead) : null;
    const priorHead = request.merge_effective_head_sha;
    const priorEditRef = priorHead && priorHead !== frozenHead ? changeEditRef(request.id, priorHead) : null;
    this.assertPublication(request, undefined, targetHeadSha);
    const candidate = await this.mergeTree(cwd, targetHeadSha, effectiveHead);
    if (candidate.status !== "clean" || !candidate.tree) return fail(candidate.message);
    this.assertPublication({ ...request, merge_candidate_tree_sha: candidate.tree }, undefined, targetHeadSha);
    let pinSha: string;
    try {
      pinSha = await this.createMergeCandidatePin({
        ...request, cwd, merge_effective_head_sha: frozenHead, merge_preflight_base_sha: targetHeadSha,
        merge_candidate_tree_sha: candidate.tree,
      });
    } catch (error) {
      return fail(errorMessage(error) ?? "pin_commit_creation_failed");
    }
    const frozenReport = frozenHead && root
      ? await this.collectFrozenChangeReport(root, targetHeadSha, requesterHead, frozenHead, pinSha)
      : null;
    const narrative = frozenReport && root && request.narrative && request.change_report
      ? await carryRequestNarrative(root, request.narrative, request.change_report, frozenReport) : null;
    const retained = frozenReport?.comparison;
    let swapped = false;
    let retainedRevision = false;
    const candidateRef = this.mergeCandidateRef(request.id);
    const sourceRef = `refs/heads/${request.head_branch}`;
    const baseRef = `refs/heads/${request.base_branch}`;
    const git = (args: string[], input?: string) => childOutput("git", args, { cwd, input, env: requestGitEnv(), timeout: 5_000 });
    try {
      if (retained && root) {
        retainedRevision = await retainReviewRevision(root, request.id, retained);
      }
      await git(["update-ref", "--stdin"], [
        `verify ${baseRef} ${targetHeadSha}`, `verify ${sourceRef} ${requesterHead}`,
        ...(editRef ? [`verify ${editRef} ${frozenHead}`] : []),
        ...(priorEditRef ? [`verify ${priorEditRef} ${priorHead}`] : []),
        `update ${candidateRef} ${pinSha} ${priorPin}`,
      ].join("\n") + "\n");
      swapped = true;
      this.db.transaction(() => {
        this.assertObservation(request.id, observed);
        if (this.currentLifecycleSnapshot(request.id) !== priorSnapshot) {
          throw new RequestQueueError("lifecycle_conflict", "Request changed during candidate refresh.");
        }
        const submission = freeze?.freezeSubmission();
        const at = this.now();
        const changed = this.db.prepare(
          `UPDATE requests SET merge_preflight_base_sha = ?,
            merge_preflight_queue_fingerprint = ?, merge_candidate_tree_sha = ?,
            merge_candidate_pin_sha = ?, merge_atomic_enabled = 0,
            merge_effective_head_sha = ?, frozen_change_report_json = ?, effective_narrative = ?, cwd = ?, target_repo_root = ?, repo = ?,
            updated_at = ? WHERE id = ? AND status = 'pending' AND merge_candidate_pin_sha = ?`,
        ).run(targetHeadSha, queueFingerprint, candidate.tree, pinSha, frozenHead,
          frozenReport ? JSON.stringify(frozenReport) : null, narrative, cwd, root, context.repo ?? null, at, request.id, priorPin);
        if (changed.changes !== 1) throw new RequestQueueError("lifecycle_conflict", "Request changed during candidate refresh.");
        if (narrative !== null) {
          this.db.prepare("INSERT INTO request_narrative_revisions (request_id, sha256, narrative) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
            .run(request.id, requestSnapshotDigest(narrative), narrative);
        }
        this.appendLifecycleEvent({
          requestId: request.id, eventType: "revised", priorStatus: "pending",
          nextStatus: "pending", actor: freeze?.actor ?? systemAction(), priorSnapshot,
          reason: freeze ? "Operator edits frozen for review." : "Derived merge candidate refreshed after a verified protected-base advance.",
          reviewSubmissionId: submission, custodyGeneration: freeze?.generation, occurredAt: at,
        });
      })();
    } catch (error) {
      try {
        if (swapped) await git(["update-ref", candidateRef, priorPin, pinSha]);
        if (retained && retainedRevision && root) await releaseUnpublishedReviewRevision(root, request.id, retained);
      } catch {
        requestLog("error", "request_merge_candidate_ref_rollback_failed", {
          subsystem: "request", request_id: request.id, pin_sha: pinSha,
        });
      }
      if (error instanceof RequestQueueError) throw error;
      return fail(errorMessage(error) ?? "candidate_snapshot_write_failed");
    }
    this.broadcast({ event: DOMAIN_EVENTS.REQUEST_LIFECYCLE, data: { request_id: request.id, lifecycle: "revised" } });
    return this.requireRequest(request.id);
  }

  /**
   * Resolves once nothing runs on the request's repo chain. Synchronous work
   * right after it cannot interleave with a merge execution or revalidation.
   */
  /**
   * Issue 08a5f04 — run work on a repo's execution chain. Guarantees per-repo
   * serialization with merge executions and other chained work: the task
   * starts only after everything previously chained for the repo settles, and
   * later executions chain behind it.
   */
  private runOnRepoChain<T>(chainKey: string, task: () => Promise<T>): Promise<T> {
    this.assertRepoExecutionCertain(chainKey);
    this.countChainTurn(chainKey);
    return this.runOnChain(this.executionChains, chainKey, task);
  }

  private assertRepoExecutionCertain(chainKey: string): void {
    const uncertain = this.uncertainRepoExecutions.get(chainKey);
    if (uncertain) throw new RequestQueueError("invalid_status", `Execution termination for request ${uncertain} is unproven; repository execution remains fenced.`);
  }

  private async assertRequestRepoExecutionCertain(request: MandibleRequest): Promise<void> {
    if (!this.uncertainRepoExecutions.size) return;
    const key = await canonicalRepoKeyForPath(request.target_repo_root ?? request.cwd, this.phaseAbort.signal) ?? RequestQueue.UNRESOLVED_CHAIN_KEY;
    this.assertRepoExecutionCertain(key);
  }

  private runOnCandidateChain<T>(requestId: string, task: () => Promise<T>): Promise<T> {
    return this.runOnChain(this.candidateChains, requestId, task);
  }

  private runOnChain<T>(chains: Map<string, Promise<void>>, key: string, task: () => Promise<T>): Promise<T> {
    const stopped = () => new RequestQueueError("invalid_status", "Request queue is disposing.");
    if (this.disposed) return Promise.reject(stopped());
    const prior = chains.get(key) ?? Promise.resolve();
    const run = new Promise<T>((resolve, reject) => {
      const cancel = () => reject(stopped());
      this.phaseAbort.signal.addEventListener("abort", cancel, { once: true });
      void prior.catch(() => undefined).then(() => {
        this.phaseAbort.signal.removeEventListener("abort", cancel);
        if (this.disposed) { reject(stopped()); return; }
        try { void task().then(resolve, reject); }
        catch (error) { reject(error); }
      });
    });
    const tail = run.then(() => undefined, () => undefined);
    chains.set(key, tail);
    this.phaseRuns.add(run);
    void tail.then(() => {
      this.phaseRuns.delete(run);
      if (chains.get(key) === tail) chains.delete(key);
    });
    return run;
  }

  private ensureSuccessfulExecutionEvidence(request: MandibleRequest): MandibleRequest {
    if (request.type !== "merge" || request.execution_evidence_id) return request;
    // Rows predating v109 remain untouched and retain their legacy system-only
    // completion attribution.
    if (!request.requested_by_user_id) return request;
    if (!request.approved_by_user_id) {
      throw new Error("Attributed merge completed without an approving user.");
    }
    throw new Error("Manual execution requires the approval's retained signature evidence.");
  }

  private finalizationAttribution(request: MandibleRequest): AttributionContext {
    if (!request.execution_evidence_id) {
      if (request.requested_by_user_id && request.type === "merge") {
        throw new Error("Attributed merge finalization requires execution evidence.");
      }
      const legacy = systemAction();
      if (request.approved_by_user_id) legacy.authorizer_user_id = request.approved_by_user_id;
      return legacy;
    }
    const authorizer = this.mergeAuthorizer(request);
    if (!authorizer) {
      throw new Error("Request execution evidence is missing its authorizing user.");
    }
    const evidence = getAttributionEvidence(this.db, request.execution_evidence_id);
    if (!evidence) {
      throw new Error(`Request execution evidence '${request.execution_evidence_id}' is missing.`);
    }
    assertEvidenceMethod(evidence.evidence_method);
    if (evidence.details.authorizer_user_id !== authorizer) {
      throw new Error("Request execution evidence authorizer does not match the request.");
    }
    return {
      user_id: systemAction().user_id,
      evidence_method: evidence.evidence_method,
      evidence_id: evidence.id,
      authorizer_user_id: authorizer,
    };
  }

  private requirePendingReview(id: string): MandibleRequest {
    const request = this.requireRequest(id);
    if (request.status !== "pending" || request.expires_at <= this.now()) {
      throw new RequestQueueError("invalid_status", "Only a pending request can be reviewed.", request.status);
    }
    return request;
  }

  async annotateRequestReview(id: string, actor: RequestLifecycleActor, input: {
    expected_revision: number; expected_custody_generation: number; document_binding_id: string;
    mutation: ReviewAnnotationMutation;
  }): Promise<string> {
    const request = this.requirePendingReview(id);
    const round = requestReviewRound(request);
    const binding = round.bindings.find(candidate => candidate.id === input.document_binding_id);
    if (!binding) throw new RequestQueueError("lifecycle_conflict", "The reviewed document changed. Refresh and select the text again.");
    const source = input.mutation.operation === "set" ? await readRequestReviewSource(this.db, request.target_repo_root, binding.source) : "";
    if (source === null) throw new RequestQueueError("not_found", "The reviewed text is unavailable.");
    return this.db.transaction(() => {
      const current = this.requirePendingReview(request.id);
      this.requireRequestCustody(current, actor, input.expected_revision, input.expected_custody_generation);
      if (round.id !== requestReviewRound(current).id) throw new RequestQueueError("lifecycle_conflict", "The reviewed document changed.");
      ensureRequestReviewRound(this.db, round);
      const event = appendReviewAnnotation(this.db, { roundId: round.id, owner: round.owner, actorUserId: actor.user_id }, {
        id: binding.id, source,
        ...(binding.source.kind === "request_file" && binding.source.format === "lines" ? { rangeKind: "lines" as const } : {}),
      }, input.mutation, this.now());
      if (!event.ok) throw new RequestQueueError("lifecycle_conflict", `The annotation could not be saved (${event.reason}).`);
      return event.id;
    })();
  }

  answerRequestNarrative(id: string, actor: RequestLifecycleActor, input: {
    expected_revision: number; expected_custody_generation: number; round_id: string;
    directive_key: string; mutation: NarrativeAnswerMutation;
  }): string {
    const { eventId, requestId } = this.db.transaction(() => {
      const request = this.requirePendingReview(id);
      this.requireRequestCustody(request, actor, input.expected_revision, input.expected_custody_generation);
      const round = requestReviewRound(request);
      if (round.id !== input.round_id) throw new RequestQueueError("lifecycle_conflict", "The reviewed document changed.");
      ensureRequestReviewRound(this.db, round);
      return { requestId: request.id,
        eventId: appendRequestNarrativeAnswer(this.db, request, round, actor.user_id, input.directive_key, input.mutation, this.now()) };
    })();
    this.broadcast({ event: DOMAIN_EVENTS.REQUEST_REVIEW_UPDATED, data: { request_id: requestId } });
    return eventId;
  }

  async mutateRequestReviewDraft(id: string, actor: RequestLifecycleActor, input: {
    expected_revision: number; expected_custody_generation: number; round_id: string;
    path: string; expected_generation: number; mutation: ReviewDraftMutation;
  }): Promise<RequestReviewDraft> {
    const request = this.requirePendingReview(id);
    this.requireRequestCustody(request, actor, input.expected_revision, input.expected_custody_generation);
    const source = await readEditFile(request, input.path);
    return this.db.transaction(() => {
      const current = this.requirePendingReview(request.id);
      this.requireRequestCustody(current, actor, input.expected_revision, input.expected_custody_generation);
      const round = requestReviewRound(current);
      if (round.id !== input.round_id) throw new RequestQueueError("lifecycle_conflict", "The reviewed documents changed.");
      const saved = mutateRequestDraft(this.db, request.id, actor.user_id, input.path, input.expected_generation,
        source?.pair.after.contents ?? null, input.mutation);
      if (!saved.ok) throw new RequestQueueError("lifecycle_conflict", saved.reason);
      return saved.draft;
    })();
  }

  private readReviewFreezeSnapshot(id: string, actor: RequestLifecycleActor, input: ReviewFreezeInput) {
    const request = this.requirePendingReview(id);
    const authorized = this.requireRequestCustody(request, actor, input.expected_revision, input.expected_custody_generation);
    const round = requestReviewRound(request);
    if (round.id !== input.round_id) throw new RequestQueueError("lifecycle_conflict", "The reviewed documents changed. Review them again.");
    const drafts = requestDrafts(this.db, request.id, actor.user_id);
    if (!matchesDraftSnapshot(drafts, input.draft_snapshot ?? [])) {
      throw new RequestQueueError("lifecycle_conflict", "The review drafts changed. Review them again.");
    }
    return { request, round, drafts, actor: authorized.actor };
  }

  private frozenRequestChangeEdit(request: MandibleRequest) {
    if (!request.merge_effective_head_sha) return null;
    const edit = this.db.prepare("SELECT * FROM request_review_change_edits WHERE request_id = ? AND commit_sha = ?")
      .get(request.id, request.merge_effective_head_sha) as ReviewChangeEdit | undefined;
    if (!edit || edit.parent_sha !== request.merge_head_sha || edit.ref !== changeEditRef(request.id, request.merge_effective_head_sha)) {
      throw new RequestQueueError("lifecycle_conflict", "The frozen change edit is unavailable.");
    }
    return edit;
  }

  /**
   * The submission a request's lifecycle event freezes, prepared without
   * writing: the operator's review as `review` names it. A refusal is a
   * lifecycle conflict.
   */
  private prepareRequestSubmission(
    request: MandibleRequest, userId: string, review: ReviewDecisionInput, changeEdit: ReviewChangeEdit | null,
  ): PreparedRequestSubmission {
    const round = requestReviewRound(request);
    if (round.id !== review.round_id) throw new RequestQueueError("lifecycle_conflict", "The reviewed documents changed.");
    ensureRequestReviewRound(this.db, round);
    const prior = this.db.prepare("SELECT id FROM briefing_submissions WHERE round_id = ? AND actor_user_id = ? ORDER BY ordinal DESC LIMIT 1")
      .get(round.id, userId) as { id: string } | undefined;
    const actor = { roundId: round.id, owner: round.owner, actorUserId: userId };
    const input = {
      annotationEventIds: review.annotation_event_ids,
      answers: requestNarrativeAnswerMembers(this.db, request, round, userId, review.answer_event_ids ?? []),
      comparisonTargets: round.bindings.map(binding => ({ document_binding_id: binding.id, target: binding.comparison_target })),
      supersedesSubmissionId: prior?.id ?? null, changeEdit,
    };
    const prepared = prepareReviewSubmission(this.db, actor, input);
    if (!prepared.ok) throw new RequestQueueError("lifecycle_conflict", `The review could not be submitted (${prepared.reason}).`);
    return { actor, input, content: prepared.content };
  }

  /** What a signed outcome decides about the request's current revision. */
  private requestDecision(request: MandibleRequest, outcome: SubmissionOutcome, proofDigest = this.reviewApprovalProof(request)): SubmissionDecision {
    return {
      owner: { kind: "request_revision", auth_request_id: request.id, lifecycle_revision: this.lifecycleRevision(request.id)!, proof_digest: proofDigest },
      outcome,
    };
  }

  /** Insert a prepared request submission in the caller's write transaction; a changed review refuses as a lifecycle conflict. */
  private commitRequestSubmission(prepared: PreparedRequestSubmission, attestation: SubmissionAttestationClaim): string {
    const frozen = commitReviewSubmission(this.db, prepared.actor, prepared.input, prepared.content, attestation, this.now());
    if (!frozen.ok) throw new RequestQueueError("lifecycle_conflict", `The review changed before it was recorded (${frozen.reason}). Review it again.`);
    return frozen.submission.submission_id;
  }

  private async assertFrozenDraftBytes(request: MandibleRequest, drafts: readonly RequestReviewDraft[], editSha: string): Promise<void> {
    if (!request.merge_effective_head_sha) return;
    const root = request.target_repo_root!;
    const merged = await this.mergeTree(root, request.merge_preflight_base_sha!, editSha);
    if (merged.status !== "clean" || !merged.tree) throw new RequestQueueError("lifecycle_conflict", "The new review edits conflict with the protected base.");
    for (const draft of drafts) {
      if (draft.text === null) continue;
      const file = await readChangeEditFile(root, merged.tree, draft.path);
      if (file?.text !== draft.text) throw new RequestQueueError("lifecycle_conflict", `The new review draft for ${draft.path} overlaps the protected base.`);
    }
  }

  async freezeRequestReview(id: string, actor: RequestLifecycleActor, input: ReviewFreezeInput): Promise<MandibleRequest> {
    const finishObservation = this.beginObservation();
    try {
      this.requireExternalEffects("Review change-edit preparation");
      const { request, drafts, actor: lifecycleActor } = this.readReviewFreezeSnapshot(id, actor, input);
      if (request.type !== "merge" || request.execution_mode === "remote" ||
          !request.cwd || !request.base_branch || !request.head_branch) {
        throw new RequestQueueError("invalid_status", "This request cannot freeze review edits.");
      }
      this.reviewedChangeMessage(request);
      const { base_branch, head_branch } = request;
      const refreshed = await this.reserveRepoAdmission(request, async key => {
        if (this.executionChains.has(key)) throw new RequestQueueError("merge_check_failed", "The protected checkout is publishing another request.");
        return this.runOnCandidateChain(request.id, async () => {
          this.readReviewFreezeSnapshot(id, actor, input);
          const context = await this.resolveExecutionContextBeforeApproval(request);
          if (!context || !await this.mergeCandidatePinIsValid({ ...request, cwd: context.cwd })) {
            throw new RequestQueueError("merge_check_failed", "The previous candidate pin changed.");
          }
          const prepared = await prepareRequestReviewChangeEdit(this.db, { ...request, target_repo_root: context.target_repo_root }, drafts);
          if (!prepared.ok) throw new RequestQueueError("lifecycle_conflict", prepared.reason);
          const edit = prepared.changeEdit;
          if (!edit) throw new RequestQueueError("invalid_status", "There are no review edits to freeze.");
          await this.assertFrozenDraftBytes(request, drafts, edit.commit_sha);
          const report = await this.checkEffectiveMergeIndependence({
            request_id: request.id, repo: context.repo, cwd: context.cwd, base_branch, head_branch,
          }, edit.commit_sha, EXCLUSIVE_READ);
          if (report.status !== "clean" || !report.target_head_sha) {
            throw new RequestQueueError("merge_check_failed", report.reason ?? report.conflicts[0]?.message ?? "The frozen merge preflight failed.");
          }
          return this.repinMergeCandidateInPhase(request, report.target_head_sha, report.queue_fingerprint ?? null, {
            context, effectiveHead: edit.commit_sha, actor: lifecycleActor, generation: input.expected_custody_generation,
            freezeSubmission: () => {
              const current = this.readReviewFreezeSnapshot(id, actor, input).request;
              const submission = this.commitRequestSubmission(this.prepareRequestSubmission(current, actor.user_id, input, edit), { kind: "checkpoint" });
              this.db.prepare("DELETE FROM request_review_drafts WHERE request_id = ? AND actor_user_id = ?").run(current.id, actor.user_id);
              return submission;
            },
          });
        });
      });
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request: refreshed } });
      await this.startCandidateAcceptanceAutomatically(request.id);
      await this.refreshBaseAudit(refreshed);
      return this.requireRequest(request.id);
    } finally { finishObservation(); }
  }

  /**
   * The operator returns the request with their review: a signed action. The
   * approval key signs the `review_submission` statement, outcome `return`,
   * after one touch; the submission and the return are recorded in the
   * transaction that checks the statement still names the current review.
   * `signal` cancels the sheet. A return supersedes an approval in flight.
   */
  async returnRequestReview(id: string, actor: RequestLifecycleActor, input: ReviewFreezeInput & { reason?: string },
    signal?: AbortSignal): Promise<{ request: MandibleRequest; submission_id: string }> {
    const readSnapshot = () => this.readReviewFreezeSnapshot(id, actor, input);
    const initial = readSnapshot();
    if (!this.operatorSigning) throw new SignedActionRefused({ code: "approval_key_required", detail: "This daemon has no approval signer." });
    const signing = this.operatorSigning;
    const ready = await signing.readyToSign();
    if (!ready.ok) throw new SignedActionRefused(ready.error);
    if (initial.drafts.some(draft => draft.text !== null)) this.requireExternalEffects("Review change-edit preparation");
    const edit = await prepareRequestReviewChangeEdit(this.db, initial.request, initial.drafts);
    if (!edit.ok) throw new RequestQueueError("lifecycle_conflict", edit.reason);
    if (edit.changeEdit) await this.assertFrozenDraftBytes(initial.request, initial.drafts, edit.changeEdit.commit_sha);
    const changeEdit = edit.changeEdit ?? this.frozenRequestChangeEdit(initial.request);
    const { request: shown } = readSnapshot();
    const prepared = this.db.transaction(() => this.prepareRequestSubmission(shown, actor.user_id, input, changeEdit)).deferred();
    const decision = this.requestDecision(shown, { kind: "return" });
    const signed = await signing.signStatement(
      { kind: "review_submission", content: reviewSubmissionStatement(prepared.content, decision) },
      `return ${shown.head_branch ? `the merge of ${shown.head_branch}` : `request ${shown.id.slice(0, 8)}`} with your review`,
      signal,
      (evidence, signature) => {
        const { request, actor: lifecycleActor } = readSnapshot();
        if (canonicalJson(this.requestDecision(request, { kind: "return" })) !== canonicalJson(decision)) {
          return { ok: false, error: { code: "stale", detail: "The request changed during signing; review it again." } };
        }
        const now = this.now();
        const submission_id = this.commitRequestSubmission(prepared, { kind: "operator_statement", evidence_id: evidence.id, decision });
        const priorSnapshot = this.currentLifecycleSnapshot(request.id);
        this.writeResolvedRequest(request,
          "UPDATE requests SET status = 'returned', resolved_at = ?, updated_at = ? WHERE id = ?", [now, now]);
        this.appendLifecycleEvent({ requestId: request.id, eventType: "returned", priorStatus: "pending", nextStatus: "returned",
          actor: { ...lifecycleActor, evidence_method: "credential_signature", evidence_id: evidence.id, credential_id: signature.credential_id },
          reason: input.reason, priorSnapshot, reviewSubmissionId: submission_id,
          custodyGeneration: input.expected_custody_generation, occurredAt: now });
        return { ok: true, value: { request: this.requireRequest(request.id), submission_id } };
      },
    );
    if (!signed.ok) throw new SignedActionRefused(signed.error);
    const result = signed.value;
    this.operatorProofInFlight.get(result.request.id)?.abort();
    this.queueCandidateCleanup(result.request, { clearRequestFields: false });
    this.broadcast({ event: DOMAIN_EVENTS.REQUEST_RESOLVED, data: this.buildResolvedPayload(result.request) });
    this.broadcast({ event: DOMAIN_EVENTS.REQUEST_LIFECYCLE, data: { request_id: result.request.id, lifecycle: "returned" } });
    return result;
  }

  mutateRequestReviewThread(id: string, actor: RequestLifecycleActor, input: {
    expected_revision: number; expected_custody_generation: number; comment_id: string; mutation: ReviewThreadMutation;
  }): string {
    const { eventId, requestId } = this.db.transaction(() => {
      const request = this.requireRequest(id);
      const threadActor: ReviewThreadActor = actor.session_id
        ? { role: "requester", user_id: actor.user_id, session_id: actor.session_id }
        : { role: "operator", user_id: actor.user_id };
      const { operation } = input.mutation;
      if (threadActor.role === "requester" && (operation === "resolve" || operation === "reopen")) {
        throw new RequestQueueError("operator_required", "Only the operator can resolve or reopen review comments.");
      }
      if (operation === "address" && threadActor.role !== "requester") {
        throw new RequestQueueError("requester_control_required", "Only the requester can mark review comments addressed.");
      }
      if (request.status !== "returned" && (request.status !== "pending" || request.expires_at <= this.now())) {
        throw new RequestQueueError("invalid_status", "Review threads can be updated on a pending or returned request.", request.status);
      }
      this.requireRequestCustody(request, actor, input.expected_revision, input.expected_custody_generation);
      const target = resolveRequestReviewComment(this.db, request, threadActor.role === "operator" ? actor.user_id : null, input.comment_id);
      if (!target) throw new RequestQueueError("not_found", "Use an unambiguous comment reference from this review.");
      if (operation === "address" && target.origin === request.id) {
        throw new RequestQueueError("lifecycle_conflict", "Name a successor revision to mark this comment addressed.");
      }
      const round = requestReviewRound(request);
      ensureRequestReviewRound(this.db, round);
      const event = appendReviewThreadEvent(this.db, target.comment.annotation_event_id, round.id, threadActor, input.mutation, this.now());
      if (!event.ok) throw new RequestQueueError("lifecycle_conflict", "The comment state changed. Refresh the review and retry.");
      return { eventId: event.id, requestId: request.id };
    })();
    this.broadcast({ event: DOMAIN_EVENTS.REQUEST_REVIEW_UPDATED, data: { request_id: requestId } });
    return eventId;
  }

  async reject(id: string, reason = "Rejected by operator.", actor?: RequestLifecycleActor): Promise<MandibleRequest> {
    const finishObservation = this.beginObservation();
    try {
      await this.reconcilePending();
      const request = this.requireRequest(id);
      if (request.status !== "pending") {
        throw new RequestQueueError(
          "invalid_status",
          `Request is ${request.status}, cannot reject.`,
          request.status
        );
      }

      const now = this.now();
      const rejectionActor = actor ?? {
        user_id: this.resolveApproverUserId(),
        evidence_method: "local_default",
      };
      this.db.transaction(() => {
        this.writeResolvedRequest(
          request,
          "UPDATE requests SET status = 'rejected', resolved_at = ?, updated_at = ?, error = ? WHERE id = ?",
          [now, now, reason]
        );
        this.appendLifecycleEvent({
          requestId: request.id,
          eventType: "rejected",
          priorStatus: "pending",
          nextStatus: "rejected",
          actor: rejectionActor,
          reason,
          occurredAt: now,
        });
      })();
      this.queueCandidateCleanup(request);

      const rejected = this.requireRequest(request.id);
      this.broadcast({
        event: DOMAIN_EVENTS.REQUEST_RESOLVED,
        data: this.buildResolvedPayload(rejected)
      });
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_LIFECYCLE, data: {
        request_id: rejected.id, lifecycle: "rejected", reason,
      } });

      return rejected;
    } finally { finishObservation(); }
  }

  async skip(id: string): Promise<MandibleRequest> {
    const finishObservation = this.beginObservation();
    try {
      await this.reconcilePending();
      const request = this.requireRequest(id);
      if (request.status !== "pending") {
        throw new RequestQueueError(
          "invalid_status",
          `Request is ${request.status}, cannot skip.`,
          request.status
        );
      }

      const now = this.now();
      this.writeResolvedRequest(
        request,
        "UPDATE requests SET skipped_at = ?, updated_at = ? WHERE id = ?",
        [now, now]
      );

      return this.requireRequest(request.id);
    } finally { finishObservation(); }
  }

  async appendOutput(id: string, chunk: string): Promise<MandibleRequest> {
    const finishObservation = this.beginObservation();
    try {
      await this.reconcilePending();
      this.requireExternalEffects("Executor output delivery");
      const request = this.requireRequest(id);
      // Issue 08a5f04 (review F1) — output is execution evidence: external
      // appends are accepted only while the executor is actually running.
      // A marker appended to a resolved request could otherwise be laundered
      // into merge provenance.
      if (request.status !== "executing") {
        throw new RequestQueueError(
          "invalid_status",
          `Request output can only be appended while a request is executing, not ${request.status}.`,
          request.status,
        );
      }
      const timestamp = this.now();
      this.handleOutput({
        // Issue 22ace1c — handleOutput writes `WHERE id = chunk.request_id`, so
        // the chunk must carry the resolved row id, not the caller's prefix.
        request_id: request.id,
        stream: "stdout",
        text: chunk,
        timestamp
      });
      return this.requireRequest(request.id);
    } finally { finishObservation(); }
  }

  private async successfulMergeEvidenceFailure(request: MandibleRequest): Promise<string | null> {
    if (request.type !== "merge") return null;
    const mergeSha = extractSuccessfulMergeCommitSha(request.output);
    if (!mergeSha) return "Missing or malformed merge publication receipt.";
    if (!this.mergeAuthorizer(request) || !request.merge_preflight_base_sha || !request.merge_head_sha || !request.merge_candidate_tree_sha) return "Merge publication has no exact reviewed candidate or authorizing user.";
    const state = extractAtomicMergeState(request.output);
    if (state.invalid || !state.prepared || state.prepared.merge_sha !== mergeSha || state.prepared.base_sha !== request.merge_preflight_base_sha ||
      state.prepared.head_sha !== (request.merge_effective_head_sha ?? request.merge_head_sha) || state.prepared.tree_sha !== request.merge_candidate_tree_sha) return "Merge publication receipt does not match the prepared reviewed candidate.";
    const cwd = request.target_repo_root ?? request.cwd;
    if (!cwd) return "Merge publication repository is unavailable.";
    const signature = (await this.publicationAuthority(request, cwd, mergeSha));
    if (!signature.verified) return `Merge publication is not authorized: ${signature.reason}.`;
    try {
      const options = { timeout: 5_000, env: requestGitEnv() };
      const published = (await readGitCommitFacts(cwd, mergeSha, options));
      const parents = published.parents;
      if (parents.join(" ") !== mergeParents(state.prepared.base_sha, state.prepared.head_sha).join(" ") || published.tree !== state.prepared.tree_sha) return "Published commit differs from the exact reviewed candidate.";
      if (request.commit_message_digest && canonicalizeChangeMessage(reviewedMergeMessage(published.message)) !== composeMergeMessage(request)) return "Published commit message differs from the reviewed canonical message.";
      (await childOutput("git", ["merge-base", "--is-ancestor", mergeSha, `refs/heads/${request.base_branch}`], { cwd, ...options, stdio: "ignore" }));
    } catch {
      return "Exact signed candidate publication could not be verified on the protected branch.";
    }
    return null;
  }

  async setResult(id: string, exitCode: number, output: string, error?: string): Promise<MandibleRequest> {
    const finishObservation = this.beginObservation();
    try {
      await this.reconcilePending();
      this.requireExternalEffects("Executor result delivery");
      const request = this.requireRequest(id);
      const observed = this.observationToken(request.id, request);
      // main: an merge result may only be recorded while the request is
      // actually executing, and a successful attributed merge requires an
      // approving user. These guards run before any state mutation.
      // Issue 08a5f04 (review F1) — the executing-only rule covers every merge
      // command (not just attributed rows): a result posted onto a resolved
      // merge row would overwrite the recorded output that provenance and
      // signature evidence are derived from.
      if (request.status !== "executing") {
        throw new RequestQueueError(
          "invalid_status",
          `Merge result cannot be recorded while request is ${request.status}.`,
          request.status,
        );
      }
      if (
        exitCode === 0 &&
        request.type === "merge" &&
        request.requested_by_user_id !== null &&
        request.approved_by_user_id === null
      ) {
        throw new RequestQueueError(
          "invalid_status",
          "Attributed merge results require an approving user before completion.",
          request.status,
        );
      }
      if (request.type === "merge" && request.output) output = `${request.output}\n${output}`;
      if (request.type === "merge" && exitCode !== 0 && extractAtomicMergeState(output).prepared) {
        const detail = error ?? `Execution exited ${exitCode} after preparing publication; recover the exact publication receipt before finalization.`;
        this.db.prepare("UPDATE requests SET output = ?, error = ?, updated_at = ? WHERE id = ?").run(output, detail, this.now(), request.id);
        const retained = this.requireRequest(request.id);
        this.broadcast({ event: "request:updated", data: { request: retained } });
        return retained;
      }
      if (exitCode === 0) {
        const failure = (await this.successfulMergeEvidenceFailure({ ...request, output }));
        this.assertObservation(request.id, observed);
        if (failure) {
          if (extractAtomicMergeState(output).prepared || extractAtomicMergeState(request.output).prepared) {
            this.db.prepare("UPDATE requests SET output = ?, error = ?, updated_at = ? WHERE id = ?").run(output, failure, this.now(), request.id);
            const retained = this.requireRequest(request.id);
            this.broadcast({ event: "request:updated", data: { request: retained } });
            return retained;
          }
          exitCode = 1; error = failure;
        }
      }
      const now = this.now();
      // Record completion atomically with execution-signature evidence, then run
      // the staged lifecycle (Issue 75f52ac): merged → Stage 2 → resolved → Stage 3.
      const commitEvidence = exitCode === 0 ? await this.prepareSuccessfulSignatureEvidence({ ...request, output }) : (stored: MandibleRequest) => stored;
      this.assertObservation(request.id, observed);
      const completed = this.db.transaction(() => {
        const status = requestExecutionStatus(exitCode);
        this.writeResolvedRequest(
          request,
          "UPDATE requests SET status = ?, resolved_at = ?, updated_at = ?, exit_code = ?, output = ?, error = ? WHERE id = ?",
          [status, now, now, exitCode, output, error ?? null]
        );
        const stored = this.requireRequest(request.id);
        const evidenced = exitCode === 0 ? commitEvidence(this.ensureSuccessfulExecutionEvidence(stored)) : stored;
        this.appendLifecycleEvent({
          requestId: request.id,
          eventType: status,
          priorStatus: request.status,
          nextStatus: status,
          actor: evidenced.execution_evidence_id
            ? { user_id: systemAction().user_id, evidence_method: "execution_evidence", evidence_id: evidenced.execution_evidence_id }
            : systemAction(),
          reason: error ?? null,
          occurredAt: now,
        });
        return evidenced;
      })();
      if (exitCode === 0) {
        (await this.finalizeSuccessfulMerge(completed));
      } else {
        this.broadcast({
          event: DOMAIN_EVENTS.REQUEST_RESOLVED,
          data: this.buildResolvedPayload(completed)
        });
      }
      if (exitCode === 0) this.queueCandidateCleanup(completed);
      return this.requireRequest(request.id);
    } finally { finishObservation(); }
  }

  private pendingReconciliation: Promise<void> | null = null;

  /**
   * The level-triggered reconciliation of pending requests, run before every
   * read or use of one: a merge whose head branch moved returns to its agent,
   * then expiry and stuck-approval recovery.
   */
  async reconcilePending(): Promise<void> {
    const finishObservation = this.beginObservation();
    try {
      if (this.disposed) return;
      if (this.pendingReconciliation) return (await this.pendingReconciliation);
      const run = (async () => {
        await this.returnMovedHeads();
        if (this.backgroundMaintenance) await this.expireStaleInPhase();
      })();
      this.pendingReconciliation = run;
      try { return await run; }
      finally { if (this.pendingReconciliation === run) this.pendingReconciliation = null; }
    } finally { finishObservation(); }
  }

  /**
   * Issue 52da308 — a pending merge request's head branch is at its reviewed
   * head (`merge_head_sha`). Every pending local merge whose head branch moved
   * or was deleted returns to its agent. A checkout whose refs cannot be read,
   * or a read that cannot prove a branch deleted, leaves its requests pending;
   * their review blocker names the fault.
   */
  private async returnMovedHeads(): Promise<void> {
    if (!this.allowExternalEffects) return;
    const requests = (this.db.prepare(`SELECT id FROM requests WHERE status = 'pending'
      AND merge_head_sha IS NOT NULL AND head_branch IS NOT NULL AND base_branch IS NOT NULL AND cwd IS NOT NULL`).all() as Array<{ id: string }>)
      .map(({ id }) => this.requireRequest(id))
      .filter(request => request.type === "merge" && request.execution_mode !== "remote");
    const byCheckout = new Map<string, MandibleRequest[]>();
    for (const request of requests) byCheckout.set(request.cwd!, [...byCheckout.get(request.cwd!) ?? [], request]);
    await Promise.all([...byCheckout].map(async ([cwd, checkout]) => {
      const refs = await readCommitRefs(cwd, checkout.flatMap(request => [`refs/heads/${request.base_branch}`, `refs/heads/${request.head_branch}`])).catch(() => null);
      if (!refs) return;
      for (const request of checkout) {
        const head = provenHead(refs, request);
        if (head !== undefined && head !== request.merge_head_sha) this.returnHeadMoved(request, head);
      }
    }));
  }

  /** Returns a pending merge whose head branch is at `head` instead of its reviewed head; false when it is no longer that request. */
  private returnHeadMoved(observed: MandibleRequest, head: string | null): boolean {
    const returned = this.db.transaction(() => {
      const request = this.requireRequest(observed.id);
      if (request.status !== "pending" || request.merge_head_sha !== observed.merge_head_sha || !request.merge_head_sha) return null;
      const now = this.now();
      const priorSnapshot = this.currentLifecycleSnapshot(request.id);
      this.writeResolvedRequest(request,
        "UPDATE requests SET status = 'returned', resolved_at = ?, updated_at = ? WHERE id = ?", [now, now]);
      this.appendLifecycleEvent({ requestId: request.id, eventType: "returned", priorStatus: "pending", nextStatus: "returned",
        actor: { ...systemAction(), authority_path: "system" }, priorSnapshot, headMove: { from_sha: request.merge_head_sha, to_sha: head }, occurredAt: now });
      return this.requireRequest(request.id);
    })();
    if (!returned) return false;
    this.operatorProofInFlight.get(returned.id)?.abort();
    this.queueCandidateCleanup(returned, { clearRequestFields: false });
    this.broadcast({ event: DOMAIN_EVENTS.REQUEST_RESOLVED, data: this.buildResolvedPayload(returned) });
    this.broadcast({ event: DOMAIN_EVENTS.REQUEST_LIFECYCLE, data: { request_id: returned.id, lifecycle: "returned" } });
    return true;
  }

  private async expireStaleInPhase(): Promise<void> {
    const rows = this.db.prepare("SELECT id FROM requests WHERE status = 'pending' AND expires_at <= ?").all(this.now()) as Array<{ id: string }>;
    for (const { id } of rows) {
        const request = this.requireRequest(id);
        const now = this.now();
        if (request.status !== "pending" || request.expires_at > now) continue;
        this.db.transaction(() => {
          this.db.prepare("UPDATE requests SET status = 'expired', resolved_at = expires_at, updated_at = ?, error = ? WHERE id = ? AND status = 'pending'").run(now, "Expired.", id);
          this.appendLifecycleEvent({ requestId: id, eventType: "expired", priorStatus: "pending", nextStatus: "expired", actor: systemAction(), reason: "Expired.", occurredAt: request.expires_at });
        })();
        const resolved = this.requireRequest(id);
        this.queueCandidateCleanup(resolved);
        this.broadcast({ event: DOMAIN_EVENTS.REQUEST_RESOLVED, data: this.buildResolvedPayload(resolved) });
        this.broadcast({ event: DOMAIN_EVENTS.REQUEST_LIFECYCLE, data: { request_id: id, lifecycle: "expired" } });
    }
    await this.recoverStuckApproved();
  }

  /**
   * Recover requests stuck in 'approved'/'executing' with no output for >10 min.
   * Called periodically from reconcilePending() so stuck requests are recovered at
   * runtime, not only at startup. Uses the same logic as recoverStuckRequests()
   * Case 2 but with a longer threshold (10 min vs 5 min at startup) since the
   * daemon is known to be running.
   * Bug: 831cb3e
   */
  private async recoverStuckApproved(): Promise<void> {
    const now = this.now();
    const STUCK_RUNTIME_THRESHOLD_MS = 10 * 60 * 1000;
    const cutoff = now - STUCK_RUNTIME_THRESHOLD_MS;

    const { recoveredSuccessIds, recoveredFailureIds, requeuedIds } =
      (await this.recoverStaleExecutions(cutoff, "periodic recovery", true));

    if (recoveredSuccessIds.length + recoveredFailureIds.length + requeuedIds.length === 0) {
      return;
    }

    for (const id of recoveredSuccessIds) {
      const recovered = this.getRequestReference(id);
      if (recovered) {
        (await this.finalizeSuccessfulMerge(recovered));
      }
      requestLog("warn", "request_periodic_recovery_success", {
        subsystem: "request",
        request_id: id,
        reason: "merged_head_observed_in_base",
      });
    }
    for (const id of recoveredFailureIds) {
      const recovered = this.getRequestReference(id);
      if (recovered) {
        this.broadcast({ event: DOMAIN_EVENTS.REQUEST_RESOLVED, data: this.buildResolvedPayload(recovered) });
      }
    }
    for (const id of requeuedIds) {
      const requeued = this.getRequestReference(id);
      if (requeued) {
        this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request: requeued } });
      }
    }
  }

  /** `turn`, when given, is the approval turn the execution runs within instead of taking a turn of its own. */
  private async executeInBackground(request: MandibleRequest, fromRestartQueue = false, turn?: ApprovalTurn): Promise<void> {
    if (!fromRestartQueue && this.restartQueueDispatch) await this.restartQueueDispatch;
    return withLedgerMutationActor({ actor_type: "system", attribution: systemAction() },
      () => withRequestOrigin(requestInitiatingOrigin(this.db, request.id),
        () => this.admitOriginBoundRequest(request, turn)));
  }

  private async admitOriginBoundRequest(request: MandibleRequest, approvalTurn?: ApprovalTurn): Promise<void> {
    // Remote-mode requests are executed by an external process — the daemon
    // only manages state transitions. Do not spawn a local executor.
    if (request.execution_mode === "remote") {
      return;
    }

    if (this.inFlight.has(request.id)) {
      return;
    }

    if (this.restartAdmissionOwner) {
      this.queueUnstartedApproval(request, this.restartAdmissionOwner);
      return;
    }
    const admitted = this.executionToken(request.id);
    const predecessor = request.type === "merge" && this.hookManager.selfUpdatesRuntime(request.repo)
      ? await this.hookManager.prepareRuntimePublication({ kind: 'successor_execution', requestId: request.id, pid: process.pid }) : null;
    const publicationBlocker = predecessor ?? await this.publicationBlockerForRequest(request, approvalTurn ? "exclusive" : "projection");
    if (!this.executionIsCurrent(request.id, admitted)) {
      return;
    }
    if (this.restartAdmissionOwner) {
      this.queueUnstartedApproval(this.requireRequest(request.id), this.restartAdmissionOwner);
      return;
    }
    if (publicationBlocker) {
      (await this.parkExecutionForRestart(request, publicationBlocker?.message));
      return;
    }

    // Issue ded17e6 — chain onto this request's canonical repo identity so only
    // same-repo merges serialize; distinct repos proceed concurrently.
    let execution: string | undefined;
    let executionEnv = this.executionEnvs.get(request.id);
    const pendingIdentity = completionSignal();
    this.inFlight.set(request.id, pendingIdentity.promise);
    this.queuedAdmissions.add(pendingIdentity.promise);
    try {
      await this.reserveRepoAdmission(request, chainKey => {
        if (approvalTurn && approvalTurn.key !== chainKey) throw new Error("An approval turn must run its execution on its own repo chain.");
        const prior = approvalTurn ? Promise.resolve() : this.executionChains.get(chainKey) ?? Promise.resolve();
        const settled = this.admitPublication(chainKey, request.id);
        const turn = new Promise<void>(resolve => {
          const cancel = () => resolve();
          this.phaseAbort.signal.addEventListener("abort", cancel, { once: true });
          void prior.catch(() => undefined).then(() => { this.phaseAbort.signal.removeEventListener("abort", cancel); resolve(); });
        });
        let runPromise!: Promise<void>;
        runPromise = turn.then(async () => {
            let executionResult: RequestExecutionResult | null = null;
            let settlementSafe = true;
            execution = admitted;
            try {
              if (!this.executionIsCurrent(request.id, admitted)) return;
              // Bug: 681739e — a self-merge restart may have been scheduled after
              // this execution was chained but before it reached the head of the
              // queue. Re-check admission here so it parks instead of starting.
              const predecessor = request.type === "merge" && this.hookManager.selfUpdatesRuntime(request.repo)
                ? await this.hookManager.prepareRuntimePublication({ kind: 'successor_execution', requestId: request.id, pid: process.pid }) : null;
              const queuedPublicationBlocker = predecessor ?? await this.publicationBlockerForRequest(request, "exclusive");
              if (!this.executionIsCurrent(request.id, admitted)) return;
              if (this.restartAdmissionOwner) {
                this.queueUnstartedApproval(this.requireRequest(request.id), this.restartAdmissionOwner);
                return;
              }
              if (queuedPublicationBlocker) {
                (await this.parkExecutionForRestart(request, queuedPublicationBlocker?.message));
                return;
              }
              executionEnv = this.executionEnvs.get(request.id);
              if (!this.executionIsCurrent(request.id, execution)) return;
              const current = this.requireRequest(request.id);
              const queued = this.restartQueuedApproval(current);
              if (queued) {
                try {
                  executionEnv = await this.restoreRestartApproval(current, queued);
                  if (!this.executionIsCurrent(request.id, execution)) return;
                  const evidence = this.assertRestartApproval(current, queued);
                  if (current.type === "merge" && executionEnv.MANDIBLE_REQUEST_ALLOWED_SIGNERS !==
                      authorizedMergeSignerLines(this.db, current.approved_by_user_id!, evidence.credential_id).join("\n")) {
                    throw new RequestQueueError("merge_check_failed", "The approval credential is no longer authorized.");
                  }
                } catch (error) {
                  if (this.executionIsCurrent(request.id, execution)) {
                    await this.parkExecutionForRestart(current, `Queued approval needs a new review. ${errorMessage(error) ?? String(error)}`);
                  }
                  return;
                }
                if (this.restartAdmissionOwner) {
                  this.queueUnstartedApproval(current, this.restartAdmissionOwner);
                  return;
                }
              }
              if (this.hasPlannedRuntimeRebuild(request)) this.closeRestartAdmission(request.id);
              const executedAt = Date.now();
              this.db.transaction(() => {
                this.db.prepare("UPDATE requests SET status = 'executing', last_executed_at = ?, updated_at = ? WHERE id = ?")
                  .run(executedAt, executedAt, request.id);
                if (queued) this.appendLifecycleEvent({
                  requestId: request.id, eventType: "executing", priorStatus: "approved", nextStatus: "executing",
                  actor: { user_id: queued.actor_user_id!, evidence_method: queued.evidence_method!, evidence_id: queued.evidence_id!, credential_id: queued.credential_id },
                  occurredAt: executedAt,
                });
              })();
              execution = this.executionToken(request.id);
              this.queuedAdmissions.delete(runPromise);
              if (queued) {
                this.broadcast({ event: DOMAIN_EVENTS.REQUEST_LIFECYCLE, data: { request_id: request.id, lifecycle: "executing", approved_by_user_id: current.approved_by_user_id } });
                this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request: this.requireRequest(request.id) } });
              }
              const result = await withRepoKeyMaintenancePaused(chainKey, () => this.executor({
                request_id: request.id,
                command: request.command,
                cwd: request.cwd,
                onOutput: (chunk) => { if (execution && this.executionIsCurrent(request.id, execution)) this.handleOutput(chunk); },
                env: executionEnv,
                mandibleArgs: this.localMergeArguments(request),
              }));
              executionResult = result;
              if (!this.executionIsCurrent(request.id, execution)) return;
              const durableAtomic = extractAtomicMergeState(this.requireRequest(request.id).output);
              if (request.merge_atomic_enabled && durableAtomic.prepared &&
                (result.exit_code !== 0 || (await this.successfulMergeEvidenceFailure(this.requireRequest(request.id))) !== null)) {
                const inspection = (await this.inspectStaleMerge(this.requireRequest(request.id)));
                if (inspection.outcome === "atomic_applied") {
                  try {
                    await this.finishRecoveredAtomicMerge(request, inspection.mergeSha);
                  } catch (error) {
                    const recoveryAt = this.now();
                    this.db.prepare("UPDATE requests SET error = ?, updated_at = ? WHERE id = ?")
                      .run(`Atomic merge applied and needs recovery: ${errorMessage(error) ?? String(error)}`, recoveryAt, request.id);
                  }
                  return;
                }
                if (inspection.outcome === "atomic_needs_recovery") {
                  const recoveryAt = this.now();
                  this.db.prepare("UPDATE requests SET error = ?, updated_at = ? WHERE id = ?")
                    .run(`Atomic merge applied and needs recovery: ${inspection.detail}`, recoveryAt, request.id);
                  return;
                }
              }
              // Bug: 4afab83 — run post-request hooks after successful execution,
              // BEFORE reporting completion. Hook failures don't change the
              // request result (the merge already succeeded).
              if (result.exit_code === 0 && (await this.successfulMergeEvidenceFailure(this.requireRequest(request.id))) === null) await this.runPostSuccessHooks(request);
              // Store result and broadcast request:resolved BEFORE scheduling
              // any self-rebuild exit, while the daemon is still alive.
              (await this.storeExecutionResult(request.id, result, null, execution));
              // Bug: 87dfff0 — after hooks complete (build finished), schedule
              // a graceful exit so launchd respawns with the new code.
              // Bug: 03d6cb0 — delay increased to 2s (from 0.5s) and moved
              // after storeExecutionResult so the request:resolved SSE broadcast
              // has time to reach subscribers before the daemon exits.
              if (this.disposed || !this.isDbOpen()) return;
              const completed = this.requireRequest(request.id);
              if (completed.status !== "completed") return;
              await this.afterConvergenceHook(completed);
            } catch (error) {
              if (error != null && typeof error === "object"
                  && "processGroupSettled" in error && error.processGroupSettled === false) {
                settlementSafe = false;
                this.uncertainRepoExecutions.set(chainKey, request.id);
                if (this.isDbOpen()) {
                  this.db.prepare("UPDATE requests SET error = ?, updated_at = ? WHERE id = ?")
                    .run(`Execution termination is unproven; repository execution remains fenced: ${errorMessage(error) ?? String(error)}`, this.now(), request.id);
                  this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request: this.requireRequest(request.id) } });
                }
                return;
              }
              const message = error instanceof Error ? error.message : "Execution failed.";
              if (executionResult?.exit_code === 0) {
                requestLog("error", "request_success_finalization_deferred", {
                  subsystem: "request",
                  request_id: request.id,
                  error: message,
                });
              } else {
                (await this.storeExecutionResult(request.id, null, message, execution));
              }
            } finally {
              // No terminal-proof handle exists. Keep both the repository and
              // the self-update's admission gate fenced.
              if (!settlementSafe) await new Promise<never>(() => undefined);
              if (this.restartAdmissionOwner === request.id && !this.activeConvergenceDrain && !this.failedConvergenceDrain
                  && !this.hookManager.runtimeHandoffOwnsRequest(request.id)) this.reopenRestartAdmission(request.id);
              this.queuedAdmissions.delete(runPromise);
              if (this.inFlight.get(request.id) === runPromise) this.inFlight.delete(request.id);
              if (this.executionEnvs.get(request.id) === executionEnv) this.executionEnvs.delete(request.id);
              settled();
            }
          });
        this.inFlight.set(request.id, runPromise);
        this.queuedAdmissions.add(runPromise);
        if (approvalTurn) {
          approvalTurn.adopt(runPromise.catch(() => undefined));
          return;
        }
        const tail = runPromise.catch(() => undefined);
        this.countChainTurn(chainKey);
        this.executionChains.set(chainKey, tail);
        // Bound map growth: drop the chain entry once this settles, but only if no
        // later request has already chained onto it (chain installation is synchronous, so
        // the stored tail is authoritative at this microtask).
        void tail.finally(() => {
          if (this.executionChains.get(chainKey) === tail) {
            this.executionChains.delete(chainKey);
          }
        });
      });
    } catch (error) {
      if (this.inFlight.get(request.id) === pendingIdentity.promise) this.inFlight.delete(request.id);
      throw error;
    } finally {
      this.queuedAdmissions.delete(pendingIdentity.promise);
      pendingIdentity.resolve();
    }
  }

  /**
   * Issue ded17e6 — canonical execution-chain key for a request. Merge requests
   * carry `target_repo_root` (populated at approval) and `cwd`; both resolve to
   * the realpath'd Git common dir. Anything unresolvable shares the conservative
   * global chain so unknown identities never run concurrently with each other.
   */
  private async reserveRepoAdmission<T>(request: MandibleRequest, install: (key: string) => T | Promise<T>): Promise<T> {
    const observed = this.observationToken(request.id, request);
    const finishObservation = this.beginObservation();
    const prior = this.identityAdmissionTail;
    const reserved = completionSignal();
    this.identityAdmissionTail = reserved.promise;
    try {
      const key = await canonicalRepoKeyForPath(request.target_repo_root ?? request.cwd, this.phaseAbort.signal) ?? RequestQueue.UNRESOLVED_CHAIN_KEY;
      await prior;
      this.assertRepoExecutionCertain(key);
      this.assertObservation(request.id, observed);
      return install(key);
    } finally { reserved.resolve(); finishObservation(); }
  }

  private onObservedRepoChain<T>(request: MandibleRequest, task: () => Promise<T>): Promise<T> {
    return this.reserveRepoAdmission<T>(request, key => this.runOnRepoChain(key, task));
  }

  private async scheduleAtomicRecovery(request: MandibleRequest): Promise<void> {
    if (this.inFlight.has(request.id)) return;
    const pendingIdentity = completionSignal();
    this.inFlight.set(request.id, pendingIdentity.promise);
    this.queuedAdmissions.add(pendingIdentity.promise);
    try {
      await this.reserveRepoAdmission(request, chainKey => {
        let execution: string | undefined;
        const promise = this.runOnRepoChain(chainKey, async () => {
          const refreshed = this.requireRequest(request.id);
          if (!["approved", "executing"].includes(refreshed.status) || refreshed.exit_code !== null || this.hookManager.runtimeHandoffOwnsRequest(refreshed.id)) return;
          execution = this.executionToken(refreshed.id);
          const inspection = (await this.inspectStaleMerge(refreshed));
          this.assertExecution(refreshed.id, execution);
          if (this.hookManager.runtimeHandoffOwnsRequest(refreshed.id)) return;
          if (inspection.outcome === "atomic_applied") {
            await this.finishRecoveredAtomicMerge(refreshed, inspection.mergeSha);
            return;
          }
          if (inspection.outcome === "requeued") {
            const now = this.now();
            this.db.transaction(() => {
              this.db.prepare(
                `UPDATE requests SET ${RETURN_TO_PENDING_ASSIGNMENTS} WHERE id = ?`,
              ).run(now + this.ttlMs, now, request.id);
              this.appendLifecycleEvent({
                requestId: request.id, eventType: "revised", priorStatus: refreshed.status,
                nextStatus: "pending", actor: systemAction(),
                reason: `Atomic recovery requeued request: ${inspection.detail}`, occurredAt: now,
              });
            })();
            const requeued = this.requireRequest(request.id);
            this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request: requeued } });
            if (this.hasPlannedRuntimeRebuild(requeued)) void this.dispatchRestartQueue();
            return;
          }
          // The three remaining outcomes used to share one message, "Atomic merge
          // applied and needs recovery". For `failed` that is the opposite claim
          // about whether the merge landed — and `failed` covers cases like "target
          // ref does not match the pinned atomic merge commit" and "atomic merge
          // signature is not authorized", where asserting a routine recovery
          // actively misdirects the operator. Report what the inspection found.
          const now = this.now();
          const message = ((): string => {
            switch (inspection.outcome) {
              case "atomic_needs_recovery":
                return `Atomic merge applied and needs recovery: ${inspection.detail}`;
              case "failed":
                return `Atomic merge recovery could not prove the merge landed correctly: ${inspection.detail}`;
              default:
                return assertNever(inspection, `atomic recovery for ${request.id}`);
            }
          })();
          if (!message) return;
          this.db.prepare("UPDATE requests SET error = ?, updated_at = ? WHERE id = ?")
            .run(message, now, request.id);
        }).catch((error) => {
          if (this.disposed || !this.isDbOpen() || execution && !this.executionIsCurrent(request.id, execution)) return;
          const now = this.now();
          // A thrown recovery pass proves nothing about the merge either.
          this.db.prepare("UPDATE requests SET error = ?, updated_at = ? WHERE id = ?")
            .run(
              `Atomic merge recovery failed before reaching a verdict: ${errorMessage(error) ?? String(error)}`,
              now,
              request.id,
            );
        })
          .finally(() => {
            this.inFlight.delete(request.id);
          });
        this.inFlight.set(request.id, promise);
      });
    } finally {
      if (this.inFlight.get(request.id) === pendingIdentity.promise) this.inFlight.delete(request.id);
      this.queuedAdmissions.delete(pendingIdentity.promise);
      pendingIdentity.resolve();
    }
  }

  private async finishRecoveredAtomicMerge(request: MandibleRequest, mergeSha: string): Promise<void> {
    const execution = this.executionToken(request.id);
    const refreshed = this.requireRequest(request.id);
    const inspection = (await this.inspectStaleMerge(refreshed));
    if (inspection.outcome !== "atomic_applied" || inspection.mergeSha !== mergeSha) {
      const detail = "detail" in inspection ? inspection.detail : inspection.outcome;
      throw new Error(`atomic recovery proof failed: ${detail}`);
    }
    this.assertExecution(request.id, execution);
    const marker = await this.recoveredAtomicMergeReceipt(refreshed, mergeSha);
    this.assertExecution(request.id, execution);
    this.handleOutput({
      request_id: refreshed.id,
      stream: "stderr",
      text: `${marker}\n`,
      timestamp: Date.now(),
    });
    await this.runPostSuccessHooks(refreshed);
    const at = this.now();
    (await this.storeExecutionResult(refreshed.id, {
      exit_code: 0,
      signal: null,
      stdout: "",
      stderr: `${marker}\n`,
      output: `${marker}\n`,
      started_at: at,
      finished_at: at,
    }, null, execution));
    await this.afterConvergenceHook(this.requireRequest(refreshed.id));
  }

  private async recoveredAtomicMergeReceipt(request: MandibleRequest, mergeSha: string): Promise<string> {
    const script = cliScript("request-land.sh");
    if (!existsSync(script)) {
      throw new Error(`merge receipt helper is unavailable at ${script}`);
    }
    const result = await execFileAsync(
      "bash",
      [
        "-c",
        'source "$1"; record_request_merge_result "$2" "$3"',
        "mandible-atomic-recovery",
        script,
        request.merge_preflight_base_sha ?? "",
        mergeSha,
      ],
      {
        cwd: request.cwd ?? request.target_repo_root ?? undefined,
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: "0",
          MANDIBLE_REQUEST_MERGE_SOURCE_ONLY: "1",
          MANDIBLE_REQUEST_ID: request.id,
        },
      },
    );
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    const markerLine = output.split(/\r?\n/).find((line) => line.includes("MANDIBLE_MERGE_RESULT "));
    if (!markerLine || extractSuccessfulMergeCommitSha(output) !== mergeSha) throw new Error("Recovery helper returned no valid exact publication receipt.");
    return markerLine.slice(markerLine.indexOf("MANDIBLE_MERGE_RESULT "));
  }

  private async runPostSuccessHooks(request: MandibleRequest): Promise<void> {
    const finishObservation = this.beginObservation();
    try {
      const execution = this.executionToken(request.id);
      const mergedRequest = { ...request, ...this.getRequestReference(request.id) } as MandibleRequest;
      const evidenceFailure = (await this.successfulMergeEvidenceFailure(mergedRequest));
      this.assertExecution(request.id, execution);
      if (evidenceFailure) throw new RequestQueueError("invalid_status", evidenceFailure);
      if (this.hasPlannedRuntimeRebuild(mergedRequest) && !this.closeRestartAdmission(request.id)) return;
      try {
        const hookResults = await this.hookManager.executeHooks(mergedRequest, (hookLabel, text) => {
          if (!this.executionIsCurrent(request.id, execution)) return;
          this.handleOutput({ request_id: request.id, stream: "stderr", text: `[hook: ${hookLabel}] ${text}`, timestamp: Date.now() });
        }, { reusePlan: true });
        for (const result of hookResults) {
          if (!this.executionIsCurrent(request.id, execution)) return;
          this.handleOutput({ request_id: request.id, stream: "stderr", text: formatHookExecutionResult(result), timestamp: Date.now() });
        }
      } catch (error) {
        requestLog("warn", "request_hook_execution_failed", { subsystem: "request", request_id: request.id, error: errorMessage(error) ?? String(error) });
      }
    } finally { finishObservation(); }
  }

  // --- Issue 27241e6: durable post-merge convergence ---------------------------

  /**
   * The convergence projection for one request: `none` when no hook was
   * registered, otherwise complete / pending / failed derived from the durable
   * per-hook rows. This is what makes "Completed" honest — a merge whose
   * required finalizer never ran now reads `merged / convergence pending`
   * instead of claiming the work is done.
   */
  convergenceForRequest(requestId: string): RequestConvergence {
    try {
      return this.hookManager.convergence(requestId);
    } catch {
      return { state: "none", hooks: [] };
    }
  }

  /**
   * Convergence blocks deferred issue closure, and only that. The merge stays
   * successful, the queue stays unblocked, and every other finalizer runs: a
   * host that failed to go live must not be able to un-merge reviewed bytes or
   * stall the next merge behind it. What it does buy is that Mandible never
   * reports an issue closed on the strength of a delivery that is not live.
   */
  private convergenceWithholdsClosures(requestId: string): boolean {
    const state = this.convergenceForRequest(requestId).state;
    return state === "pending" || state === "failed";
  }

  /**
   * Post-run bookkeeping shared by the inline path and the resume sweep:
   * raise or clear the deduplicated alert per (request, hook), notify the
   * originating session, and release any issue closures that were withheld
   * while convergence was outstanding.
   */
  private async settleConvergence(request: MandibleRequest): Promise<RequestConvergence> {
    let convergence: RequestConvergence = { state: "none", hooks: [] };
    let runs: RequestHookRun[] = [];
    try {
      runs = this.hookManager.listRuns(request.id);
      convergence = this.hookManager.convergence(request.id);
    } catch {
      return convergence;
    }
    if (runs.length === 0) return convergence;

    const supersededRebuild = (run: RequestHookRun) => Boolean(convergence.superseded_by) && run.hook_id === MANDIBLE_REBUILD_HOOK_ID;
    for (const run of runs) {
      if (run.state === "failed" && run.required && !supersededRebuild(run)) {
        // One alert per (request, hook). The unique key in request_hook_alerts is
        // the dedup, so a hook that fails on every attempt still produces
        // exactly one alert and one notification. No ledger issue is created: an issue is for
        // a repairable defect, not for every transient host failure.
        try {
          this.hookManager.recordFailureAlert(
            request,
            run,
            `Hook "${run.hook_label || run.hook_id}" failed after ${run.attempts} attempt(s)` +
            (run.exit_code == null ? " (timed out)" : ` (exit ${run.exit_code})`) +
            ". The merge succeeded; this repository is merged but not live.",
          );
        } catch (error) {
          requestLog("warn", "request_hook_alert_failed", {
            subsystem: "request",
            request_id: request.id,
            error: errorMessage(error) ?? String(error),
          });
        }
      } else if (run.state === "complete" || supersededRebuild(run)) {
        try { this.hookManager.resolveAlert(request.id, run.hook_id); } catch { /* alert table optional */ }
      }
    }

    if (convergence.state === "complete") {
      (await this.releaseWithheldClosures(request));
      if (!convergence.superseded_by && runs.some(run => run.hook_id === MANDIBLE_REBUILD_HOOK_ID && run.state === "complete")) {
        await this.settlePredecessorGoLives(request);
      }
    }

    requestLog(convergence.state === "failed" ? "warn" : "info", "request_convergence_settled", {
      subsystem: "request",
      request_id: request.id,
      convergence: convergence.state,
    });

    this.broadcast({
      event: DOMAIN_EVENTS.REQUEST_CONVERGENCE,
      data: {
        request_id: request.id,
        convergence: convergence.state,
        hooks: convergence.hooks,
        repo: request.repo ?? null,
        head_branch: request.head_branch ?? null,
        title: request.title ?? null,
      },
    });
    this.raiseNotice(request.id);
    return convergence;
  }

  // --- Issue 077f152: a later verified go-live settles its predecessors ------

  /**
   * A self-update whose own go-live was never confirmed (its rebuild failed,
   * is still pending, or was retired) is live once a later self-update's
   * verified go-live contains its merge commit. The earliest such go-live is
   * recorded against the predecessor, which then converges on that evidence
   * and releases its withheld actions.
   */
  private async settleSupersededGoLive(request: MandibleRequest): Promise<GoLiveSuccession> {
    const recorded = this.convergenceForRequest(request.id).superseded_by;
    if (recorded) return { kind: "superseded", supersession: recorded };
    const rebuild = this.hookManager.getRun(request.id, MANDIBLE_REBUILD_HOOK_ID);
    if (request.type !== "merge" || request.status !== "completed" || request.exit_code !== 0
      || !rebuild || rebuild.state === "complete" || !this.tableExists("request_go_live_supersessions")) return { kind: "none" };
    const mergeSha = extractSuccessfulMergeCommitSha(request.output);
    const cwd = request.target_repo_root ?? request.cwd;
    if (!mergeSha || !cwd || (await this.successfulMergeEvidenceFailure(request))) return { kind: "none" };
    let latest: GoLiveSuccession & { kind: "not_contained" } | null = null;
    for (const successor of this.verifiedGoLivesAfter(request)) {
      const successorMergeSha = extractSuccessfulMergeCommitSha(successor.output);
      if (!successorMergeSha) continue;
      const contained = await gitIsAncestor(cwd, mergeSha, successorMergeSha);
      if (!contained.ok) {
        requestLog("warn", "request_go_live_ancestry_unknown", { subsystem: "request", request_id: request.id,
          successor_request_id: successor.id, error: contained.error });
        continue;
      }
      if (!contained.value) {
        latest = { kind: "not_contained", merge_sha: mergeSha, latest_request_id: successor.id, latest_merge_sha: successorMergeSha };
        continue;
      }
      const supersession = { successor_request_id: successor.id, merge_sha: mergeSha, successor_merge_sha: successorMergeSha, recorded_at: this.now() };
      this.recordGoLiveSupersession(request, supersession);
      await this.settleConvergence(this.requireRequest(request.id));
      return { kind: "superseded", supersession: this.convergenceForRequest(request.id).superseded_by ?? supersession };
    }
    return latest ?? { kind: "none" };
  }

  /** Same-repository merges whose own rebuild completed after this request merged, earliest go-live first. */
  private verifiedGoLivesAfter(request: MandibleRequest): MandibleRequest[] {
    const rows = this.db.prepare(
      `SELECT r.* FROM requests r
         JOIN request_hook_executions h ON h.request_id = r.id AND h.hook_id = ? AND h.state = 'complete'
        WHERE r.type = 'merge' AND r.status = 'completed' AND r.exit_code = 0 AND r.repo IS ? AND r.id != ?
          AND COALESCE(h.finished_at, h.updated_at) >= ?
        ORDER BY COALESCE(h.finished_at, h.updated_at) ASC`,
    ).all(MANDIBLE_REBUILD_HOOK_ID, request.repo, request.id, request.resolved_at ?? request.updated_at) as Record<string, unknown>[];
    return rows.map(mapRow);
  }

  private recordGoLiveSupersession(request: MandibleRequest, supersession: RequestGoLiveSupersession): void {
    this.db.transaction(() => {
      const inserted = this.db.prepare(
        `INSERT OR IGNORE INTO request_go_live_supersessions
           (request_id, successor_request_id, merge_sha, successor_merge_sha, recorded_at) VALUES (?, ?, ?, ?, ?)`,
      ).run(request.id, supersession.successor_request_id, supersession.merge_sha, supersession.successor_merge_sha, supersession.recorded_at);
      if (!inserted.changes) return;
      const current = this.requireRequest(request.id);
      appendRequestLifecycleEvent(this.db, { requestId: request.id, eventType: "revised", priorStatus: current.status, nextStatus: current.status,
        actor: systemAction(), relatedRequestId: supersession.successor_request_id, occurredAt: supersession.recorded_at,
        reason: `Live through request ${supersession.successor_request_id.slice(0, 8)}: its verified go-live of merge ${supersession.successor_merge_sha.slice(0, 12)} contains merge ${supersession.merge_sha.slice(0, 12)}.` });
    }).immediate();
    requestLog("info", "request_go_live_superseded", { subsystem: "request", request_id: request.id,
      successor_request_id: supersession.successor_request_id, merge_sha: supersession.merge_sha, successor_merge_sha: supersession.successor_merge_sha });
  }

  /** A verified go-live settles every earlier self-update in its repository whose own go-live was never confirmed. */
  private async settlePredecessorGoLives(successor: MandibleRequest): Promise<void> {
    if (!this.tableExists("request_go_live_supersessions")) return;
    const rows = this.db.prepare(
      `SELECT r.id FROM requests r
         JOIN request_hook_executions h ON h.request_id = r.id AND h.hook_id = ? AND h.state != 'complete'
        WHERE r.type = 'merge' AND r.status = 'completed' AND r.exit_code = 0 AND r.repo IS ? AND r.id != ?
          AND NOT EXISTS (SELECT 1 FROM request_go_live_supersessions s WHERE s.request_id = r.id)
        ORDER BY r.resolved_at ASC`,
    ).all(MANDIBLE_REBUILD_HOOK_ID, successor.repo, successor.id) as Array<{ id: string }>;
    for (const { id } of rows) {
      if (this.disposed || !this.isDbOpen()) return;
      const predecessor = this.getRequestById(id);
      if (!predecessor) continue;
      try {
        await this.settleSupersededGoLive(predecessor);
      } catch (error) {
        requestLog("warn", "request_go_live_supersession_failed", { subsystem: "request", request_id: id,
          successor_request_id: successor.id, error: errorMessage(error) ?? String(error) });
      }
    }
  }

  private goLiveSupersessionReport(requestId: string, supersession: RequestGoLiveSupersession): RequestGoLiveSupersessionReport {
    const settled = (this.tableExists("request_actions") ? listRequestActions(this.db, requestId) : [])
      .filter(action => WITHHOLD_UNTIL_CONVERGED[action.kind])
      .map(({ id, kind, target_issue_ref, state, outcome_detail }) => ({ id, kind, target_issue_ref, state, outcome_detail }));
    return { ...supersession, settled };
  }

  /**
   * Apply the issue closures that were staged but withheld while convergence
   * was outstanding. Idempotent: actions already applied are no longer
   * `staged`, so a repeat call is a no-op.
   */
  private releaseWithheldClosures(request: MandibleRequest): Promise<void> {
    return withLedgerMutationActor({ actor_type: "system", attribution: systemAction() },
      () => withRequestOrigin(requestInitiatingOrigin(this.db, request.id),
        () => this.releaseOriginBoundClosures(request)));
  }

  private async releaseOriginBoundClosures(request: MandibleRequest): Promise<void> {
    const current = this.getRequestById(request.id);
    if (!current || current.status !== "completed" || current.exit_code !== 0 || (await this.successfulMergeEvidenceFailure(current))) return;
    const execution = this.executionToken(current.id);
    try {
      (await this.executeDeferredLedgerActions(current));
      await applyWithheldRequestClosures(this.db, {
        request_id: current.id,
        repo_ref: current.repo ?? current.cwd ?? current.target_repo_root ?? null,
        merge_output: current.output,
        authorizer_user_id: this.mergeAuthorizer(current),
        execution_evidence_id: current.execution_evidence_id,
      }, () => this.assertExecution(current.id, execution));
      this.raiseNotice(current.id);
    } catch (error) {
      requestLog("warn", "request_withheld_closure_release_failed", {
        subsystem: "request",
        request_id: request.id,
        error: errorMessage(error) ?? String(error),
      });
    }
  }

  /**
   * Resume convergence that a daemon failure interrupted, and retry hooks
   * that failed with attempts left. Runs at startup, on a hook's retry
   * schedule, and in the backstop check. A resumed attempt reruns the snapshotted hook command
   * only — the merge is never re-executed, and a request that never merged
   * successfully is never touched here. Resolves to the requests whose hooks
   * this call's own pass ran, passing over those `skip` names.
   */
  async resumeHookConvergence(limit = 10, skip: (requestId: string) => boolean = () => false): Promise<string[]> {
    const finishObservation = this.beginObservation();
    try {
      if (this.disposed || !this.isDbOpen()) return [];
      // A sweep can outlive the interval between its triggers (the Mandible
      // rebuild hook has a 30-minute ceiling). A trigger that arrives during
      // one asks it for another pass rather than starting a second sweep over
      // the same rows.
      if (this.convergenceSweepInFlight) {
        this.convergenceSweepAgain = true;
        return [];
      }
      this.convergenceSweepInFlight = true;
      const ran: string[] = [];
      try {
        let pass = 0;
        do {
          this.convergenceSweepAgain = false;
          await this.reconcileRuntimeHandoffs();
          const swept = await this.runConvergenceSweep(limit, pass === 0 ? skip : () => false);
          if (pass++ === 0) ran.push(...swept);
          await this.resumeDeferredLedgerActions();
        } while (this.convergenceSweepAgain && !this.disposed && this.isDbOpen());
        await this.dispatchRestartQueue();
      } finally {
        this.convergenceSweepInFlight = false;
      }
      return ran;
    } finally { finishObservation(); }
  }

  private convergenceSweepInFlight = false;
  private convergenceSweepAgain = false;

  /** Interrupted releases come only from an earlier process, so one pass per process finds them all. */
  private deferredLedgerActionsResumed = false;

  private async resumeDeferredLedgerActions(): Promise<void> {
    if (this.deferredLedgerActionsResumed || this.disposed || !this.isDbOpen() || !this.tableExists("request_actions")) return;
    this.deferredLedgerActionsResumed = true;
    // The state/request index reads only unfinished actions, regardless of
    // whether their hooks and background finalizers have already completed.
    const rows = this.db.prepare(
      "SELECT DISTINCT request_id FROM request_actions WHERE state = 'staged'",
    ).all() as Array<{ request_id: string }>;
    for (const { request_id } of rows) {
      if (this.disposed || !this.isDbOpen()) return;
      const request = this.getRequestById(request_id);
      if (!request || request.type !== "merge" || request.status !== "completed" || request.exit_code !== 0) continue;
      if (this.convergenceWithholdsClosures(request.id)) await this.settleSupersededGoLive(request);
      else await this.releaseWithheldClosures(request);
    }
  }

  /** Run pending hooks; resolves to the requests whose hooks ran. */
  private async runConvergenceSweep(limit: number, skip: (requestId: string) => boolean): Promise<string[]> {
    const ran: string[] = [];
    let ids: string[] = [];
    try {
      ids = this.hookManager.listRequestIdsWithRunnableHooks(limit);
    } catch {
      return ran;
    }
    for (const id of ids) {
      if (this.disposed || !this.isDbOpen()) return ran;
      if (skip(id)) continue;
      const request = this.getRequestById(id);
      if (!request || request.status !== "completed" || request.exit_code !== 0 || (await this.successfulMergeEvidenceFailure(request))) continue;
      if (this.hasPlannedRuntimeRebuild(request) && !this.closeRestartAdmission(request.id)) continue;
      try {
        const results = await this.hookManager.runPending(request, (hookLabel, text) => {
          this.handleOutput({
            request_id: request.id,
            stream: "stderr",
            text: `[hook: ${hookLabel}] ${text}`,
            timestamp: Date.now(),
          });
        });
        if (results.length > 0) ran.push(request.id);
        for (const result of results) {
          this.handleOutput({
            request_id: request.id,
            stream: "stderr",
            text: formatHookExecutionResult(result, true),
            timestamp: Date.now(),
          });
        }
      } catch (error) {
        requestLog("warn", "request_hook_resume_failed", {
          subsystem: "request",
          request_id: request.id,
          error: errorMessage(error) ?? String(error),
        });
      }
      await this.afterConvergenceHook(this.getRequestById(request.id) ?? request);
    }
    return ran;
  }

  /**
   * Operator-initiated convergence retry: grant one more attempt to the failed
   * hooks of a merged request and run them. Never re-runs the merge.
   */
  async retryHookConvergence(requestId: string, hookId?: string, recovery?: { mode: "verify-current"; actor: RequestLifecycleActor; paintedProof?: string }): Promise<RequestConvergence & { verification?: RuntimeVerificationResult; supersession?: RequestGoLiveSupersessionReport }> {
    const finishObservation = this.beginObservation();
    try {
      this.requireExternalEffects("Hook convergence retry");
      const request = this.getRequestReference(requestId);
      if (!request) throw new RequestQueueError("not_found", "Request not found.");
      if (request.status !== "completed" || request.exit_code !== 0) {
        throw new RequestQueueError(
          "invalid_status",
          "Convergence retry applies only to a successfully executed request.",
        );
      }
      // A later verified go-live that contains this merge already made it live;
      // re-running or re-verifying this request's own delivery would only refuse.
      const succession = !hookId || hookId === MANDIBLE_REBUILD_HOOK_ID ? await this.settleSupersededGoLive(request) : { kind: "none" as const };
      if (succession.kind === "superseded") {
        return { ...this.convergenceForRequest(request.id), supersession: this.goLiveSupersessionReport(request.id, succession.supersession) };
      }
      if (!hookId || hookId === MANDIBLE_REBUILD_HOOK_ID) this.hookManager.reconcileRuntimeRetirement?.(request.id);
      if (this.hookManager.listRuns(request.id).some(run => run.state === 'retired' && (!hookId || run.hook_id === hookId))) {
        throw new RequestQueueError('invalid_status', 'Retired delivery cannot be retried.');
      }
      const evidenceFailure = (await this.successfulMergeEvidenceFailure(request));
      if (evidenceFailure) throw new RequestQueueError("invalid_status", evidenceFailure);
      if (recovery) {
        const custody = this.requestCustodyForActor(request, recovery.actor);
        const generation = custody?.custody_generation;
        const snapshot = JSON.stringify(requestSnapshot(this.db, request.id));
        const guard = () => {
          const current = this.requireRequest(request.id);
          const owner = this.requestCustodyForActor(current, recovery.actor);
          if (JSON.stringify(requestSnapshot(this.db, request.id)) !== snapshot || owner?.custody_generation !== generation) throw new RequestQueueError('invalid_status', 'Request or custody changed during recovery observation.');
        };
        let verification: RuntimeVerificationResult;
        try {
          verification = await this.hookManager.verifyCurrentRuntimeHandoff(request, recovery.actor, guard,
            (binding, proof) => this.adoptRuntimePublication(binding, proof), recovery.paintedProof);
        } catch (error) {
          if (error instanceof RequestQueueError) throw error;
          const detail = error instanceof Error ? error.message : String(error);
          throw new RequestQueueError("recovery_refused", succession.kind === "not_contained"
            ? `Verification-only recovery refused: the running version went live through request ${succession.latest_request_id.slice(0, 8)} (merge ${succession.latest_merge_sha.slice(0, 12)}), which does not contain this request's merge ${succession.merge_sha.slice(0, 12)}, so it cannot settle this request; this request's own receipt no longer matches: ${detail}`
            : `Verification-only recovery refused: ${detail}`);
        }
        if (verification.outcome === 'pending') return { ...this.convergenceForRequest(request.id), verification };
        // Recovery settles this request only. Existing merge finalizers retain
        // their normal daemon lifecycle; a one-shot must not enqueue global work.
        await this.finalizerQueue.drain();
        return { ...await this.afterConvergenceHook(this.requireRequest(request.id)), verification };
      }
      if (this.hasPlannedRuntimeRebuild(request) && !this.closeRestartAdmission(request.id)) {
        throw new RequestQueueError("invalid_status", "Another Mandible update owns restart admission.");
      }
      this.hookManager.grantRetry(request.id, hookId);
      await this.hookManager.runPending(request, (hookLabel, text) => {
        this.handleOutput({
          request_id: request.id,
          stream: "stderr",
          text: `[hook: ${hookLabel}] ${text}`,
          timestamp: Date.now(),
        });
      });
      return (await this.afterConvergenceHook(this.getRequestById(request.id) ?? request));
    } finally { this.publishRuntimeVerificationChanges(); finishObservation(); }
  }

  /** Exact-id lookup with no prefix resolution and no expiry side effect. */
  private getRequestById(id: string): MandibleRequest | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM requests WHERE id = ?")
        .get(id) as Record<string, unknown> | undefined;
      return row ? mapRow(row) : null;
    } catch {
      return null;
    }
  }

  private activeConvergenceDrain: string | null = null;
  private failedConvergenceDrain: string | null = null;
  private readonly scheduledConvergenceDrains = new Set<string>();

  private hasPlannedRuntimeRebuild(request: Pick<MandibleRequest, "id" | "repo">): boolean {
    return request.repo === "mandible" && Boolean(this.hookManager.getRun(request.id, MANDIBLE_REBUILD_HOOK_ID));
  }

  private async afterConvergenceHook(request: MandibleRequest): Promise<RequestConvergence> {
    this.scheduleHookRetry(request.id);
    const convergence = (await this.settleConvergence(request));
    if (request.status !== 'completed' || request.exit_code !== 0 || (await this.successfulMergeEvidenceFailure(request)) || !this.hasPlannedRuntimeRebuild(request)) return convergence;
    const admitted = await this.hookManager.admittedDrainIdentity?.(request.id);
    const key = admitted;
    if (!key) {
      if (this.restartAdmissionOwner === request.id && !this.activeConvergenceDrain) {
        // Issue 54a0b88 — a pending rebuild owned by an independent runtime
        // handoff will converge or fail in that handoff; it has not failed.
        if (convergence.state === "complete" && await this.hookManager.runtimeReceiptAccepted(request.id)) {
          this.reopenRestartAdmission(request.id);
        } else if (convergence.state !== "pending" || !this.hookManager.runtimeHandoffOwnsRequest(request.id)) {
          const run = this.hookManager.getRun(request.id, MANDIBLE_REBUILD_HOOK_ID);
          this.failRebuild(request, !run ? "its rebuild hook did not run"
            : run.state === "complete" ? "its rebuild hook completed without a runtime handoff"
            : run.exit_code === null ? `its rebuild hook is ${run.state}` : `its rebuild hook exited ${run.exit_code}`);
        }
      }
      if (!this.failedConvergenceDrain && convergence.state === "complete" && this._rebuildFailure?.request_id === request.id) this._rebuildFailure = null;
      return convergence;
    }
    if (this.scheduledConvergenceDrains.has(key)) return convergence;
    if (this.activeConvergenceDrain && this.activeConvergenceDrain !== key) return convergence;
    if (!this.closeRestartAdmission(request.id)) return convergence;
    this.scheduledConvergenceDrains.add(key);
    this.activeConvergenceDrain = key;
    requestLog('info', 'request_self_merge_restart_scheduled', { subsystem: 'request', request_id: request.id, drain_identity: key, drain_cap_ms: RequestQueue.SELF_MERGE_DRAIN_CAP_MS });
    void this.drainAndRestart(request.id, admitted || undefined).catch(error => {
      if (this.activeConvergenceDrain === key) {
        this.activeConvergenceDrain = null;
        this.failedConvergenceDrain = key;
        this.scheduledConvergenceDrains.delete(key);
        this.reportRebuildFailure(request, `restart remains draining because authority shutdown failed: ${errorMessage(error) ?? String(error)}`);
      }
      requestLog('error', 'request_convergence_drain_failed', { subsystem: 'request', request_id: request.id, error: errorMessage(error) });
    });
    return convergence;
  }

  /**
   * Issue ded17e6 — after a successful self-merge, drain any foreign-repo
   * executions still in flight (up to the drain cap) before restarting so a
   * concurrent unrelated merge is not killed mid-flight, then restart. The
   * durable shutdown marker plus startup recovery remains the backstop when the
   * drain times out.
   */
  private async drainAndRestart(selfRequestId: string, admitted?: string): Promise<void> {
    const started = performance.now();
    const unsettled = new Map<string, () => object>();
    const waitFor = (name: string, promise: Promise<unknown>, describe: () => object) => {
      unsettled.set(name, describe);
      return promise.finally(() => unsettled.delete(name));
    };
    const foreign = [...this.inFlight.entries()]
      .filter(([id]) => id !== selfRequestId)
      .map(([id, promise]) => waitFor(id, promise, () => ({
        kind: "execution", request_id: id, phase: this.queuedAdmissions.has(promise) ? "admission" : "executing",
      })));
    // Issue 75f52ac — also let the background finalizer queue drain within the
    // same drain cap so in-flight Stage 3 work is not killed by the exit. The
    // durable merge_finalized_at IS NULL marker plus the startup sweep is the
    // backstop for anything still running when the cap is hit.
    // Issue 7d83fe5 — an acceptance run cannot survive the restart; stop it so
    // it cleans up its owned processes. Startup records it as interrupted and runs it again.
    const drainTargets = [...foreign, waitFor("finalizers", this.finalizerQueue.drain(), () => ({
      kind: "finalizers", ...this.finalizerQueue.pending(),
    }))];
    // Issue 3ffe025 — branch removal runs outside the finalizer queue; let each
    // runner finish the removal in hand, so no worktree is left half-trashed.
    drainTargets.push(waitFor("branch_removals", this.finalizerQueue.drain().then(() => {
      this.branchRemovalsStopping = true;
      return Promise.allSettled([...this.branchRemovals, ...[...this.branchRemovalRunners.values()].map(runner => runner.done)]);
    }), () => ({ kind: "branch_removals", checkout_roots: [...this.branchRemovalRunners.keys()] })));
    const acceptance = this.acceptanceRuns;
    if (acceptance) drainTargets.push(waitFor("acceptance", acceptance.pauseForRestart(), () => ({
      kind: "acceptance", ...acceptance.running(),
    })));
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(drainTargets),
        new Promise<void>((resolve) => {
          deadline = setTimeout(resolve, RequestQueue.SELF_MERGE_DRAIN_CAP_MS);
        }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
    requestLog(unsettled.size > 0 ? "warn" : "info", unsettled.size > 0 ? "request_self_merge_drain_capped" : "request_self_merge_drain_settled", {
      subsystem: "request", request_id: selfRequestId, elapsed_ms: Math.round(performance.now() - started),
      unsettled: [...unsettled.values()].map(describe => describe()),
    });
    // Issue ff784d8 — the exact restart tail starts immediately before exit,
    // after durable result publication and drain.
    if (admitted && await this.hookManager.admittedDrainIdentity(selfRequestId) !== admitted) {
      this.activeConvergenceDrain = null;
      this.scheduledConvergenceDrains.delete(admitted);
      if (!this.hookManager.runtimeHandoffOwnsRequest(selfRequestId) || this.convergenceForRequest(selfRequestId).state !== "pending") {
        this.reopenRestartAdmission(selfRequestId);
      }
      this.branchRemovalsStopping = false;
      requestLog("warn", "request_handoff_drain_ownership_changed", { subsystem: "request", request_id: selfRequestId });
      return;
    }
    if (this.disposed) return;
    this.recordSelfMergeShutdown(this.now());
    this.restartAvailability?.markRebuildStarted(selfRequestId);
    this.restartAvailability?.markShutdownStarted(selfRequestId);
    this.shuttingDown = true;
    this.failedConvergenceDrain = null;
    this._rebuildFailure = null;
    requestLog("info", "request_daemon_shutdown_started", { subsystem: "request", request_id: selfRequestId });
    try {
      this.broadcast({ event: DOMAIN_EVENTS.MANDIBLE_SHUTTING_DOWN, data: {
        request_id: selfRequestId, ...(this.startupEpoch ? { startup_epoch: this.startupEpoch } : {}),
      } });
    } catch (error) {
      requestLog("warn", "request_daemon_shutdown_signal_failed", { subsystem: "request", request_id: selfRequestId, error: errorMessage(error) ?? String(error) });
    }
    this.restartFn();
  }

  private handleOutput(chunk: RequestOutputChunk): void {
    if (this.disposed || !this.isDbOpen()) return;
    this.db
      .prepare("UPDATE requests SET output = output || ?, updated_at = ? WHERE id = ?")
      .run(chunk.text, chunk.timestamp, chunk.request_id);

    this.broadcast({
      event: DOMAIN_EVENTS.REQUEST_OUTPUT,
      data: chunk
    });
  }

  private async storeExecutionResult(
    id: string,
    result: RequestExecutionResult | null,
    error: string | null,
    expectedExecution?: string,
  ): Promise<void> {
    const finishObservation = this.beginObservation();
    try {
      if (this.disposed || !this.isDbOpen() || expectedExecution && !this.executionIsCurrent(id, expectedExecution)) return;
      const now = this.now();
      // Bug: f690657 — when result is null (executor threw before the child
      // process exited), use exit_code=1 rather than null. exit_code=null is
      // treated as "no exit code yet" which makes completed+null
      // look like a successful completion, hiding the failure from the user.
      let exitCode = result != null ? (result.exit_code ?? 1) : 1;
      const prior = this.requireRequest(id);
      if (prior.status !== "executing" && prior.status !== "approved") return;
      const observed = this.observationToken(prior.id, prior);

      if (exitCode === 0) {
        const failure = (await this.successfulMergeEvidenceFailure(prior));
        this.assertObservation(prior.id, observed);
        if (failure) {
          if (extractAtomicMergeState(prior.output).prepared) {
            this.db.prepare("UPDATE requests SET error = ?, updated_at = ? WHERE id = ?").run(failure, this.now(), prior.id);
            this.broadcast({ event: "request:updated", data: { request: this.requireRequest(prior.id) } });
            return;
          }
          exitCode = 1; error = failure;
        }
      }
      // Bug: 929c6d0 — when the executor ran but exited non-zero, populate the
      // error column with the tail of the captured output so the agent receiving
      // the request:resolved event can diagnose without a follow-up API call.
      let errorText = error;
      if (errorText == null && exitCode !== 0 && result != null) {
        errorText = tailLines(result.output, 20);
      }

      // Record the completion atomically with execution-signature evidence
      // (main: evidence must be durable with the completed row, before any
      // broadcast). The staged lifecycle then owns merged → resolved → finalized;
      // proven duplicate supersession (0c44fec) now runs in Stage 3.
      const commitEvidence = exitCode === 0 ? await this.prepareSuccessfulSignatureEvidence(prior) : (stored: MandibleRequest) => stored;
      this.assertObservation(prior.id, observed);
      const completed = this.db.transaction(() => {
        const status = requestExecutionStatus(exitCode);
        this.db
          .prepare(
            "UPDATE requests SET status = ?, resolved_at = ?, updated_at = ?, exit_code = ?, error = ? WHERE id = ?"
          )
          .run(status, now, now, exitCode, errorText, id);
        const stored = this.requireRequest(id);
        const evidenced = exitCode === 0 ? commitEvidence(this.ensureSuccessfulExecutionEvidence(stored)) : stored;
        this.appendLifecycleEvent({
          requestId: id,
          eventType: status,
          priorStatus: prior.status,
          nextStatus: status,
          actor: evidenced.execution_evidence_id
            ? { user_id: systemAction().user_id, evidence_method: "execution_evidence", evidence_id: evidenced.execution_evidence_id }
            : systemAction(),
          reason: errorText,
          occurredAt: now,
        });
        return evidenced;
      })();
      if (exitCode === 0) {
        // Issue 75f52ac — staged lifecycle: merged → Stage 2 → resolved → Stage 3.
        (await this.finalizeSuccessfulMerge(completed));
      } else {
        this.broadcast({
          event: DOMAIN_EVENTS.REQUEST_RESOLVED,
          data: this.buildResolvedPayload(completed)
        });
      }
      if (exitCode === 0) (await this.dropMergeCandidate(completed));
    } finally { finishObservation(); }
  }

  /**
   * Issue 75f52ac — the single post-merge entry point. Splits the old
   * afterSuccessfulMerge into three stages by cost:
   *
   *   Stage 1 (request:merged): broadcast immediately (merge type only) — the
   *     perceived-latency fix. The UI flips the row here, before any finalizer.
   *   Stage 2 (then request:resolved): critical finalizers whose completed
   *     state consumers rely on at request:resolved — persist merge_head_sha,
   *     deferred ledger completion (incl. issue closes), and direct work-unit
   *     resolution. request:resolved keeps its exact prior shape/semantics.
   *   Stage 3 (async queue, then request:finalized): the heavy git/codex spawns —
   *     pending-request revalidation, proven duplicate supersession, ancestry work-unit
   *     resolution + retention sweep, and worker-thread archiving.
   *
   * Failures (exit_code != 0), rejections, and expiries never reach here; they
   * emit request:resolved only, unchanged.
   *
   * Resolves true when it enqueued Stage 3.
   */
  private async finalizeSuccessfulMerge(completed: MandibleRequest): Promise<boolean> {
    this.finalizing.set(completed.id, (this.finalizing.get(completed.id) ?? 0) + 1);
    try { return await this.stageSuccessfulMerge(completed); }
    finally {
      const count = this.finalizing.get(completed.id)! - 1;
      if (count > 0) this.finalizing.set(completed.id, count);
      else this.finalizing.delete(completed.id);
    }
  }

  /** Merges inside `finalizeSuccessfulMerge`, by the number of calls in flight. */
  private readonly finalizing = new Map<string, number>();

  private async stageSuccessfulMerge(completed: MandibleRequest): Promise<boolean> {
    // Idempotent: an already-finalized merge needs no re-processing.
    if (completed.type === "merge" && completed.merge_finalized_at != null) {
      return false;
    }

    const observed = this.observationToken(completed.id, completed);
    if ((await this.successfulMergeEvidenceFailure(completed))) return false;
    this.assertObservation(completed.id, observed);

    // Stage 1 — broadcast request:merged immediately (merge type only).
    if (completed.type === "merge") {
      this.broadcast({ event: DOMAIN_EVENTS.REQUEST_MERGED, data: this.buildMergedPayload(completed) });
    }

    // Signature and execution evidence stay on the critical path, before
    // request:resolved: main verifies the merge signature against registered
    // credentials and finalizes signature evidence here rather than deferring it
    // to the background finalizer queue. Both helpers are idempotent, so
    // re-running them after the atomic execution-evidence write in
    // setResult/storeExecutionResult (and on the recovery paths that call in
    // directly) is safe.
    const attributed = this.ensureSuccessfulExecutionEvidence(completed);
    const evidenced = (await this.attachSuccessfulSignatureEvidence(attributed));

    // Stage 2 — critical, pure-SQLite finalizers.
    const evidencedObservation = this.observationToken(evidenced.id, evidenced);
    const mergeHeadSha = evidenced.merge_head_sha ?? (await this.resolveMergeHeadShaForRequest(evidenced));
    this.assertObservation(evidenced.id, evidencedObservation);
    if (evidenced.type === "merge" && mergeHeadSha && evidenced.merge_head_sha == null) {
      // Persist merge_head_sha now: the head branch may be deleted before Stage 3
      // runs, and later steps depend on it for ancestry evidence.
      this.db
        .prepare(
          "UPDATE requests SET merge_head_sha = COALESCE(merge_head_sha, ?), updated_at = ? WHERE id = ?"
        )
        .run(mergeHeadSha, this.now(), evidenced.id);
    }
    const finalized = this.requireRequest(evidenced.id);
    (await this.applyLedgerCompletionForRequest(finalized));
    // Bug: 8a281b3 — resolve work units on successful merge (best-effort;
    // work_units table may not exist in test DBs or fresh installs mid-migration).
    // Direct matches finish here; ancestry scans remain in Stage 3.
    let directObservation = this.observationToken(finalized.id, finalized);
    if (this.tableExists("work_units")) {
      try {
        const resolved = await this.resolveDirectWorkUnitsOnMerge(finalized);
        directObservation = resolved.observation;
      } catch (err) {
        if (err instanceof RepoIdentityReadSetChanged || this.phaseAbort.signal.aborted) throw err;
        requestLog("warn", "request_work_units_resolve_failed", {
          subsystem: "request",
          request_id: finalized.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.assertObservation(finalized.id, directObservation);

    // Stage 2 complete — consumers (UI, notices) observe resolved
    // ledger/work-unit state here. Shape/semantics unchanged from before.
    this.broadcast({ event: DOMAIN_EVENTS.REQUEST_RESOLVED, data: this.buildResolvedPayload(finalized) });

    // Stage 3 — enqueue the heavy finalizers. Overflow is a backstop, not an
    // error: the row stays merge_finalized_at IS NULL and the backstop check
    // re-enqueues it.
    if (!this.finalizerQueue.enqueue(completed.id)) {
      requestLog("info", "request_finalizer_enqueue_overflow", {
        subsystem: "request",
        request_id: completed.id,
      });
      return false;
    }
    return true;
  }

  /** Decision (a) of cfc66a6: a merge into the protected branch moves the artifacts of the paths it renamed. */
  private moveReviewedRenames(request: MandibleRequest): ReviewedRenameMove[] {
    const mergeSha = extractSuccessfulMergeCommitSha(request.output);
    const project = request.repo ? resolveProjectRef(this.db, request.repo) : null;
    const renames = (request.change_report?.files ?? []).flatMap(file =>
      file.change_kind === "renamed" && file.old_path && file.new_path ? [{ old_path: file.old_path, new_path: file.new_path }] : []);
    if (request.type !== "merge" || !mergeSha || !project?.ok || !request.base_branch || renames.length === 0) return [];
    const moves = withRequestOrigin(requestInitiatingOrigin(this.db, request.id), () => moveReviewedRenames(this.db,
      { project_id: project.project.id, branch: request.base_branch!, commit: mergeSha, actor: `request:${request.id}` }, renames));
    for (const move of moves) {
      if (!move.moved) requestLog("info", "request_rename_artifact_unmoved", { subsystem: "request", request_id: request.id, ...move });
    }
    return moves;
  }

  private finalizerDecisionSnapshot(requestId: string): string {
    const snapshot = JSON.parse(requestSnapshot(this.db, requestId));
    delete snapshot.request.updated_at;
    delete snapshot.request.merge_finalizer_state;
    return JSON.stringify([snapshot, this.custodyAuthority(this.requireRequest(requestId))]);
  }

  /**
   * Issue 75f52ac — Stage 3 processor run by the FinalizerQueue. Per-step durable
   * state in merge_finalizer_state makes it crash-safe: a daemon restart mid-way
   * resumes the remaining steps. Each step is idempotent, so a crash between the
   * JSON update and the step effect re-runs the step without double-applying.
   * A step that throws is retried on RETRY_DELAYS_MS, up to
   * FINALIZER_MAX_ATTEMPTS attempts; after that it is marked failed (surfaced in request:finalized) so the request
   * still finalizes. Never throws.
   */
  private async runBackgroundFinalizers(requestId: string, markStep: (step: FinalizerStepName) => void): Promise<void> {
    // Issue 75f52ac — bail cleanly if the queue was disposed or its DB closed
    // between enqueue and processing (common in tests that dispose right after a
    // successful setResult). Anything left unfinalized is picked up by the
    // startup sweep on the next daemon boot.
    if (this.disposed || !this.isDbOpen()) {
      return;
    }
    // Exact-id lookup (not getRequest): the queue holds the precise id, so we
    // must not prefix-resolve it, and this avoids getRequest's reconcilePending side
    // effect on the background path.
    const row = this.db
      .prepare("SELECT * FROM requests WHERE id = ?")
      .get(requestId) as Record<string, unknown> | undefined;
    if (!row) {
      return;
    }
    const request = mapRow(row);
    if (request.status !== "completed" || request.exit_code !== 0) {
      return;
    }
    if (request.merge_finalized_at != null) {
      return;
    }

    const originalObservation = this.observationToken(request.id, request);
    if (await this.successfulMergeEvidenceFailure(request)) return;
    this.assertObservation(request.id, originalObservation);
    const mergeHeadSha = request.merge_head_sha ?? await this.resolveMergeHeadShaForRequest(request);
    this.assertObservation(request.id, originalObservation);
    if (request.merge_head_sha == null && mergeHeadSha) {
      this.db.prepare("UPDATE requests SET merge_head_sha = ? WHERE id = ? AND merge_head_sha IS NULL").run(mergeHeadSha, requestId);
    }
    let finalized = this.requireRequest(requestId);
    const decisionSnapshot = () => this.finalizerDecisionSnapshot(requestId);
    let validatedDecision = decisionSnapshot();
    const state = this.readFinalizerState(requestId);

    const steps: Array<{ name: FinalizerStepName; run: () => Promise<FinalizerStepOutput | void> }> = [
      {
        name: "revalidate_pending",
        run: async () => {
          await this.revalidatePendingMergeRequests(finalized);
        },
      },
      {
        name: "auto_dismiss_duplicates",
        run: async () => {
          await this.autoSupersedeDuplicates(finalized);
        },
      },
      {
        name: "resolve_ancestry_work_units",
        run: async () => {
          if (this.tableExists("work_units")) {
            const resolved = await this.resolveAncestryWorkUnitsOnMerge(finalized, successor => { validatedDecision = successor; });
            return { resolved_work_unit_ids: resolved };
          }
          return { resolved_work_unit_ids: [] };
        },
      },
      {
        name: "move_reviewed_renames",
        run: async () => ({ renamed_artifacts: this.moveReviewedRenames(finalized) }),
      },
      {
        name: "archive_worker_threads",
        run: async () => {
          const archiveResult = await this.archiveCompletedWorkerThreads(finalized);
          // This step schedules the shared policy; native reconciliation has its own persisted deadline.
          if (archiveResult.attempt_failures > 0) {
            throw new Error(
              `codex thread archive failed for ${archiveResult.attempt_failures} candidate(s)`,
            );
          }
          return { archived_thread_count: archiveResult.archived };
        },
      },
      {
        name: REMOVE_MERGED_BRANCHES_STEP,
        run: async () => ({ branches: await this.landedBranches(finalized, state) }),
      },
    ];

    for (const step of steps) {
      // A concurrent dispose/close aborts the pass; the sweep resumes it later.
      if (this.disposed || !this.isDbOpen()) {
        return;
      }
      if (decisionSnapshot() !== validatedDecision) {
        requestLog("warn", "request_finalizer_request_changed", { subsystem: "request", request_id: requestId, step: step.name });
        return;
      }
      finalized = this.requireRequest(requestId);
      const entry = state[step.name];
      if (entry?.state === "done" || entry?.state === "failed") {
        continue;
      }
      try {
        markStep(step.name);
        const output = await step.run();
        // Persist the step's output into its durable state entry so the terminal
        // payload survives later passes that skip this (now done) step and
        // survives a crash/replay of the row.
        state[step.name] = {
          state: "done",
          attempts: (entry?.attempts ?? 0) + 1,
          at: this.now(),
          ...(output && Object.keys(output).length > 0 ? { output } : {}),
        };
      } catch (err) {
        const attempts = (entry?.attempts ?? 0) + 1;
        const message = err instanceof Error ? err.message : String(err);
        const progress = state[step.name]?.output;
        state[step.name] = {
          state: attempts >= FINALIZER_MAX_ATTEMPTS ? "failed" : "pending",
          attempts,
          error: message,
          at: this.now(),
          ...(progress ? { output: progress } : {}),
        };
        requestLog("warn", "request_finalizer_step_failed", {
          subsystem: "request",
          request_id: requestId,
          step: step.name,
          attempts,
          error: message,
        });
      }
      if (decisionSnapshot() !== validatedDecision) {
        requestLog("warn", "request_finalizer_request_changed", { subsystem: "request", request_id: requestId, step: step.name });
        return;
      }
      this.writeFinalizerState(requestId, state);
    }

    // Finalize only once every step is terminal (done or failed@max). A step
    // still eligible for retry leaves the row unfinalized until its retry.
    const allTerminal = FINALIZER_STEP_NAMES.every((name) => {
      const entry = state[name];
      return entry?.state === "done" || entry?.state === "failed";
    });
    if (!allTerminal) {
      const failures = Math.max(0, ...FINALIZER_STEP_NAMES.map(name => state[name]?.state === "pending" ? state[name]!.attempts : 0));
      this.scheduleRetry(`finalizer:${requestId}`, failures, () => {
        if (!this.finalizerQueue.enqueue(requestId)) requestLog("info", "request_finalizer_enqueue_overflow", { subsystem: "request", request_id: requestId });
      });
      return;
    }

    // At-least-once delivery contract (integration reconciliation, issue 75f52ac):
    // broadcast request:finalized BEFORE writing the durable merge_finalized_at
    // marker. The periodic/startup sweep excludes marker-set rows, so a marker
    // written before the broadcast would permanently drop the event if the daemon
    // died in between. Broadcasting first means a crash after the broadcast but
    // before the marker write causes the next sweep to re-finalize and emit a
    // DUPLICATE request:finalized — consumers tolerate this because finalization
    // handling (cache/graph invalidation, work-unit reconciliation) is idempotent.
    const finalizedAt = this.now();
    const finalizedRowData = this.db
      .prepare("SELECT * FROM requests WHERE id = ?")
      .get(requestId) as Record<string, unknown> | undefined;
    const finalizedRow = finalizedRowData ? mapRow(finalizedRowData) : finalized;
    // The durable marker has not been written yet; surface the timestamp we are
    // about to persist in the payload so it matches the durable row.
    finalizedRow.merge_finalized_at = finalizedRow.merge_finalized_at ?? finalizedAt;
    const failedSteps = FINALIZER_STEP_NAMES.filter((name) => state[name]?.state === "failed");
    if (failedSteps.length > 0) {
      requestLog("warn", "request_finalizer_completed_with_failures", {
        subsystem: "request",
        request_id: requestId,
        failed_steps: failedSteps,
      });
    }
    this.broadcast({
      event: DOMAIN_EVENTS.REQUEST_FINALIZED,
      data: this.buildFinalizedPayload(finalizedRow, state),
    });
    this.markSuccessfulMergeFinalized(finalized, mergeHeadSha, finalizedAt);
    void this.removeBranches({ merge: finalized });
  }

  /** Test hook — resolve once all enqueued finalizers and the branch removals they started settle. */
  async drainFinalizers(): Promise<void> {
    const finishObservation = this.beginObservation();
    try {
      await this.finalizerQueue.drain();
      await Promise.all(this.branchRemovals);
    } finally { finishObservation(); }
  }

  private readFinalizerState(id: string): FinalizerState {
    let raw: string | null | undefined;
    try {
      const row = this.db
        .prepare("SELECT merge_finalizer_state FROM requests WHERE id = ?")
        .get(id) as { merge_finalizer_state?: string | null } | undefined;
      raw = row?.merge_finalizer_state;
    } catch {
      return {};
    }
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as FinalizerState) : {};
    } catch {
      return {};
    }
  }

  private writeFinalizerState(id: string, state: FinalizerState): void {
    if (this.disposed || !this.isDbOpen()) {
      return;
    }
    try {
      this.db
        .prepare("UPDATE requests SET merge_finalizer_state = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(state), this.now(), id);
      this.raiseNotice(id);
    } catch (error) {
      requestLog("warn", "request_finalizer_state_write_failed", {
        subsystem: "request",
        request_id: id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * The merge finalizer's branch-removal step: the branches the merge landed,
   * each `pending`. The checkout's removal runner removes them after the merge
   * finalizes.
   */
  private async landedBranches(request: MandibleRequest, state: FinalizerState): Promise<BranchRemoval[]> {
    if (request.type !== "merge") return [];
    this.requireExternalEffects("Merged-branch removal");
    const listed = state[REMOVE_MERGED_BRANCHES_STEP]?.output?.branches;
    if (listed) return listed;
    const { lanes, held } = await this.deliveredLanes(request);
    return listLandedBranches((await this.mergeLanding(request)).checkoutRoot, request.head_branch ?? null, lanes, held);
  }

  private async removeLandedBranch(request: MandibleRequest, landing: MergeLanding, branch: BranchRemoval): Promise<BranchRemoval> {
    const { entry, error } = await removeLandedBranch(this.db, landing, branch);
    if (error) {
      requestLog("warn", "request_merged_branch_refused", { subsystem: "request", request_id: request.id, branch: branch.branch, error });
    }
    return entry;
  }

  private async mergeLanding(request: MandibleRequest): Promise<MergeLanding> {
    const cwd = request.cwd ?? request.target_repo_root;
    if (!cwd || !request.base_branch) throw new Error("merged-branch removal requires the merge checkout and target branch");
    return { checkoutRoot: await checkoutTopLevel(cwd), target: request.base_branch, issueRefs: request.issue_closures ?? [] };
  }

  /**
   * The lanes a merge delivered, by registration: branches of this
   * repository's resolved work units whose `parent_branch` chain reaches the
   * head through resolved units. Ancestry never selects a lane. `held` names
   * the branches an open or committed work unit of this repository still holds.
   */
  private async deliveredLanes(request: MandibleRequest): Promise<{ lanes: string[]; held: Set<string> }> {
    const head = request.head_branch;
    if (!head || !this.tableExists("work_units")) return { lanes: [], held: new Set() };
    const rows = this.db.prepare(
      "SELECT repo_id, branch, parent_branch, state FROM work_units WHERE branch IS NOT NULL AND state IN ('open', 'committed', 'resolved')",
    ).all() as Array<{ repo_id: string; branch: string; parent_branch: string | null; state: string }>;
    const beneath = (units: typeof rows) => {
      const children = new Map<string, string[]>();
      for (const row of units) {
        if (row.state === "resolved" && row.parent_branch) children.set(row.parent_branch, [...children.get(row.parent_branch) ?? [], row.branch]);
      }
      const reached = new Set([head]);
      const frontier = [head];
      for (let parent = frontier.pop(); parent !== undefined; parent = frontier.pop()) {
        for (const child of children.get(parent) ?? []) {
          if (!reached.has(child)) frontier.push(child);
          reached.add(child);
        }
      }
      return reached;
    };
    const anyRepo = beneath(rows);
    const relevant = rows.filter(row => anyRepo.has(row.branch));
    if (relevant.length === 0) return { lanes: [], held: new Set() };
    const identity = await observeRepoIdentities(this.db, [request.repo, ...relevant.map(row => row.repo_id)],
      [request.target_repo_root, request.cwd, ...relevant.map(row => row.repo_id)], this.phaseAbort.signal);
    const sameRepo = requestRepoMatcher(this.db, request, identity);
    const local = relevant.filter(row => sameRepo.matches(row.repo_id));
    const reached = beneath(local);
    reached.delete(head);
    return { lanes: [...reached], held: new Set(local.filter(row => row.state !== "resolved").map(row => row.branch)) };
  }

  /**
   * One removal runner per checkout root. `again` asks a running one for
   * another pass, and `counted` makes that pass a counted one.
   */
  private readonly branchRemovalRunners = new Map<string, { again: boolean; counted: boolean; done: Promise<void> }>();
  private readonly mergeCheckoutRoots = new Map<string, string>();
  private readonly branchRemovals = new Set<Promise<void>>();
  /** Set by a self-merge restart: runners stop after the removal in hand, and no new one starts. */
  private branchRemovalsStopping = false;

  /**
   * Remove pending branches and retry those kept for a preview that has since
   * been discarded or a trash refusal, each checkout root in its own runner, so
   * one slow removal holds up no other repository. A merge kicks the runner of
   * its own checkout; startup and a storage pass that discarded a preview kick
   * every one. A pass that leaves a merge's branch refused retries that merge
   * on the retry schedule. The backstop check sweeps every checkout, which
   * also meets a preview discarded by anything else. Sweeps and retries are
   * counted: they retry `failed` branches, and only they count toward failing
   * a checkout the runner cannot reach.
   */
  private removeBranches(scope: BranchRemovalScope): Promise<void> {
    if (!this.allowExternalEffects || this.disposed || this.branchRemovalsStopping) return Promise.resolve();
    const removal = this.dispatchBranchRemovals(scope)
      .catch(error => { if (!this.disposed) requestLog("warn", "request_branch_removal_failed", { subsystem: "request", error: errorMessage(error) }); })
      .finally(() => { this.branchRemovals.delete(removal); });
    this.branchRemovals.add(removal);
    return removal;
  }

  private async dispatchBranchRemovals(scope: BranchRemovalScope): Promise<void> {
    const finishObservation = this.beginObservation();
    try {
      const counted = scope === "sweep" || typeof scope === "object" && "retry" in scope;
      const requests = typeof scope === "string" ? this.branchRemovalRequests(scope === "sweep") : ["merge" in scope ? scope.merge : scope.retry];
      const roots = new Set<string>();
      for (const request of requests) {
        const root = await this.mergeCheckoutRoot(request, counted);
        if (root) roots.add(root);
      }
      await Promise.all([...roots].map(root => this.runBranchRemovals(root, counted)));
      if (scope !== "sweep" && !this.branchRemovalsHalted()) for (const request of requests) this.scheduleBranchRemovalRetry(request.id);
    } finally { finishObservation(); }
  }

  private runBranchRemovals(root: string, counted: boolean): Promise<void> {
    const running = this.branchRemovalRunners.get(root);
    if (running) {
      running.again = true;
      running.counted ||= counted;
      return running.done;
    }
    const runner = { again: true, counted, done: Promise.resolve() };
    this.branchRemovalRunners.set(root, runner);
    runner.done = (async () => {
      let finishObservation: (() => void) | null = null;
      try {
        finishObservation = this.beginObservation();
        while (runner.again && !this.branchRemovalsHalted()) {
          const passCounted = runner.counted;
          runner.again = false;
          runner.counted = false;
          await this.removeBranchesAt(root, passCounted);
        }
      } finally {
        // Synchronous with the last `again` check, so no kick lands on a runner that has stopped.
        this.branchRemovalRunners.delete(root);
        finishObservation?.();
      }
    })()
      .catch(error => { if (!this.disposed) requestLog("warn", "request_branch_removal_failed", { subsystem: "request", checkout_root: root, error: errorMessage(error) }); });
    return runner.done;
  }

  private branchRemovalsHalted(): boolean {
    return this.disposed || !this.isDbOpen() || this.branchRemovalsStopping;
  }

  /**
   * Finalized merges with a branch still pending removal or kept for a reason
   * that can clear, and with `failed`, one whose removal failed.
   */
  private branchRemovalRequests(failed: boolean): MandibleRequest[] {
    return (this.db.prepare(
      `SELECT * FROM requests
        WHERE type = 'merge' AND status = 'completed' AND merge_finalized_at IS NOT NULL
          AND json_valid(merge_finalizer_state)
          AND EXISTS (
            SELECT 1 FROM json_each(merge_finalizer_state, '$.${REMOVE_MERGED_BRANCHES_STEP}.output.branches') AS branch
             WHERE json_extract(branch.value, '$.result') = 'pending'
                OR (? AND json_extract(branch.value, '$.result') = 'failed')
                OR (json_extract(branch.value, '$.result') = 'kept'
                    AND json_extract(branch.value, '$.reason') IN (${RETRIED_KEPT_REASONS.map(() => "?").join(", ")})))
        ORDER BY created_at`,
    ).all(failed ? 1 : 0, ...RETRIED_KEPT_REASONS) as Record<string, unknown>[]).map(mapRow);
  }

  private async mergeCheckoutRoot(request: MandibleRequest, counted: boolean): Promise<string | null> {
    const known = this.mergeCheckoutRoots.get(request.id);
    if (known) return known;
    const landing = await this.removalLanding(request, counted);
    if (landing) this.mergeCheckoutRoots.set(request.id, landing.checkoutRoot);
    return landing?.checkoutRoot ?? null;
  }

  /**
   * The merge's landing, or null after recording why the runner cannot reach
   * it. Only counted passes count: a checkout missing or unreachable for
   * `FINALIZER_MAX_ATTEMPTS` counted passes in a row (its two retries, then
   * the backstop sweep) fails every branch still to remove, once; a later
   * pass that reaches it clears the count.
   */
  private async removalLanding(request: MandibleRequest, counted: boolean): Promise<MergeLanding | null> {
    let landing: MergeLanding | null = null;
    let failure: string | null = null;
    try { landing = await this.mergeLanding(request); }
    catch (error) { failure = errorMessage(error) ?? String(error); }
    const state = this.readFinalizerState(request.id);
    const entry = state[REMOVE_MERGED_BRANCHES_STEP];
    const branches = entry?.output?.branches;
    if (!entry || !branches) return landing;
    if (landing) {
      if (entry.removal_failures) {
        const { removal_failures: _cleared, ...rest } = entry;
        state[REMOVE_MERGED_BRANCHES_STEP] = rest;
        this.writeFinalizerState(request.id, state);
      }
      return landing;
    }
    if (!counted) return null;
    const checkout = request.cwd ?? request.target_repo_root;
    const detail = !checkout || !existsSync(checkout)
      ? `checkout ${checkout ?? "(unrecorded)"} no longer exists`
      : failure ?? "checkout unreachable";
    const failures = (entry.removal_failures ?? 0) + 1;
    const next = failures >= FINALIZER_MAX_ATTEMPTS
      ? branches.map(branch => branch.result === "pending" || isRetriedKeptBranch(branch)
        ? { ...branch, result: "failed" as const, reason: null, detail }
        : branch)
      : branches;
    if (failures > FINALIZER_MAX_ATTEMPTS && JSON.stringify(next) === JSON.stringify(branches)) return null;
    requestLog("warn", "request_branch_removal_failed", { subsystem: "request", request_id: request.id, error: detail, failures });
    state[REMOVE_MERGED_BRANCHES_STEP] = { ...entry, at: this.now(), removal_failures: failures, output: { branches: next } };
    this.writeFinalizerState(request.id, state);
    return null;
  }

  /**
   * One pass over the merges landed in `root`. Each result is written as it
   * lands, so a restart resumes the branches still pending, and a counted
   * pass's success rewrites a `failed` branch.
   */
  private async removeBranchesAt(root: string, counted: boolean): Promise<void> {
    for (const request of this.branchRemovalRequests(counted)) {
      if (await this.mergeCheckoutRoot(request, false) !== root) continue;
      const landing = await this.removalLanding(request, counted);
      if (!landing) continue;
      const state = this.readFinalizerState(request.id);
      const entry = state[REMOVE_MERGED_BRANCHES_STEP];
      const branches = entry?.output?.branches;
      if (!entry || !branches) continue;
      for (const [index, branch] of branches.entries()) {
        if (branch.result !== "pending" && !isRetriedKeptBranch(branch) && !(counted && branch.result === "failed")) continue;
        if (awaitsPreviewDiscard(branch)) continue;
        if (this.branchRemovalsHalted()) return;
        const next = await this.removeLandedBranch(request, landing, branch);
        if (JSON.stringify(next) === JSON.stringify(branch)) continue;
        branches[index] = next;
        state[REMOVE_MERGED_BRANCHES_STEP] = { ...entry, at: this.now(), output: { branches } };
        this.writeFinalizerState(request.id, state);
      }
    }
  }

  private beginObservation(): () => void {
    if (this.disposed) throw new RequestQueueError("invalid_status", "Request queue is disposing.");
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    this.observations.add(pending);
    return () => { this.observations.delete(pending); finish(); };
  }

  private executionToken(id: string): string {
    const request = this.requireRequest(id);
    const custody = this.custodyAuthority(request);
    return JSON.stringify([request.id, request.status, request.approved_at, request.last_executed_at,
      request.command, request.title, request.commit_message, request.verification, request.caveats,
      request.commit_message_digest, request.approved_by_user_id,
      request.execution_evidence_id,
      request.cwd, request.target_repo_root, request.base_branch, request.head_branch,
      request.merge_preflight_base_sha, request.merge_head_sha, request.merge_effective_head_sha, request.merge_candidate_tree_sha, request.merge_candidate_pin_sha, custody]);
  }

  private executionIsCurrent(id: string, token: string): boolean {
    return !this.disposed && this.isDbOpen() && this.readRequestByExactId(id) !== null && this.executionToken(id) === token;
  }

  private assertExecution(id: string, token: string): void {
    if (!this.executionIsCurrent(id, token)) throw new RequestQueueError("lifecycle_conflict", "Execution changed during repository observation.");
  }

  private observationToken(id: string, expected?: MandibleRequest): string {
    if (this.disposed || !this.isDbOpen()) throw new RequestQueueError("invalid_status", "Request queue is disposing.");
    const request = this.requireRequest(id);
    if (expected && Object.keys(request).some(key => JSON.stringify(request[key as keyof MandibleRequest]) !== JSON.stringify(expected[key as keyof MandibleRequest]))) throw new RequestQueueError("lifecycle_conflict", "Observed request version is no longer current.");
    const revision = this.db.prepare("SELECT MAX(revision) AS revision FROM request_lifecycle_events WHERE request_id = ?").get(id);
    const custody = this.custodyAuthority(request);
    return JSON.stringify([requestSnapshot(this.db, id), revision, custody]);
  }

  private assertObservation(id: string, token: string): void {
    if (this.disposed) throw new RequestQueueError("invalid_status", "Request queue is disposing.");
    if (this.observationToken(id) !== token) throw new RequestQueueError("lifecycle_conflict", "Request or execution changed during repository observation.");
  }

  private assertPublicationAuthority(request: MandibleRequest, credentialId: string | null): void {
    if (request.approval_required === false) return;
    if (!request.approved_by_user_id || !credentialId || authorizedMergeSignerLines(this.db, request.approved_by_user_id, credentialId).length === 0) {
      throw new RequestQueueError("invalid_status", "Publication signer is no longer authorized.");
    }
  }

  private async attachSuccessfulSignatureEvidence(request: MandibleRequest): Promise<MandibleRequest> {
    const token = this.observationToken(request.id, request);
    const commit = await this.prepareSuccessfulSignatureEvidence(request);
    this.assertObservation(request.id, token);
    return commit(this.requireRequest(request.id));
  }

  private async prepareSuccessfulSignatureEvidence(request: MandibleRequest): Promise<(stored: MandibleRequest) => MandibleRequest> {
    if (request.type !== "merge" || !request.requested_by_user_id) return stored => stored;
    if (request.approval_required === false) {
      const failure = await this.successfulMergeEvidenceFailure(request);
      if (failure) throw new RequestQueueError("invalid_status", `Exact publication evidence became unavailable during completion; retain the request for recovery. ${failure}`);
      return stored => stored;
    }

    const commitSha = extractSuccessfulMergeCommitSha(request.output);
    const cwd = request.target_repo_root ?? request.cwd;
    let targetHeadSha: string | null = null;
    if (cwd && request.base_branch) {
      try {
        targetHeadSha = (await resolveBranchHeadSha(cwd, request.base_branch));
      } catch {
        targetHeadSha = null;
      }
    }
    let verification: MergeSignatureVerification;
    try {
      verification = cwd && commitSha && request.approved_by_user_id
        ? (await verifyApprovedMerge(this.db, cwd, request, commitSha))
        : { verified: false, commit_sha: commitSha, fingerprint: null, credential_id: null, user_id: null, reason: "missing_publication_identity" };
    } catch {
      verification = {
        verified: false,
        commit_sha: commitSha,
        fingerprint: null,
        credential_id: null,
        user_id: null,
        reason: "verification_error",
      };
    }
    if (!verification.verified || verification.user_id !== request.approved_by_user_id || (await this.successfulMergeEvidenceFailure(request))) {
      throw new RequestQueueError("invalid_status", "Exact operator-authorized publication evidence became unavailable during completion; retain the request for recovery.");
    }
    return (stored) => this.db.transaction(() => {
      this.assertPublicationAuthority(stored, verification.credential_id);
      const authorizationEvidence = stored.execution_evidence_id ? getAttributionEvidence(this.db, stored.execution_evidence_id) : null;
      if (authorizationEvidence?.details.publication_verified === true) {
        if (authorizationEvidence.details.commit_sha !== verification.commit_sha) throw new Error("Recorded publication differs from the verified merge.");
        return stored;
      }
      const verifiedAt = stored.resolved_at ?? this.now();
      const current = this.readRequestByExactId(request.id);
      if (!current) throw new Error(`Request '${request.id}' disappeared during finalization.`);
      if (current.execution_evidence_id !== (authorizationEvidence?.id ?? null)) {
        const existing = current.execution_evidence_id
          ? getAttributionEvidence(this.db, current.execution_evidence_id)
          : null;
        if (existing?.evidence_method === "credential_signature") return current;
        throw new Error("Request execution evidence changed during signature finalization.");
      }

      const evidence = addAttributionEvidence(this.db, {
        evidence_method: "credential_signature",
        credential_id: verification.credential_id,
        details: {
          auth_request_id: request.id,
          authorizer_user_id: request.approved_by_user_id,
          executor_user_id: systemAction().user_id,
          verified: verification.verified,
          publication_verified: true,
          commit_sha: verification.commit_sha,
          target_head_sha: targetHeadSha,
          fingerprint: verification.fingerprint,
          signer_user_id: verification.user_id,
          reason: verification.reason,
          authorization_evidence_id: authorizationEvidence?.id ?? null,
          authorization_evidence_method: authorizationEvidence?.evidence_method ?? null,
        },
      }, verifiedAt);
      const update = this.db.prepare(
        "UPDATE requests SET execution_evidence_id = ?, updated_at = ? WHERE id = ? AND execution_evidence_id IS ?",
      ).run(evidence.id, verifiedAt, request.id, authorizationEvidence?.id ?? null);
      if (update.changes !== 1) {
        throw new Error("Request signature evidence pointer update was not applied.");
      }
      const finalized = this.readRequestByExactId(request.id);
      if (!finalized) throw new Error(`Request '${request.id}' disappeared during finalization.`);
      return finalized;
    })();
  }

  private unfinalizedMerges(): MandibleRequest[] {
    return (this.db.prepare(
      "SELECT * FROM requests WHERE type = 'merge' AND status = 'completed' AND exit_code = 0 AND merge_finalized_at IS NULL",
    ).all() as Record<string, unknown>[]).map(mapRow);
  }

  private async sweepSuccessfulMergeFinalizers(): Promise<void> {
    for (const request of this.unfinalizedMerges()) (await this.finalizeSuccessfulMerge(request));
  }

  private pendingMergeRowsForCheck({ baseBranch, excludeId }: { baseBranch: string; excludeId: string | null }): MandibleRequest[] {
    const args: unknown[] = [baseBranch];
    let where = "type = 'merge' AND base_branch = ? AND head_branch IS NOT NULL AND status IN ('pending', 'approved', 'executing')";
    if (excludeId) { where += " AND id != ?"; args.push(excludeId); }
    return (this.db.prepare(`SELECT * FROM requests WHERE ${where} ORDER BY COALESCE(skipped_at, created_at) ASC, created_at ASC`).all(...args) as Record<string, unknown>[]).map(mapRow);
  }

  private async observePendingMergeQueue(input: { repo: string | null; baseBranch: string; excludeId: string | null }): Promise<{ requests: MandibleRequest[]; assertCurrent(): void }> {
    for (let attempt = 0; ; attempt++) {
      const rows = this.pendingMergeRowsForCheck(input);
      const decision = (requests: MandibleRequest[]) => JSON.stringify(requests.map(row => [row.id, row.status, row.repo, row.cwd, row.target_repo_root, row.base_branch, row.head_branch, row.merge_head_sha, row.merge_effective_head_sha, row.skipped_at, row.created_at]));
      const snapshot = decision(rows);
      const identity = await observeRepoIdentities(this.db, [input.repo, ...rows.map(row => row.repo)], [], this.phaseAbort.signal);
      const assertCurrent = () => {
        identity.assertCurrent();
        if (decision(this.pendingMergeRowsForCheck(input)) !== snapshot) throw new RepoIdentityReadSetChanged("Pending merge queue changed during identity observation; retry its preflight.");
      };
      try { assertCurrent(); }
      catch (error) { if (!(error instanceof RepoIdentityReadSetChanged)) throw error; if (attempt >= 2) throw new RequestQueueError("lifecycle_conflict", error.message); continue; }
      const keys = identity.keysForRef(input.repo);
      return { requests: !input.repo ? rows : rows.filter(row => this.repoRefsMatch(input.repo, keys, row.repo ?? null, identity)), assertCurrent };
    }
  }

  private async pendingMergeRequestsForCheck(input: { repo: string | null; baseBranch: string; excludeId: string | null }): Promise<MandibleRequest[]> {
    return (await this.observePendingMergeQueue(input)).requests;
  }

  private mergeQueueFingerprint(requests: MandibleRequest[]): string {
    const payload = requests.map((request) => ({
      id: request.id,
      status: request.status,
      head_branch: request.head_branch ?? null,
      merge_head_sha: request.merge_effective_head_sha ?? request.merge_head_sha ?? null,
      skipped_at: request.skipped_at ?? null,
      created_at: request.created_at,
    }));
    return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  }

  private async resolveBranchHeadForCheck(cwd: string, branch: string): Promise<string | null> {
    try {
      return (await resolveBranchHeadSha(cwd, branch));
    } catch {
      return null;
    }
  }

  /** A merge target's commit, or the null object id when it is unborn. */
  private async resolveTargetHeadForCheck(cwd: string, branch: string): Promise<string | null> {
    try {
      return (await resolveTargetBranchSha(cwd, branch));
    } catch {
      return null;
    }
  }

  private async mergeTree(
    cwd: string,
    base: string,
    head: string
  ): Promise<MergeTreeResult> {
    try {
      if (isUnbornBase(base)) {
        const tree = (await childOutput("git", ["rev-parse", "--verify", `${head}^{tree}`], {
          cwd, encoding: "utf8", timeout: 10_000, env: requestGitEnv(),
        })).trim();
        return { status: "clean", tree, files: [], message: "clean" };
      }
      const stdout = (await childOutput("git", ["merge-tree", "--write-tree", base, head], {
        cwd,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
        timeout: 10_000,
        env: requestGitEnv(),
      })).trim();
      const tree = stdout.split(/\s+/)[0] ?? "";
      if (!tree) {
        return { status: "error", files: [], message: "git merge-tree did not return a tree" };
      }
      return { status: "clean", tree, files: [], message: "clean" };
    } catch (error) {
      const output = outputFromExecError(error);
      const failure = classifyGitFailure(error);
      // `git merge-tree --write-tree` exits 1 for a conflicted merge and 128
      // for a fatal: bad revision, not a repository, corrupt object database,
      // index.lock contention. Only exit 1 is evidence about the merge.
      //
      // The previous test asked whether the SPAWN errno was ENOENT/EACCES/
      // ENOTDIR, so every fatal — none of which sets those — was classified as
      // a conflict. Since a fatal never prints `CONFLICT (...)`, the result was
      // `conflict` with an empty file list: an infrastructure failure reported
      // to `mandible request check` as a clean-looking merge conflict, which is
      // exactly the distinction policy requires be preserved.
      if (failure.kind === "exit" && failure.status === 1) {
        return {
          status: "conflict",
          files: (await conflictFilesFromMergeTreeOutput(output, cwd, base, head)),
          message: output.trim() || "git merge-tree reported a conflict"
        };
      }
      return {
        status: "error",
        files: [],
        message: describeGitFailure(failure, "merge check"),
      };
    }
  }

  /**
   * Issue 91e9c23 — the one reader of a protected checkout's readiness. An
   * exclusive read observes the checkout directly. A projection reads only
   * while the repo's chain is idle and discards a read that a turn started
   * during, since a publication between its ref advance and its index sync
   * reads as staged changes; it then reports the request's last idle read of
   * the same candidate, or a clean checkout when there is none.
   */
  private async readCheckout(cwd: string, candidate: CheckoutCandidate | undefined, scope: CheckoutReadScope): Promise<CheckoutReadiness> {
    if (scope.kind === "exclusive") return checkCheckoutReadiness(cwd, candidate, requestGitEnv());
    const key = await canonicalRepoKeyForPath(cwd, this.phaseAbort.signal) ?? RequestQueue.UNRESOLVED_CHAIN_KEY;
    const candidateKey = JSON.stringify([cwd, candidate ?? null]);
    const retained = (): CheckoutReadiness => (scope.requestId && this.idleCheckoutReads.get(scope.requestId)?.get(candidateKey)) || { status: "clean" };
    if (this.executionChains.has(key)) return retained();
    const turns = this.chainTurns.get(key) ?? 0;
    const read = await checkCheckoutReadiness(cwd, candidate, requestGitEnv());
    if (this.executionChains.has(key) || (this.chainTurns.get(key) ?? 0) !== turns) return retained();
    if (scope.requestId) this.retainIdleCheckoutRead(scope.requestId, candidateKey, read);
    return read;
  }

  private retainIdleCheckoutRead(requestId: string, candidateKey: string, read: CheckoutReadiness): void {
    const pending = new Set((this.db.prepare(`SELECT id FROM requests WHERE status = 'pending' AND id IN (${
      [requestId, ...this.idleCheckoutReads.keys()].map(() => "?").join(",")})`).all(requestId, ...this.idleCheckoutReads.keys()) as Array<{ id: string }>).map(row => row.id));
    for (const id of this.idleCheckoutReads.keys()) if (!pending.has(id)) this.idleCheckoutReads.delete(id);
    if (!pending.has(requestId)) return;
    const reads = this.idleCheckoutReads.get(requestId) ?? new Map<string, CheckoutReadiness>();
    reads.set(candidateKey, read);
    this.idleCheckoutReads.set(requestId, reads);
  }

  /** Issue 91e9c23 — records a turn installed on a repo chain, which invalidates projection reads in progress. */
  private countChainTurn(key: string): void {
    this.chainTurns.set(key, (this.chainTurns.get(key) ?? 0) + 1);
  }

  private async createSyntheticMergeCommit(
    cwd: string,
    tree: string,
    firstParent: string,
    secondParent: string
  ): Promise<string> {
    return (await childOutput(
      "git",
      ["commit-tree", tree, ...mergeParents(firstParent, secondParent).flatMap((parent) => ["-p", parent]), "-m", "mandible request check synthetic merge"],
      {
        cwd,
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...requestGitEnv(),
          GIT_AUTHOR_NAME: "Mandible",
          GIT_AUTHOR_EMAIL: "mandible@localhost",
          GIT_COMMITTER_NAME: "Mandible",
          GIT_COMMITTER_EMAIL: "mandible@localhost"
        }
      }
    )).trim();
  }

  // Issue 75f52ac — Stage 3 finalizer step. checkMergeIndependence stays
  // synchronous (it is shared with the submit-time preflight), but the loop
  // yields to the event loop between pending requests so a long revalidation
  // pass does not monopolise the daemon after request:resolved.
  //
  // Issue 08a5f04 — the pass runs on the repo's execution chain so recompute
  // preflights never touch a worktree concurrently with a merge execution (or
  // another revalidation pass), and clean candidates are proactively re-pinned
  // against the advanced base so approval hits the exact-candidate fast path.
  private async revalidatePendingMergeRequests(completed: MandibleRequest): Promise<void> {
    if (!completed.repo || !completed.base_branch || !completed.cwd) {
      return;
    }
    await this.onObservedRepoChain(completed, () =>
      this.revalidatePendingMergeRequestsSerialized(completed),
    );
  }

  private async revalidatePendingMergeRequestsSerialized(completed: MandibleRequest): Promise<void> {
    if (this.disposed || !this.isDbOpen() || !completed.repo || !completed.base_branch || !completed.cwd) {
      return;
    }
    const pending = (await this.pendingMergeRequestsForCheck({
      repo: completed.repo,
      baseBranch: completed.base_branch,
      excludeId: completed.id,
    })).filter((request) => request.status === "pending");
    if (pending.length === 0) {
      return;
    }

    // Issue 08a5f04 — requests whose dependency just resolved are next in
    // line for approval, so they are revalidated (and re-pinned) first.
    const ordered = requestRevalidationOrder(this.db, pending, completed.id);

    const now = this.now();
    const markNeedsRebase = this.db.prepare(
      "UPDATE requests SET status = 'needs_rebase', resolved_at = ?, updated_at = ?, error = ? WHERE id = ? AND status = 'pending'"
    );

    for (const request of ordered) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (this.disposed || !this.isDbOpen()) {
        return;
      }
      // Issue 08a5f04 — re-read after the yield: the row may have been
      // approved, dismissed, or updated while the pass was parked.
      const current = this.readRequestByExactId(request.id);
      if (!current || current.status !== "pending" || this.inFlight.has(current.id)) {
        continue;
      }
      try { this.assertPublication(current); }
      catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (current.error !== reason) this.db.transaction(() => {
          this.db.prepare("UPDATE requests SET error=?,updated_at=? WHERE id=? AND status='pending'").run(reason,this.now(),current.id);
          this.appendLifecycleEvent({ requestId:current.id,eventType:"revised",priorStatus:"pending",nextStatus:"pending",actor:systemAction(),reason,occurredAt:this.now() });
        })();
        this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED,data:{ request:this.readRequestByExactId(current.id)! } });
        continue;
      }
      const observed = this.observationToken(current.id, current);
      const report = (await this.checkEffectiveMergeIndependence({
        request_id: current.id,
        repo: current.repo,
        base_branch: current.base_branch,
        head_branch: current.head_branch,
        cwd: current.cwd ?? completed.cwd,
      }, undefined, EXCLUSIVE_READ));
      if (this.observationToken(current.id) !== observed) continue;
      if (report.status === "conflict") {
        const conflict = report.conflicts[0];
        const files = conflict?.files.length ? ` Files: ${conflict.files.join(", ")}.` : "";
        const reason =
          `Needs rebase: ${current.head_branch ?? current.id.slice(0, 8)} conflicts after ` +
          `${completed.head_branch ?? completed.id.slice(0, 8)} merged.${files}`;
        const result = this.db.transaction(() => {
          const changed = markNeedsRebase.run(now, now, reason, current.id);
          if (changed.changes === 1) {
            this.appendLifecycleEvent({
              requestId: current.id, eventType: "needs_rebase", priorStatus: "pending",
              nextStatus: "needs_rebase", actor: systemAction(), reason, occurredAt: now,
            });
          }
          return changed;
        })();
        if (result.changes === 0) {
          continue;
        }
        const invalidated = this.getRequestReference(current.id);
        if (invalidated) {
          this.broadcast({
            event: DOMAIN_EVENTS.REQUEST_RESOLVED,
            data: this.buildResolvedPayload(invalidated)
          });
          this.broadcast({
            event: DOMAIN_EVENTS.REQUEST_NEEDS_REBASE,
            data: { request: invalidated, check: report }
          });
        }
        continue;
      }
      // Issue 08a5f04 — clean against the advanced base: refresh the retained
      // candidate so the dashboard shows a warm, truthful preflight and the
      // next approval takes the exact-candidate fast path. Issue 7d83fe5 — a
      // request that cannot be refreshed now (a held handoff lock makes the
      // report an error) says why; the lock's release refreshes it.
      const skip = (reason: string | null | undefined) =>
        requestLog("info", "request_merge_candidate_refresh_skipped", { subsystem: "request", request_id: current.id, status: report.status, reason });
      if (report.status !== "clean") { skip(report.reason); continue; }
      if (report.target_head_sha === current.merge_preflight_base_sha) continue;
      try {
        this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { request: (await this.recomputeStaleCandidate(current, "sibling_merge", report)) } });
      } catch (error) {
        skip(errorMessage(error));
      }
    }
  }

  private syncLedgerLinksForRequest(request: MandibleRequest, recordEvent: boolean): void {
    // The stated reason for swallowing here was that ledger tables are optional
    // in staged migrations and lightweight test DBs. That is a precondition,
    // not an error handler, so state it as one — the pattern this file already
    // uses at `removeActionResolveLink`. What remains in the catch is a real
    // failure to write the durable merge-to-issue linkage, which must be
    // visible rather than silently absent while the merge reports delivered.
    if (!this.tableExists("ledger_request_issue_links")) return;
    try {
      syncRequestLedgerLinks(this.db, {
        request_id: request.id,
        repo_ref: request.repo ?? request.cwd ?? request.target_repo_root ?? null,
        issue_references: request.issue_references ?? null,
        issue_closures: request.issue_closures ?? null,
        issue_ids: request.issue_ids ?? null,
        issues: request.issues ?? null,
        commit_message: request.commit_message,
        merge_output: request.output,
        recordEvent,
      });
    } catch (error) {
      requestLog("error", "request_ledger_link_sync_failed", {
        subsystem: "request",
        request_id: request.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private applyLedgerCompletionForRequest(request: MandibleRequest): Promise<void> {
    return withLedgerMutationActor({ actor_type: "system", attribution: systemAction() },
      () => withRequestOrigin(requestInitiatingOrigin(this.db, request.id),
        () => this.applyOriginBoundLedgerCompletion(request)));
  }

  private async applyOriginBoundLedgerCompletion(request: MandibleRequest): Promise<void> {
    const observed = this.observationToken(request.id, request);
    if ((await this.successfulMergeEvidenceFailure(request))) return;
    this.assertObservation(request.id, observed);
    try {
      // Issue 3df7357 — the request-scoped fact must not depend on deferred
      // issue actions or on how many issues the request happens to link.
      await recordRequestMergeSucceededFact(this.db, request.id, () => this.assertObservation(request.id, observed));
    } catch (error) {
      requestLog("warn", "request_merge_succeeded_fact_failed", {
        subsystem: "request",
        request_id: request.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    this.assertObservation(request.id, observed);
    try {
      const execution = this.executionToken(request.id);
      (await this.executeDeferredLedgerActions(request));
      await applyRequestLedgerCompletion(this.db, {
        // Issue 27241e6 — a `resolves` link closes its issue here even when no
        // staged action exists, so the convergence gate has to cover this path
        // too, not only executeDeferredLedgerActions.
        withhold_issue_closure: this.convergenceWithholdsClosures(request.id),
        request_id: request.id,
        repo_ref: request.repo ?? request.cwd ?? request.target_repo_root ?? null,
        issue_references: request.issue_references ?? null,
        // Legacy close columns are synthesized into transient issue_close
        // actions above so there remains one close-on-merge execution path.
        issue_closures: null,
        issue_ids: request.issue_ids ?? null,
        issues: null,
        commit_message: request.commit_message,
        merge_output: request.output,
        authorizer_user_id: this.mergeAuthorizer(request),
        execution_evidence_id: request.execution_evidence_id,
      }, () => this.assertExecution(request.id, execution));
    } catch (error) {
      requestLog("warn", "request_ledger_completion_failed", {
        subsystem: "request",
        request_id: request.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async executeDeferredLedgerActions(request: MandibleRequest): Promise<void> {
    const observed = this.observationToken(request.id, request);
    if ((await this.successfulMergeEvidenceFailure(request))) return;
    this.assertObservation(request.id, observed);
    const execution = this.executionToken(request.id);
    await withRequestOrigin(requestInitiatingOrigin(this.db, request.id),
      () => this.applyDeferredLedgerActions(request, () => this.assertExecution(request.id, execution)));
  }

  private async applyDeferredLedgerActions(request: MandibleRequest, guard: () => void): Promise<void> {
    const persistedActions = this.tableExists("request_actions")
      ? listRequestActions(this.db, request.id)
      : [];
    const hasPersistedActions = persistedActions.length > 0;
    const actions = hasPersistedActions ? persistedActions : this.legacyIssueCloseActions(request);
    // Delivery transitions stay staged while convergence is pending or failed;
    // `releaseWithheldClosures` applies them once the hooks converge. The other
    // deferred actions (comments, worker status, tags) record what happened
    // and still run before convergence completes.
    const withheld: string[] = [];
    const supersededBy = this.convergenceForRequest(request.id).superseded_by;
    await forEachInEventLoopSlices(actions, (snapshot) => {
      guard();
      const state = hasPersistedActions
        ? this.db.prepare("SELECT state FROM request_actions WHERE id = ? AND request_id = ?")
          .get(snapshot.id, request.id) as { state: RequestAction["state"] } | undefined
        : { state: snapshot.state };
      if (!state) return;
      const action = { ...snapshot, state: state.state };
      const withholdClosures = this.convergenceWithholdsClosures(request.id);
      if (action.state === "vetoed") {
        this.removeActionResolveLink(request, action);
        return;
      }
      if (action.state !== "staged") {
        return;
      }
      if (withholdClosures && WITHHOLD_UNTIL_CONVERGED[action.kind]) {
        withheld.push(action.target_issue_ref);
        return;
      }
      if (action.kind === "issue_close" && action.payload.when_released === true) {
        let holds: string | null;
        try {
          holds = this.remainingHolds(request, action);
        } catch (error) {
          this.recordActionOutcome(action.id, "failed", errorMessage(error) ?? String(error), null);
          requestLog("warn", "request_deferred_action_failed", { subsystem: "request", request_id: request.id, action_id: action.id, error: errorMessage(error) });
          return;
        }
        if (holds !== null) {
          this.recordActionOutcome(action.id, "skipped_held", `Still held by ${holds}.`, null);
          return;
        }
      }
      if (action.kind === "preview_teardown") {
        this.recordActionOutcome(action.id, "skipped_stale", "Previews are discarded without a declaration.", null);
        return;
      }
      try {
        this.db.transaction(() => {
          const outcome = withRequestOrigin(action.request_origin ?? null,
            () => this.applyDeferredLedgerAction(request, action));
          const detail = supersededBy && WITHHOLD_UNTIL_CONVERGED[action.kind]
            ? [`Settled by the verified go-live of request ${supersededBy.successor_request_id.slice(0, 8)}.`, outcome.detail].filter(Boolean).join(" ")
            : outcome.detail;
          if (!action.id.startsWith("legacy:")) {
            this.recordActionOutcome(action.id, outcome.state, detail, outcome.appliedAt);
          }
        }).immediate();
      } catch (error) {
        if (!action.id.startsWith("legacy:")) {
          this.recordActionOutcome(
            action.id,
            "failed",
            error instanceof Error ? error.message : String(error),
            null,
          );
        }
        requestLog("warn", "request_deferred_action_failed", {
          subsystem: "request",
          request_id: request.id,
          action_id: action.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
    if (withheld.length > 0) {
      requestLog("info", "request_issue_closures_withheld", {
        subsystem: "request",
        request_id: request.id,
        count: withheld.length,
        target_issue_refs: withheld,
      });
    }
  }

  /** What still holds the issue of a conditional closure open; null when nothing does or the issue is closed. */
  private remainingHolds(request: MandibleRequest, action: RequestAction): string | null {
    const resolved = resolveOperationalIssueRef(this.db, action.target_issue_ref, request.repo ?? request.cwd ?? request.target_repo_root ?? null);
    if (!resolved.ok) throw new Error(`target issue ${action.target_issue_ref} could not be resolved: ${resolved.error}`);
    if (new LedgerStore(this.db).getIssue(resolved.issue_id).status !== "open") return null;
    const entry = request.issue_accounting?.held.find((issue) => issue.issue_id === resolved.issue_id && issue.closes_by);
    if (!entry) throw new Error(`Conditional closure of ${action.target_issue_ref} has no held entry in the request's issue accounting.`);
    return currentHolds(this.db, entry);
  }

  private applyDeferredLedgerAction(
    request: MandibleRequest,
    action: RequestAction,
  ): { state: "applied" | "skipped_stale"; detail: string | null; appliedAt: number | null } {
    const repoRef = request.repo ?? request.cwd ?? request.target_repo_root ?? null;
    const resolved = resolveOperationalIssueRef(this.db, action.target_issue_ref, repoRef);
    if (!resolved.ok) {
      throw new Error(`target issue ${action.target_issue_ref} could not be resolved: ${resolved.error}`);
    }
    const store = new LedgerStore(this.db);
    const issueId = resolved.issue_id;
    const now = this.now();
    const currentDigest = getLedgerIssueContentDigest(this.db, issueId);
    const digestMoved = Boolean(action.target_digest && action.target_digest !== currentDigest);
    const target = store.getIssue(issueId);
    if (action.kind === "issue_close" && target.status === "closed") {
      return { state: "applied", detail: `Issue was already closed (${target.resolution}); left unchanged.`, appliedAt: now };
    }
    if (action.kind === "issue_close" && digestMoved && action.payload.on_stale === "skip") {
      this.removeActionResolveLink(request, action, issueId);
      return {
        state: "skipped_stale",
        detail: `Skipped because target digest moved from ${action.target_digest} to ${currentDigest}`,
        appliedAt: null,
      };
    }

    const detail = digestMoved
      ? `Applied after target digest moved from ${action.target_digest} to ${currentDigest}`
      : null;
    // The legacy actor tuple ('agent' + session id + display) is FROZEN — it is
    // hashed into stable event ids, so it stays byte-identical to base behavior
    // (umbrella 8e2e8b2 / issue 92813cc). The real principal is recorded in the
    // parallel user-attribution columns: request-queue ledger writes are applied by
    // the daemon on merge, so they attribute to the system user. The
    // approving human is carried as the authorizer in the attached evidence.
    const actor = {
      actor_type: "agent" as const,
      actor_id: request.session_id ?? null,
      author_display: "Mandible request action",
      attribution: this.finalizationAttribution(request),
    };
    switch (action.kind) {
      case "comment_add":
        if (!this.tableRowExists("ledger_comments", this.actionEntityId("comment", action.id))) {
          store.addComment(issueId, {
            id: this.actionEntityId("comment", action.id),
            body: stringPayload(action.payload, "body"),
            source: "request_queue",
            created_at: now,
            ...actor,
          });
        }
        break;
      case "issue_close":
        if (typeof action.payload.reason_comment === "string" && action.payload.reason_comment.trim()) {
          const commentId = this.actionEntityId("comment", action.id);
          if (!this.tableRowExists("ledger_comments", commentId)) {
            store.addComment(issueId, {
              id: commentId,
              body: action.payload.reason_comment,
              source: "request_queue",
              created_at: now,
              ...actor,
            });
          }
        }
        applyRequestLedgerClosure(this.db, {
          request_id: request.id,
          repo_ref: repoRef,
          issue_closures: [action.target_issue_ref],
          closure_issue_ids: [issueId],
          merge_output: request.output,
          authorizer_user_id: this.mergeAuthorizer(request),
          execution_evidence_id: request.execution_evidence_id,
        });
        const closedIssue = store.getIssue(issueId);
        if (closedIssue.status !== "closed" || closedIssue.resolution !== "delivered") {
          throw new Error(`Issue-close action did not establish closed/delivered for ${action.target_issue_ref}`);
        }
        break;
      case "issue_keep_open":
        if (target.status === "closed") {
          return { state: "applied", detail: `Issue was already closed (${target.resolution}); no remainder recorded.`, appliedAt: now };
        }
        store.setIssueRemainder(issueId, stringPayload(action.payload, "remainder"), actor, "request_queue");
        break;
      case "worker_status_set": {
        const value = stringPayload(action.payload, "value");
        if (!VALID_WORKER_STATUSES.includes(value)) {
          throw new Error(`invalid worker status: ${value}`);
        }
        store.setWorkerStatus(issueId, value as LedgerStoredWorkerStatus, actor, "request_queue");
        break;
      }
      case "tag_add":
      case "tag_rm": {
        const tagged = setTags(
          this.db,
          { kind: "issue", id: issueId, project_id: target.project_id },
          [stringPayload(action.payload, "tag")],
          action.kind === "tag_add",
          "request_queue",
          actor,
        );
        if (!tagged.ok) throw new Error(`${action.kind} failed: ${JSON.stringify(tagged.error)}`);
        break;
      }
      case "checkpoint_add": {
        const checkpointId = this.actionEntityId("chk", action.id);
        if (!this.tableRowExists("ledger_issue_checkpoints", checkpointId)) {
          store.addIssueCheckpoint(issueId, {
            id: checkpointId,
            kind: stringPayload(action.payload, "kind"),
            payload: action.payload.payload ?? null,
            source: "request_queue",
            created_at: now,
            ...actor,
          });
        }
        break;
      }
      case "link_add": {
        const linkType = typeof action.payload.type === "string" ? action.payload.type : "references";
        if (!VALID_RELATIONSHIP_TYPES.includes(linkType)) {
          throw new Error(`invalid relationship type: ${linkType}`);
        }
        const target = resolveOperationalIssueRef(this.db, stringPayload(action.payload, "target"), repoRef);
        if (!target.ok) {
          throw new Error(`link target ${action.payload.target} could not be resolved: ${target.error}`);
        }
        store.linkRelationshipEdges({
          source_entity: { entity_type: "issue", entity_id: issueId },
          target_entities: [{ entity_type: "issue", entity_id: target.issue_id }],
          link_type: linkType as LedgerRelationshipType,
          note: typeof action.payload.note === "string" ? action.payload.note : null,
          action_id: action.id,
          source: "request_queue",
          actor,
          created_at: now,
        });
        break;
      }
      case "preview_teardown":
        throw new Error("preview_teardown is not applied");
      case "briefing_group_promote": {
        if (!request.merge_head_sha) {
          throw new Error("Completed merge request is missing its exact merge head");
        }
        const operator = getOperator(this.db);
        const result = promoteBriefingGroupProposal(this.db, {
          groupRef: stringPayload(action.payload, "group_ref"),
          expectedBaseBundleRef: stringPayload(action.payload, "expected_base_bundle_ref"),
          proposalBundleRef: stringPayload(action.payload, "proposal_bundle_ref"),
          requestRef: request.id,
          mergeHeadSha: request.merge_head_sha,
        }, { userId: operator?.id ?? "", operator: true }, now);
        return {
          state: "applied",
          detail: result.changed ? `Promoted Briefing proposal ${result.disposition.proposal.id}` : "Promotion already applied",
          appliedAt: now,
        };
      }
      default:
        // This switch is statement-shaped — the cases `break` and control falls
        // through to the unconditional `return { state: "applied" }` below — so
        // TypeScript could not catch a new `RequestActionKind` here. Before
        // this guard, an unhandled kind did nothing and was then recorded as
        // `applied` with `applied_at` set: a durable false attestation that a
        // post-merge ledger action ran, on the protected-merge path, terminal
        // and not replayable. Throwing hands it to the caller's catch, which
        // records `failed` and logs `request_deferred_action_failed`.
        return assertNever(action.kind, `request deferred ledger action ${action.id}`);
    }
    return { state: "applied", detail, appliedAt: now };
  }

  private legacyIssueCloseActions(request: MandibleRequest): RequestAction[] {
    const refs = storedIssueClosures(request);
    return refs.map((ref, index) => ({
      id: `legacy:${request.id}:${index + 1}:${ref}`,
      request_id: request.id,
      ordinal: index + 1,
      kind: "issue_close",
      target_issue_ref: ref,
      payload: {},
      state: "staged",
      target_digest: null,
      staged_at: request.created_at,
      updated_at: request.updated_at,
      applied_at: null,
      outcome_detail: null,
    }));
  }

  private recordActionOutcome(
    actionId: string,
    state: "applied" | "failed" | "skipped_stale" | "skipped_held",
    detail: string | null,
    appliedAt: number | null,
  ): void {
    const now = this.now();
    const row = this.db.prepare(
      `UPDATE request_actions
       SET state = ?, applied_at = ?, updated_at = ?, outcome_detail = ?
       WHERE id = ? AND state = 'staged' RETURNING request_id`,
    ).get(state, appliedAt, now, detail, actionId) as { request_id: string } | undefined;
    if (!row) return;
    this.raiseNotice(row.request_id);
    this.broadcastActions(row.request_id);
  }

  /** Announces a change to a request's actions, with the request carrying its current action list. */
  private broadcastActions(requestId: string, data: Record<string, unknown> = {}): void {
    const request = { ...this.requireRequest(requestId), actions: listRequestActions(this.db, requestId) };
    this.broadcast({ event: DOMAIN_EVENTS.REQUEST_UPDATED, data: { ...data, request } });
  }

  private removeActionResolveLink(request: MandibleRequest, action: RequestAction, issueId?: string): void {
    if (!this.tableExists("ledger_request_issue_links")) return;
    let resolvedIssueId = issueId;
    if (!resolvedIssueId) {
      const resolved = resolveOperationalIssueRef(
        this.db,
        action.target_issue_ref,
        request.repo ?? request.cwd ?? request.target_repo_root ?? null,
      );
      if (!resolved.ok) return;
      resolvedIssueId = resolved.issue_id;
    }
    this.db.prepare(
      `DELETE FROM ledger_request_issue_links
       WHERE request_id = ? AND issue_id = ? AND link_type = 'resolves'
         AND metadata_json LIKE '%request_actions%'`,
    ).run(request.id, resolvedIssueId);
  }

  private actionEntityId(prefix: string, actionId: string): string {
    return `${prefix}_${actionId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  }

  private tableRowExists(table: string, id: string): boolean {
    if (!this.tableExists(table)) return false;
    const row = this.db.prepare(`SELECT 1 AS ok FROM ${table} WHERE id = ?`).get(id);
    return Boolean(row);
  }

  private actionOutcomeSummary(requestId: string): Array<Record<string, unknown>> {
    if (!this.tableExists("request_actions")) return [];
    return listRequestActions(this.db, requestId).map((action) => ({
      id: action.id,
      ordinal: action.ordinal,
      kind: action.kind,
      target_issue_ref: action.target_issue_ref,
      state: action.state,
      applied_at: action.applied_at,
      outcome_detail: action.outcome_detail,
    }));
  }

  // Issue 75f52ac — Stage 3 finalizer step; isMergedIntoBase now spawns git via
  // async execFile, so this and shouldAutoDismissDuplicate are async.
  private async autoSupersedeDuplicates(completed: MandibleRequest): Promise<void> {
    if (!completed.base_branch || !completed.head_branch) {
      return;
    }

    const now = this.now();
    // Find sibling requests targeting the same branch merge that are still
    // actionable (pending, expired, or failed). Approved requests are
    // excluded — they may already be executing and need separate handling.
    const args: unknown[] = [
      completed.id,
      completed.base_branch,
      completed.head_branch,
    ];
    // Issue ded17e6 — repo filtering moved out of SQL so sibling matching is
    // canonical (path/symlink/string alias aware). A null completed.repo keeps
    // the original "match only null-repo siblings" behavior via the string
    // fallback in repoRefsMatch.
    const where =
      "id != ? AND base_branch = ? AND head_branch = ? " +
      "AND status IN ('pending', 'expired', 'failed')";

    const completedRepo = completed.repo ?? null;
    const completedObservation = this.observationToken(completed.id, completed);
    const siblingRows = (this.db
      .prepare(
        `SELECT * FROM requests WHERE ${where}`
      )
      .all(...args) as Record<string, unknown>[]);
    const identity = await observeRepoIdentities(this.db, [completedRepo, ...siblingRows.map(row => row.repo as string | null)], [], this.phaseAbort.signal);
    identity.assertCurrent();
    this.assertObservation(completed.id, completedObservation);
    const completedKeys = identity.keysForRef(completedRepo);
    const siblings = siblingRows.filter(row => this.repoRefsMatch(completedRepo, completedKeys, (row.repo as string | null) ?? null, identity));

    if (siblings.length === 0) {
      return;
    }

    const supersedeStmt = this.db.prepare(
      "UPDATE requests SET status = 'superseded', superseded_by_request_id = ?, resolved_at = ?, updated_at = ?, " +
        "error = ? WHERE id = ?"
    );
    const reason = `System supersession: ${completed.head_branch} → ${completed.base_branch} was successfully merged by request ${completed.id.slice(0, 8)}`;

    for (const row of siblings) {
      const sibling = mapRow(row);
      const siblingObservation = this.observationToken(sibling.id, sibling);
      if (!(await this.shouldAutoDismissDuplicate(completed, sibling))) {
        continue;
      }
      this.db.transaction(() => {
        identity.assertCurrent();
        this.assertObservation(completed.id, completedObservation);
        this.assertObservation(sibling.id, siblingObservation);
        supersedeStmt.run(completed.id, now, now, reason, sibling.id);
        this.appendLifecycleEvent({
          requestId: sibling.id,
          eventType: "superseded",
          priorStatus: sibling.status,
          nextStatus: "superseded",
          actor: systemAction(),
          relatedRequestId: completed.id,
          reason,
          occurredAt: now,
        });
      })();
      const superseded = this.getRequestReference(sibling.id);
      if (superseded) {
        this.broadcast({
          event: DOMAIN_EVENTS.REQUEST_RESOLVED,
          data: this.buildResolvedPayload(superseded)
        });
        this.broadcast({ event: DOMAIN_EVENTS.REQUEST_LIFECYCLE, data: {
          request_id: sibling.id, lifecycle: "superseded", related_request_id: completed.id,
        } });
        requestLog("info", "request_duplicate_superseded", {
          subsystem: "request",
          request_id: row.id,
          completed_request_id: completed.id,
          head_branch: completed.head_branch,
        });
      }
    }
  }

  private async shouldAutoDismissDuplicate(completed: MandibleRequest, sibling: MandibleRequest): Promise<boolean> {
    if (completed.resolved_at != null && sibling.created_at > completed.resolved_at) {
      return false;
    }
    const completedHead = completed.merge_effective_head_sha ?? completed.merge_head_sha;
    const siblingHead = sibling.merge_effective_head_sha ?? sibling.merge_head_sha;
    if (siblingHead) return completedHead === siblingHead || this.isMergedIntoBase(completed, siblingHead);
    return completed.resolved_at != null && sibling.created_at <= completed.resolved_at;
  }

  // Issue 75f52ac — async execFile so Stage 3 duplicate supersession runs off the
  // event loop.
  private async isMergedIntoBase(completed: MandibleRequest, sha: string): Promise<boolean> {
    if (!completed.base_branch) {
      return false;
    }
    const cwd = completed.target_repo_root ?? completed.cwd;
    if (!cwd) {
      return false;
    }
    try {
      await execFileAsync(
        "git",
        ["merge-base", "--is-ancestor", sha, `refs/heads/${completed.base_branch}`],
        { cwd, encoding: "utf8", timeout: 5000 }
      );
      return true;
    } catch {
      return false;
    }
  }

  private async resolveMergeHeadShaForRequest(request: MandibleRequest): Promise<string | null> {
    if (!request.head_branch) {
      return null;
    }
    const cwd = request.target_repo_root ?? request.cwd;
    if (!cwd) {
      return null;
    }
    try {
      return (await resolveBranchHeadSha(cwd, request.head_branch));
    } catch {
      return null;
    }
  }

  private markSuccessfulMergeFinalized(
    request: MandibleRequest,
    mergeHeadSha: string | null,
    finalizedAt: number = this.now(),
  ): void {
    if (request.type !== "merge") {
      return;
    }
    this.db
      .prepare(
        "UPDATE requests SET merge_head_sha = COALESCE(merge_head_sha, ?), merge_finalized_at = COALESCE(merge_finalized_at, ?), updated_at = ? WHERE id = ?"
      )
      .run(mergeHeadSha, finalizedAt, finalizedAt, request.id);
  }

  /**
   * Issue 75f52ac — Stage 2 direct work-unit resolution.
   * Consumers rely on this completed state at request:resolved, so it runs before
   * that broadcast. Observe identity before the DB-only commit; no ancestry scan:
   * 1. Work units whose request_id matches the completed request
   * 2. Work units whose branch matches the request's head_branch
   * 4. Work units of the issues the request's applying closures name that it
   *    landed (closureUnitsLanded, issue 618ae40)
   * The ancestry scan (original step 3) and retention sweep spawn git and move
   * to Stage 3 (resolveAncestryWorkUnitsOnMerge). Bug: 8a281b3.
   */
  private async resolveDirectWorkUnitsOnMerge(completed: MandibleRequest): Promise<{ resolvedIds: string[]; observation: string }> {
    const observed = this.observationToken(completed.id, completed);
    const read = () => (completed.head_branch ? this.db.prepare("SELECT * FROM work_units WHERE branch = ? AND state IN ('open', 'committed', 'abandoned') ORDER BY id").all(completed.head_branch) as Record<string, unknown>[] : []).map(row => Object.fromEntries(["id", "repo_id", "branch", "state", "request_id", "assigned_session_id", "owner_user_id", "responsibility_session_id", "custody_generation"].map(key => [key, row[key] ?? null]))) as Array<{ repo_id: string }>;
    const readClosure = () => {
      const candidates = this.closureWorkUnitCandidates(this.explicitClosureIssueRefs(completed));
      const branches = [...new Set(candidates.flatMap(row => row.branch ? [row.branch] : []))];
      const snapshots = branches.length === 0 ? [] : this.db.prepare(
        `SELECT branch, repo_root, last_commit_hash FROM branches
         WHERE last_commit_hash IS NOT NULL AND branch IN (SELECT value FROM json_each(?))
         ORDER BY branch, repo_root`,
      ).all(JSON.stringify(branches)) as Array<{ branch: string; repo_root: string; last_commit_hash: string }>;
      return { candidates, snapshots };
    };
    for (let attempt = 0; ; attempt++) {
      const rows = read();
      const closure = readClosure();
      const readSet = JSON.stringify([rows, closure]);
      const repoValues = [...rows.map(row => row.repo_id), ...closure.candidates.map(row => row.repo_id), ...closure.snapshots.map(row => row.repo_root)];
      const identity = await observeRepoIdentities(this.db, [completed.repo, ...repoValues], [completed.target_repo_root, completed.cwd, ...repoValues], this.phaseAbort.signal);
      const landedByClosure = await this.closureUnitsLanded(completed, closure, requestRepoMatcher(this.db, completed, identity));
      try {
        return this.db.transaction(() => {
          identity.assertCurrent();
          this.assertObservation(completed.id, observed);
          if (JSON.stringify([read(), readClosure()]) !== readSet) throw new RepoIdentityReadSetChanged("Work-unit authority changed during direct resolution");
          const resolvedIds = this.resolveDirectWorkUnitsFromIdentities(completed, identity, landedByClosure);
          return { resolvedIds, observation: this.observationToken(completed.id) };
        })();
      } catch (error) {
        if (!(error instanceof RepoIdentityReadSetChanged) || attempt >= 2) throw error;
      }
    }
  }

  /**
   * The closure-matched units this merge landed, as submission accounting
   * judges them: in the merge's repo, held by no other request, and either
   * untraceable (no branch tip nor scanner snapshot) or with a tip the merge
   * contains. A unit with a live tip outside the merge holds its issue open.
   */
  private async closureUnitsLanded(
    completed: MandibleRequest,
    closure: { candidates: ClosureWorkUnitCandidate[]; snapshots: Array<{ branch: string; repo_root: string; last_commit_hash: string }> },
    sameRepo: RequestRepoMatcher,
  ): Promise<Set<string>> {
    const landed = new Set<string>();
    const mergeCommit = landedCommitOfMerge(completed.output);
    const root = completed.cwd ?? completed.target_repo_root;
    for (const row of closure.candidates) {
      if (!workUnitLandedByClosure(row, completed, sameRepo)) continue;
      const tip = row.branch
        ? await branchTip(sameRepo.roots, row.branch)
          ?? closure.snapshots.find(snapshot => snapshot.branch === row.branch && sameRepo.matches(snapshot.repo_root))?.last_commit_hash
          ?? null
        : null;
      if (tip === null || (mergeCommit && root && await this.gitIsAncestor(root, tip, mergeCommit))) landed.add(row.id);
    }
    return landed;
  }

  private resolveDirectWorkUnitsFromIdentities(completed: MandibleRequest, identity: RepoIdentityObservation, landedByClosure: ReadonlySet<string>): string[] {
    const now = this.now();
    const landed = landedCommitOfMerge(completed.output);
    const update = this.db.prepare(
      `UPDATE work_units
       SET state = 'resolved', resolved_at = ?, request_id = COALESCE(request_id, ?), landed_commit = ?
       WHERE id = ? AND state IN ('open', 'committed', 'abandoned')`
    );
    const resolveStmt = { run: (at: number, requestId: string, id: string) => update.run(at, requestId, landed, id) };

    const resolvedIds = new Set<string>();
    const explicitClosureIssueRefs = this.explicitClosureIssueRefs(completed);
    const sameRepo = requestRepoMatcher(this.db, completed, identity);

    // 1. Match by request_id
    const byRequestId = this.db
      .prepare(
        "SELECT id FROM work_units WHERE request_id = ? AND state IN ('open', 'committed', 'abandoned')"
      )
      .all(completed.id) as Array<{ id: string }>;

    for (const row of byRequestId) {
      mutateWorkUnit(this.db, row.id, () => resolveStmt.run(now, completed.id, row.id));
      resolvedIds.add(row.id);
    }

    // 2. Match by branch
    if (completed.head_branch) {
      const byBranch = this.db
        .prepare(
          `SELECT id, repo_id FROM work_units
           WHERE branch = ? AND state IN ('open', 'committed', 'abandoned')`
        )
        .all(completed.head_branch) as Array<{ id: string; repo_id: string }>;

      for (const row of byBranch) {
        if (
          !resolvedIds.has(row.id) &&
          sameRepo.matches(row.repo_id)
        ) {
          mutateWorkUnit(this.db, row.id, () => resolveStmt.run(now, completed.id, row.id));
          resolvedIds.add(row.id);
        }
      }
    }

    // 4. Lane units of the issues this merge closes, whose branches
    // integration cleanup may already have deleted.
    for (const row of this.closureWorkUnitCandidates(explicitClosureIssueRefs)) {
      if (!resolvedIds.has(row.id) && landedByClosure.has(row.id)) {
        mutateWorkUnit(this.db, row.id, () => resolveStmt.run(now, completed.id, row.id));
        resolvedIds.add(row.id);
      }
    }

    if (resolvedIds.size > 0) {
      requestLog("info", "request_work_units_resolved", {
        subsystem: "request",
        request_id: completed.id,
        resolved_count: resolvedIds.size,
        head_branch: completed.head_branch,
      });
    }
    return [...resolvedIds];
  }

  /**
   * Open or committed work units of the issues a merge closes, matched by their
   * issue (bidirectional prefix, bug f3dbb3e), ledger issue, or ledger issue link.
   */
  private closureWorkUnitCandidates(closureIssueRefs: ReadonlySet<string>): ClosureWorkUnitCandidate[] {
    if (closureIssueRefs.size === 0) return [];
    const linked = new Set(this.tableExists("ledger_work_unit_issue_links")
      ? (this.db.prepare("SELECT work_unit_id FROM ledger_work_unit_issue_links WHERE issue_id IN (SELECT value FROM json_each(?))")
        .all(JSON.stringify([...closureIssueRefs])) as Array<{ work_unit_id: string }>).map(row => row.work_unit_id)
      : []);
    const refs = new Set(closureIssueRefs);
    return (this.db.prepare(
      "SELECT id, issue_id, ledger_issue_id, repo_id, branch, request_id FROM work_units WHERE state IN ('open', 'committed') ORDER BY id"
    ).all() as Array<ClosureWorkUnitCandidate & { issue_id: string | null; ledger_issue_id: string | null }>)
      .filter(row => linked.has(row.id) || this.workUnitMatchesIssueRefs(row, refs))
      .map(({ id, repo_id, branch, request_id }) => ({ id, repo_id, branch, request_id }));
  }

  /**
   * Issue 75f52ac — Stage 3 (async) ancestry-based work-unit resolution plus the
   * retention sweep. Matches child feature branches merged through an integration
   * branch (original step 3 of resolveWorkUnitsOnMerge); request-land may delete
   * those branches before the scanner runs, so it prefers the scanner's
   * last_commit_hash snapshot. Idempotent: guarded UPDATEs skip already-resolved
   * rows, and the retirement sweep is NULL-guarded. Returns the resolved ids.
   */
  private async resolveAncestryWorkUnitsOnMerge(completed: MandibleRequest, acceptOwnedSuccessor?: (decision: string) => void): Promise<string[]> {
    const now = this.now();
    const landed = landedCommitOfMerge(completed.output);
    const recoverMerged = this.db.prepare(
      `UPDATE work_units
       SET state = 'resolved', resolved_at = ?, landed_commit = ?
       WHERE id = ? AND state IN ('open', 'committed', 'abandoned')`
    );
    const recoverMergedStmt = { run: (at: number, id: string) => recoverMerged.run(at, landed, id) };
    const recoverClosedMerged = this.db.prepare(
      `UPDATE work_units
       SET state = 'resolved', resolved_at = ?, request_id = COALESCE(request_id, ?), landed_commit = ?
       WHERE id = ? AND state IN ('open', 'committed', 'abandoned')`
    );
    const recoverClosedMergedStmt = { run: (at: number, requestId: string, id: string) => recoverClosedMerged.run(at, requestId, landed, id) };

    // Stage 2 already attached direct matches to this request. Carry them into
    // the durable Stage 3 output so request:finalized reports the complete set,
    // not only child branches discovered by the ancestry scan.
    const resolvedIds = new Set<string>(
      (this.db.prepare(
        `SELECT id FROM work_units
         WHERE request_id = ? AND state = 'resolved'
         ORDER BY id`,
      ).all(completed.id) as Array<{ id: string }>).map((row) => row.id),
    );
    const directResolvedCount = resolvedIds.size;
    const explicitClosureIssueRefs = this.explicitClosureIssueRefs(completed);

    // Issue 93d978e — one batch per pass; its per-(root,target) git build
    // outcomes gate the retirement sweep below.
    const batch = new AncestryBatch();
    const retirementBefore = now - this.workUnitAbandonedScanRetentionMs;
    const readRetirement = () => this.workUnitsHaveRetirementColumn()
      ? (this.db.prepare("SELECT * FROM work_units WHERE state = 'abandoned' AND merge_scan_retired_at IS NULL AND COALESCE(last_commit_at, activated_at, created_at) < ? ORDER BY id").all(retirementBefore) as Record<string, unknown>[]).map(row => ["id", "repo_id", "branch", "state", "last_commit_at", "activated_at", "created_at", "request_id", "owner_user_id", "responsibility_session_id", "custody_generation", "resolved_at"].map(key => row[key] ?? null))
      : [];
    const retirementState = JSON.stringify(readRetirement());
    const scan = await this.workUnitsMergedByRequest(completed, batch);
    const committed = this.db.transaction(() => {
      scan.assertCurrent();
      if (!batch.hadFailure() && JSON.stringify(readRetirement()) !== retirementState) throw new RepoIdentityReadSetChanged("Retirement authority changed during ancestry observation");
      for (const row of scan.matches) {
        if (!resolvedIds.has(row.id)) {
          if (this.workUnitMatchesIssueRefs(row, explicitClosureIssueRefs)) {
            mutateWorkUnit(this.db, row.id, () => recoverClosedMergedStmt.run(now, completed.id, row.id));
          } else {
            mutateWorkUnit(this.db, row.id, () => recoverMergedStmt.run(now, row.id));
          }
          resolvedIds.add(row.id);
        }
      }

      // Issue 93d978e — retire abandoned rows that have aged past the retention
      // window from future merge-side ancestry scans. Runs AFTER the scan so the
      // current merge still gets its chance at every stale row. This is a
      // reversible tombstone (clearing merge_scan_retired_at re-admits the row),
      // not a deletion — state and provenance are preserved. The NULL guard keeps
      // it idempotent across finalizer re-runs.
      //
      // Integration reconciliation: skip the sweep entirely when the ancestry
      // batch had any git build failure this pass. A failed rev-list/for-each-ref
      // makes every ancestry test read as "not an ancestor", so a genuinely merged
      // deleted-branch snapshot would look unmerged; retiring off those false
      // negatives could tombstone real merges and exclude them from future
      // automatic resolution. A transient git failure must not cost data.
      if (this.workUnitsHaveRetirementColumn()) {
        if (batch.hadFailure()) {
          requestLog("warn", "request_work_units_scan_retirement_skipped", {
            subsystem: "request",
            request_id: completed.id,
            reason: "ancestry_batch_build_failed",
          });
        } else {
          const retireCutoff = now - this.workUnitAbandonedScanRetentionMs;
          const retired = this.db.prepare(
            `UPDATE work_units SET merge_scan_retired_at = ?
             WHERE state = 'abandoned' AND merge_scan_retired_at IS NULL
               AND COALESCE(last_commit_at, activated_at, created_at) < ?`
          ).run(now, retireCutoff);
          if (retired.changes > 0) {
            requestLog("info", "request_work_units_scan_retired", {
              subsystem: "request",
              request_id: completed.id,
              retired_count: retired.changes,
            });
          }
        }
      }

      if (resolvedIds.size > directResolvedCount) {
        requestLog("info", "request_work_units_resolved", {
          subsystem: "request",
          request_id: completed.id,
          resolved_count: resolvedIds.size - directResolvedCount,
          head_branch: completed.head_branch,
          scope: "ancestry",
        });
      }
      return { ids: [...resolvedIds], decision: this.finalizerDecisionSnapshot(completed.id) };
    })();
    // Transfer the successor captured inside the validated transaction, never a fresh post-await token.
    acceptOwnedSuccessor?.(committed.decision);
    return committed.ids;
  }

  // Issue 93d978e — memoized presence of the merge_scan_retired_at column.
  // Lightweight test DBs that create work_units ad hoc lack it; when false,
  // the retirement filter and sweep are skipped so behavior matches pre-107.
  private workUnitsHaveRetirementColumn(): boolean {
    if (this.workUnitRetirementColumn === undefined) {
      try {
        const cols = this.db
          .prepare("PRAGMA table_info(work_units)")
          .all() as Array<{ name: string }>;
        this.workUnitRetirementColumn = cols.some(
          (col) => col.name === "merge_scan_retired_at",
        );
      } catch {
        this.workUnitRetirementColumn = false;
      }
    }
    return this.workUnitRetirementColumn;
  }

  // Issue 75f52ac — async so the batched ancestry git spawns run off the event
  // loop inside the Stage 3 finalizer queue.
  private async workUnitsMergedByRequest(completed: MandibleRequest, batch: AncestryBatch): Promise<{
    matches: Array<{ id: string; issue_id: string; ledger_issue_id: string | null }>;
    assertCurrent(): void;
  }> {
    if (completed.type !== "merge" || !completed.base_branch) {
      const observed = this.observationToken(completed.id, completed);
      return { matches: [], assertCurrent: () => this.assertObservation(completed.id, observed) };
    }
    // Issue 93d978e — retired abandoned rows are excluded from merge scans;
    // guarded so DBs without the column behave exactly as before.
    const retirementFilter = this.workUnitsHaveRetirementColumn()
      ? "AND (wu.state != 'abandoned' OR wu.merge_scan_retired_at IS NULL)"
      : "";
    const readCandidates = () => this.db.prepare(
      `SELECT
         wu.id,
         wu.issue_id,
         wu.ledger_issue_id,
         wu.repo_id,
         wu.state,
         wu.branch,
         b.repo_root,
         b.last_commit_hash
       FROM work_units wu
       LEFT JOIN branches b ON b.branch = wu.branch
       WHERE wu.state IN ('open', 'committed', 'abandoned')
         AND wu.branch IS NOT NULL
         ${retirementFilter}
         AND (wu.request_id IS NULL OR wu.request_id = ?)
       ORDER BY wu.id, b.repo_root`
    ).all(completed.id) as Array<{
      id: string;
      issue_id: string;
      ledger_issue_id: string | null;
      repo_id: string;
      state: string;
      branch: string;
      repo_root: string | null;
      last_commit_hash: string | null;
    }>;

    const candidates = readCandidates();
    const candidateState = JSON.stringify(candidates);
    const observed = this.observationToken(completed.id, completed);
    const readAuthority = (id: string) => {
      const row = this.db.prepare("SELECT * FROM work_units WHERE id = ?").get(id) as Record<string, unknown> | undefined;
      return JSON.stringify(row ? ["id", "state", "repo_id", "branch", "issue_id", "ledger_issue_id", "request_id", "assigned_session_id", "owner_user_id", "responsibility_session_id", "custody_generation", "merge_scan_retired_at"].map(key => row[key] ?? null) : null);
    };
    const authorities = new Map(candidates.map(row => [row.id, readAuthority(row.id)]));
    const readBranch = (branch: string) => JSON.stringify(this.db.prepare("SELECT repo_root, last_commit_hash FROM branches WHERE branch = ? ORDER BY repo_root").all(branch));
    const branchStates = new Map(candidates.map(row => [row.id, readBranch(row.branch)]));
    const identity = await observeRepoIdentities(this.db, [completed.repo, ...candidates.flatMap(row => [row.repo_id, row.repo_root])], [completed.target_repo_root, completed.cwd, ...candidates.flatMap(row => [row.repo_id, row.repo_root])], this.phaseAbort.signal);
    identity.assertCurrent();
    const sameRepo = requestRepoMatcher(this.db, completed, identity);
    // Issue 93d978e — the caller owns one batch per pass so its git-build
    // outcomes (see AncestryBatch.hadFailure) can gate the retirement sweep;
    // the reachable-commit sets and branch tip maps are cached for this request
    // only (the repo changed by definition).
    const resolved = new Map<string, {
      id: string;
      issue_id: string;
      ledger_issue_id: string | null;
    }>();
    for (const row of candidates) {
      if (row.branch === completed.head_branch) {
        continue;
      }
      if (!sameRepo.matches(row.repo_id)) {
        continue;
      }
      const branchSnapshotMatchesRequest = row.repo_root
        ? sameRepo.matches(row.repo_root)
        : true;
      const roots = [...sameRepo.roots];
      if (row.repo_root && branchSnapshotMatchesRequest) roots.unshift(row.repo_root);
      const uniqueRoots = [...new Set(roots.filter(Boolean))];
      const lastCommitHash = branchSnapshotMatchesRequest ? row.last_commit_hash : null;
      let merged = false;
      for (const root of uniqueRoots) {
        if (await this.workUnitBranchWasMerged(
          root,
          row.branch,
          lastCommitHash,
          completed,
          { requestHeadOnly: row.state === "abandoned" },
          batch,
        )) {
          merged = true;
          break;
        }
      }
      if (merged) {
        resolved.set(row.id, {
          id: row.id,
          issue_id: row.issue_id,
          ledger_issue_id: row.ledger_issue_id,
        });
      }
    }
    return { matches: [...resolved.values()], assertCurrent: () => {
      identity.assertCurrent();
      this.assertObservation(completed.id, observed);
      if (JSON.stringify(readCandidates()) !== candidateState) throw new RepoIdentityReadSetChanged("Ancestry candidates changed during observation");
      for (const row of candidates) if (readAuthority(row.id) !== authorities.get(row.id) || readBranch(row.branch) !== branchStates.get(row.id)) throw new RepoIdentityReadSetChanged("Work-unit authority or branch snapshot changed during ancestry observation");
    } };
  }

  /**
   * The issues a merge closes, as submitted refs and the ledger ids they name:
   * its `issue_close` actions that apply or will, so a conditional closure
   * (issue 2927dd8) counts only once it applied. A row with no actions predates
   * them and closes its stored refs.
   */
  private explicitClosureIssueRefs(completed: MandibleRequest): Set<string> {
    const refs = new Set<string>();
    const persisted = this.tableExists("request_actions") && listRequestActions(this.db, completed.id).length > 0;
    for (const value of persisted ? requestActionIssueCloseRefs(this.db, completed.id) : storedIssueClosures(completed)) {
      if (value) refs.add(value);
    }
    if (!this.tableExists("ledger_issues") || refs.size === 0) {
      return refs;
    }

    const resolvedRefs = new Set(refs);
    for (const ref of refs) {
      try {
        const rows = this.tableExists("ledger_issue_aliases")
          ? this.db.prepare(
            `SELECT id FROM ledger_issues WHERE id = ? OR short_id = ?
             UNION
             SELECT issue_id AS id FROM ledger_issue_aliases WHERE alias = ?`,
          ).all(ref, ref, ref) as Array<{ id: string }>
          : this.db.prepare(
            "SELECT id FROM ledger_issues WHERE id = ? OR short_id = ?",
          ).all(ref, ref) as Array<{ id: string }>;
        for (const row of rows) {
          resolvedRefs.add(row.id);
        }
      } catch {
        // Lightweight test DBs may not have all ledger compatibility tables.
      }
    }
    return resolvedRefs;
  }

  private workUnitMatchesIssueRefs(
    workUnit: { issue_id: string | null; ledger_issue_id: string | null },
    issueRefs: Set<string>,
  ): boolean {
    if (issueRefs.size === 0) return false;
    for (const candidate of [workUnit.issue_id, workUnit.ledger_issue_id]) {
      if (!candidate) continue;
      for (const issueRef of issueRefs) {
        if (issueRef === candidate || issueRef.startsWith(candidate) || candidate.startsWith(issueRef)) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Issue ded17e6 — do two free-form repo refs denote the same physical repo?
   * When both resolve to canonical keys, canonical identity is authoritative
   * (intersection required). When either side resolves to no key (registry-less
   * DBs, deleted checkouts), fall back to today's exact string comparison so no
   * previously-matching pair stops matching.
   */
  private repoRefsMatch(refA: string | null, keysA: Set<string>, refB: string | null, identity: RepoIdentityObservation): boolean {
    const keysB = identity.keysForRef(refB);
    if (keysA.size > 0 && keysB.size > 0) {
      for (const key of keysA) {
        if (keysB.has(key)) {
          return true;
        }
      }
      return false;
    }
    return refA === refB;
  }

  private async workUnitBranchWasMerged(
    repoRoot: string,
    branch: string,
    lastCommitHash: string | null,
    completed: MandibleRequest,
    options: { requestHeadOnly?: boolean } = {},
    batch?: AncestryBatch,
  ): Promise<boolean> {
    // Abandoned work needs request-specific evidence; base ancestry alone can
    // match stale work that landed before this request.
    const targets = options.requestHeadOnly
      ? [
          completed.merge_head_sha,
          !completed.merge_head_sha && completed.head_branch ? `refs/heads/${completed.head_branch}` : null,
        ].filter((value): value is string => Boolean(value))
      : [
          completed.merge_head_sha,
          completed.base_branch ? `refs/heads/${completed.base_branch}` : null,
        ].filter((value): value is string => Boolean(value));

    const candidates = [
      lastCommitHash && /^[0-9a-f]{40}$/i.test(lastCommitHash) ? lastCommitHash : null,
      `refs/heads/${branch}`,
    ].filter((value): value is string => Boolean(value));

    // Issue 93d978e — route through the per-request batch when supplied so the
    // reachable-commit set is built once per (root, target); fall back to the
    // per-row spawn only for callers that do not pass a batch.
    for (const candidate of candidates) {
      for (const target of targets) {
        const merged = batch
          ? await batch.isAncestor(repoRoot, candidate, target)
          : (await this.gitIsAncestor(repoRoot, candidate, target));
        if (merged) {
          return branchHasOwnCommits(repoRoot, branch);
        }
      }
    }
    return false;
  }

  private async gitIsAncestor(cwd: string, candidate: string, target: string): Promise<boolean> {
    try {
      (await childOutput("git", ["merge-base", "--is-ancestor", candidate, target], {
        cwd,
        encoding: "utf8",
        stdio: "pipe",
        timeout: 5000,
      }));
      return true;
    } catch {
      return false;
    }
  }

  private async archiveCompletedWorkerThreads(
    completed: MandibleRequest,
    options: { logSummary?: boolean } = {},
  ): Promise<CodexArchiveReplayResult> {
    const result: CodexArchiveReplayResult = {
      request_id: completed.id,
      archived: 0,
      attempt_failures: 0,
      candidates: [],
    };
    if (completed.type !== "merge") {
      return result;
    }
    const logSummary = options.logSummary ?? true;
    try {
      const candidates = this.db.prepare(`SELECT id AS work_unit_id,COALESCE(ledger_issue_id,issue_id) AS issue_id,
        worker_provider,worker_provider_session_id AS provider_session_id,worker_agent_ref FROM work_units
        WHERE state='resolved' AND request_id=? AND worker_provider IS NOT NULL AND worker_provider_session_id IS NOT NULL`)
        .all(completed.id) as { work_unit_id: string; issue_id: string; worker_provider: ConversationSource; provider_session_id: string; worker_agent_ref: string | null }[];
      for (const candidate of candidates) {
        scheduleResolvedWorkerArchive(this.db, candidate.worker_provider, candidate.provider_session_id, this.now(), candidate.worker_agent_ref ?? undefined);
        result.candidates.push({ provider_session_id: candidate.provider_session_id, work_unit_id: candidate.work_unit_id,
          issue_id: candidate.issue_id, console_session_id: null, mandible_session_id: null, archived: false });
      }
      if (logSummary && result.archived > 0) {
        requestLog("info", "request_completed_worker_threads_archived", {
          subsystem: "request",
          request_id: completed.id,
          archived_count: result.archived,
          head_branch: completed.head_branch,
        });
      }
    } catch (err) {
      // Candidate-listing failure (e.g. a transient DB error) is also a
      // retryable attempt failure, not a definitive completion.
      result.attempt_failures += 1;
      requestLog("warn", "request_completed_worker_thread_archive_failed", {
        subsystem: "request",
        request_id: completed.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return result;
  }

  private tableExists(table: string): boolean {
    const row = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    return Boolean(row);
  }

  // Consumers should use `outcome` to determine the terminal result of a request;
  // `status` is reserved for lifecycle state (pending → executing → completed, etc.).
  // The mapping itself is canonical in contracts.ts.
  private computeOutcome(request: MandibleRequest): RequestOutcome {
    return computeRequestOutcome(request.status);
  }

  private buildResolvedPayload(request: MandibleRequest): RequestResolvedPayload {
    // Bug: 929c6d0 — include tail of executor output when exit_code > 0 so the
    // agent receiving the event can diagnose without a follow-up API call. The
    // `error` field carries the stored error message (which now includes the
    // tail output for daemon-executed requests). `error_output` is a separate
    // field with the raw tail in case consumers want the unprocessed output.
    const errorOutput = (request.status === "failed" && request.output)
      ? tailLines(request.output, 20)
      : null;

    return {
      request_id: request.id,
      type: request.type,
      status: request.status,
      outcome: this.computeOutcome(request),
      exit_code: request.exit_code,
      failure_reason: request.failure_reason ?? null,
      error: request.error,
      error_output: errorOutput,
      resolved_at: request.resolved_at,
      title: request.title ?? null,
      head_branch: request.head_branch ?? null,
      execution_evidence_id: request.execution_evidence_id,
      signature_verification: this.signatureVerificationForRequest(request),
      // Issue 27241e6 — merged is not the same as live. Consumers that treat
      // `status: completed` as "delivered" must read this too.
      convergence: this.convergenceForRequest(request.id),
      action_outcomes: this.actionOutcomeSummary(request.id)
    };
  }

  // Issue 75f52ac — request:merged payload: the resolved shape minus action_outcomes
  // (deferred ledger actions have not run yet at Stage 1). The UI flips the row
  // on this event; the follow-up request:resolved carries action_outcomes.
  private buildMergedPayload(request: MandibleRequest): Record<string, unknown> {
    const { action_outcomes: _actionOutcomes, ...rest } = this.buildResolvedPayload(request);
    return rest;
  }

  // Issue 75f52ac — request:finalized payload: emitted once every Stage 3 step is
  // terminal. Surfaces per-step outcomes (including failures), the ancestry
  // work units resolved in Stage 3, and the archived-thread count.
  private buildFinalizedPayload(
    request: MandibleRequest,
    state: FinalizerState,
  ): Record<string, unknown> {
    const steps = FINALIZER_STEP_NAMES.map((name) => {
      const entry = state[name];
      return {
        name,
        state: entry?.state ?? "skipped",
        attempts: entry?.attempts ?? 0,
        ...(entry?.error ? { error: entry.error } : {}),
      };
    });
    // Issue 75f52ac — reconstruct outputs from the persisted per-step state so a
    // step whose output was produced on an earlier pass (or before a crash) is
    // reported correctly, rather than reading process-local accumulators that
    // reset every pass and stay empty when the step is skipped as already-done.
    return {
      request_id: request.id,
      merge_finalized_at: request.merge_finalized_at ?? null,
      steps,
      resolved_work_unit_ids:
        state.resolve_ancestry_work_units?.output?.resolved_work_unit_ids ?? [],
      archived_thread_count:
        state.archive_worker_threads?.output?.archived_thread_count ?? 0,
    };
  }

  private requireActionEditableRequest(id: string): MandibleRequest {
    const request = this.requireRequest(id);
    if (request.status !== "pending" && !requestHasRetryableStatus(request)) {
      throw new RequestQueueError(
        "invalid_status",
        `Request is ${request.status}, cannot modify staged actions.`,
        request.status
      );
    }
    return request;
  }

  private requireActionVetoableRequest(id: string): MandibleRequest {
    const request = this.requireRequest(id);
    if (request.status !== "pending") {
      throw new RequestQueueError(
        "invalid_status",
        `Request is ${request.status}, cannot change action veto state.`,
        request.status
      );
    }
    return request;
  }

  /**
   * Issue 22ace1c — the single write path for a request row that a caller
   * addressed by id.
   *
   * Every mutator in this class begins by resolving a possibly-short caller id
   * to a canonical row, and then has to remember to write against the resolved
   * `request.id` rather than the raw parameter still in scope. Nine of them did
   * not, so a short id silently matched no row: the request kept its old state
   * while the method re-read it, broadcast it, and returned it as though the
   * change had landed.
   *
   * Taking the resolved `MandibleRequest` rather than a string makes the raw
   * parameter unusable here, and the row-count check turns any future zero-row
   * write into a visible failure instead of a false claim.
   */
  private writeResolvedRequest(
    request: MandibleRequest,
    sql: string,
    params: unknown[] = []
  ): void {
    if (!/\bWHERE id = \?$/.test(sql)) {
      throw new Error(
        `writeResolvedRequest requires a statement ending in "WHERE id = ?": ${sql}`
      );
    }
    const result = this.db.prepare(sql).run(...params, request.id);
    if (result.changes !== 1) {
      throw new RequestQueueError(
        "not_found",
        `Request ${request.id} changed before the write could be applied.`
      );
    }
  }

  private requireRequest(id: string): MandibleRequest {
    // Bug: caa157e — surface ambiguous prefix errors before falling through to getRequest
    const resolved = resolveId(this.db, "request", id);
    if (!resolved.ok && resolved.error === "ambiguous") {
      throw new RequestQueueError(
        "not_found",
        `Ambiguous prefix '${id}' names more than one request (${resolved.matches.join(", ")}); pass a longer prefix.`
      );
    }
    const request = this.getRequestById(resolved.ok ? resolved.id : id);
    if (!request) {
      throw new RequestQueueError("not_found", "Request not found.");
    }
    return request;
  }

}

function canSupersedeStatus(status: RequestStatus): boolean {
  return status === "pending" || status === "returned";
}

function supersessionActionKey(action: Pick<RequestAction, "kind" | "target_issue_ref" | "payload">): string {
  return JSON.stringify([action.kind, action.target_issue_ref, action.payload]);
}

function projectRequestAttributionEvent(
  db: InstanceType<typeof SqliteDatabase>,
  event: SseEvent,
): SseEvent {
  if (event.event !== "request:new" && event.event !== "request:updated") return event;
  if (!event.data || typeof event.data !== "object") return event;
  const data = event.data as Record<string, unknown>;
  if (!data.request || typeof data.request !== "object") return event;
  const request = data.request as MandibleRequest;
  return {
    ...event,
    data: {
      ...data,
      request: {
        ...request,
        ...requestAttributionReadFields(new AttributionReadResolver(db), request),
      },
    },
  };
}

// Bug: 929c6d0 — extract the last N lines from a string for error output summaries.
function tailLines(text: string, n: number): string | null {
  if (!text || !text.trim()) return null;
  const lines = text.split("\n");
  const tail = lines.slice(-n);
  const result = tail.join("\n").trim();
  return result || null;
}

function stringPayload(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${key} is required`);
  }
  return value;
}

function outputFromExecError(error: unknown): string {
  if (!error || typeof error !== "object") {
    return String(error ?? "");
  }
  const maybe = error as { stdout?: unknown; stderr?: unknown; message?: unknown };
  const stdout = Buffer.isBuffer(maybe.stdout) ? maybe.stdout.toString("utf8") : String(maybe.stdout ?? "");
  const stderr = Buffer.isBuffer(maybe.stderr) ? maybe.stderr.toString("utf8") : String(maybe.stderr ?? "");
  const message = typeof maybe.message === "string" ? maybe.message : "";
  return [stdout, stderr, message].filter(Boolean).join("\n");
}

function errorMessage(error: unknown): string | null {
  return error instanceof Error ? error.message : null;
}



async function conflictFilesFromMergeTreeOutput(
  output: string,
  cwd: string,
  base: string,
  head: string
): Promise<string[]> {
  const files = new Set<string>();
  const patterns = [
    /CONFLICT \([^)]+\): .* in (.+)$/gm,
    /^Auto-merging (.+)$/gm,
    /^changed in both\s+(.+)$/gm,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(output)) !== null) {
      const file = match[1]?.trim();
      if (file) {
        files.add(file);
      }
    }
  }
  if (files.size === 0) {
    try {
      const diff = (await childOutput("git", ["diff", "--name-only", requestReviewDiffRange(base, head)], {
        cwd,
        encoding: "utf8",
        timeout: 10_000,
        env: requestGitEnv(),
      }));
      for (const line of diff.split("\n")) {
        const file = line.trim();
        if (file) {
          files.add(file);
        }
      }
    } catch {
      // Best-effort context only; the merge-tree message remains authoritative.
    }
  }
  return Array.from(files).sort();
}

/**
 * Issue 608d1db — collapse a repo reference to a comparable form. Absent,
 * empty, and whitespace-only repo strings are all "no repo evidence" (null)
 * rather than three distinct values that compare unequal to each other.
 */
function normalizeRepoRef(repo: string | null | undefined): string | null {
  if (typeof repo !== "string") {
    return null;
  }
  const trimmed = repo.trim();
  return trimmed === "" ? null : trimmed;
}
/**
 * A held handoff lock blocks every self-updating request except the one whose
 * update holds it. Ownership conflicts and unavailable evidence block only
 * requests that rebuild the runtime.
 */
export function publicationBlockerFor(request: { id: string; selfUpdates: boolean; changesBuildInputs: boolean }, blocker: RequestPublicationBlocker | null): RequestPublicationBlocker | null {
  if (!request.selfUpdates || !blocker) return null;
  if (blocker.code === "runtime_handoff_lock") return blocker.owner_request_id === request.id ? null : blocker;
  return request.changesBuildInputs ? blocker : null;
}

/** A request's delivery work unit, with the actor as the custody gate authorized it. */
interface AuthorizedCustody { custody: WorkUnitCustody | null; actor: RequestLifecycleActor }

/** The actor with the authority the custody gate granted it: an agent acting on its descendant's unit is `ancestor`. */
function authorizedActor(actor: RequestLifecycleActor, grant: CustodyGrant): RequestLifecycleActor {
  return grant.authority === "ancestor" ? { ...actor, authority_path: "ancestor" } : actor;
}

/** A request actor's custody role: the route sets `session_id` exactly for an agent. */
function custodyActor(actor: RequestLifecycleActor): ResponsibilityActor {
  return actor.session_id
    ? { kind: "agent", user_id: actor.user_id, session_id: actor.session_id }
    : { kind: "user", user_id: actor.user_id };
}
