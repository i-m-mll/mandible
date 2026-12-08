import { FINALIZER_STEP_NAMES } from "../request-queue.js";
import { extractSuccessfulMergeCommitSha } from "../request-signature-verification.js";
import type { Db } from "../db.js";
import type { RequestReturnCause } from "../types.js";
import type { IssueAccounting } from "../contracts.js";
import { currentHolds } from "../landed-issues.js";
import { shortRef } from "../entity-refs.js";
import {
  BRANCH_REMOVAL_OUTPUT,
  NOTICE_STATUSES,
  REMOVE_MERGED_BRANCHES_STEP,
  stepSubject,
  type OutcomeReport,
  type OutcomeReporter,
  type OutcomeStep,
  type OutcomeStepState,
} from "./contract.js";

type NoticeStatus = OutcomeReport["status"];

interface RequestRow {
  id: string;
  type: string;
  status: string;
  output: string;
  error: string | null;
  superseded_by_request_id: string | null;
  merge_finalizer_state: string | null;
  merge_finalized_at: number | null;
  issue_accounting_json: string | null;
}

interface ActionRow {
  kind: string;
  issue: string;
  state: "staged" | "applied" | "failed" | "vetoed" | "skipped_stale" | "skipped_held";
}

interface HookRow {
  hook_id: string;
  required: number;
  state: "pending" | "running" | "complete" | "failed" | "retired";
  exit_code: number | null;
  output: string;
}

interface StoredFinalizerStep {
  state: "pending" | "done" | "failed";
  output?: unknown;
}

const STEP_KIND_ORDER: readonly OutcomeStep["kind"][] = ["action", "finalizer", "hook", "branch_removal"];

function isNoticeStatus(status: string): status is NoticeStatus {
  return (NOTICE_STATUSES as readonly string[]).includes(status);
}

function compareSteps(a: OutcomeStep, b: OutcomeStep): number {
  const kind = STEP_KIND_ORDER.indexOf(a.kind) - STEP_KIND_ORDER.indexOf(b.kind);
  if (kind !== 0) return kind;
  const [left, right] = [stepSubject(a), stepSubject(b)];
  return left < right ? -1 : left > right ? 1 : 0;
}

function firstLine(text: string | null): string | null {
  const line = text?.split(/\r?\n/, 1)[0]?.trim();
  return line ? line : null;
}

function actionStep(row: ActionRow, status: NoticeStatus): OutcomeStep {
  const step = (state: OutcomeStepState, reason: string | null): OutcomeStep =>
    ({ kind: "action", action: row.kind, issue: row.issue, state, reason });
  switch (row.state) {
    case "applied": return step("done", null);
    case "failed": return step("failed", null);
    case "vetoed":
    case "skipped_stale":
    case "skipped_held": return step("skipped", row.state);
    case "staged":
      if (status === "completed") return step("withheld", "awaiting_convergence");
      if (status === "needs_rebase") return step("withheld", "needs_rebase");
      return step("skipped", status);
  }
}

const HOOK_DETAIL_LINES = 5;
const HOOK_DETAIL_CHARS = 600;

/** The last nonblank lines of a hook's output, bounded; the request holds the rest. */
function outputTail(output: string): string | null {
  const lines = output.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.trim());
  const tail = lines.slice(-HOOK_DETAIL_LINES).join("\n");
  if (!tail) return null;
  return tail.length > HOOK_DETAIL_CHARS ? `…${tail.slice(tail.length - HOOK_DETAIL_CHARS + 1)}` : tail;
}

function hookStep(row: HookRow): OutcomeStep {
  const step = (state: OutcomeStepState, reason: string | null): OutcomeStep =>
    ({ kind: "hook", hook_id: row.hook_id, required: row.required === 1, state, reason });
  switch (row.state) {
    case "complete": return step("done", null);
    case "pending":
    case "running": return step("pending", null);
    case "failed": {
      const detail = outputTail(row.output);
      return { ...step("failed", row.exit_code == null ? "timed out" : `exit ${row.exit_code}`), ...(detail ? { detail } : {}) };
    }
    case "retired": return step("skipped", "retired");
  }
}

/**
 * Finalizer and branch-removal steps of a completed merge. A merge finalized
 * before per-step state was recorded has neither.
 */
function finalizerSteps(request: RequestRow): OutcomeStep[] {
  if (request.merge_finalizer_state == null && request.merge_finalized_at != null) return [];
  const stored = (request.merge_finalizer_state == null
    ? {}
    : JSON.parse(request.merge_finalizer_state)) as Record<string, StoredFinalizerStep | undefined>;
  const steps: OutcomeStep[] = FINALIZER_STEP_NAMES
    .filter((name: string) => name !== REMOVE_MERGED_BRANCHES_STEP)
    .map((name) => {
      const state = stored[name]?.state;
      return { kind: "finalizer", step: name, state: state === "done" || state === "failed" ? state : "pending", reason: null };
    });
  const removal = stored[REMOVE_MERGED_BRANCHES_STEP]?.output;
  if (removal === undefined) return steps;
  for (const entry of BRANCH_REMOVAL_OUTPUT.parse(removal).branches) {
    const state: OutcomeStepState = entry.result === "removed" || entry.result === "trashed" ? "done" : entry.result;
    steps.push({
      kind: "branch_removal", branch: entry.branch, state, reason: state === "done" ? null : entry.reason,
      ...(state !== "done" && entry.detail ? { detail: entry.detail } : {}),
    });
  }
  return steps;
}

/**
 * The landed issues a completed merge left open that are open now: a kept-open
 * issue with its approved remainder, and a held issue with what holds it now.
 */
function leftOpen(db: Db, accountingJson: string | null): OutcomeReport["left_open"] {
  if (accountingJson === null) return [];
  const accounting = JSON.parse(accountingJson) as IssueAccounting;
  const status = db.prepare("SELECT status FROM ledger_issues WHERE id = ? AND deleted_at IS NULL");
  const open = (issueId: string) => (status.get(issueId) as { status: string } | undefined)?.status === "open";
  return [
    ...accounting.kept_open.filter((issue) => open(issue.issue_id)).map((issue) => ({ issue: issue.issue, remains: issue.remainder })),
    ...accounting.held.filter((issue) => open(issue.issue_id)).map((issue) => {
      const holds = currentHolds(db, issue);
      return { issue: issue.issue, remains: holds === null ? "no longer held" : `held by ${holds}` };
    }),
  ];
}

type ReturnRow = { reason: string | null; review_submission_id: string | null; head_moved_from_sha: string | null; head_moved_to_sha: string | null };

function returnCause(row: ReturnRow): RequestReturnCause {
  if (row.review_submission_id) return { kind: "review_submission", review_submission_id: row.review_submission_id };
  return { kind: "head_moved", from_sha: row.head_moved_from_sha!, to_sha: row.head_moved_to_sha };
}

/** The outcome reporter over `db`: what a settled request did, step by step. */
export function createOutcomeReporter(db: Db): OutcomeReporter {
  const requestQuery = db.prepare(
    `SELECT id, type, status, output, error, superseded_by_request_id, merge_finalizer_state, merge_finalized_at,
            issue_accounting_json
     FROM requests WHERE id = ?`,
  );
  const rejectionQuery = db.prepare(
    `SELECT reason FROM request_lifecycle_events
     WHERE request_id = ? AND event_type = 'rejected' ORDER BY revision DESC LIMIT 1`,
  );
  const returnQuery = db.prepare(`SELECT reason, review_submission_id, head_moved_from_sha, head_moved_to_sha
    FROM request_lifecycle_events
    WHERE request_id = ? AND event_type = 'returned' ORDER BY revision DESC LIMIT 1`);
  const actionsQuery = db.prepare(
    `SELECT a.kind, COALESCE(i.short_id, a.target_issue_ref) AS issue, a.state
     FROM request_actions a LEFT JOIN ledger_issues i ON i.id = a.target_issue_ref
     WHERE a.request_id = ? ORDER BY a.ordinal, a.staged_at, a.id`,
  );
  const hooksQuery = db.prepare(
    "SELECT hook_id, required, state, exit_code, output FROM request_hook_executions WHERE request_id = ?",
  );

  return (requestId) => {
    const request = requestQuery.get(requestId) as RequestRow | undefined;
    if (!request || !isNoticeStatus(request.status)) return null;
    const status = request.status;
    const completedMerge = status === "completed" && request.type === "merge";

    const returned = returnQuery.get(request.id) as ReturnRow | undefined;
    let reason: string | null = null;
    if (status === "rejected") reason = (rejectionQuery.get(request.id) as { reason: string | null } | undefined)?.reason ?? null;
    else if (status === "returned") reason = returned?.reason ?? null;
    else if (status === "failed") reason = firstLine(request.error);
    else if (status === "superseded" && request.superseded_by_request_id) {
      reason = shortRef(db, "request", request.superseded_by_request_id);
    }

    const hooks = hooksQuery.all(request.id) as HookRow[];
    const actions = actionsQuery.all(request.id) as ActionRow[];
    const steps: OutcomeStep[] = [
      ...actions.map((row) => actionStep(row, status)),
      ...(completedMerge ? finalizerSteps(request) : []),
      ...hooks.map(hookStep),
    ].sort(compareSteps);

    return {
      request_id: request.id,
      type: request.type,
      status,
      merge_commit: completedMerge ? extractSuccessfulMergeCommitSha(request.output) : null,
      reason,
      ...(returned ? { return_cause: returnCause(returned) } : {}),
      steps,
      left_open: completedMerge ? leftOpen(db, request.issue_accounting_json) : [],
    };
  };
}
