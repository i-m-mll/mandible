import { requestBriefingGroups } from "../feedback/briefing-group-context.js";
import { requestNarrativeProblems } from "../request-narrative-check.js";
import { BriefingStoreError } from "../feedback/briefing-errors.js";
import { readChangeEditPatch } from "../feedback/change-edit-git.js";
import { REVIEW_EDIT_MAX_BYTES } from "../feedback/request-draft-types.js";
import * as z from "zod";
import { collectRequestMergeReview, type RequestMergeReviewCollectionResult } from "../request-change-report.js";
import { requestReviewHistoricalVersion, requestReviewRound, requestReviewVersions, readRequestReview, returnedRequestReview } from "../feedback/request-review.js";
import { frozenOperatorBaseline } from "../feedback/request-drafts.js";
import { exactAgentRef } from "../ambient-provider-identity.js";
import { responsibilityActor, sessionResponsibilityActor } from "../responsibility.js";
import { describeCustodyHolder } from "../work-unit-custody.js";
import type { LedgerReader } from "../ledger-reads/index.js";
import { parseProtectedRootDirtyAction } from "../request-protected-root-dirty-action.js";
import { REQUEST_TYPES, EXTERNAL_EDITOR_SETTING } from "../contracts.js";
import { RequestQueue, RequestQueueError, publicationBlockerFor } from "../request-queue.js";
import { readGitFilePair } from "../git-change-review.js";
import { openBranchFileInEditor, parseExternalEditor } from "../external-editor.js";
import { getSetting } from "../client-auth/settings-kv.js";
import { runtimeHandoffLockRefusal } from "../../scripts/runtime-handoff-lock.mjs";
import { RequestActionValidationError, normalizeRequestActionInputs } from "../request-actions.js";
import { latestRequestReturnCause, listRequestExecutionAttempts } from "../request-lifecycle.js";
import { composeMergeMessage, requestDescriptionRequirement, commitSubjectRequirement } from "../request-change-message.js";
import {
  computeRequestMergeReviewMetadata,
  defaultMergeTarget,
  describeGitFailure,
  normalizeExistingPath,
  probeRepoRootFromGitCommonDir,
  resolveRequestMergeExecutionContext,
} from "../request-context.js";
import { getDaemonLogger } from "../daemon-log.js";
import type { Db } from "../db.js";
import { resolveId } from "../entity-refs.js";
import { createOutcomeReporter } from "../notices/report.js";
import type { RequestLike, ResponseLike, RouteRegistrar } from "../server.js";
import type { RequestMergeCheckInput } from "../request-queue.js";
import type { RequestLifecycleActor, MandibleRequest, RequestInput, RequestType } from "../types.js";
import { resolveProviderSessionAttributionResult, resolveSessionIdAttributionResult } from "../identity/resolver.js";
import {
  AttributionReadResolver,
  requestAttributionReadFields,
} from "../identity/read-projection.js";
import { attributionForRequest, ClientAuthzError, isUserRequest, requireAttribution, requireOperator } from "../client-auth/authz.js";
import type { EvidenceMethod } from "../users/types.js";
import { SignedActionRefused, sendSigningRefusal } from "../operator-signing/http.js";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { readBody, sendUnexpectedError } from "./http.js";
import { UserRegistryError } from "../users/store.js";
import { globalCapabilityRoute } from "../permissions/routes.js";
import { resolveProjectRef } from "../ledger/project-registry.js";
import { createApprovalProjectResolver } from "../ledger/resource-projects.js";
import { creationTags, detailTags, filterByTag, tagCreated, tagFilter, withTags } from "../tags/entity-payload.js";
import { readEntityTags, type TagWrite } from "../tags/store.js";
import { tagActor } from "./tags.js";
import {
  isPersistentIabPreviewBranch,
  PERSISTENT_IAB_PREVIEW_DELIVERY_ERROR,
} from "../request-preview-policy.js";

const requestRouteLog = getDaemonLogger();

/**
 * Every handler reads and writes the queue's database. Registration never
 * resolves the process-wide singleton, so routes bound to an explicit database
 * cannot reach another one (issue e9cd064).
 */
export function registerRequestRoutes(
  app: RouteRegistrar,
  requestQueue: RequestQueue,
  reader: LedgerReader,
): RequestQueue {
  const db = requestQueue.db;
  const outcomeReport = createOutcomeReporter(db);
  const comparisons = new Map<string, Promise<RequestMergeReviewCollectionResult>>();
  async function comparisonReport(request: MandibleRequest, against: string) {
    const root = request.target_repo_root;
    const head = request.change_report?.comparison.head_sha;
    const versions = requestReviewVersions(db, request.id);
    const target = versions.find(version => version.id === against || version.short_id === against);
    if (!root || !head || !target?.head || target.id === request.id) return null;
    const base = target.head;
    const key = JSON.stringify([root, base, head]);
    let pending = comparisons.get(key);
    if (!pending) {
      pending = collectRequestMergeReview(root, { base_sha: base, merge_base_sha: base, head_sha: head });
      comparisons.set(key, pending);
      if (comparisons.size > 8) comparisons.delete(comparisons.keys().next().value!);
    }
    const result = await pending;
    if (!result.ok) comparisons.delete(key);
    return result;
  }
  const reviewPrecondition = z.object({
    expected_revision: z.number().int().positive(),
    expected_custody_generation: z.number().int().nonnegative(),
  });
  const reviewAnnotation = reviewPrecondition.extend({
    document_binding_id: z.string().min(1),
    mutation: z.discriminatedUnion("operation", [
      z.object({ operation: z.literal("retract"), annotation_event_id: z.string().min(1) }),
      z.object({ operation: z.literal("set"), kind: z.literal("comment"), start_offset: z.number().int().nonnegative(),
        end_offset: z.number().int().positive(), quote: z.string().min(1), body: z.string().trim().min(1) }),
    ]),
  });
  const reviewDraftText = z.string().max(REVIEW_EDIT_MAX_BYTES);
  const reviewDraft = reviewPrecondition.extend({
    round_id: z.string().min(1), path: z.string().min(1), expected_generation: z.number().int().nonnegative(),
    mutation: z.discriminatedUnion("operation", [
      z.object({ operation: z.literal("save"), text: reviewDraftText }),
      z.object({ operation: z.literal("resolve"), text: reviewDraftText }),
      z.object({ operation: z.literal("revert") }),
    ]),
  });
  const narrativeAnswer = reviewPrecondition.extend({
    round_id: z.string().min(1),
    directive_key: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
    mutation: z.discriminatedUnion("operation", [
      z.object({ operation: z.literal("set"), expected_response_event_id: z.string().min(1).nullable(), value: z.unknown() }),
      z.object({ operation: z.literal("retract"), expected_response_event_id: z.string().min(1) }),
    ]),
  });
  const reviewFreeze = reviewPrecondition.extend({
    round_id: z.string().min(1),
    annotation_event_ids: z.array(z.string().min(1)),
    answer_event_ids: z.array(z.string().min(1)).optional(),
    draft_snapshot: z.array(z.object({ path: z.string().min(1), generation: z.number().int().positive() })).optional(),
  });
  const reviewReturn = reviewFreeze.extend({ reason: z.string().optional() });
  const approvalReview = reviewFreeze.pick({ round_id: true, annotation_event_ids: true, answer_event_ids: true }).extend({
    proof_digest: z.string().regex(/^[a-f0-9]{64}$/),
  });
  const reviewThread = reviewPrecondition.extend({
    comment_id: z.string().regex(/^[0-9a-f]{8}[0-9a-f-]*$/),
    mutation: z.discriminatedUnion("operation", [
      z.object({ operation: z.literal("reply"), body: z.string().trim().min(1) }),
      z.object({ operation: z.enum(["address", "resolve", "reopen"]) }),
    ]),
  });
  app.post("/api/requests/check", async (req, res) => {
    if (!requestQueue.externalEffectsAllowed) {
      res.status(403).json({
        error: "Git merge preflight is unavailable in a copied request preview.",
        code: "request_preview_external_effect_forbidden",
      });
      return;
    }
    const body = readBody<Record<string, unknown>>(req);
    const payload = parseRequestCheckPayload(body);
    if (!payload) {
      res.status(400).json({ error: "Invalid request check payload." });
      return;
    }
    try {
      const actions = normalizeRequestActionInputs(body.actions);
      const resolved = resolveRequestCheckPayload(db, payload);
      const report = (await requestQueue.checkMergeIndependence(resolved));
      const preview = await requestQueue.previewIssueAccounting(resolved, report, actions);
      const narrativeProblems = typeof body.narrative === "string" ? await requestCheckNarrativeProblems(db, resolved, body.narrative) : null;
      res.status(200).json({
        check: report,
        narrative_problems: narrativeProblems,
        gated: requestQueue.mergeGated(resolved.repo, resolved.base_branch, body.approval_required === true),
        issue_accounting: preview?.issue_accounting ?? null,
        issue_accounting_refusal: preview && !preview.ok ? { message: preview.message, refusals: preview.refusals } : null,
      });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "post:/api/requests/check", effects: ["process:external"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  app.post("/api/requests", async (req, res) => {
    const body = readBody<Record<string, unknown>>(req);
    if (Object.hasOwn(body, "spec_content")) {
      res.status(400).json({ error: SPEC_CONTENT_REFUSAL });
      return;
    }
    const dirtyAction = parseProtectedRootDirtyAction(body.protected_root_dirty_action);
    if (!dirtyAction.ok) {
      res.status(400).json({ error: dirtyAction.error });
      return;
    }
    if ("depends_on_id" in body) { res.status(400).json({ error: "'depends_on_id' is retired; use depends_on_ids as an array of request references." }); return; }
    if ("issues" in body) { res.status(400).json({ error: ISSUES_REFUSAL }); return; }
    if ("canonical_message" in body) { res.status(400).json({ error: CANONICAL_MESSAGE_REFUSAL, code: "change_message_required" }); return; }
    const tags = creationTags(db, body.tags);
    if (!tags.ok) {
      res.status(400).json(tags.error);
      return;
    }
    const payload = parseRequestPayload(body);
    if (!payload) {
      res.status(400).json({ error: "Invalid request payload." });
      return;
    }
    const descriptionError = requestDescriptionRequirement(payload);
    if (descriptionError) {
      res.status(400).json({ error: descriptionError, code: (payload.type ?? "merge") === "merge" ? "change_message_required" : "description_required" });
      return;
    }
    const titleError = (payload.type ?? "merge") === "merge" ? commitSubjectRequirement(payload.title, "A merge request title") : null;
    if (titleError) {
      res.status(400).json({ error: titleError, code: "merge_title_invalid" });
      return;
    }
    if (payload.type === "custody-transfer") {
      res.status(400).json({ error: CUSTODY_TRANSFER_SUBMISSION_REFUSAL });
      return;
    }
    if (dirtyAction.action && (payload.type ?? "merge") !== "merge") {
      res.status(400).json({ error: "'protected_root_dirty_action' applies only to merge requests." });
      return;
    }
    payload.protected_root_dirty_action = dirtyAction.action;
    const isRequestMerge = (payload.type ?? "merge") === "merge";
    if (isRequestMerge && !requestQueue.externalEffectsAllowed) {
      res.status(403).json({
        error: "Merge request preparation is unavailable in a copied request preview.",
        code: "request_preview_external_effect_forbidden",
      });
      return;
    }
    const requester = resolveRequester(db, req, payload, isRequestMerge);
    if (!requester.ok) {
      res.status(requester.status).json({ error: requester.error, code: requester.code });
      return;
    }

    if (isRequestMerge) {
      try {
        // A request that names no base_branch targets the head's recorded parent,
        // else the repository's merge base (src/request-context.ts defaultMergeTarget). Resolve that
        // default here so execution-context resolution (which validates the
        // base as protected, existing, and behind the head) can run. All
        // fail-closed validation below applies to the defaulted value.
        if (!payload.base_branch && payload.cwd) {
          payload.base_branch = detectMergeTarget(db, payload.cwd, payload.head_branch) ?? undefined;
        }
        const resolved = (await resolveRequestMergeExecutionContext(db, payload));
        payload.cwd = resolved.executionCwd;
        payload.target_repo_root = resolved.targetRepoRoot;
        payload.repo = payload.repo ?? resolved.repoName ?? path.basename(resolved.targetRepoRoot);
        payload.base_branch = resolved.baseBranch;
        payload.head_branch = resolved.headBranch;
        if (isPersistentIabPreviewBranch(resolved.headBranch)) {
          res.status(400).json({
            error: PERSISTENT_IAB_PREVIEW_DELIVERY_ERROR,
            code: "persistent_iab_preview_delivery_forbidden",
          });
          return;
        }
        payload.merge_head_sha = resolved.headSha;
        // Issue 7d64d8f — review metadata no longer includes a synthesized
        // commit message. A request either carries an agent-authored canonical
        // change message or carries none, in which case the merge keeps git's
        // own `fmt-merge-msg` default.
        const metadata = await computeRequestMergeReviewMetadata(
          resolved.targetRepoRoot,
          resolved.baseSha,
          resolved.headSha,
        );
        payload.change_report = metadata.changeReport;
        payload.files_changed = metadata.changeReport.totals.files;
        payload.additions = metadata.changeReport.totals.additions;
        payload.deletions = metadata.changeReport.totals.deletions;
        payload.diff_summary = null;
      } catch (error) {
        res.status(400).json({
          error: error instanceof Error ? error.message : "Invalid merge execution context."
        });
        return;
      }
      const narrativeProblems = typeof payload.narrative === "string" && payload.change_report && payload.target_repo_root
        ? await requestNarrativeProblems(payload.target_repo_root, payload.change_report, payload.narrative) : [];
      if (narrativeProblems.length) {
        res.status(400).json({ error: narrativeProblems.join("\n"), code: "narrative_change_unresolved", narrative_problems: narrativeProblems });
        return;
      }
    }

    // Issue 2205073 — this call site is deliberately best effort: it only
    // enriches optional metadata (target_repo_root backfill and the repo-name
    // fallback below) and never refuses work on the answer, so a failed probe
    // degrades to "no enrichment" rather than to a false claim about the cwd.
    // The failure is still logged with its kind, so a request that arrived
    // without a target_repo_root can be explained after the fact instead of
    // looking like the submitter simply omitted it.
    const cwdRootProbe = requestQueue.externalEffectsAllowed && payload.cwd
      ? (await probeRepoRootFromGitCommonDir(payload.cwd))
      : null;
    if (cwdRootProbe?.failure && cwdRootProbe.failure.kind !== "exit") {
      requestRouteLog("warn", "request_cwd_repo_root_probe_failed", {
        subsystem: "request",
        cwd: payload.cwd,
        failure_kind: cwdRootProbe.failure.kind,
        detail: describeGitFailure(cwdRootProbe.failure, "submission"),
      });
    }
    const cwdRepoRoot = cwdRootProbe?.root ?? null;
    if (!payload.target_repo_root && cwdRepoRoot) {
      payload.target_repo_root = cwdRepoRoot;
    }

    // Bug: 76ea6c6 — fallback for repo name from cwd if missing
    // Bug: b011e5b — if repo looks like a branch name, derive from cwd.
    // Bug: 32a2800 — worktree cwd basenames can be branch names; derive from the
    // Git common dir when possible so `worktrees/develop` records repo `feedbax`.
    const repo = payload.repo;
    const looksLikeBranch =
      repo && repo.includes("/") && !repo.match(/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/);
    if (!repo || looksLikeBranch) {
      payload.repo = cwdRepoRoot
        ? path.basename(cwdRepoRoot)
        : payload.cwd
          ? path.basename(payload.cwd)
          : payload.repo;
    }
    if (isRequestMerge && !validateRequestProject(db, res, payload.repo)) return;

    // Bug: 16985e8 — detect duplicate submissions. Return 409 with the existing
    // request_id so the agent can PUT to update it rather than creating a new one.
    //
    // Issue 608d1db — the 409 also carries the *stored* request's own identity
    // under `existing`. The refusal previously returned only an id, leaving the
    // CLI nothing to print but the caller's own arguments; a submitter then saw
    // its own title beside a foreign request's id and read the refusal as a
    // success. Reporting the stored title/repo/branches makes the mismatch that
    // caused the refusal visible at the point of refusal.
    try {
      const duplicate = payload.supersedes_request_id ? null : await requestQueue.findDuplicate(payload);
      if (duplicate) {
        res.status(409).json({
          error:
            "Duplicate request — this repo already has a pending or approved request " +
            "for this branch. Nothing was queued.",
          request_id: duplicate.id,
          status: duplicate.status,
          existing: {
            id: duplicate.id,
            status: duplicate.status,
            title: duplicate.title,
            repo: duplicate.repo ?? null,
            head_branch: duplicate.head_branch ?? null,
            base_branch: duplicate.base_branch ?? null,
            created_at: duplicate.created_at,
          },
        });
        return;
      }

      payload.requester_evidence_method = requester.evidenceMethod;
      payload.requester_credential_id = requester.credentialId;
      payload.session_id = requesterLifecycleActor(req, requester).session_id;
      payload.require_delivery_custody = isRequestMerge;
      let tag_writes: TagWrite[] = [];
      const request = await requestQueue.submit(payload, requester.userId, (id) => {
        tag_writes = tagCreated(db, { kind: "request", id, project_id: null }, tags.value, "mandible", tagActor(db, req));
      });
      res.status(201).json({
        tag_writes,
        ...passedOverReply(db, requestQueue, req, request.id),
        request_id: request.id,
        lifecycle_revision: requestQueue.lifecycleRevision(request.id),
        custody_generation: requestQueue.requestResponsibility(request).custody_generation,
        files_changed: request.files_changed,
        additions: request.additions,
        deletions: request.deletions,
        issue_accounting: request.issue_accounting ?? null,
        publication_blocker: await requestQueue.publicationBlockerForRequest(request),
        request,
        gated: request.approval_required !== false,
        ...(request.approval_required === false ? { candidate: {
          base_sha: request.merge_preflight_base_sha, head_sha: request.merge_head_sha,
          tree_sha: request.merge_candidate_tree_sha, message: composeMergeMessage(request),
        } } : {}),
      });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "post:/api/requests", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write"] : ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "allow" });

  app.get("/api/requests/:id", async (req, res) => {
    // Issue f59b5bd — getRequest already resolves unambiguous short prefixes
    // (Bug: caa157e), so short-form deep links land here directly.
    const request = (await requestQueue.getRequest(req.params.id));
    if (!request) {
      // Bug: caa157e — distinguish ambiguous prefix from not-found
      const resolved = resolveId(db, "request", req.params.id);
      if (!resolved.ok && resolved.error === "ambiguous") {
        res.status(409).json({
          error: `Ambiguous prefix '${req.params.id}' names more than one request (${resolved.matches.join(", ")}); pass a longer prefix.`
        });
        return;
      }
      res.status(404).json({ error: "Request not found." });
      return;
    }

    // Bug: 929c6d0 — include error_output: tail of executor output for failed requests
    const errorOutput = (request.status === "failed" && request.output)
      ? tailLines(request.output, 20)
      : null;

    // Issue f59b5bd (review R3) — serve the canonical full request record
    // (same projection the queue list spreads) instead of a hand-maintained
    // field allowlist that silently dropped session_id and every future
    // column. Computed fields ride on top of the spread.
    res.json({
      ...request,
      request_id: request.id,
      files_changed: request.files_changed ?? 0,
      additions: request.additions ?? 0,
      deletions: request.deletions ?? 0,
      dependencies: requestQueue.dependenciesForRequest(request),
      error_output: errorOutput,
      signature_verification: requestQueue.getSignatureVerification(request.id),
      // Issue 27241e6 — merged/convergence-complete vs pending vs failed.
      convergence: requestQueue.convergenceForRequest(request.id),
      // Issue 7d83fe5 — runtime self-update acceptance of the current candidate.
      candidate_acceptance: requestQueue.candidateAcceptanceForRequest(request),
      publication_blocker: await requestQueue.publicationBlockerForRequest(request),
      // Issue 117ba80 — protected-base commits that are neither Mandible merges nor operator-signed.
      base_audit: requestQueue.baseAuditForRequest(request.id),
      ...requestAttributionReadFields(new AttributionReadResolver(db), request),
      action_count: requestQueue.countActions(request.id),
      actions: requestQueue.listActions(request.id),
      lifecycle_events: requestQueue.listLifecycleEvents(request.id),
      responsibility: requestQueue.requestResponsibility(request),
      execution_attempts: listRequestExecutionAttempts(db, request.id),
      outcome_report: outcomeReport(request.id),
      return_cause: latestRequestReturnCause(db, request.id),
      // Issue e4c137d — the exact Git message bytes the digest binds, composed on read.
      merge_message: request.type === "merge" && request.commit_message_digest ? composeMergeMessage(request) : null,
      ...detailTags(db, "request", request.id),
    });
  }, { operation: { id: "get:/api/requests/:id", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:read"] : ["request:protected"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  app.get("/api/requests/:id/files/:index", async (req, res) => {
    const request = await requestQueue.getRequest(req.params.id);
    const against = req.query?.against;
    const revision = req.query?.revision;
    const expectedRound = req.query?.round;
    if (expectedRound !== undefined && (!request || expectedRound !== requestReviewRound(request).id || against !== undefined || revision !== undefined)) {
      res.status(409).json({ error: "The reviewed documents changed." });
      return;
    }
    const reviewed = typeof revision === "string" && request ? requestReviewHistoricalVersion(db, request, revision) : request;
    const comparison = request && typeof against === "string" ? await comparisonReport(request, against) : null;
    const report = typeof against === "string" ? comparison?.ok ? comparison.value.report : null : reviewed?.change_report;
    const index = req.params.index;
    const file = report && /^(?:0|[1-9]\d*)$/.test(index) ? report.files[Number(index)] : undefined;
    if (!reviewed?.target_repo_root || !report || !file) {
      res.status(404).json({ error: "Reviewed file not found." });
      return;
    }
    if (file.additions === null || file.deletions === null) {
      res.json({ kind: "binary" });
      return;
    }
    const result = await readGitFilePair(reviewed.target_repo_root, report.comparison, file);
    if (!result.ok) { res.status(result.status).json({ error: result.error }); return; }
    const pair = result.file;
    const baseline = pair.kind === "text" && against === undefined
      ? await frozenOperatorBaseline(reviewed, file, pair.after.contents) : null;
    res.json(baseline === null ? pair : { ...pair, operator_baseline: baseline });
  }, { operation: { id: "get:/api/requests/:id/files/:index", effects: ["ledger:read", "process:external"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  app.post("/api/requests/:id/open-in-editor", globalCapabilityRoute("open_path", async (req, res) => {
    const request = await requestQueue.getRequest(req.params.id);
    const body = readBody<{ path?: unknown }>(req);
    const file = typeof body.path === "string" ? request?.change_report?.files.find(entry => entry.new_path === body.path) : undefined;
    if (!request?.target_repo_root || !request.head_branch || !file?.new_path) {
      res.status(404).json({ error: "Reviewed file not found." });
      return;
    }
    const result = await openBranchFileInEditor({
      repoRoot: request.target_repo_root, branch: request.head_branch, file: file.new_path,
      editor: parseExternalEditor(getSetting(db, EXTERNAL_EDITOR_SETTING)),
    });
    if (!result.ok) { res.status(result.status).json({ error: result.reason }); return; }
    res.json({ ok: true });
  }), { operation: { id: "post:/api/requests/:id/open-in-editor", effects: ["process:external"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  app.get("/api/requests/:id/review", async (req, res) => {
    try {
      const request = await requestQueue.getRequest(req.params.id);
      if (!request) { res.status(404).json({ error: "Request not found." }); return; }
      const precondition = { expected_revision: requestQueue.lifecycleRevision(request.id),
        expected_custody_generation: requestQueue.requestResponsibility(request).custody_generation };
      const viewer = requireAttribution(db, req);
      const proof_digest = requestQueue.reviewApprovalProof(request);
      const [review, review_candidate_blocker] = await Promise.all([
        readRequestReview(db, request, isUserRequest(db, req) ? viewer.user_id : null),
        requestQueue.reviewCandidateBlocker(request),
      ]);
      res.json({ ...review, precondition, status: request.status, proof_digest, review_candidate_blocker });
    } catch (error) { handleQueueError(error, res); }
  }, { operation: { id: "get:/api/requests/:id/review", effects: ["ledger:read", "process:external"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  app.get("/api/requests/:id/review/returned", async (req, res) => {
    const resolved = resolveId(db, "request", req.params.id);
    if (!resolved.ok) { res.status(resolved.error === "ambiguous" ? 409 : 404).json({ error: "Use an unambiguous request reference." }); return; }
    const request = requestQueue.getRequestExact(resolved.id)!;
    const returned = requestQueue.listLifecycleEvents(resolved.id).filter(event => event.event_type === "returned").at(-1);
    const state = { request_id: resolved.id, status: request.status,
      lifecycle_revision: requestQueue.lifecycleRevision(resolved.id), responsibility: requestQueue.requestResponsibility(request) };
    if (returned?.return_cause?.kind === "head_moved") {
      res.json({ ...state, return_cause: returned.return_cause, revision: returned.revision });
      return;
    }
    const submission = await returnedRequestReview(db, resolved.id);
    if (!submission || !returned?.return_cause) { res.status(404).json({ error: "This request has no returned review." }); return; }
    let replacements: string | null = null;
    let replacements_error: string | null = null;
    if (submission.change_edit) {
      try { replacements = await readChangeEditPatch(request.target_repo_root!, submission.change_edit); }
      catch { replacements_error = "The change-edit diff is unavailable in the request checkout."; }
    }
    res.json({ ...submission, replacements, replacements_error, ...state, return_cause: returned.return_cause });
  }, { operation: { id: "get:/api/requests/:id/review/returned", effects: ["ledger:read", "process:external"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  app.get("/api/requests/:id/review/changes", async (req, res) => {
    const request = await requestQueue.getRequest(req.params.id);
    const revision = req.query?.revision;
    if (request && typeof revision === "string") {
      const report = requestReviewHistoricalVersion(db, request, revision)?.change_report;
      if (!report) { res.status(404).json({ error: "Reviewed revision not found." }); return; }
      res.json(report);
      return;
    }
    const against = req.query?.against;
    const comparison = request && typeof against === "string" ? await comparisonReport(request, against) : null;
    if (!comparison) { res.status(404).json({ error: "Reviewed comparison not found." }); return; }
    if (!comparison.ok) { res.status(422).json({ error: comparison.error.message }); return; }
    res.json(comparison.value.report);
  }, { operation: { id: "get:/api/requests/:id/review/changes", effects: ["ledger:read", "process:external"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  app.post("/api/requests/:id/review/annotations", globalCapabilityRoute("approve_request", async (req, res) => {
    try {
      const input = reviewAnnotation.safeParse(readBody(req));
      if (!input.success) { res.status(400).json({ error: "Invalid review annotation." }); return; }
      const actor = requestReviewOperator(db, req);
      const id = await requestQueue.annotateRequestReview(req.params.id, actor, input.data);
      res.status(201).json({ annotation_event_id: id });
    } catch (error) { handleQueueError(error, res); }
  }, { authenticated: true }), { operation: { id: "post:/api/requests/:id/review/annotations", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write"] : ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  app.post("/api/requests/:id/review/answers", globalCapabilityRoute("approve_request", (req, res) => {
    try {
      const input = narrativeAnswer.safeParse(readBody(req));
      if (!input.success) { res.status(400).json({ error: "Invalid narrative answer." }); return; }
      const eventId = requestQueue.answerRequestNarrative(req.params.id, requestReviewOperator(db, req), input.data);
      res.status(201).json({ response_event_id: eventId });
    } catch (error) { handleQueueError(error, res); }
  }, { authenticated: true }), { operation: { id: "post:/api/requests/:id/review/answers", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write"] : ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  app.post("/api/requests/:id/review/thread-events", (req, res) => {
    try {
      const input = reviewThread.safeParse(readBody(req));
      if (!input.success) { res.status(400).json({ error: "Invalid review thread event." }); return; }
      const actor = isUserRequest(db, req) ? requestReviewOperator(db, req) : requestLifecycleActor(db, req, res);
      if (!actor) return;
      const id = requestQueue.mutateRequestReviewThread(req.params.id, actor, input.data);
      res.status(201).json({ event_id: id });
    } catch (error) { handleQueueError(error, res); }
  }, { operation: { id: "post:/api/requests/:id/review/thread-events", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write"] : ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "allow" });

  app.post("/api/requests/:id/review/drafts", globalCapabilityRoute("approve_request", async (req, res) => {
    try {
      const input = reviewDraft.safeParse(readBody(req));
      if (!input.success) { res.status(400).json({ error: "Invalid review draft." }); return; }
      res.json(await requestQueue.mutateRequestReviewDraft(req.params.id, requestReviewOperator(db, req), input.data));
    } catch (error) { handleQueueError(error, res); }
  }, { authenticated: true }), { operation: { id: "post:/api/requests/:id/review/drafts", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write"] : ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  app.post("/api/requests/:id/review/freeze", globalCapabilityRoute("approve_request", async (req, res) => {
    try {
      const input = reviewFreeze.safeParse(readBody(req));
      if (!input.success) { res.status(400).json({ error: "Invalid review freeze." }); return; }
      const request = await requestQueue.freezeRequestReview(req.params.id, requestReviewOperator(db, req), input.data);
      res.json({ request_id: request.id, lifecycle_revision: requestQueue.lifecycleRevision(request.id) });
    } catch (error) { handleQueueError(error, res); }
  }, { authenticated: true }), { operation: { id: "post:/api/requests/:id/review/freeze", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  app.post("/api/requests/:id/return", globalCapabilityRoute("approve_request", async (req, res) => {
    try {
      const input = reviewReturn.safeParse(readBody(req));
      if (!input.success) { res.status(400).json({ error: "Invalid review return." }); return; }
      const { request, submission_id } = await requestQueue.returnRequestReview(req.params.id, requestReviewOperator(db, req), input.data, req.signal);
      res.json({ request_id: request.id, status: request.status, submission_id });
    } catch (error) { handleQueueError(error, res); }
  }, { authenticated: true }), { operation: { id: "post:/api/requests/:id/return", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write"] : ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  app.get("/api/requests/:id/briefing-groups", async (req, res) => {
    const request = await requestQueue.getRequest(req.params.id);
    if (!request) { res.status(404).json({ error: "Request not found." }); return; }
    res.json({ briefing_groups: requestBriefingGroups(db, request) });
  }, { operation: { id: "get:/api/requests/:id/briefing-groups", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:read"] : ["request:protected"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  app.get("/api/requests/:id/actions", (req, res) => {
    try {
      res.json({ actions: requestQueue.listActions(req.params.id) });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "get:/api/requests/:id/actions", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:read"] : ["request:protected"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  app.post("/api/requests/:id/actions", async (req, res) => {
    const body = readBody<Record<string, unknown>>(req);
    try {
      const current = (await requestQueue.getRequest(req.params.id));
      if (!current) { res.status(404).json({ error: "Request not found." }); return; }
      const control = requestMutationControl(db, req, res, current, body);
      if (!control) return;
      const passedOver = passedOverReply(db, requestQueue, req, current.id);
      const action = await requestQueue.addAction(req.params.id, requestActionPayload(body), control.actor,
        numberField(body.expected_revision), numberField(body.expected_custody_generation));
      res.status(201).json({ ...passedOver, action });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "post:/api/requests/:id/actions", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write"] : ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "allow" });

  app.put("/api/requests/:id/actions/:actionId", async (req, res) => {
    const body = readBody<Record<string, unknown>>(req);
    try {
      const current = (await requestQueue.getRequest(req.params.id));
      if (!current) { res.status(404).json({ error: "Request not found." }); return; }
      const control = requestMutationControl(db, req, res, current, body);
      if (!control) return;
      const passedOver = passedOverReply(db, requestQueue, req, current.id);
      const action = await requestQueue.updateAction(
        req.params.id,
        req.params.actionId,
        requestActionPayload(body),
        control.actor,
        numberField(body.expected_revision),
        numberField(body.expected_custody_generation),
      );
      res.status(200).json({ ...passedOver, action });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "put:/api/requests/:id/actions/:actionId", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write"] : ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "allow" });

  app.delete("/api/requests/:id/actions/:actionId", async (req, res) => {
    const body = readBody<Record<string, unknown>>(req);
    try {
      const current = (await requestQueue.getRequest(req.params.id));
      if (!current) { res.status(404).json({ error: "Request not found." }); return; }
      const control = requestMutationControl(db, req, res, current, body);
      if (!control) return;
      const passedOver = passedOverReply(db, requestQueue, req, current.id);
      const action = await requestQueue.deleteAction(req.params.id, req.params.actionId, control.actor,
        numberField(body.expected_revision), numberField(body.expected_custody_generation));
      res.status(200).json({ ...passedOver, action_id: action.id, deleted: true });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "delete:/api/requests/:id/actions/:actionId", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write"] : ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "allow" });

  app.post("/api/requests/:id/actions/:actionId/veto", async (req, res) => {
    const body = readBody<Record<string, unknown>>(req);
    if (typeof body.vetoed !== "boolean") {
      res.status(400).json({ error: "vetoed boolean is required" });
      return;
    }
    try {
      const current = (await requestQueue.getRequest(req.params.id));
      if (!current) { res.status(404).json({ error: "Request not found." }); return; }
      const control = requestMutationControl(db, req, res, current, body);
      if (!control) return;
      const passedOver = passedOverReply(db, requestQueue, req, current.id);
      const action = requestQueue.setActionVeto(req.params.id, req.params.actionId, body.vetoed,
        control.actor, numberField(body.expected_revision), numberField(body.expected_custody_generation));
      res.status(200).json({ ...passedOver, action });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "post:/api/requests/:id/actions/:actionId/veto", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write"] : ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "allow" });

  app.put("/api/requests/:id", async (req, res) => {
    const body = readBody<Record<string, unknown>>(req);
    const result = parseRequestUpdatePayload(body);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    try {
      const current = (await requestQueue.getRequest(req.params.id));
      if (!current) {
        const resolved = resolveId(db, "request", req.params.id);
        if (!resolved.ok && resolved.error === "ambiguous") {
          res.status(409).json({
            error: `Ambiguous prefix '${req.params.id}' names more than one request (${resolved.matches.join(", ")}); pass a longer prefix.`,
          });
          return;
        }
        res.status(404).json({ error: "Request not found." });
        return;
      }
      if (current.type === "custody-transfer" || result.payload.type === "custody-transfer") {
        res.status(400).json({ error: CUSTODY_TRANSFER_SUBMISSION_REFUSAL });
        return;
      }
      if (current.type === "commit" || result.payload.type === "commit") {
        res.status(400).json({ error: "Direct commits are made by the operator with mandible commit, not submitted or revised." });
        return;
      }
      const control = requestMutationControl(db, req, res, current, body, true);
      if (!control) return;
      const passedOver = passedOverReply(db, requestQueue, req, current.id);
      const updated = (await requestQueue.update(req.params.id, result.payload, control.actor,
        numberField(body.expected_revision), numberField(body.expected_custody_generation)));
      res.status(200).json({ ...passedOver, request_id: updated.id, ...updated });
    } catch (error) {
      if (isHttpError(error)) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      handleQueueError(error, res);
    }
  }, { operation: { id: "put:/api/requests/:id", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write"] : ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "allow" });

  app.delete("/api/requests/:id", (_req, res) => {
    res.status(410).json({
      code: "request_delete_removed",
      error: "Requests are immutable records. Pending requesters must use withdrawal.",
    });
  }, { operation: { id: "delete:/api/requests/:id", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  const modifyRequestResponsibility = (action: "assume" | "release") => async (req: RequestLike, res: ResponseLike) => {
    const body = readBody<Record<string, unknown>>(req);
    try {
      const request = await requestQueue.getRequest(req.params.id);
      if (!request) { res.status(404).json({ error: "Request not found." }); return; }
      if (request.repo && !validateRequestProject(db, res, request.repo)) return;
      if (typeof body.reason !== "string" || !body.reason.trim() || !Number.isInteger(body.expected_revision) || !Number.isInteger(body.expected_custody_generation)) {
        res.status(400).json({ error: "reason, expected_revision and expected_custody_generation required" }); return;
      }
      const successor = typeof body.target_session_id === "string" ? sessionResponsibilityActor(db, body.target_session_id) : undefined;
      if (body.target_session_id && !successor) { res.status(400).json({ error: "Unknown successor identity." }); return; }
      const passedOver = successor !== undefined || action === "release" ? passedOverReply(db, requestQueue, req, request.id) : {};
      requestQueue.assumeRequestResponsibility(request.id, responsibilityActor(req), body.reason,
        Number(body.expected_revision), Number(body.expected_custody_generation), action === "release" ? null : successor);
      res.json({ ...passedOver, responsibility: requestQueue.requestResponsibility(request) });
    } catch (error) { handleQueueError(error, res); }
  };
  app.post("/api/requests/:id/responsibility/assume", modifyRequestResponsibility("assume"), { operation: { id: "post:/api/requests/:id/responsibility/assume", effects: ["ledger:write"], requestSchema: null, reportingCategory: "request" }, fileRpc: "allow" });
  app.post("/api/requests/:id/responsibility/release", modifyRequestResponsibility("release"), { operation: { id: "post:/api/requests/:id/responsibility/release", effects: ["ledger:write"], requestSchema: null, reportingCategory: "request" }, fileRpc: "allow" });

  // Issue 672154b — the submitter hands over the merge commit it made for a
  // merge that needs no approval; the daemon checks and publishes it.
  app.post("/api/requests/:id/execute", async (req, res) => {
    const body = readBody<Record<string, unknown>>(req);
    if (typeof body.merge_commit_sha !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(body.merge_commit_sha)) {
      res.status(400).json({ error: "merge_commit_sha must be a full lowercase commit id." });
      return;
    }
    try {
      const current = (await requestQueue.getRequest(req.params.id));
      if (!current) {
        res.status(404).json({ error: "Request not found." });
        return;
      }
      const control = requestMutationControl(db, req, res, current, body);
      if (!control) return;
      const request = await requestQueue.executeUngated(current.id, body.merge_commit_sha, control.actor,
        numberField(body.expected_revision), numberField(body.expected_custody_generation));
      res.json({ request, executed: request.status === "completed" });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "post:/api/requests/:id/execute", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "allow" });

  app.post("/api/requests/:id/withdraw", async (req, res) => {
    const body = readBody<Record<string, unknown>>(req);
    if (typeof body.reason !== "string" || !body.reason.trim()) {
      res.status(400).json({ error: "reason is required" });
      return;
    }
    try {
      const current = (await requestQueue.getRequest(req.params.id));
      if (!current) {
        res.status(404).json({ error: "Request not found." });
        return;
      }
      const control = requestMutationControl(db, req, res, current, body);
      if (!control) return;
      const passedOver = passedOverReply(db, requestQueue, req, current.id);
      const request = (await requestQueue.withdraw(req.params.id, body.reason, control.actor,
        numberField(body.expected_revision), numberField(body.expected_custody_generation)));
      res.json({ ...passedOver, request_id: request.id, status: request.status });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "post:/api/requests/:id/withdraw", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write"] : ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "allow" });

  app.post("/api/requests/:id/candidate-snapshot-repair/inspect", async (req, res) => {
    const body = readBody<Record<string, unknown>>(req);
    try {
      const request = requestQueue.getRequestReference(req.params.id);
      if (!request) throw new RequestQueueError("not_found", "Request not found.");
      const control = requestMutationControl(db, req, res, request, body, true);
      if (!control) return;
      res.json({ ...passedOverReply(db, requestQueue, req, request.id), ...(await requestQueue.inspectPendingCandidateSnapshotRepair(request.id, control.actor)) });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "post:/api/requests/:id/candidate-snapshot-repair/inspect", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "allow" });

  app.post("/api/requests/:id/candidate-snapshot-repair/apply", async (req, res) => {
    const body = readBody<Record<string, unknown>>(req);
    try {
      const request = requestQueue.getRequestReference(req.params.id);
      if (!request) throw new RequestQueueError("not_found", "Request not found.");
      const control = requestMutationControl(db, req, res, request, body, true);
      if (!control) return;
      const expectedDigest = body.expected_current_snapshot_sha256;
      if (typeof expectedDigest !== "string" || !/^[0-9a-f]{64}$/.test(expectedDigest)) {
        res.status(400).json({ error: "expected_current_snapshot_sha256 is required." });
        return;
      }
      const passedOver = passedOverReply(db, requestQueue, req, request.id);
      const repaired = await requestQueue.repairPendingCandidateSnapshot(
        request.id, control.actor, numberField(body.expected_revision) ?? NaN,
        numberField(body.expected_custody_generation) ?? NaN, expectedDigest,
      );
      res.json({ ...passedOver, request_id: repaired.id, lifecycle: requestQueue.listLifecycleEvents(repaired.id).at(-1) });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "post:/api/requests/:id/candidate-snapshot-repair/apply", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "allow" });

  app.post('/api/requests/:id/retire-delivery', async (req, res) => {
    try {
      const body = readBody<Record<string, unknown>>(req);
      const request = requestQueue.getRequestReference(req.params.id);
      if (!request) { res.status(404).json({ error: 'Request not found.' }); return; }
      const control = requestMutationControl(db, req, res, request, body, true);
      if (!control) return;
      const passedOver = passedOverReply(db, requestQueue, req, request.id);
      const retirement = await requestQueue.retireFailedDelivery(request.id, typeof body.reason === 'string' ? body.reason : '', control.actor,
        Number(body.expected_revision), Number(body.expected_custody_generation));
      res.json({ ...passedOver, request_id: request.id, retirement });
    } catch (error) { handleQueueError(error, res); }
  }, { operation: { id: 'post:/api/requests/:id/retire-delivery', effects: ['request:protected'], requestSchema: null, reportingCategory: 'request' }, fileRpc: 'allow' });

  // Issue 27241e6 — convergence retry. This reruns the snapshotted hook
  // command for a merged request; it never reruns the merge, which is why it
  // does not need (and must not imply) a fresh merge authorization.
  app.post("/api/requests/:id/retry-convergence", async (req, res) => {
    try {
        const body = readBody<Record<string, unknown>>(req);
      const hookId = typeof body.hook_id === "string" && body.hook_id.trim()
        ? body.hook_id.trim()
        : undefined;
      if (body.mode !== undefined && body.mode !== 'retry' && body.mode !== 'verify-current') { res.status(400).json({ error: 'Unknown convergence mode.' }); return; }
      const request = requestQueue.getRequestReference(req.params.id);
      if (!request) { res.status(404).json({ error: 'Request not found.' }); return; }
      const control = body.mode === 'verify-current' ? requestMutationControl(db, req, res, request, body) : null;
      if (body.mode === 'verify-current' && !control) return;
      const passedOver = control ? passedOverReply(db, requestQueue, req, request.id) : {};
      const { verification, supersession, ...convergence } = await requestQueue.retryHookConvergence(req.params.id, hookId,
        control ? { mode: 'verify-current', actor: control.actor } : undefined);
      res.status(200).json({ ...passedOver, request_id: req.params.id, convergence, ...(verification ? { verification } : {}),
        ...(supersession ? { supersession } : {}) });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "post:/api/requests/:id/retry-convergence", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "allow" });

  // Issue a09b4d2 — daemon-run candidate acceptance of the exact retained
  // candidate. Approval of a runtime self-update requires a passing record.
  app.post("/api/requests/:id/candidate-acceptance", async (req, res) => {
    try {
      const request = requestQueue.getRequestReference(req.params.id);
      if (!request) { res.status(404).json({ error: "Request not found." }); return; }
      const requester = resolveRequester(db, req, { command: "candidate-acceptance", title: "candidate-acceptance" });
      if (!requester.ok) { res.status(requester.status).json({ error: requester.error, code: requester.code }); return; }
      if (!validateRequestProject(db, res, request.repo)) return;
      res.status(202).json({ request_id: request.id, acceptance: await requestQueue.runCandidateAcceptance(request) });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "post:/api/requests/:id/candidate-acceptance", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "allow" });

  app.get("/api/requests/:id/candidate-acceptance", (req, res) => {
    try {
      const request = requestQueue.getRequestReference(req.params.id);
      if (!request) { res.status(404).json({ error: "Request not found." }); return; }
      res.json({ request_id: request.id, acceptance: requestQueue.candidateAcceptanceForRequest(request) });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "get:/api/requests/:id/candidate-acceptance", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:read"] : ["request:protected"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  // Issue a09b4d2 — the installation runtime handoff lock, and operator
  // retirement of a failed one. Retirement preserves the journal as evidence.
  app.get("/api/runtime-handoff/lock", async (_req, res) => {
    try {
      const lock = requestQueue.runtimeHandoffLock();
      res.json({ lock, message: lock ? runtimeHandoffLockRefusal(lock) : null, cleanups: await requestQueue.pendingRuntimeCleanups() });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "get:/api/runtime-handoff/lock", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:read"] : ["request:protected"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  app.post("/api/runtime-handoff/retire", async (req, res) => {
    try {
      const body = readBody<Record<string, unknown>>(req);
      if (typeof body.binding_digest !== "string" || typeof body.reason !== "string" || !body.reason.trim()) {
        res.status(400).json({ error: "binding_digest and reason are required." });
        return;
      }
      const actor = requestLifecycleActor(db, req, res);
      if (!actor) return;
      const lockedRequest = requestQueue.runtimeHandoffLock()?.requestId;
      const passedOver = lockedRequest ? passedOverReply(db, requestQueue, req, lockedRequest) : {};
      const retirement = await requestQueue.retireRuntimeHandoff({ bindingDigest: body.binding_digest, reason: body.reason }, actor);
      res.json({ ...passedOver, retirement });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "post:/api/runtime-handoff/retire", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  app.post("/api/requests/:id/replay-codex-archives", async (req, res) => {
    try {
        // Issue 75f52ac — archiving is now async (off-loop codex CLI spawn).
      const result = await requestQueue.replayCodexThreadArchives(req.params.id);
      res.status(200).json(result);
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "post:/api/requests/:id/replay-codex-archives", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "allow" });

  app.get("/api/requests/queue", async (req, res) => {
    const query = req.query ?? {};
    // Bug: dd21c1e — optional ?type=X filter
    const typeFilter = typeof query.type === "string" && REQUEST_TYPES.includes(query.type as RequestType)
      ? (query.type as RequestType)
      : undefined;
    const tag = tagFilter(db, query.tag);
    if (!tag.ok) {
      res.status(400).json(tag.error);
      return;
    }
    let requests = filterByTag(withTags(db, "request", await requestQueue.listActive()), tag.value);
    if (typeFilter) {
      requests = requests.filter((r) => r.type === typeFilter);
    }
    const attributionResolver = new AttributionReadResolver(db);
    const approvalProjects = createApprovalProjectResolver(db);
    const publicationBlockers = await requestQueue.publicationBlockersForRequests(requests);
    const enriched = requests.map(({ narrative: _narrative, ...r }) => {
      return {
        ...r,
        project_ids: approvalProjects(r.repo),
        dependencies: requestQueue.dependenciesForRequest(r),
        action_count: requestQueue.countActions(r.id),
        // Issue 27241e6 — the queue row shows merged vs live, not just merged.
        convergence: requestQueue.convergenceForRequest(r.id),
        candidate_acceptance: requestQueue.candidateAcceptanceForRequest(r),
        publication_blocker: publicationBlockers.get(r.id) ?? null,
        base_audit: requestQueue.baseAuditForRequest(r.id),
        execution_attempts: listRequestExecutionAttempts(db, r.id),
        return_cause: latestRequestReturnCause(db, r.id),
        ...requestAttributionReadFields(attributionResolver, r),
      };
    });
    res.json({ requests: enriched });
  }, { operation: { id: "get:/api/requests/queue", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:read"] : ["request:protected"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  app.get("/api/requests/history", async (req, res) => {
    const query = req.query ?? {};
    // Bug: dd21c1e — optional ?type=X filter
    const typeFilter = typeof query.type === "string" && REQUEST_TYPES.includes(query.type as RequestType)
      ? (query.type as RequestType)
      : undefined;
    const limitRaw = typeof query.limit === "string" ? Number(query.limit) : undefined;
    const limit =
      limitRaw != null && Number.isFinite(limitRaw) && limitRaw > 0
        ? Math.min(limitRaw, 200)
        : 50;
    const tag = tagFilter(db, query.tag);
    if (!tag.ok) {
      res.status(400).json(tag.error);
      return;
    }
    const rows = await reader.run("request_history", { limit, type: typeFilter, ...(tag.value === null ? {} : { tag: tag.value }) });
    const tags = readEntityTags(db, "request", rows.map(({ request }) => request.id));
    const inspectOwnership = rows.some(row => row.selfUpdates && row.acceptance.applies);
    const blocker = rows.some(row => row.selfUpdates) ? await requestQueue.publicationObservation(inspectOwnership) : null;
    const approvalProjects = createApprovalProjectResolver(db);
    res.json({
      requests: rows.map(({ request, selfUpdates, acceptance }) => ({
        ...request,
        tags: tags.get(request.id)!.tags,
        project_ids: approvalProjects(request.repo),
        publication_blocker: publicationBlockerFor({ id: request.id, selfUpdates, changesBuildInputs: acceptance.applies }, blocker),
        candidate_acceptance: requestQueue.candidateAcceptanceForRequest(request, acceptance),
      })),
    });
  }, { operation: { id: "get:/api/requests/history", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:read"] : ["request:protected"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  app.post("/api/requests/:id/approve", globalCapabilityRoute("approve_request", async (req, res) => {
    try {
      const identity = req.client_identity!;
      const body = readBody<Record<string, unknown>>(req);
      const reviewedRevision = body.lifecycle_revision;
      if (!Number.isInteger(reviewedRevision)) {
        res.status(400).json({ error: "lifecycle_revision, the revision of the request that was reviewed, is required.", code: "lifecycle_precondition_required" });
        return;
      }
      const review = approvalReview.optional().safeParse(body.review);
      if (!review.success) { res.status(400).json({ error: "Invalid reviewed candidate proof." }); return; }
      const request = await requestQueue.approveAsOperator(req.params.id, {
        user_id: identity.user_id,
        evidence_method: requireAttribution(db, req).evidence_method,
        identity_method: identity.method,
        source: identity.source,
        credential_id: identity.credential_id,
      }, reviewedRevision as number, review.data);
      res.status(202).json({ request_id: request.id, status: request.status });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { authenticated: true }), { operation: { id: "post:/api/requests/:id/approve", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  // Issue a7cc881 — the operator's direct commit of a checkout's staged
  // changes. The response waits for the touch; a disconnect cancels the sheet.
  app.post("/api/requests/commit", globalCapabilityRoute("approve_request", async (req, res) => {
    try {
      const identity = req.client_identity!;
      const body = readBody<Record<string, unknown>>(req);
      if (typeof body.cwd !== "string" || typeof body.message !== "string") {
        res.status(400).json({ error: "cwd and message are required." });
        return;
      }
      const { request, commitSha } = await requestQueue.commitAsOperator({ cwd: body.cwd, message: body.message }, {
        user_id: identity.user_id,
        evidence_method: requireAttribution(db, req).evidence_method,
        identity_method: identity.method,
        source: identity.source,
        credential_id: identity.credential_id,
      }, req.signal);
      res.status(201).json({
        request_id: request.id,
        commit_sha: commitSha,
        branch: request.base_branch,
        repo: request.repo,
        title: request.title,
        files_changed: request.files_changed,
        additions: request.additions,
        deletions: request.deletions,
      });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { authenticated: true }), { operation: { id: "post:/api/requests/commit", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  app.post("/api/requests/:id/cancel-proof", globalCapabilityRoute("approve_request", (req, res) => {
    try {
      requestQueue.cancelOperatorProof(req.params.id, req.client_identity!.user_id);
      res.status(200).json({ cancelled: true });
    } catch (error) { handleQueueError(error, res); }
  }, { authenticated: true }), { operation: { id: "post:/api/requests/:id/cancel-proof", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  app.post("/api/requests/:id/reject", globalCapabilityRoute("approve_request", async (req, res) => {
    try {
      const body = readBody<Record<string, unknown>>(req);
      const reason =
        typeof body.reason === "string" && body.reason.trim().length > 0
          ? body.reason
          : undefined;
      const identity = requireOperator(db, req);
      const request = (await requestQueue.reject(req.params.id, reason, {
        user_id: identity.user_id,
        evidence_method: requireAttribution(db, req).evidence_method,
        credential_id: identity.credential_id,
      }));
      res.json({ request_id: request.id, status: request.status, error: request.error });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { authenticated: true }), { operation: { id: "post:/api/requests/:id/reject", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write"] : ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  app.post("/api/requests/:id/skip", async (req, res) => {
    try {
        const request = (await requestQueue.skip(req.params.id));
      res.json({ request_id: request.id, status: request.status });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "post:/api/requests/:id/skip", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write"] : ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  app.post("/api/requests/:id/retry", async (req, res) => {
    try {
        const request = (await requestQueue.retry(req.params.id));
      res.status(200).json({ request_id: request.id, status: request.status });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "post:/api/requests/:id/retry", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write"] : ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  app.post("/api/requests/:id/requeue", async (req, res) => {
    try {
        const request = (await requestQueue.requeue(req.params.id));
      res.status(200).json({ request_id: request.id, status: request.status });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "post:/api/requests/:id/requeue", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write"] : ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  app.post("/api/requests/:id/dismiss", (_req, res) => {
    res.status(410).json({
      code: "request_dismiss_removed",
      error: "Dismiss is not a request lifecycle outcome. Pending requesters may withdraw; operators may reject.",
    });
  }, { operation: { id: "post:/api/requests/:id/dismiss", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  app.post("/api/requests/:id/output", async (req, res) => {
    const body = readBody<Record<string, unknown>>(req);
    if (typeof body.chunk !== "string") {
      res.status(400).json({ error: "Invalid output payload." });
      return;
    }
    try {
      // Issue 22ace1c — report the canonical id the append landed on.
      const appended = (await requestQueue.appendOutput(req.params.id, body.chunk));
      res.status(202).json({ request_id: appended.id, ok: true });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "post:/api/requests/:id/output", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  app.post("/api/requests/:id/result", async (req, res) => {
    const body = readBody<Record<string, unknown>>(req);
    if (typeof body.exit_code !== "number" || typeof body.output !== "string") {
      res.status(400).json({ error: "Invalid result payload." });
      return;
    }
    const errorText = typeof body.error === "string" ? body.error : undefined;
    try {
      const request = (await requestQueue.setResult(
        req.params.id,
        body.exit_code,
        body.output,
        errorText
      ));
      res.status(200).json({ request_id: request.id, status: request.status });
    } catch (error) {
      handleQueueError(error, res);
    }
  }, { operation: { id: "post:/api/requests/:id/result", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  return requestQueue;
}

function resolveRequester(
  db: Db,
  req: RequestLike,
  payload: Pick<RequestInput, "command" | "title" | "session_id">,
  requireDurable = false,
): { ok: true; userId: string; evidenceMethod: EvidenceMethod; credentialId: string | null }
  | { ok: false; status: number; code: string; error: string } {
  const identity = req.client_identity;
  if (identity) {
    const attribution = attributionForRequest(db, req);
    if (!attribution) return { ok: false, status: 403, code: "attribution_required", error: "Resolved attribution evidence required." };
    return { ok: true, userId: identity.user_id, evidenceMethod: attribution.evidence_method, credentialId: identity.credential_id ?? null };
  }
  if (requireDurable) return { ok: false, status: 401, code: "authentication_required", error: "Resolved local identity required." };
  const ambientIdentity = req.ambient_identity ?? null;
  const sessionResolution = payload.session_id
    ? ambientIdentity
      ? (payload.session_id === exactAgentRef(ambientIdentity) || payload.session_id === ambientIdentity.agent_id || (ambientIdentity.provider !== "claude" && payload.session_id === ambientIdentity.session_id))
        ? resolveProviderSessionAttributionResult(db, ambientIdentity.provider)
        : { status: "conflict" as const }
      : resolveSessionIdAttributionResult(db, payload.session_id)
    : { status: "no_match" as const };
  if (sessionResolution.status === "conflict") {
    return { ok: false, status: 403, code: "requester_session_conflict", error: "Request session claims resolve to conflicting users." };
  }
  const attribution = sessionResolution.status === "resolved" ? sessionResolution.attribution : null;
  if (!attribution) {
    return { ok: false, status: 401, code: "requester_identity_required", error: "Request submission requires an authenticated client or an unambiguous session binding." };
  }
  return {
    ok: true,
    userId: attribution.user_id,
    evidenceMethod: "session_claim",
    credentialId: null,
  };
}

// Issue 8ae6b5f — requests no longer carry a spec. The canonical change
// message states intent, and a substantial design is a tracked artifact linked
// to the request's issue. Stored specs on older requests stay readable.
// Historical custody-transfer requests are readable but cannot be submitted or revised.
const CUSTODY_TRANSFER_SUBMISSION_REFUSAL =
  "Custody-transfer approvals are retired; explicitly assume responsibility instead.";

const ISSUES_REFUSAL = "'issues' is retired; name close-on-merge issues in issue_closures.";
const CANONICAL_MESSAGE_REFUSAL = "'canonical_message' is retired: send a merge's Description (commit_message), verification and optional caveats, " +
  "and Mandible composes its Git message.";

const SPEC_CONTENT_REFUSAL =
  "'spec_content' is no longer accepted. Put intent in the change message (post-merge steps under Caveats) and link a substantial design to the issue as an artifact.";

function parseRequestPayload(body: Record<string, unknown>): RequestInput | null {
  if (body.narrative !== undefined && typeof body.narrative !== "string") return null;
  if (body.approval_required !== undefined && typeof body.approval_required !== "boolean") return null;
  if (body.depends_on_ids !== undefined && (!Array.isArray(body.depends_on_ids) || body.depends_on_ids.some(id => typeof id !== "string" || !id.trim()))) return null;
  if (body.space_publication_id !== undefined && (typeof body.space_publication_id !== "string" || !body.space_publication_id.trim())) return null;
  if (typeof body.command !== "string" || typeof body.title !== "string") {
    return null;
  }

  // Bug: dd21c1e — parse type, default to 'merge'
  const type: RequestType | undefined =
    typeof body.type === "string" && REQUEST_TYPES.includes(body.type as RequestType)
      ? (body.type as RequestType)
      : undefined;

  const executionMode =
    body.execution_mode === "remote" || body.execution_mode === "daemon"
      ? body.execution_mode
      : undefined;

  const filesChanged =
    typeof body.files_changed === "number" && Number.isFinite(body.files_changed)
      ? body.files_changed
      : undefined;

  const additions =
    typeof body.additions === "number" && Number.isFinite(body.additions)
      ? body.additions
      : undefined;

  const deletions =
    typeof body.deletions === "number" && Number.isFinite(body.deletions)
      ? body.deletions
      : undefined;

  return {
    space_publication_id: typeof body.space_publication_id === "string" ? body.space_publication_id : undefined,
    session_id: typeof body.session_id === "string" ? body.session_id : null,
    type,
    command: body.command,
    title: body.title,
    cwd: typeof body.cwd === "string" ? body.cwd : null,
    diff_summary: typeof body.diff_summary === "string" ? body.diff_summary : null,
    commit_message: typeof body.commit_message === "string" ? body.commit_message : "",
    verification: typeof body.verification === "string" ? body.verification : null,
    caveats: typeof body.caveats === "string" ? body.caveats : null,
    repo: typeof body.repo === "string" ? body.repo : undefined,
    base_branch: typeof body.base_branch === "string" ? body.base_branch : undefined,
    head_branch: typeof body.head_branch === "string" ? body.head_branch : undefined,
    merge_head_sha: typeof body.merge_head_sha === "string" ? body.merge_head_sha : null,
    files_changed: filesChanged,
    additions,
    deletions,
    post_merge_handoff: typeof body.post_merge_handoff === "string" ? body.post_merge_handoff : (body.post_merge_handoff === null ? null : undefined),
    issue_references: parseStringArray(body.issue_references),
    issue_closures: parseStringArray(body.issue_closures),
    depends_on_ids: body.depends_on_ids as string[] | undefined,
    execution_mode: executionMode,
    target_repo_root: typeof body.target_repo_root === "string" ? body.target_repo_root : null,
    approval_required: body.approval_required === true,
    narrative: typeof body.narrative === "string" ? body.narrative : undefined,
    actions: body.actions === undefined ? undefined : body.actions as RequestInput["actions"],
    supersedes_request_id: typeof body.supersedes_request_id === "string" ? body.supersedes_request_id : null,
    superseded_action_dispositions: Array.isArray(body.superseded_action_dispositions)
      ? body.superseded_action_dispositions as RequestInput["superseded_action_dispositions"]
      : undefined,
    expected_revision: numberField(body.expected_revision),
    expected_custody_generation: numberField(body.expected_custody_generation),
  };
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function validateRequestProject(db: Db, res: ResponseLike, repo: string | undefined): boolean {
  const resolved = repo ? resolveProjectRef(db, repo) : { ok: false as const };
  if (!resolved.ok) {
    res.status(409).json({ error: "Request project identity is missing or ambiguous." });
    return false;
  }
  return true;
}

function requestMutationControl(
  db: Db,
  req: RequestLike,
  res: ResponseLike,
  request: MandibleRequest,
  body: Record<string, unknown>,
  requireGoverned = false,
): { actor: RequestLifecycleActor } | null {
  void requireGoverned;
  void body;
  const actor = requestLifecycleActor(db, req, res);
  if (!actor) return null;
  if (request.repo) {
    if (!validateRequestProject(db, res, request.repo)) return null;
  }
  return { actor };
}

/** The lifecycle actor of a durable caller, or null after replying with its refusal. */
function requestLifecycleActor(db: Db, req: RequestLike, res: ResponseLike): RequestLifecycleActor | null {
  const requester = resolveRequester(db, req, { command: "mutate", title: "mutate" }, true);
  if (!requester.ok) {
    res.status(requester.status).json({ error: requester.error, code: requester.code });
    return null;
  }
  return requesterLifecycleActor(req, requester);
}

/** The one place a route turns its caller into an `RequestLifecycleActor`. */
function requesterLifecycleActor(req: RequestLike, requester: { userId: string; evidenceMethod: EvidenceMethod; credentialId: string | null }): RequestLifecycleActor {
  const custodian = responsibilityActor(req);
  return {
    user_id: requester.userId,
    evidence_method: requester.evidenceMethod,
    credential_id: requester.credentialId,
    ...(custodian.kind === "agent"
      ? { session_id: custodian.session_id, authority_path: "custodian" as const }
      : { session_id: null, authority_path: "operator" as const }),
  };
}

/** The reply field naming the holder the user passes over by acting on the request. */
function passedOverReply(db: Db, requestQueue: RequestQueue, req: RequestLike, requestId: string): { custody_passed_over?: ReturnType<typeof describeCustodyHolder> } {
  const holder = requestQueue.custodyPassedOver(requestId, responsibilityActor(req));
  return holder ? { custody_passed_over: describeCustodyHolder(db, holder.user_id, holder.session_id) } : {};
}

function requestActionPayload(body: Record<string, unknown>): Record<string, unknown> {
  const { expected_revision: _revision, expected_custody_generation: _generation, ...payload } = body;
  return payload;
}

async function requestCheckNarrativeProblems(db: Db, input: RequestMergeCheckInput, narrative: string): Promise<string[]> {
  const context = await resolveRequestMergeExecutionContext(db, input);
  const { changeReport } = await computeRequestMergeReviewMetadata(context.targetRepoRoot, context.baseSha, context.headSha);
  return requestNarrativeProblems(context.targetRepoRoot, changeReport, narrative);
}

function parseRequestCheckPayload(body: Record<string, unknown>): RequestMergeCheckInput | null {
  return {
    repo: typeof body.repo === "string" ? body.repo : null,
    base_branch: typeof body.base_branch === "string" ? body.base_branch : null,
    head_branch: typeof body.head_branch === "string" ? body.head_branch : null,
    cwd: typeof body.cwd === "string" ? body.cwd : null,
    request_id: typeof body.request_id === "string" ? body.request_id : null,
  };
}

function resolveRequestCheckPayload(db: Db, payload: RequestMergeCheckInput): RequestMergeCheckInput {
  const resolved = { ...payload };
  if (!resolved.cwd && resolved.repo) {
    resolved.cwd = registeredRequestCheckRepoRoot(db, resolved.repo);
  }
  if (resolved.cwd && !resolved.base_branch) {
    resolved.base_branch = detectMergeTarget(db, resolved.cwd, resolved.head_branch ?? undefined);
  }
  return resolved;
}

function registeredRequestCheckRepoRoot(db: Db, repoRef: string): string | null {
  const normalizedRef = normalizeExistingPath(repoRef);
  try {
    const rows = db
      .prepare(
        "SELECT id, root, name FROM work_repos WHERE dir_exists = 1 AND excluded = 0"
      )
      .all() as Array<{ id: string; root: string; name: string }>;
    for (const row of rows) {
      const normalizedRoot = normalizeExistingPath(row.root);
      if (!normalizedRoot) {
        continue;
      }
      if (
        row.id === repoRef ||
        row.name === repoRef ||
        row.root === repoRef ||
        normalizedRoot === normalizedRef ||
        path.basename(normalizedRoot) === repoRef
      ) {
        return normalizedRoot;
      }
    }
  } catch (error) {
    requestRouteLog("error", "request_check_repo_resolution_failed", {
      subsystem: "request",
      repo_ref: repoRef,
      error: String(error),
    });
  }
  return null;
}

/** The target of a request that names none, from the repository `cwd` is in (src/request-context.ts defaultMergeTarget). */
function detectMergeTarget(db: Db, cwd: string, headBranch: string | undefined): string | null {
  let commonDir: string;
  try {
    commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
    }).trim();
  } catch {
    return null;
  }
  return defaultMergeTarget(db, path.dirname(commonDir), headBranch);
}

// Bug: 297677f — parse a string array field (for issues)
function parseStringArray(value: unknown): string[] | null | undefined {
  if (value === null) return null;
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
    return value.length > 0 ? value as string[] : null;
  }
  return undefined;
}

type ParseUpdateResult =
  | { ok: true; payload: Partial<RequestInput> & { status?: "pending" } }
  | { ok: false; error: string };

// Bug: 58d93ee — return typed result instead of null so callers receive
// a descriptive error message rather than a generic 400
function parseRequestUpdatePayload(
  body: Record<string, unknown>
): ParseUpdateResult {
  if (Object.hasOwn(body, "space_publication_id")) return { ok: false, error: "Publication identity is immutable; submit an exact successor or prepare a new publication." };
  const payload: Partial<RequestInput> & { status?: "pending" } = {};
  const hasKey = (key: string): boolean => Object.prototype.hasOwnProperty.call(body, key);

  if (hasKey("status")) {
    if (body.status !== "pending") {
      return { ok: false, error: "Invalid status — only 'pending' is accepted (use the retry flow to reset a failed request)" };
    }
    payload.status = "pending";
  }

  // Bug: dd21c1e — allow updating type
  if (hasKey("type")) {
    if (typeof body.type !== "string" || !REQUEST_TYPES.includes(body.type as RequestType)) {
      return { ok: false, error: `Invalid 'type' — must be one of: ${REQUEST_TYPES.join(", ")}` };
    }
    payload.type = body.type as RequestType;
  }

  if (hasKey("title")) {
    if (typeof body.title !== "string") {
      return { ok: false, error: "Invalid 'title' — must be a string" };
    }
    payload.title = body.title;
  }

  if (hasKey("command")) {
    // Bug: 58d93ee — explicit error when caller tries to set command to null
    if (body.command === null) {
      return { ok: false, error: "Invalid 'command' — cannot be set to null; provide a non-empty command string" };
    }
    if (typeof body.command !== "string") {
      return { ok: false, error: "Invalid 'command' — must be a string" };
    }
    payload.command = body.command;
  }

  if (hasKey("cwd")) {
    if (body.cwd === null || typeof body.cwd === "string") {
      payload.cwd = body.cwd as string | null;
    } else {
      return { ok: false, error: "Invalid 'cwd' — must be a string or null" };
    }
  }

  if (hasKey("diff_summary")) {
    if (body.diff_summary === null || typeof body.diff_summary === "string") {
      payload.diff_summary = body.diff_summary as string | null;
    } else {
      return { ok: false, error: "Invalid 'diff_summary' — must be a string or null" };
    }
  }

  if (hasKey("commit_message")) {
    if (typeof body.commit_message === "string") {
      payload.commit_message = body.commit_message;
    } else {
      return { ok: false, error: "Invalid Description ('commit_message') — must be a nonblank string" };
    }
  }

  if (hasKey("canonical_message")) return { ok: false, error: CANONICAL_MESSAGE_REFUSAL };

  for (const field of ["verification", "caveats"] as const) {
    if (!hasKey(field)) continue;
    if (body[field] !== null && typeof body[field] !== "string") {
      return { ok: false, error: `Invalid '${field}' — must be a string or null` };
    }
    payload[field] = body[field] as string | null;
  }

  if (hasKey("spec_content")) return { ok: false, error: SPEC_CONTENT_REFUSAL };

  if (hasKey("repo")) {
    if (typeof body.repo !== "string") {
      return { ok: false, error: "Invalid 'repo' — must be a string" };
    }
    payload.repo = body.repo;
  }

  if (hasKey("base_branch")) {
    if (typeof body.base_branch !== "string") {
      return { ok: false, error: "Invalid 'base_branch' — must be a string" };
    }
    payload.base_branch = body.base_branch;
  }

  if (hasKey("head_branch")) {
    if (typeof body.head_branch !== "string") {
      return { ok: false, error: "Invalid 'head_branch' — must be a string" };
    }
    payload.head_branch = body.head_branch;
  }

  if (hasKey("merge_head_sha")) {
    if (body.merge_head_sha === null || typeof body.merge_head_sha === "string") {
      payload.merge_head_sha = body.merge_head_sha as string | null;
    } else {
      return { ok: false, error: "Invalid 'merge_head_sha' — must be a string or null" };
    }
  }

  if (hasKey("files_changed")) {
    if (typeof body.files_changed !== "number" || !Number.isFinite(body.files_changed)) {
      return { ok: false, error: "Invalid 'files_changed' — must be a finite number" };
    }
    payload.files_changed = body.files_changed;
  }

  if (hasKey("additions")) {
    if (typeof body.additions !== "number" || !Number.isFinite(body.additions)) {
      return { ok: false, error: "Invalid 'additions' — must be a finite number" };
    }
    payload.additions = body.additions;
  }

  if (hasKey("deletions")) {
    if (typeof body.deletions !== "number" || !Number.isFinite(body.deletions)) {
      return { ok: false, error: "Invalid 'deletions' — must be a finite number" };
    }
    payload.deletions = body.deletions;
  }

  if (hasKey("post_merge_handoff")) {
    if (body.post_merge_handoff === null || typeof body.post_merge_handoff === "string") {
      payload.post_merge_handoff = body.post_merge_handoff as string | null;
    } else {
      return { ok: false, error: "Invalid 'post_merge_handoff' — must be a string or null" };
    }
  }

  if (hasKey("issue_references")) {
    const parsed = parseStringArray(body.issue_references);
    if (parsed === undefined) {
      return { ok: false, error: "Invalid 'issue_references' — must be an array of strings or null" };
    }
    payload.issue_references = parsed;
  }

  if (hasKey("issue_closures")) {
    const parsed = parseStringArray(body.issue_closures);
    if (parsed === undefined) {
      return { ok: false, error: "Invalid 'issue_closures' — must be an array of strings or null" };
    }
    payload.issue_closures = parsed;
  }

  if (hasKey("issues")) return { ok: false, error: ISSUES_REFUSAL };

  if (hasKey("depends_on_id")) return { ok: false, error: "'depends_on_id' is retired; use depends_on_ids as an array of request references." };
  if (hasKey("depends_on_ids")) {
    if (!Array.isArray(body.depends_on_ids) || body.depends_on_ids.some(id => typeof id !== "string" || !id.trim())) {
      return { ok: false, error: "Invalid 'depends_on_ids' — must be an array of nonempty request references" };
    }
    payload.depends_on_ids = body.depends_on_ids as string[];
  }

  return { ok: true, payload };
}

function isHttpError(error: unknown): error is { status: number; message: string } {
  if (!error || typeof error !== "object") {
    return false;
  }
  return (
    "status" in error &&
    typeof (error as { status?: unknown }).status === "number" &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  );
}

function requestReviewOperator(db: Db, req: RequestLike): RequestLifecycleActor {
  const identity = requireOperator(db, req);
  if (!isUserRequest(db, req)) {
    throw new ClientAuthzError(403, "operator_required", "Only the local operator may act as the reviewer.");
  }
  return { user_id: identity.user_id, evidence_method: requireAttribution(db, req).evidence_method, credential_id: identity.credential_id,
    authority_path: "operator" };
}

function handleQueueError(error: unknown, res: ResponseLike): void {
  if (error instanceof SignedActionRefused) {
    sendSigningRefusal(res, error.refusal);
    return;
  }
  if (error instanceof BriefingStoreError || error instanceof ClientAuthzError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof RequestActionValidationError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  if (error instanceof RequestQueueError) {
    if (error.code === "not_found") {
      res.status(404).json({ error: error.message });
      return;
    }
    if (error.code === "invalid_status") {
      res.status(409).json({ error: error.message, status: error.status });
      return;
    }
    // Bug: 58d93ee — surface invalid_command as 422 Unprocessable Entity so
    // callers (including the dashboard) receive the specific error message
    if (error.code === "invalid_command") {
      res.status(422).json({ error: error.message });
      return;
    }
    if (error.code === "merge_conflict") {
      res.status(409).json({ error: error.message, check: error.details });
      return;
    }
    if (error.code === "merge_check_failed") {
      res.status(422).json({ error: error.message, check: error.details });
      return;
    }
    if (error.code === "requester_control_required" || error.code === "custody_required" ||
        error.code === "operator_required") {
      const details = error.details && typeof error.details === "object" ? error.details : {};
      res.status(403).json({ error: error.message, code: error.code, ...details });
      return;
    }
    if (error.code === "custody_conflict" || error.code === "lifecycle_conflict" ||
        error.code === "lifecycle_precondition_required" || error.code === "recovery_refused" || error.code === "approval_required") {
      res.status(409).json({ error: error.message, code: error.code });
      return;
    }
    if (error.code === "issue_accounting_refused") {
      res.status(422).json({ error: error.message, code: error.code, issue_accounting: error.details });
      return;
    }
    if (error.code === "action_disposition_required" || error.code === "target_mismatch") {
      res.status(422).json({ error: error.message, code: error.code });
      return;
    }
  } else if (isHttpError(error)) {
    // The queue's validation refusals (for example a malformed canonical
    // change message) carry their own status and actionable text.
    res.status(error.status).json({ error: error.message });
    return;
  }

  if (error instanceof UserRegistryError) {
    res.status(error.code === "not_found" ? 404 : error.code === "conflict" ? 409 : 400).json({ error: error.message, code: error.code });
    return;
  }
  sendUnexpectedError(res, error, "request");
}

// Bug: 929c6d0 — extract the last N lines from a string for error output summaries.
function tailLines(text: string, n: number): string | null {
  if (!text || !text.trim()) return null;
  const lines = text.split("\n");
  const tail = lines.slice(-n);
  const result = tail.join("\n").trim();
  return result || null;
}
