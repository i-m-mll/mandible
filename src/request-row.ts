import { REQUEST_TYPES, describeRequestExecutionFailure } from "./contracts.js";
import type { Db } from "./db.js";
import type { MandibleRequest, RequestStatus, RequestType } from "./types.js";
import type { IssueAccounting } from "./contracts.js";
import type { ProtectedRootDirtyAction } from "./request-protected-root-dirty-action.js";

export function mapRow(row: Record<string, unknown>): MandibleRequest {

  let issueReferences: string[] | null = null;
  if (row.issue_references != null) {
    try {
      issueReferences = JSON.parse(String(row.issue_references));
    } catch {
      issueReferences = null;
    }
  }

  let issueClosures: string[] | null = null;
  if (row.issue_closures != null) {
    try {
      issueClosures = JSON.parse(String(row.issue_closures));
    } catch {
      issueClosures = null;
    }
  }

  // Bug: 297677f — parse issues JSON array from DB
  let parsedIssues: string[] | null = null;
  if (row.issues != null) {
    try {
      parsedIssues = JSON.parse(String(row.issues));
    } catch {
      parsedIssues = null;
    }
  }

  // Bug: dd21c1e — parse type column, default to 'merge' for backward compat
  const rawType = row.type == null ? "merge" : String(row.type);
  const type: RequestType = REQUEST_TYPES.includes(rawType as RequestType)
    ? (rawType as RequestType)
    : "merge";

  const frozenReport = parseChangeReport(row.frozen_change_report_json);
  return {
    space_publication_id: row.space_publication_id == null ? null : String(row.space_publication_id),
    id: String(row.id),
    session_id: row.session_id == null ? null : String(row.session_id),
    requested_by_user_id: row.requested_by_user_id == null ? null : String(row.requested_by_user_id),
    requester_evidence_method: row.requester_evidence_method == null ? null : String(row.requester_evidence_method),
    requester_credential_id: row.requester_credential_id == null ? null : String(row.requester_credential_id),
    approved_by_user_id: row.approved_by_user_id == null ? null : String(row.approved_by_user_id),
    execution_evidence_id: row.execution_evidence_id == null ? null : String(row.execution_evidence_id),
    type,
    command: String(row.command),
    title: String(row.title),
    cwd: row.cwd == null ? null : String(row.cwd),
    diff_summary: row.diff_summary == null ? null : String(row.diff_summary),
    commit_message: row.commit_message == null ? null : String(row.commit_message),
    verification: row.verification == null ? null : String(row.verification),
    caveats: row.caveats == null ? null : String(row.caveats),
    commit_message_digest:
      row.commit_message_digest == null ? null : String(row.commit_message_digest),
    narrative: row.effective_narrative != null ? String(row.effective_narrative) : row.narrative == null ? null : String(row.narrative),
    spec_content: row.spec_content == null ? null : String(row.spec_content),
    repo: row.repo == null ? undefined : String(row.repo),
    base_branch: row.base_branch == null ? undefined : String(row.base_branch),
    head_branch: row.head_branch == null ? undefined : String(row.head_branch),
    merge_head_sha: row.merge_head_sha == null ? null : String(row.merge_head_sha),
    merge_effective_head_sha: row.merge_effective_head_sha == null ? null : String(row.merge_effective_head_sha),
    merge_candidate_tree_sha: row.merge_candidate_tree_sha == null
      ? null
      : String(row.merge_candidate_tree_sha),
    merge_candidate_pin_sha: row.merge_candidate_pin_sha == null
      ? null
      : String(row.merge_candidate_pin_sha),
    merge_atomic_enabled: row.merge_atomic_enabled === 1 || row.merge_atomic_enabled === true,
    approval_required: row.approval_required == null ? null : row.approval_required === 1 || row.approval_required === true,
    merge_preflight_base_sha: row.merge_preflight_base_sha == null ? null : String(row.merge_preflight_base_sha),
    merge_preflight_queue_fingerprint: row.merge_preflight_queue_fingerprint == null
      ? null
      : String(row.merge_preflight_queue_fingerprint),
    merge_finalized_at: row.merge_finalized_at == null ? null : Number(row.merge_finalized_at),
    // Issue 75f52ac — durable per-step finalizer state (raw JSON string); detail
    // views and crash recovery read it. Kept as a string to match the column.
    merge_finalizer_state: row.merge_finalizer_state == null ? null : String(row.merge_finalizer_state),
    change_report: frozenReport ?? parseChangeReport(row.change_report_json),
    issue_accounting: row.issue_accounting_json == null ? null : JSON.parse(String(row.issue_accounting_json)) as IssueAccounting,
    protected_root_dirty_action: row.protected_root_dirty_action_json == null
      ? null
      : JSON.parse(String(row.protected_root_dirty_action_json)) as ProtectedRootDirtyAction,
    files_changed: frozenReport?.totals.files ?? (row.files_changed == null ? undefined : Number(row.files_changed)),
    additions: frozenReport?.totals.additions ?? (row.additions == null ? undefined : Number(row.additions)),
    deletions: frozenReport?.totals.deletions ?? (row.deletions == null ? undefined : Number(row.deletions)),
    post_merge_handoff: row.post_merge_handoff == null ? null : String(row.post_merge_handoff),
    issue_references: issueReferences,
    issue_closures: issueClosures ?? parsedIssues,
    issue_ids: null,
    issues: parsedIssues,
    depends_on_ids: decodeRequestDependencies(row),
    execution_mode:
      row.execution_mode === "remote" || row.execution_mode === "daemon"
        ? (row.execution_mode as "remote" | "daemon")
        : "daemon",
    status: row.status as RequestStatus,
    failure_reason: row.status === "failed"
      ? describeRequestExecutionFailure(
        row.error == null ? (row.output == null ? null : String(row.output)) : String(row.error),
        row.exit_code == null ? null : Number(row.exit_code),
      )
      : null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    last_executed_at: row.last_executed_at == null ? null : Number(row.last_executed_at),
    approved_at: row.approved_at == null ? null : Number(row.approved_at),
    resolved_at: row.resolved_at == null ? null : Number(row.resolved_at),
    skipped_at: row.skipped_at == null ? null : Number(row.skipped_at),
    expires_at: Number(row.expires_at),
    exit_code: row.exit_code == null ? null : Number(row.exit_code),
    output: String(row.output ?? ""),
    error: row.error == null ? null : String(row.error),
    target_repo_root: row.target_repo_root == null ? null : String(row.target_repo_root),
    supersedes_request_id: row.supersedes_request_id == null ? null : String(row.supersedes_request_id),
    superseded_by_request_id: row.superseded_by_request_id == null ? null : String(row.superseded_by_request_id),
    custody_work_unit_id: row.custody_work_unit_id == null ? null : String(row.custody_work_unit_id),
  };
}

export function parseChangeReport(value: unknown): MandibleRequest["change_report"] {
  if (value == null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(value));
  } catch {
    throw new Error("Stored request change report is not valid JSON.");
  }
  if (
    typeof parsed !== "object" || parsed === null ||
    (parsed as { schema?: unknown }).schema !== "mandible-auth-change-report@1" ||
    !Array.isArray((parsed as { files?: unknown }).files)
  ) {
    throw new Error("Stored request change report does not match mandible-auth-change-report@1.");
  }
  return parsed as NonNullable<MandibleRequest["change_report"]>;
}

export function decodeRequestDependencies(row: Record<string, unknown>): string[] {
  if (row.depends_on_ids == null) return row.depends_on_id == null ? [] : [String(row.depends_on_id)];
  if (row.depends_on_id != null) throw new Error("Stored request has both scalar and set prerequisites.");
  const ids: unknown = JSON.parse(String(row.depends_on_ids));
  if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !id.trim())) {
    throw new Error("Stored request prerequisites must be an array of nonempty request identities.");
  }
  return ids;
}

/**
 * The `WHERE` term of the partial index `idx_requests_history`. SQLite uses a
 * partial index only for a query that repeats this term exactly.
 */
export const RESOLVED_REQUEST_STATUSES = "status IN ('completed', 'failed', 'rejected', 'withdrawn', 'superseded', 'dismissed', 'returned')";

/**
 * Requests not yet resolved, or resolved at or after `cutoff`, oldest first.
 * The recently resolved arm reads `idx_requests_history`: filtering resolved
 * requests by `resolved_at` from the table would read every resolved row, and
 * `resolved_at` lies behind the unbounded body columns.
 */
export function listActiveRequests(db: Db, cutoff: number): MandibleRequest[] {
  const rows = db
    .prepare(
      "SELECT * FROM requests WHERE status IN ('pending', 'approved', 'executing', 'expired', 'needs_rebase', 'failed') " +
        "UNION ALL " +
        `SELECT * FROM requests INDEXED BY idx_requests_history WHERE ${RESOLVED_REQUEST_STATUSES} AND resolved_at >= ? AND status <> 'failed' ` +
        "ORDER BY created_at ASC"
    )
    .all(cutoff) as Record<string, unknown>[];
  return rows.map((row) => mapRow(row));
}
