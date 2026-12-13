import * as z from "zod";
import type { RequestStatus } from "../contracts.js";
import type { RequestReturnCause } from "../types.js";
import { HOOK_EVENT_CLASSES } from "../parsers/hook-adapters.js";
import type { RegisteredRoute } from "./wake/types.js";

/**
 * Settlement notices: what Mandible tells the session that answers for a
 * request once the request's status ends or suspends it, and again when a later
 * change gives the owner something new to act on: a step that newly failed or
 * was newly kept, or the last pending step finishing. Progress alone (a branch
 * removed, a hook completing while others remain) is never a new notice. This
 * file is the contract between
 * the outcome report, the notification log, the turn-start hook, the merge
 * finalizer and the Notifications view.
 *
 * Responsibility is a working convention that says who is told. It is claimed
 * identity, never authentication or authority.
 */

/** Statuses that end or suspend a request; a notice is owed from the first of them. */
export const NOTICE_STATUSES = [
  "completed", "failed", "rejected", "returned", "withdrawn", "superseded", "expired", "dismissed", "needs_rebase",
] as const satisfies readonly RequestStatus[];

/**
 * `pending` completes without the owner. `withheld` waits on another step.
 * `kept` was deliberately not done and is left to the owner. `skipped` did not
 * apply. Only `done` and `skipped` count as finished follow-ups.
 */
export const OUTCOME_STEP_STATES = ["done", "pending", "failed", "withheld", "kept", "skipped"] as const;
export type OutcomeStepState = (typeof OUTCOME_STEP_STATES)[number];

/** Why a landed branch still exists. */
export const BRANCH_KEPT_REASONS = [
  "not_merged", "preview_in_use", "uncommitted_changes", "protected", "app_managed", "trash_refused", "work_unit_open",
] as const;
export type BranchKeptReason = (typeof BRANCH_KEPT_REASONS)[number];

interface StepBase {
  state: OutcomeStepState;
  /** Short machine reason for any state other than `done`; rendered as the group label. */
  reason: string | null;
}

export type OutcomeStep =
  /** A staged action of the request (`request_actions`); `issue` is the short issue ref. */
  | (StepBase & { kind: "action"; action: string; issue: string })
  /** A merge finalizer step other than branch removal. */
  | (StepBase & { kind: "finalizer"; step: string })
  /** `detail`: the last lines of a failed hook's output, where its stderr ends. */
  | (StepBase & { kind: "hook"; hook_id: string; required: boolean; detail?: string })
  | (StepBase & { kind: "branch_removal"; branch: string; reason: BranchKeptReason | null; detail?: string });

export interface OutcomeReport {
  request_id: string;
  type: string;
  status: (typeof NOTICE_STATUSES)[number];
  /** The merge commit of a completed merge. */
  merge_commit: string | null;
  /** The rejection reason, the first error line, or the superseding request, by status. */
  reason: string | null;
  /** Why a `returned` request went back to its agent. */
  return_cause?: RequestReturnCause;
  steps: OutcomeStep[];
  /**
   * Issue 9395f25 — the landed issues a completed merge left open, kept open
   * first, each with what remains of it: the approved remainder, or what holds it.
   */
  left_open: Array<{ issue: string; remains: string }>;
}

/** Reads one request's current report; null when its status is not in `NOTICE_STATUSES`. */
export type OutcomeReporter = (requestId: string) => OutcomeReport | null;

/** The step's identity within its report. */
export function stepSubject(step: OutcomeStep): string {
  switch (step.kind) {
    case "action": return `${step.issue}\u0000${step.action}`;
    case "finalizer": return step.step;
    case "hook": return step.hook_id;
    case "branch_removal": return step.branch;
  }
}

/**
 * What a delivered notice told its owner, for deciding whether a later change
 * owes a new one. `open`: some step was `pending` or `withheld`. `items`: the
 * sorted keys `kind:subject:state:reason` of the steps that were `failed` or
 * `kept`. Done counts, the members of pending steps and `left_open` are not part of it.
 */
export interface NoticeBasis {
  open: boolean;
  items: string[];
}

export function noticeBasis(report: OutcomeReport): NoticeBasis {
  return {
    open: report.steps.some((step) => step.state === "pending" || step.state === "withheld"),
    items: report.steps.filter((step) => step.state === "failed" || step.state === "kept")
      .map((step) => `${step.kind}:${stepSubject(step)}:${step.state}:${step.reason ?? ""}`).sort(),
  };
}

/** Whether `current` gives the owner of a notice told from `told` something new to act on. */
export function noticeBasisAdvanced(told: NoticeBasis, current: NoticeBasis): boolean {
  const known = new Set(told.items);
  return current.items.some((item) => !known.has(item)) || (told.open && !current.open);
}

/**
 * The merge finalizer's branch-removal step is stored in
 * `requests.merge_finalizer_state` under this name, with this output. The
 * report reads branch outcomes from here and from nowhere else.
 */
export const REMOVE_MERGED_BRANCHES_STEP = "remove_merged_branches";
export const BRANCH_REMOVAL_OUTPUT = z.object({
  branches: z.array(z.object({
    branch: z.string().min(1),
    result: z.enum(["removed", "trashed", "kept", "pending", "failed"]),
    reason: z.enum(BRANCH_KEPT_REASONS).nullable(),
    worktree_path: z.string().nullable(),
    /** Why the trash service refused a `trash_refused` branch, or why a `failed` one could not be removed. */
    detail: z.string().optional(),
  })),
});
export type BranchRemovalOutput = z.infer<typeof BRANCH_REMOVAL_OUTPUT>;

export const NOTICE_PROVIDERS = ["claude", "codex", "antigravity"] as const;
export type NoticeProvider = (typeof NOTICE_PROVIDERS)[number];

/**
 * Every undelivered session row of the log (a settlement notice, a fired
 * reminder, a message) is handed to its recipient at whichever of the
 * recipient's hook events comes first. Settlement notices and reminders are
 * addressed to a root provider session and are delivered only on its main
 * thread; a message is addressed to one exact agent and is delivered only to
 * that agent. `session_id` is the value the provider passes as `session_id` on
 * hook stdin.
 */
export interface NoticeRecipient {
  provider: NoticeProvider;
  session_id: string;
}

/**
 * The hook that collects: the provider's session, and the agent inside it when
 * the payload names one. The caller is the session's main thread when it names
 * none or names the session itself.
 */
export interface NoticeCaller extends NoticeRecipient {
  agent_id?: string;
}

export const NOTIFICATION_SUBJECT_KINDS = [
  "request", "reminder", "credential_leak", "convergence_failure", "message", "agenda_submission", "agenda_close",
  "agenda_reopen", "agenda_rule", "agenda_hand",
] as const;
export type NotificationSubjectKind = (typeof NOTIFICATION_SUBJECT_KINDS)[number];

/** One row of the notification log. */
export interface NotificationRecord {
  id: string;
  subject: { kind: NotificationSubjectKind; id: string };
  recipient:
    | { kind: "session"; provider: NoticeProvider; session_id: string; responsible_agent_ref: string }
    | { kind: "user"; user_id: string };
  /** A message's sender; null for a message sent from outside any agent session, and for every other kind. */
  sender_agent_ref: string | null;
  raised_at: number;
  /** For a session: when the hook confirmed the text reached the provider. For the user: when it was read. */
  delivered_at: number | null;
  text: string | null;
}

const routeText = z.string().min(1).max(4096).refine((value) => !/[\x00-\x1f\x7f]/.test(value));

/**
 * A wake route as a session registers it from inside itself: in the notices
 * hook's collect request, or in the CLI's `X-Mandible-Wake-Route` header (or
 * the file-RPC request's `wake_route`). The token never travels on a command
 * line and is never written to the database or a log.
 */
export const REGISTERED_ROUTE = z.discriminatedUnion("provider", [
  z.strictObject({ provider: z.literal("claude"), socket: routeText, token: routeText }),
  z.strictObject({ provider: z.literal("antigravity"), address: routeText, token: routeText }),
]) satisfies z.ZodType<RegisteredRoute>;

/**
 * `POST /api/notices/collect`: the hook's one request. It returns the rows owed
 * to the caller, rendered now. An empty list is the common case and must cost
 * one indexed read.
 */
export const NOTICE_COLLECT_REQUEST = z.object({
  provider: z.enum(NOTICE_PROVIDERS),
  session_id: z.string().min(1),
  agent_id: z.string().min(1).optional(),
  /** Where in the turn the hook's event falls. */
  event: z.enum(HOOK_EVENT_CLASSES),
  /** The session's wake route, from the hook's environment; of the caller's own provider. */
  route: REGISTERED_ROUTE.optional(),
});
export const NOTICE_COLLECT_RESPONSE = z.object({
  notices: z.array(z.object({ id: z.string(), text: z.string() })),
});

/** `POST /api/notices/delivered`: sent by the hook after it has written the text to stdout. */
export const NOTICE_DELIVERED_REQUEST = z.object({ ids: z.array(z.string()).min(1) });

/** How the Notifications view groups the log; each group pages on its own. */
export const NOTIFICATION_GROUP_BYS = ["recipient", "kind"] as const;
export type NotificationGroupBy = (typeof NOTIFICATION_GROUP_BYS)[number];

/**
 * `GET /api/notifications`: the log, newest first, for the Notifications view. The filters narrow every group and its
 * total. The page holds the first `limit` rows of each group (of the whole log without `group_by`), or of `group`
 * alone, older than `before` (`<raised_at>:<id>` of the last row already held).
 */
export const NOTIFICATION_LIST_QUERY = z.object({
  recipient_kind: z.enum(["session", "user"]).optional(),
  subject_kind: z.string().transform((value) => value.split(",").filter(Boolean))
    .pipe(z.array(z.enum(NOTIFICATION_SUBJECT_KINDS))).optional(),
  /** The user's unread notifications, or every other row. */
  unread: z.enum(["true", "false"]).optional(),
  q: z.string().trim().optional(),
  group_by: z.enum(NOTIFICATION_GROUP_BYS).optional(),
  group: z.string().optional(),
  before: z.string().regex(/^-?\d+:.+$/).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

/**
 * The size rule, the same for every provider because a sender does not know
 * which event will deliver: a message body is at most `body_bytes` of UTF-8,
 * and one hook call hands over at most `hook_call_bytes` of owed text (always
 * at least its first row). In probe S of issue 8773516, 8,135 bytes of framed
 * text arrived whole at every event of every provider, and 10,135 did not:
 * Claude Code replaces hook text over 10,000 characters with a file path, and
 * Codex truncates it at an estimated 2,500 tokens (bytes / 4). A body at the
 * limit, framed with the longest sender ref (154 bytes), fits in one call.
 */
export const MESSAGE_SIZE = { body_bytes: 7_800, hook_call_bytes: 8_000 } as const;

/** `read` and `read_all` are `POST`: the user's read mark on one user notification, or on all of them. */
/** `POST /api/messages`: one message from the calling agent (or a shell) to one exact agent ref; `text` is stored as sent. */
export const MESSAGE_SEND_REQUEST = z.object({ to: z.string().min(1), text: z.string().refine((text) => text.trim() !== "", "is empty") });

/** `GET /api/messages`: the calling agent's sent and received messages, newest first. */
export const MESSAGE_LIST_QUERY = z.object({ limit: z.coerce.number().int().min(1).max(200).optional() });

export const NOTICE_ROUTES = {
  collect: "/api/notices/collect",
  delivered: "/api/notices/delivered",
  list: "/api/notifications",
  detail: "/api/notifications/:id",
  read: "/api/notifications/:id/read",
  read_all: "/api/notifications/read",
} as const;
