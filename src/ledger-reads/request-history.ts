import { RequestHookManager } from "../request-hooks.js";
import { requestDependencies } from "../request-dependency.js";
import { requestChangesBuildInputs } from "../runtime-build-scope.js";
import { latestCandidateAcceptances, type CandidateAcceptanceRead } from "../candidate-acceptance.js";
import type { Db } from "../db.js";
import type { MandibleRequest, RequestSummary, RequestConvergence } from "../types.js";
import { listActiveRequests, mapRow, parseChangeReport } from "../request-row.js";
import { AttributionReadResolver, requestAttributionReadFields } from "../identity/read-projection.js";
import { effectiveTagMembersSql } from "../tags/store.js";
import type { Tag } from "../tags/tag.js";
import { latestRequestReturnCause, listRequestExecutionAttempts } from "../request-lifecycle.js";
import { readEntityTags } from "../tags/store.js";
import { filterByTag, tagFilter, withTags, type TagInputError } from "../tags/entity-payload.js";
import { mergeCoverageReader, protectedBaseAuditFor } from "../merge-target.js";
import type { ProtectedBaseAudit } from "../contracts.js";
import type { Result } from "../tags/tag.js";
import { createApprovalProjectResolver } from "../ledger/resource-projects.js";

// Columns selected for the history list projection. Deliberately excludes the
// unbounded body blobs `diff_summary`, `spec_content`, and `output` so a
// 50–200 row list does not read or serialize megabytes of text per poll. The
// full body is served by the detail route and fetched on selection. Keep this
// list updated when a non-blob requests column is added.
const REQUEST_HISTORY_SUMMARY_COLUMNS = [
  "id", "session_id", "command", "title", "cwd", "status",
  "created_at", "updated_at", "approved_at", "resolved_at", "skipped_at",
  "expires_at", "exit_code", "error", "repo", "base_branch", "head_branch",
  "files_changed", "additions", "deletions", "execution_mode", "commit_message", "verification", "caveats",
  // Issue 7d64d8f — small scalar digest; list surfaces need it to label an
  // agent-authored canonical change message without refetching the detail row.
  "commit_message_digest",
  "last_executed_at", "post_merge_handoff", "issue_ids",
  "depends_on_id", "depends_on_ids", "issues", "type", "target_repo_root",
  "issue_references", "issue_closures", "merge_preflight_base_sha",
  "merge_preflight_queue_fingerprint", "merge_head_sha", "merge_effective_head_sha", "merge_candidate_tree_sha",
  "merge_candidate_pin_sha", "merge_atomic_enabled", "merge_finalized_at",
  // Issue 98d25f3 — omitting this made summaries report every request's
  // finalizer state as null, because `mapRow` maps an absent column to null and
  // cannot tell "not selected" from "not set". It is a small bounded JSON blob
  // (one record per finalizer step), not one of the unbounded body blobs.
  "merge_finalizer_state",
  // Issue 84d940f — same class as 98d25f3. Omitting these made every history
  // row's requester/approver/execution evidence resolve from a fabricated null:
  // `GET /api/requests/history` feeds the summary straight into
  // `requestAttributionReadFields`, which reads exactly these three ids. They are
  // small scalar id columns, so projecting them costs nothing.
  "space_publication_id", "requested_by_user_id", "requester_evidence_method", "requester_credential_id",
  "approved_by_user_id", "execution_evidence_id",
  "supersedes_request_id", "superseded_by_request_id",
  "custody_work_unit_id",
  // Issue 8ae6b5f — small bounded JSON: where a dirty policy moved protected-root changes.
  "protected_root_dirty_action_json",
].join(", ");

export interface RequestHistoryFilter {
  limit?: number;
  type?: string;
  tag?: Tag;
}

export function listRequestHistorySummaries(db: Db, { limit = 50, type, tag }: RequestHistoryFilter): RequestSummary[] {
  const rows = db
    .prepare(
      `SELECT ${REQUEST_HISTORY_SUMMARY_COLUMNS} FROM requests INDEXED BY idx_requests_history ` +
        "WHERE status IN ('completed', 'failed', 'rejected', 'withdrawn', 'superseded', 'dismissed', 'returned') " +
        (type === undefined ? "" : "AND type = @type ") +
        (tag === undefined ? "" : `AND id IN (${effectiveTagMembersSql("request")}) `) +
        "ORDER BY resolved_at DESC LIMIT @limit"
    )
    .all({ limit, ...(type === undefined ? {} : { type }), ...(tag === undefined ? {} : { tag }) }) as Record<string, unknown>[];
  if (rows.length === 0) {
    return [];
  }
  const counts = countActionsForRequests(db, rows.map((row) => String(row.id)));
  return rows.map((row) => {
    const mapped = mapRow(row);
    // Omit the blob keys entirely so the client can distinguish "not loaded"
    // (undefined) from a genuinely empty body (null from the detail route).
    const { diff_summary, spec_content, output, change_report, ...summary } = mapped;
    void diff_summary;
    void spec_content;
    void output;
    void change_report;
    return { ...summary, action_count: counts.get(String(row.id)) ?? 0 };
  });
}

function countActionsForRequests(db: Db, ids: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  if (ids.length === 0) {
    return counts;
  }
  const placeholders = ids.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT request_id, COUNT(*) AS count FROM request_actions ` +
        `WHERE request_id IN (${placeholders}) GROUP BY request_id`
    )
    .all(...ids) as Array<{ request_id: string; count: number }>;
  for (const row of rows) {
    counts.set(String(row.request_id), Number(row.count));
  }
  return counts;
}

/**
 * The ledger fields every request list carries, and what the main thread needs
 * to finish each row: whether merging it self-updates the runtime and its
 * stored candidate acceptance, which it joins with the runs this daemon holds.
 */
function requestReadFields<Row extends Omit<RequestSummary, "action_count">>(db: Db, requests: readonly Row[]) {
  const resolver = new AttributionReadResolver(db);
  const tags = readEntityTags(db, "request", requests.map(row => row.id));
  const approvalProjects = createApprovalProjectResolver(db);
  const hooks = new RequestHookManager(db);
  const selfUpdatingRepos = hooks.selfUpdatingRepos([...new Set(requests.filter(row => row.type === "merge").flatMap(row => row.repo ? [row.repo] : []))]);
  const selfUpdates = requests.filter(row => row.type === "merge" && selfUpdatingRepos.has(row.repo ?? ""));
  const reports = selfUpdates.length === 0 ? [] : db.prepare(
    `SELECT id, change_report_json, frozen_change_report_json FROM requests WHERE id IN (${selfUpdates.map(() => "?").join(", ")})`,
  ).all(...selfUpdates.map(row => row.id)) as Array<{ id: string; change_report_json: unknown; frozen_change_report_json: unknown }>;
  const changeReports = new Map(reports.map(row => [row.id, row]));
  const acceptanceIds = new Set(selfUpdates.filter(row => {
    const stored = changeReports.get(row.id);
    return requestChangesBuildInputs({
      ...row, change_report: parseChangeReport(stored?.frozen_change_report_json ?? stored?.change_report_json),
    }, row.merge_effective_head_sha ? parseChangeReport(stored?.change_report_json) : undefined);
  }).map(row => row.id));
  const acceptances = latestCandidateAcceptances(db, [...acceptanceIds]);
  const dependencies = requestDependencies(db, [...new Set(requests.flatMap(row => row.depends_on_ids ?? []))]);
  let convergence: Map<string, RequestConvergence>;
  try {
    convergence = hooks.convergenceForRequests(requests.map(row => row.id));
  } catch {
    // Match RequestQueue.convergenceForRequest when durable hook rows cannot be read.
    convergence = new Map(requests.map(row => [row.id, { state: "none", hooks: [] }]));
  }
  return requests.map(row => ({
    request: {
      ...row,
      tags: tags.get(row.id)!.tags,
      project_ids: approvalProjects(row.repo),
      dependencies: (row.depends_on_ids ?? []).map(id => dependencies.get(id)!),
      convergence: convergence.get(row.id)!,
      execution_attempts: listRequestExecutionAttempts(db, row.id),
      return_cause: latestRequestReturnCause(db, row.id),
      ...requestAttributionReadFields(resolver, row),
    },
    selfUpdates: row.type === "merge" && selfUpdatingRepos.has(row.repo ?? ""),
    acceptance: { applies: acceptanceIds.has(row.id), latest: acceptances.get(row.id) ?? null } satisfies CandidateAcceptanceRead,
  }));
}

export function requestHistory(db: Db, params: RequestHistoryFilter & { limit: number }) {
  return requestReadFields(db, listRequestHistorySummaries(db, params));
}

/** The history route's read: its `?tag=` resolved through the alias table, then the rows. */
export function requestHistoryRoute(db: Db, { tag, ...params }: Omit<RequestHistoryFilter, "tag"> & { limit: number; tag: unknown }): Result<ReturnType<typeof requestHistory>, TagInputError> {
  const resolved = tagFilter(db, tag);
  if (!resolved.ok) return resolved;
  return { ok: true, value: requestHistory(db, { ...params, ...(resolved.value === null ? {} : { tag: resolved.value }) }) };
}

/** The queue route's read: requests not yet resolved, or resolved since `cutoff`, with their action counts and base audits. */
export function requestQueueRoute(db: Db, { cutoff, type, tag }: { cutoff: number; type?: string; tag: unknown }): Result<ReturnType<typeof requestReadFields<Omit<MandibleRequest, "narrative"> & { action_count: number; base_audit: ProtectedBaseAudit | null }>>, TagInputError> {
  const resolved = tagFilter(db, tag);
  if (!resolved.ok) return resolved;
  const rows = listActiveRequests(db, cutoff)
    .map(({ narrative: _narrative, ...request }) => request)
    .filter(request => type === undefined || request.type === type);
  const tagged = resolved.value === null ? rows : filterByTag(withTags(db, "request", rows), resolved.value);
  const counts = countActionsForRequests(db, tagged.map(request => request.id));
  const coverage = mergeCoverageReader(db);
  return { ok: true, value: requestReadFields(db, tagged.map(request => ({
    ...request,
    action_count: counts.get(request.id) ?? 0,
    base_audit: protectedBaseAuditFor(db, request, coverage),
  }))) };
}
