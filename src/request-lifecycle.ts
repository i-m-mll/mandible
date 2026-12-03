import { currentRequestOrigin, requestOriginForRequest } from "./request-origin.js";
import { requestSnapshot, requestSnapshotDigest } from "./request-snapshot.js";
import { describeRequestExecutionFailure, type RequestExecutionAttempt } from "./contracts.js";
import { randomUUID } from "node:crypto";
import type { Db } from "./db.js";
import type {
  RequestLifecycleActor,
  RequestLifecycleEvent,
  RequestLifecycleEventType,
  RequestStatus,
  RequestReturnCause,
} from "./types.js";

const REQUEST_LIFECYCLE_HISTORY_COLUMNS = [
  "id", "request_id", "revision", "event_type", "prior_status", "next_status",
  "snapshot_json", "snapshot_sha256", "prior_snapshot_json", "prior_snapshot_sha256",
  "actor_user_id", "evidence_method", "evidence_id", "credential_id", "reason", "related_request_id",
  "custody_work_unit_id", "custody_generation", "authority_path", "occurred_at",
] as const;

export function appendRequestLifecycleEvent(
  db: Db,
  input: {
    requestId: string;
    eventType: RequestLifecycleEventType;
    priorStatus: RequestStatus | null;
    nextStatus: RequestStatus;
    actor?: RequestLifecycleActor | null;
    reason?: string | null;
    relatedRequestId?: string | null;
    reviewSubmissionId?: string;
    headMove?: { from_sha: string; to_sha: string | null };
    custodyGeneration?: number;
    priorSnapshot?: string | null;
    occurredAt: number;
  },
): RequestLifecycleEvent {
  const snapshot = requestSnapshot(db, input.requestId);
  const revision = Number((db.prepare(
    "SELECT COALESCE(MAX(revision), 0) + 1 AS revision FROM request_lifecycle_events WHERE request_id = ?",
  ).get(input.requestId) as { revision: number }).revision);
  const origin = input.actor?.authority_path === "system"
    ? requestInitiatingOrigin(db, input.requestId) : currentRequestOrigin();
  const event: RequestLifecycleEvent = {
    id: randomUUID(),
    request_origin_json: origin ? JSON.stringify(origin) : null,
    request_origin: origin,
    request_id: input.requestId,
    revision,
    event_type: input.eventType,
    prior_status: input.priorStatus,
    next_status: input.nextStatus,
    snapshot_json: snapshot,
    snapshot_sha256: requestSnapshotDigest(snapshot),
    prior_snapshot_json: input.priorSnapshot ?? null,
    prior_snapshot_sha256: input.priorSnapshot ? requestSnapshotDigest(input.priorSnapshot) : null,
    actor_user_id: input.actor?.user_id ?? null,
    evidence_method: input.actor?.evidence_method ?? null,
    evidence_id: input.actor?.evidence_id ?? null,
    credential_id: input.actor?.credential_id ?? null,
    reason: input.reason?.trim() || null,
    related_request_id: input.relatedRequestId ?? null,
    ...(input.reviewSubmissionId ? { review_submission_id: input.reviewSubmissionId } : {}),
    ...returnCauseField(input.eventType, input.reviewSubmissionId ?? null, input.headMove?.from_sha ?? null, input.headMove?.to_sha ?? null),
    custody_work_unit_id: rowCustody(db, input.requestId)?.work_unit_id ?? null,
    custody_generation: input.custodyGeneration ?? rowCustody(db, input.requestId)?.custody_generation ?? null,
    authority_path: input.actor?.authority_path ?? (input.actor ? "custodian" : "system"),
    occurred_at: input.occurredAt,
  };
  const columns = ["request_origin_json" as const, ...REQUEST_LIFECYCLE_HISTORY_COLUMNS,
    ...(input.reviewSubmissionId ? ["review_submission_id" as const] : [])];
  const headMove = input.headMove ? { head_moved_from_sha: input.headMove.from_sha, head_moved_to_sha: input.headMove.to_sha } : {};
  const headColumns = Object.keys(headMove);
  db.prepare(`INSERT INTO request_lifecycle_events (${[...columns, ...headColumns].join(",")})
    VALUES (${[...columns, ...headColumns].map(column => `@${column}`).join(",")})`)
    .run({ ...Object.fromEntries(columns.map(column => [column, event[column]])), ...headMove });
  return event;
}

function returnCauseField(eventType: RequestLifecycleEventType, reviewSubmissionId: string | null,
  headMovedFrom: string | null, headMovedTo: string | null): { return_cause?: RequestReturnCause } {
  if (eventType !== "returned") return {};
  if (reviewSubmissionId) return { return_cause: { kind: "review_submission", review_submission_id: reviewSubmissionId } };
  if (headMovedFrom) return { return_cause: { kind: "head_moved", from_sha: headMovedFrom, to_sha: headMovedTo } };
  throw new Error("A returned lifecycle event needs a review submission or a head move.");
}

function rowCustody(db: Db, requestId: string): { work_unit_id: string; custody_generation: number } | null {
  return (db.prepare(`SELECT ar.custody_work_unit_id AS work_unit_id, wu.custody_generation
    FROM requests ar LEFT JOIN work_units wu ON wu.id = ar.custody_work_unit_id
    WHERE ar.id = ? AND ar.custody_work_unit_id IS NOT NULL`).get(requestId) as
      { work_unit_id: string; custody_generation: number } | undefined) ?? null;
}

/** The cause of the request's latest return; null when it has never been returned. */
export function latestRequestReturnCause(db: Db, requestId: string): RequestReturnCause | null {
  const row = db.prepare(`SELECT review_submission_id, head_moved_from_sha, head_moved_to_sha FROM request_lifecycle_events
    WHERE request_id = ? AND event_type = 'returned' ORDER BY revision DESC LIMIT 1`).get(requestId) as
    { review_submission_id: string | null; head_moved_from_sha: string | null; head_moved_to_sha: string | null } | undefined;
  return row ? returnCauseField("returned", row.review_submission_id, row.head_moved_from_sha, row.head_moved_to_sha).return_cause! : null;
}

export function listRequestLifecycleEvents(db: Db, requestId: string): RequestLifecycleEvent[] {
  return db.prepare(
    "SELECT * FROM request_lifecycle_events WHERE request_id = ? ORDER BY revision",
  ).all(requestId).map(({ review_submission_id, head_moved_from_sha, head_moved_to_sha, ...row }: RequestLifecycleEvent & {
    head_moved_from_sha?: string | null; head_moved_to_sha?: string | null;
  }) => ({
    ...row, ...(review_submission_id ? { review_submission_id } : {}),
    ...returnCauseField(row.event_type, review_submission_id ?? null, head_moved_from_sha ?? null, head_moved_to_sha ?? null),
    request_origin_json: row.request_origin_json ?? null,
    request_origin: row.request_origin_json ? JSON.parse(row.request_origin_json) : null,
  })) as RequestLifecycleEvent[];
}

/**
 * Issue cc8fe29 — every execution a request has had, read from its lifecycle.
 * A retry reuses the request row, so the row alone shows only the latest
 * execution. Events recorded before the `failed` state existed carry
 * `completed` with the non-zero exit in their snapshot; the snapshot decides.
 */
export function listRequestExecutionAttempts(db: Db, requestId: string): RequestExecutionAttempt[] {
  const rows = db.prepare(`SELECT revision, occurred_at, event_type, reason,
      json_extract(snapshot_json, '$.request.exit_code') AS exit_code,
      json_extract(snapshot_json, '$.request.error') AS error,
      CASE WHEN json_extract(snapshot_json, '$.request.error') IS NULL
        THEN json_extract(snapshot_json, '$.request.output') END AS output
    FROM request_lifecycle_events
    WHERE request_id = ? AND event_type IN ('completed', 'failed')
    ORDER BY revision`).all(requestId) as Array<{
      revision: number; occurred_at: number; event_type: string; reason: string | null;
      exit_code: number | null; error: string | null; output: string | null;
    }>;
  return rows.map((row) => {
    const failed = row.event_type === "failed" || row.exit_code !== 0;
    return {
      revision: row.revision,
      occurred_at: row.occurred_at,
      result: failed ? "failed" : "succeeded",
      exit_code: row.exit_code,
      failure_reason: failed ? describeRequestExecutionFailure(row.error ?? row.output ?? row.reason, row.exit_code) : null,
    };
  });
}

/** The initiating session is serialized with submission, never inferred from the daemon. */
export function requestInitiatingOrigin(db: Db, requestId: string) {
  const row = db.prepare("SELECT request_origin_json FROM request_lifecycle_events WHERE request_id = ? AND event_type = 'submitted' ORDER BY revision LIMIT 1")
    .get(requestId) as { request_origin_json: string | null } | undefined;
  return requestOriginForRequest({ ambient_identity: row?.request_origin_json ? JSON.parse(row.request_origin_json) : null });
}
