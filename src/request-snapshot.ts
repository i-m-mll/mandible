/**
 * The canonical serialization of a request that lifecycle revisions hash.
 * Lifecycle compare-and-swap compares the latest revision's digest with this
 * serialization of the current row, so every writer of a revision, including
 * schema migrations, uses this one serializer.
 */
import { createHash } from "node:crypto";
import type { Db } from "./db.js";

export interface PublicationRow {
  id: string; space_id: string; source_revision: string; snapshot_ref: string; content: string;
  repo_id: string; path: string; expected_destination_sha256: string | null; expected_destination_mode: string | null;
  issue_id: string; message: string; branch: string; worktree: string; commit_sha: string; version_ref: string;
  request_id: string | null; state: string;
}
function spacePublicationsExist(db: Db): boolean { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='space_publications'").get(); }
export function requestPublicationSnapshot(db: Db, requestId: string) {
  if (!spacePublicationsExist(db)) return null;
  const row = db.prepare("SELECT * FROM space_publications WHERE id = (SELECT space_publication_id FROM requests WHERE id = ?)").get(requestId) as PublicationRow | undefined;
  if (!row) return null;
  return { id: row.id, space_id: row.space_id, source_revision: row.source_revision, snapshot_ref: row.snapshot_ref,
    repo_id: row.repo_id, path: row.path, expected_destination_sha256: row.expected_destination_sha256,
    expected_destination_mode: row.expected_destination_mode, issue_id: row.issue_id, message: row.message,
    branch: row.branch, worktree: row.worktree, commit_sha: row.commit_sha, version_ref: row.version_ref };
}
function parseJsonColumn(value: unknown): unknown {
  if (typeof value !== "string") return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/**
 * The fields a snapshot serializes, in serialization order: every column of
 * `requests` and `request_actions`. Revisions already recorded hash
 * this order, so it never changes.
 *
 * Adding a column to either table changes nothing here until it is
 * deliberately added. Add it to `OMITTED_WHEN_NULL` so revisions recorded
 * before it keep verifying, or have the migration append a canonical revision
 * for every request. The schema test in test/request-snapshot.test.ts
 * fails until one of these is chosen.
 */
export const REQUEST_SNAPSHOT_SHAPE = Object.freeze({
  request: Object.freeze([
    "id", "session_id", "command", "title", "cwd", "diff_summary", "spec_content", "status", "created_at",
    "updated_at", "approved_at", "resolved_at", "skipped_at", "expires_at", "exit_code", "output", "error",
    "repo", "base_branch", "head_branch", "files_changed", "additions", "deletions", "execution_mode",
    "commit_message", "last_executed_at", "post_merge_handoff", "issue_ids", "depends_on_id", "issues", "type",
    "target_repo_root", "issue_references", "issue_closures", "merge_preflight_base_sha",
    "merge_preflight_queue_fingerprint", "merge_head_sha", "merge_finalized_at", "requested_by_user_id",
    "approved_by_user_id", "execution_evidence_id", "merge_finalizer_state", "merge_candidate_tree_sha",
    "merge_candidate_pin_sha", "merge_atomic_enabled", "commit_message_digest", "requester_evidence_method",
    "requester_credential_id", "supersedes_request_id", "superseded_by_request_id", "custody_work_unit_id",
    "change_report_json", "space_publication_id", "protected_root_dirty_action_json", "depends_on_ids",
    "issue_accounting_json", "narrative", "merge_effective_head_sha", "frozen_change_report_json",
    "approval_required", "verification", "caveats", "effective_narrative"
  ]),
  actions: Object.freeze([
    "id", "request_id", "ordinal", "kind", "target_issue_ref", "payload", "state", "target_digest",
    "staged_at", "updated_at", "applied_at", "outcome_detail", "replacement_action_id", "request_origin_json"
  ]),
});

// Revisions recorded before the rename (issue 4501b79) hash the action's
// request column under its former name, so it is serialized under that name.
const SERIALIZED_ACTION_KEYS: Readonly<Record<string, string>> = { request_id: "auth_request_id" };

// Columns added after receipts existed appear only when set, so receipts
// recorded before them keep verifying.
const OMITTED_WHEN_NULL = ["depends_on_ids", "space_publication_id", "protected_root_dirty_action_json", "issue_accounting_json", "narrative", "merge_effective_head_sha", "frozen_change_report_json", "approval_required", "verification", "caveats", "effective_narrative"];
const JSON_REQUEST_COLUMNS = ["depends_on_ids", "issue_ids", "issues", "issue_references", "issue_closures", "merge_finalizer_state", "change_report_json", "protected_root_dirty_action_json", "issue_accounting_json", "frozen_change_report_json"];

export function requestSnapshot(db: Db, requestId: string): string {
  const row = db.prepare(`SELECT ${REQUEST_SNAPSHOT_SHAPE.request.join(", ")} FROM requests WHERE id = ?`).get(requestId) as
    | Record<string, unknown>
    | undefined;
  if (!row) throw new Error(`Request '${requestId}' is missing.`);
  const request = Object.fromEntries(Object.entries(row).filter(([key, value]) => !OMITTED_WHEN_NULL.includes(key) || value !== null).map(([key, value]) => [
    key,
    (key === "narrative" || key === "effective_narrative") && typeof value === "string" ? { sha256: requestSnapshotDigest(value) }
      : JSON_REQUEST_COLUMNS.includes(key) ? parseJsonColumn(value) : value ?? null,
  ]));
  const actions = db.prepare(
    `SELECT ${REQUEST_SNAPSHOT_SHAPE.actions.map((column) => column in SERIALIZED_ACTION_KEYS ? `${column} AS ${SERIALIZED_ACTION_KEYS[column]}` : column).join(", ")} FROM request_actions WHERE request_id = ? ORDER BY ordinal, id`,
  ).all(requestId).map((action) => {
    const record = action as Record<string, unknown>;
    const { request_origin_json, ...rest } = record;
    return { ...rest, payload: parseJsonColumn(record.payload),
      ...(request_origin_json == null ? {} : { request_origin_json }) };
  });
  const publication = requestPublicationSnapshot(db, requestId);
  return JSON.stringify({ request, actions, ...(publication ? { publication } : {}) });
}

export function requestSnapshotDigest(snapshot: string): string {
  return createHash("sha256").update(snapshot).digest("hex");
}
