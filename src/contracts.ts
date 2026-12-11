import * as z from "zod";
import { LEDGER_EVENT_VALUES, type LedgerDomainEvent } from "./ledger/event-contract.js";
import { INTERFACE_NOTE_CHANGED_EVENT, type InterfaceNoteChangedPayload } from "./interface-notes/contract.js";
import { SPACE_EVENTS, SPACE_EVENT_VALUES } from "./spaces/events.js";
// Shared API/UI contracts. Keep this module dependency-light so daemon and
// browser UI code can import its types without dragging in runtime services.

// The transcript vocabularies belong to the parser contract; re-export them so
// daemon and UI read one definition.
import type { BlockType, ConversationSource, Role } from "./parsers/types.js";
import type { LedgerIssueResolution, LedgerIssueStatus } from "./ledger/types.js";
import type { TaggedRow } from "./tags/tag.js";
import type { BriefingDirective } from "./feedback/briefing-directives.js";
import type { SubmissionAttestationView } from "./feedback/review-attestation.js";

export type { BlockType, ConversationSource, Role };

// Route handlers still name their list payload after the resource. Declare the
// accepted keys once so producers, the union type, and the client normalizer
// cannot drift apart.
export const LIST_ENVELOPE_KEYS = [
  "items",
  "sessions",
  "queue",
  "requests",
  "repos",
  "branches",
  "work_units",
  "hooks",
  "artifacts",
  "conversations",
  "templates",
] as const;

export type ListEnvelopeKey = (typeof LIST_ENVELOPE_KEYS)[number];

export type ApiListEnvelope<T> = {
  items: T[];
  total?: number;
  offset?: number;
  limit?: number;
};

export type LegacyListEnvelope<T> = Partial<Record<ListEnvelopeKey, T[]>> &
  Omit<Partial<ApiListEnvelope<T>>, "items">;

export type ApiList<T> = T[] | ApiListEnvelope<T> | LegacyListEnvelope<T>;

export const DOMAIN_EVENTS = Object.freeze({
  ARTIFACT_CHANGED: "artifact:changed",
  REQUEST_APPROVAL_PHASE: "request:approval_phase",
  REQUEST_CONVERGENCE: "request:convergence",
  REQUEST_FINALIZED: "request:finalized",
  REQUEST_LIFECYCLE: "request:lifecycle",
  REQUEST_MERGED: "request:merged",
  REQUEST_NEEDS_REBASE: "request:needs_rebase",
  REQUEST_NEW: "request:new",
  REQUEST_OUTPUT: "request:output",
  REQUEST_RESOLVED: "request:resolved",
  REQUEST_REVIEW_UPDATED: "request:review_updated",
  REQUEST_UPDATED: "request:updated",
  CONSOLE_ATTENTION: "console:attention",
  CONSOLE_STATUS: "console:status",
  CONSOLE_PERMISSION_CLEARED: "console:permission:cleared",
  CONSOLE_PERMISSION_REQUEST: "console:permission:request",
  CONSOLE_SESSION_CREATED: "console:session:created",
  CONSOLE_SESSION_DELETED: "console:session:deleted",
  CONSOLE_SESSION_ENDED: "console:session:ended",
  CONSOLE_SESSION_EXIT: "console:session:exit",
  CONSOLE_SESSION_STARTED: "console:session:started",
  CONSOLE_SESSION_STOPPED: "console:session:stopped",
  CONSOLE_SESSION_UPDATED: "console:session:updated",
  CONSOLE_STREAM_EVENT: "console:stream_event",
  CONSOLE_SUBAGENT_START: "console:subagent:start",
  CONSOLE_SUBAGENT_STOP: "console:subagent:stop",
  CONSOLE_TELEMETRY: "console:telemetry",
  CONVERSATION_SPAWN_UPDATED: "conversation-spawn:updated",
  CONVERSATION_CONTROL_UPDATED: "conversation:control-updated",
  CONVERSATION_NEW: "conversation:new",
  CONVERSATION_PROVIDER_EVENT: "conversation:provider-event",
  CONVERSATION_UPDATED: "conversation:updated",
  DAEMON_RELOADED: "daemon:reloaded",
  DASHBOARD_BADGES: "dashboard:badges",
  HEARTBEAT: "heartbeat",
  INTERFACE_NOTE_CHANGED: INTERFACE_NOTE_CHANGED_EVENT,
  MANDIBLE_REBUILDING: "mandible:rebuilding",
  MANDIBLE_REBUILD_FAILED: "mandible:rebuild-failed",
  MANDIBLE_SHUTTING_DOWN: "mandible:shutting-down",
  NOTIFICATION_CHANGED: "notification:changed",
  PUSH_AUTH_COMPLETE: "push:auth:complete",
  PUSH_AUTH_PENDING: "push:auth:pending",
  PUSH_COMPLETE: "push:complete",
  PUSH_ERROR: "push:error",
  PUSH_REPO_COMPLETE: "push:repo:complete",
  PUSH_REPO_PROGRESS: "push:repo:progress",
  PUSH_STARTED: "push:started",
  REAPER_TICK: "reaper:tick",
  SESSION_CHILD_ADDED: "session:child:added",
  SESSION_CHILD_ENDED: "session:child:ended",
  SESSION_ENDED: "session:ended",
  SESSION_METADATA_WARNING: "session:metadata-warning",
  SESSION_REGISTERED: "session:registered",
  SESSION_UPDATED: "session:updated",
  SESSION_EXECUTION_UPDATED: "session:execution-updated",
  AGENDA_CHANGED: "agenda:changed",
  WEBHOOK_DELIVERED: "webhook:delivered",
  WEBHOOK_DISMISSED: "webhook:dismissed",
  WEBHOOK_RECEIVED: "webhook:received",
  REPOS_BRANCH_UPDATED: "repos:branch:updated",
  REPOS_SCAN_COMPLETED: "repos:scan:completed",
  REPOS_SCAN_STARTED: "repos:scan:started",
  REPOS_REPO_SCANNED: "repos:repo:scanned",
  WORKFLOW_UPDATED: "workflow:updated",
} as const);

export type MandibleEventType = (typeof DOMAIN_EVENTS)[keyof typeof DOMAIN_EVENTS]
  | BriefingEvent | LedgerDomainEvent | import("./spaces/events.js").SpaceEvent
  | (typeof USER_SETTING_EVENTS)[keyof typeof USER_SETTING_EVENTS]
  | (typeof OPERATIONAL_INCIDENT_EVENTS)[keyof typeof OPERATIONAL_INCIDENT_EVENTS]
  | (typeof TASK_INVENTORY_EVENTS)[keyof typeof TASK_INVENTORY_EVENTS]
  | (typeof TASK_COMMAND_EVENTS)[keyof typeof TASK_COMMAND_EVENTS]
  | (typeof MANAGED_REMINDER_EVENTS)[keyof typeof MANAGED_REMINDER_EVENTS];

export const REPOS_SCAN_PAYLOAD = z.object({ scanned_repos: z.number(), branches_updated: z.number(),
  branches_removed: z.number(), missing_repos: z.array(z.string()), duration_ms: z.number() });
export type RepoScanSummary = z.infer<typeof REPOS_SCAN_PAYLOAD>;
/** One repository's stored scan was replaced, including a scan that only removed branches. */
export const REPO_SCAN_PAYLOAD = z.object({ repo_id: z.string().min(1), branches_updated: z.number(),
  branches_removed: z.number() });
export type RepoScan = z.infer<typeof REPO_SCAN_PAYLOAD>;

/** A repository scanned within this window is current; scans and the Projects view treat it as fresh. */
export const REPOS_SCAN_SKIP_WINDOW_MS = 30_000;
/** How long a merge approval's Touch ID sheet stays open; the helper is cancelled when it closes. */
export const OPERATOR_PROOF_WINDOW_MS = 60_000;
/** The steps a merge approval reports before its Touch ID sheet resolves, as `request:approval_phase`. */
export const APPROVAL_PHASES = ["awaiting_publication", "updating_candidate", "awaiting_signature"] as const;
export type ApprovalPhase = (typeof APPROVAL_PHASES)[number];

const BADGE_COUNT = z.number().int().nonnegative();
export const DASHBOARD_BADGE_COUNTS = z.object({
  request: BADGE_COUNT,
  /** Unread notifications for the user; session notices never count. */
  notifications: BADGE_COUNT,
  projects: BADGE_COUNT,
  /** Latest Briefing rounds with no frozen submission from any member. */
  briefing: BADGE_COUNT,
  /** Active, unresolved, unacknowledged operational incidents only. */
  incidents: BADGE_COUNT,
  /** Distinct deployment-invalidated task/execution-hash conditions still active. */
  tasks: BADGE_COUNT,
  /** Open agenda items that wait on the user: `AGENDA_ATTENTION_POSITIONS`. */
  agenda: BADGE_COUNT,
}).strict();
export type DashboardBadgeCounts = z.infer<typeof DASHBOARD_BADGE_COUNTS>;

/**
 * An agenda changed: one of its items was added, edited, closed, reopened or
 * moved (`item_id`; a move emits one per agenda), or a session took it (`item_id` null).
 */
export const AGENDA_CHANGED_PAYLOAD = z.object({
  agenda_id: z.string().min(1), item_id: z.string().min(1).nullable(),
}).strict();
export type AgendaChanged = z.infer<typeof AGENDA_CHANGED_PAYLOAD>;

/** A notification-log row was raised, delivered or read. */
export const NOTIFICATION_CHANGED_PAYLOAD = z.object({ id: z.string().min(1) }).strict();
export type NotificationChanged = z.infer<typeof NOTIFICATION_CHANGED_PAYLOAD>;

export type EventPayload<E extends MandibleEventType> =
  E extends typeof DOMAIN_EVENTS.REQUEST_RESOLVED ? RequestResolvedPayload
  : E extends typeof DOMAIN_EVENTS.MANDIBLE_SHUTTING_DOWN ? { request_id: string; startup_epoch?: string }
  : E extends typeof DOMAIN_EVENTS.SESSION_EXECUTION_UPDATED ? { provider: SessionExecutionProvider; provider_session_id: string; observation: SessionExecutionObservation }
  : E extends typeof DOMAIN_EVENTS.SESSION_REGISTERED | typeof DOMAIN_EVENTS.SESSION_UPDATED
    | typeof DOMAIN_EVENTS.SESSION_ENDED ? import("./types.js").Session
  : E extends typeof DOMAIN_EVENTS.SESSION_CHILD_ADDED | typeof DOMAIN_EVENTS.SESSION_CHILD_ENDED
    ? { parent_id: string; child: import("./types.js").Session }
  : E extends typeof DOMAIN_EVENTS.REPOS_SCAN_COMPLETED ? RepoScanSummary
  : E extends typeof DOMAIN_EVENTS.DASHBOARD_BADGES ? DashboardBadgeCounts
  : E extends typeof DOMAIN_EVENTS.NOTIFICATION_CHANGED ? NotificationChanged
  : E extends typeof DOMAIN_EVENTS.AGENDA_CHANGED ? AgendaChanged
  : E extends typeof DOMAIN_EVENTS.INTERFACE_NOTE_CHANGED ? InterfaceNoteChangedPayload
  : E extends typeof DOMAIN_EVENTS.REPOS_REPO_SCANNED ? RepoScan
  : E extends `briefing:group-${string}` ? { group_id: string; [key: string]: unknown }
  : E extends `briefing:bundle-${string}` ? { bundle_id: string; [key: string]: unknown }
  : E extends BriefingEvent ? { briefing_id: string; round_id?: string | null; [key: string]: unknown }
  : E extends typeof SPACE_EVENTS.SPACE_DOCUMENT_SETTINGS_UPDATED ? { scope: "repo" | "global"; repo_id: string | null }
  : E extends import("./spaces/events.js").SpaceEvent ? { space_id: string; [key: string]: unknown }
  : E extends typeof DOMAIN_EVENTS.CONVERSATION_UPDATED ? { id: string; [key: string]: unknown }
  : E extends typeof DOMAIN_EVENTS.HEARTBEAT ? { timestamp: number }
  : E extends typeof DOMAIN_EVENTS.CONSOLE_STATUS ? import("./agentic-backend.js").BackendStatusEvent & { console_session_id: string }
  : E extends typeof DOMAIN_EVENTS.CONSOLE_TELEMETRY ? unknown
  : Record<string, unknown>;

export type MandibleEvent<E extends MandibleEventType = MandibleEventType> = E extends MandibleEventType ? {
  type: E;
  event?: E;
  data: EventPayload<E>;
  timestamp?: string;
} : never;

export type SSEEvent<E extends MandibleEventType = MandibleEventType> = MandibleEvent<E> & { timestamp: string };
export type SseEvent<E extends MandibleEventType = MandibleEventType> = E extends MandibleEventType ? {
  event: E;
  type?: E;
  data: EventPayload<E>;
} : never;

export const USER_SETTING_KEYS = Object.freeze({
  appRailOrder: "app_rail_order",
  managedChatDefaults: "managed_chat_defaults",
  chatStreamMaxWidthPx: "chat_stream_max_width_px",
  uiFontFace: "ui_font_face",
  uiFontSize: "ui_font_size",
  detailFontFace: "detail_font_face",
  detailFontSize: "detail_font_size",
  shortcutOverrides: "shortcut_overrides",
} as const);
export type UserSettingKey = (typeof USER_SETTING_KEYS)[keyof typeof USER_SETTING_KEYS];

export function parseChatStreamMaxWidthPx(value: string): number | null {
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

/** A key chord, as window-shell's command registry declares it. */
export type ShortcutPreference = {
  key: string;
  primary?: true;
  control?: true;
  alt?: true;
  shift?: true;
};

/** The user's shortcuts by command id; null removes a command's default shortcut. */
export type ShortcutOverridesPreference = Record<string, ShortcutPreference | null>;

const SHORTCUT_MODIFIERS = new Set(["primary", "control", "alt", "shift"]);

function isShortcutPreference(value: unknown): value is ShortcutPreference {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([field, flag]) => field === "key"
    ? typeof flag === "string" && flag.length > 0
    : SHORTCUT_MODIFIERS.has(field) && flag === true) && "key" in value;
}

export function parseShortcutOverrides(value: string): ShortcutOverridesPreference | null {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return Object.values(parsed).every(shortcut => shortcut === null || isShortcutPreference(shortcut))
    ? parsed as ShortcutOverridesPreference
    : null;
}

export type ChatEntityClickAction = "preview" | "open";

export const USER_SETTING_EVENTS = Object.freeze({
  updated: "user-setting:updated",
} as const);
export type UserSettingUpdatedEvent = {
  version: 1;
  key: UserSettingKey;
  revision: number;
};

/** The views whose sidebar lists entities a user can pin. */
export const SIDEBAR_PIN_VIEWS = ["chat", "issues", "approvals", "briefings", "artifacts", "spaces", "tasks", "projects", "notifications", "agenda"] as const;
export type SidebarPinView = (typeof SIDEBAR_PIN_VIEWS)[number];

/** A section the user made in one view's sidebar, holding the items they placed in it, in their order. */
export type SidebarCategory = {
  id: string;
  label: string;
  itemIds: string[];
};

/**
 * A sidebar section's own order: a sort, `natural` or `<field>:<direction>`, or `manual`, the stored order of the
 * section's items, which Pinned has.
 */
export type SidebarSectionSort = "manual" | "natural" | `${string}:${"asc" | "desc"}`;

export type SidebarOrderPreferenceValue = {
  /**
   * Each view's pinned item ids, in the user's order. A view without an entry has no pins.
   */
  pins: Partial<Record<SidebarPinView, string[]>>;
  briefingTopLevelIds: string[] | null;
  /** The user's project order, shared by every view's project nodes. */
  projectOrder: string[];
  /** Each view's categories, in the user's order. An item is in at most one category of a view. */
  categories: Partial<Record<SidebarPinView, SidebarCategory[]>>;
  /**
   * Each view's order choices: `view`, the view's Sort; `groups:<group by>`, the order of a grouping's nodes; and each
   * section's own order, by section key. A section without one inherits its header's, then the view's. A choice
   * removes the choices beneath it.
   */
  sorts: Partial<Record<SidebarPinView, Record<string, SidebarSectionSort>>>;
};

export type SidebarOrderPreference = {
  version: 1;
  key: "sidebar_order";
  value: SidebarOrderPreferenceValue;
  revision: number;
};

export const REQUEST_STATUSES = [
  "pending", "executing", "approved", "needs_rebase", "rejected", "withdrawn",
  "superseded", "returned", "expired", "completed", "failed", "dismissed",
] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export type RequestOutcome =
  | "succeeded"
  | "failed"
  | "needs_rebase"
  | "rejected"
  | "withdrawn"
  | "superseded"
  | "returned"
  | "dismissed"
  | "expired"
  | null;

export const REQUEST_RESOLVED_PAYLOAD = z.object({
  request_id: z.string().min(1),
  status: z.enum(REQUEST_STATUSES),
  outcome: z.custom<RequestOutcome>(value => REQUEST_STATUSES.some(status => computeRequestOutcome(status) === value)),
  exit_code: z.number().int().nullable(),
  failure_reason: z.string().nullable(),
  error: z.string().nullable(),
  error_output: z.string().nullable(),
  resolved_at: z.number().nullable(),
  title: z.string().nullable(),
  head_branch: z.string().nullable(),
}).passthrough().superRefine((payload, ctx) => {
  const outcome = computeRequestOutcome(payload.status);
  if (outcome === null) {
    ctx.addIssue({ code: "custom", path: ["status"], message: "Request resolution requires a terminal status" });
  } else if (payload.outcome !== outcome) {
    ctx.addIssue({ code: "custom", path: ["outcome"], message: "Request outcome must match its status" });
  }
  if ((payload.status === "completed" || payload.status === "failed") && payload.exit_code !== null
    && requestExecutionStatus(payload.exit_code) !== payload.status) {
    ctx.addIssue({ code: "custom", path: ["exit_code"], message: "Request execution status must match its exit code" });
  }
});
export type RequestResolvedPayload = z.infer<typeof REQUEST_RESOLVED_PAYLOAD>;

export type RequestDependencyReadiness =
  | "ready"
  | "pending"
  | "failed"
  | "missing"
  | "ambiguous";

export type RequestDependencyProjection = {
  state: RequestDependencyReadiness;
  requested_id: string;
  request_id: string | null;
  status: RequestStatus | null;
  outcome: RequestOutcome;
  exit_code: number | null;
};

export function isRequestDependencyReady(
  dependency: RequestDependencyProjection | null | undefined,
): boolean {
  return dependency?.state === "ready";
}

/**
 * Bug 93c57c4 — the terminal outcome of a lifecycle status. `status` is the
 * lifecycle; `outcome` is the result. The `default` binds `status` to `never`,
 * so a new terminal status is a compile error here rather than a request that
 * reports as in-flight forever.
 */
export function computeRequestOutcome(status: RequestStatus): RequestOutcome {
  switch (status) {
    case "rejected":
      return "rejected";
    case "withdrawn":
      return "withdrawn";
    case "superseded":
      return "superseded";
    case "returned":
      return "returned";
    case "dismissed":
      return "dismissed";
    case "expired":
      return "expired";
    case "needs_rebase":
      return "needs_rebase";
    case "completed":
      return "succeeded";
    case "failed":
      return "failed";
    case "pending":
    case "executing":
    case "approved":
      return null;
    default: {
      const _never: never = status;
      void _never;
      return null;
    }
  }
}

/** Issue cc8fe29 — one execution of a request, read from its lifecycle revisions. */
export interface RequestExecutionAttempt {
  revision: number;
  occurred_at: number;
  result: "succeeded" | "failed";
  exit_code: number | null;
  failure_reason: string | null;
}

/** Issue cc8fe29 — an execution that exits non-zero failed; only exit 0 completes. */
export function requestExecutionStatus(exitCode: number): "completed" | "failed" {
  return exitCode === 0 ? "completed" : "failed";
}

const ANSI_ESCAPE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const BOX_DRAWING_ONLY = /^[\s\u2500-\u257f]*$/;

/**
 * Issue cc8fe29 — one line saying why an execution failed, read from its
 * recorded error text (or output when no error was recorded). Signing failures
 * name the cause, and the ref outcome is stated only when the executor said so.
 */
export function describeRequestExecutionFailure(text: string | null, exitCode: number | null): string {
  const plain = (text ?? "").replace(ANSI_ESCAPE, "");
  const unchanged = /no ref or worktree was changed/i.test(plain) ? "; no ref changed" : "";
  if (/signed commit creation failed|couldn't sign message|signing .* failed|failed to sign/i.test(plain)) {
    const cause = /confirm user presence/i.test(plain)
      ? "user presence not confirmed"
      : /no such identity|no signing key|key not found|agent refused/i.test(plain)
        ? "signing key unavailable"
        : null;
    return `signing failed${cause ? `: ${cause}` : ""}${unchanged}`;
  }
  const lines = plain.split("\n").map((line) => line.replace(/[\u2500-\u257f]/g, "").trim())
    .filter((line) => line.length > 0 && !BOX_DRAWING_ONLY.test(line));
  const last = lines.at(-1);
  const exit = exitCode == null ? "execution failed" : `exited ${exitCode}`;
  if (!last) return `${exit}; no output recorded`;
  const summary = last.length > 200 ? `${last.slice(0, 199)}…` : last.replace(/[.;:,]+$/, "");
  return /no ref or worktree was changed/i.test(last) ? `${exit}: ${summary}` : `${exit}: ${summary}${unchanged}`;
}

export type RequestExecutionMode = "daemon" | "remote";
export const REQUEST_TYPES = [
  "merge", "commit", "force-push", "branch-delete", "config-change", "data-delete", "custody-transfer",
] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];

/** The label of request kind `type`, e.g. "Merge" or "Force-push"; where it appears, the thing is already a request. */
export function requestKindName(type: RequestType): string {
  return `${type[0].toUpperCase()}${type.slice(1)}`;
}

/**
 * Issue 7d83fe5 — candidate acceptance of a runtime self-update request's
 * current candidate. `stale`: the latest run was for a different candidate.
 */
/** One stage of a candidate acceptance run. A running stage gives its start, so a reader derives its elapsed time. */
export type CandidateAcceptancePhase = { name: string; expected_ms: number | null } & (
  | { status: "running"; started_at: number }
  | { status: "passed" | "failed"; elapsed_ms: number | null }
);

export interface CandidateAcceptanceProjection {
  state: "none" | "running" | "passed" | "failed" | "stale";
  reason: string | null;
  started_at: number | null;
  finished_at: number | null;
  /** Stages over their expected duration, and a run over its expected total; never a failure. */
  warnings: string[];
  phases: CandidateAcceptancePhase[];
}

/**
 * Issue 117ba80 — one protected-base commit above the audit's baseline that is
 * not operator-signed, classified by what it is (issue 5526be7).
 */
export type ProtectedBaseAuditCommit = { sha: string; subject: string } & (
  /** A recorded Mandible merge whose approval does not verify. */
  | { kind: "unapproved_merge"; request_id: string }
  /** A valid signature by a key the ledger holds as a credential that does not count for the check. */
  | { kind: "known_signer"; fingerprint: string; signer: string }
  /** A valid signature by a key the ledger does not know. */
  | { kind: "unknown_signer"; fingerprint: string }
  /** A bad, expired, revoked or uncheckable signature. */
  | { kind: "invalid_signature"; fingerprint: string | null }
  | { kind: "unsigned" }
);

export type ProtectedBaseAuditCommitKind = ProtectedBaseAuditCommit["kind"];

/** A recorded Mandible merge newer than the audit's baseline that the base no longer contains. */
export interface ProtectedBaseAuditMissingMerge {
  sha: string;
  request_id: string;
}

/**
 * Issue 117ba80 — audit of a merge request's protected base: the first-parent
 * commits since the newest approved Mandible merge on that history.
 * `missing_merges` are recorded Mandible merges newer than that baseline that
 * the base no longer contains, which means its history was rewritten.
 */
export interface ProtectedBaseAudit {
  status: "clean" | "unexpected" | "no_baseline" | "error";
  base_sha: string;
  baseline_sha: string | null;
  checked_commits: number;
  truncated: boolean;
  unexpected: ProtectedBaseAuditCommit[];
  missing_merges: ProtectedBaseAuditMissingMerge[];
  error: string | null;
  checked_at: number;
}

const BASE_AUDIT_KIND_NOUNS: Record<ProtectedBaseAuditCommitKind | "missing_merge", readonly [string, string]> = {
  unapproved_merge: ["Mandible merge without an approval", "Mandible merges without an approval"],
  known_signer: ["commit signed by a non-operator key", "commits signed by non-operator keys"],
  unknown_signer: ["commit signed by an unknown key", "commits signed by unknown keys"],
  invalid_signature: ["commit with an invalid signature", "commits with invalid signatures"],
  unsigned: ["unsigned commit", "unsigned commits"],
  missing_merge: ["recorded Mandible merge missing from the branch", "recorded Mandible merges missing from the branch"],
};

/** Counts of an audit's findings by kind, e.g. "3 Mandible merges without an approval, 1 unsigned commit". */
export function summarizeBaseAuditFindings(findings: Pick<ProtectedBaseAudit, "unexpected" | "missing_merges">): string {
  const counts = new Map<keyof typeof BASE_AUDIT_KIND_NOUNS, number>();
  for (const commit of findings.unexpected) counts.set(commit.kind, (counts.get(commit.kind) ?? 0) + 1);
  if (findings.missing_merges.length) counts.set("missing_merge", findings.missing_merges.length);
  return (Object.keys(BASE_AUDIT_KIND_NOUNS) as (keyof typeof BASE_AUDIT_KIND_NOUNS)[])
    .flatMap((kind) => {
      const count = counts.get(kind);
      return count ? [`${count} ${BASE_AUDIT_KIND_NOUNS[kind][count === 1 ? 0 : 1]}`] : [];
    })
    .join(", ");
}

export const REQUEST_CHANGE_REPORT_FILE_ROLE_PRECEDENCE = [
  "fixtures_data",
  "tests",
  "documentation",
  "configuration",
  "implementation",
  "other",
] as const;

export type RequestChangeFileRole =
  (typeof REQUEST_CHANGE_REPORT_FILE_ROLE_PRECEDENCE)[number];
export type RequestChangeFileType = "blob" | "symlink" | "gitlink" | "absent";
export type RequestChangeKind =
  | "added"
  | "deleted"
  | "modified"
  | "renamed"
  | "copied"
  | "type_changed";

export type RequestChangeFile = {
  old_path: string | null;
  new_path: string | null;
  change_kind: RequestChangeKind;
  file_type_before: RequestChangeFileType;
  file_type_after: RequestChangeFileType;
  additions: number | null;
  deletions: number | null;
  old_object?: GitFileObject | null;
  new_object?: GitFileObject | null;
  whitespace_only?: boolean;
  operator_edited?: boolean;
  review_format?: "markdown" | "lines";
  bytes_before: number | null;
  bytes_after: number | null;
  language: string;
  file_role: RequestChangeFileRole;
  generated: boolean;
  vendor: boolean;
};

export type GitFileObject = { mode: string; oid: string };

export type GitChangeFile = Pick<RequestChangeFile,
  "old_path" | "new_path" | "change_kind" | "additions" | "deletions" | "old_object" | "new_object" | "whitespace_only" | "operator_edited" | "review_format"
>;

export type DiffFileContents = { name: string; contents: string };

export type DiffFilePair =
  | { kind: "text"; before: DiffFileContents; after: DiffFileContents; operator_baseline?: string }
  | { kind: "binary" };

/**
 * Immutable server-captured inventory for a merge candidate or direct commit.
 * Null on an MandibleRequest means no inventory was captured.
 */
export type RequestChangeReport = {
  schema: "mandible-auth-change-report@1";
  classifier_version: "mandible-request-change-classifier@1" | "mandible-request-change-classifier@2";
  rules_version: "mandible-request-change-rules@1" | "mandible-request-change-rules@2";
  comparison: {
    base_sha: string;
    head_sha: string;
    merge_base_sha: string;
  };
  rename_similarity_percent: 50;
  totals: {
    files: number;
    additions: number;
    deletions: number;
    text_files: number;
    binary_files: number;
  };
  files: RequestChangeFile[];
};
/**
 * The staged request-action vocabulary, declared once as a value.
 *
 * `RequestActionKind` is derived from this array, so the runtime validator
 * (`request-actions.ts`) and the type cannot disagree about which kinds exist —
 * previously they were two hand-maintained lists in three files. The SQL
 * `CHECK(kind IN (...))` in `db-baseline.ts` is a fourth representation that
 * cannot import a TypeScript value; `test/request-action-kind-contract.test.ts`
 * pins it to this array instead.
 *
 * This module is deliberately dependency-light so the UI can import it.
 */
export const REQUEST_ACTION_KINDS = [
  "comment_add",
  "issue_close",
  "issue_keep_open",
  "worker_status_set",
  "tag_add",
  "tag_rm",
  "checkpoint_add",
  "link_add",
  "briefing_group_promote",
] as const;
export type RequestActionKind = (typeof REQUEST_ACTION_KINDS)[number];
/** Every kind a stored action may have. One that can no longer be staged stays readable, and is never applied. */
export const STORED_REQUEST_ACTION_KINDS = [...REQUEST_ACTION_KINDS, "preview_teardown"] as const;
export type StoredRequestActionKind = (typeof STORED_REQUEST_ACTION_KINDS)[number];
export type RequestActionState = "staged" | "applied" | "failed" | "skipped_stale" | "skipped_held" | "vetoed";

/** Issue 9395f25 — an issue a merge request lands, by short ref. */
export interface AccountedIssue {
  issue: string;
  issue_id: string;
  title: string;
}

/** Why an issue closes: named by the requester, finished by its worker, or fulfilled by a closing issue. */
export type ClosureReason = "closes_issue" | "done" | "fixed_by";

/**
 * Issue 9395f25 — what a merge request does to each issue it lands, computed
 * at submission. `closing` is in application order, children first. A held
 * issue with `closes_by` closes when the merge finds its holds released
 * (issue 2927dd8); `held` is in application order too.
 */
export interface IssueAccounting {
  closing: Array<AccountedIssue & { by: ClosureReason }>;
  kept_open: Array<AccountedIssue & { remainder: string }>;
  held: Array<AccountedIssue & {
    open_children: string[];
    unmerged_units: Array<{ id: string; branch: string | null }>;
    closes_by?: ClosureReason;
  }>;
}

/** What holds a held issue open, as one phrase. */
export function describeHolds(issue: IssueAccounting["held"][number]): string {
  const parts: string[] = [];
  if (issue.open_children.length > 0) parts.push(`open children ${issue.open_children.join(", ")}`);
  if (issue.unmerged_units.length > 0) {
    parts.push(`work the head does not contain (${issue.unmerged_units.map((unit) => `${unit.id.slice(0, 8)} on ${unit.branch ?? "no branch"}`).join(", ")})`);
  }
  return parts.join(" and ");
}

export type RequestActionInput = {
  kind: RequestActionKind;
  target_issue_ref: string;
  payload: Record<string, unknown>;
};

export type RequestAction = Omit<RequestActionInput, "kind"> & {
  kind: StoredRequestActionKind;
  request_origin?: import("./request-origin.js").RequestOrigin | null;
  id: string;
  request_id: string;
  ordinal: number;
  state: RequestActionState;
  target_digest: string | null;
  staged_at: number;
  updated_at: number;
  applied_at: number | null;
  outcome_detail: string | null;
};

/** A held handoff lock names the request whose self-update holds it, or null when the lock is unreadable. */
export type RequestPublicationBlocker =
  | { code: "runtime_handoff_lock"; message: string; owner_request_id: string | null }
  | { code: "ownership_conflict" | "unreadable_state" | "missing_definition" | "starting" | "checkout_not_ready"; message: string };

export type MandibleRequest = {
  id: string;
  session_id: string | null;
  type: RequestType;
  command: string;
  title: string;
  cwd: string | null;
  diff_summary: string | null;
  /** Authored Description; historical wire/storage name retained for signed evidence. */
  commit_message: string | null;
  /** A merge's authored Verification; null on non-merge and legacy merge rows. */
  verification?: string | null;
  /** A merge's authored Caveats, when it has any. */
  caveats?: string | null;
  /** SHA-256 of the exact Git message bytes of a merge, or null. */
  commit_message_digest?: string | null;
  spec_content: string | null;
  repo?: string;
  publication_blocker?: RequestPublicationBlocker | null;
  base_branch?: string;
  head_branch?: string;
  merge_head_sha?: string | null;
  merge_preflight_base_sha?: string | null;
  merge_preflight_queue_fingerprint?: string | null;
  merge_finalized_at?: number | null;
  change_report?: RequestChangeReport | null;
  files_changed?: number;
  additions?: number;
  deletions?: number;
  post_merge_handoff?: string | null;
  issue_references?: string[] | null;
  issue_closures?: string[] | null;
  issue_accounting?: IssueAccounting | null;
  issue_ids?: string[] | null;
  issues?: string[] | null;
  depends_on_ids?: string[];
  dependencies?: RequestDependencyProjection[];
  execution_mode: RequestExecutionMode;
  status: RequestStatus;
  created_at: number;
  updated_at: number;
  last_executed_at: number | null;
  approved_at: number | null;
  resolved_at: number | null;
  skipped_at: number | null;
  expires_at: number;
  exit_code: number | null;
  output: string;
  error: string | null;
  target_repo_root: string | null;
};

export type RequestOutputChunk = {
  request_id: string;
  stream: "stdout" | "stderr";
  text: string;
  timestamp: number;
};

export type WorkUnitKind = "solo" | "partition" | "integration";
export type WorkUnitState = "open" | "committed" | "resolved" | "abandoned";

export type WorkUnitAssignmentTarget =
  | { kind: "native"; agent_ref: string }
  | { kind: "alias"; session_id: string };

export type WorkUnitLegacyAssignmentTarget =
  | { kind: "native"; provider: ConversationSource; session_id: string }
  | { kind: "alias"; session_id: string };

export type WorkUnit = {
  id: string;
  issue_id: string;
  ledger_issue_id: string | null;
  repo_id: string;
  branch: string | null;
  parent_branch: string | null;
  kind: WorkUnitKind;
  state: WorkUnitState;
  assigned_session_id: string | null;
  assignment_target: WorkUnitAssignmentTarget | null;
  legacy_assignment_target: WorkUnitLegacyAssignmentTarget | null;
  execution_identity: { provider: string; agent_id: string | null; session_id: string | null } | null;
  provider: string | null;
  provider_session_id: string | null;
  worker_provider: string | null;
  worker_provider_session_id: string | null;
  created_at: number;
  activated_at: number | null;
  last_commit_at: number | null;
  resolved_at: number | null;
  request_id: string | null;
  owner_user_id: string | null;
  responsibility_session_id: string | null;
  custody_generation: number;
};

/**
 * Whether an agent is behind a session. `unknown` means a liveness check could
 * not complete; it never means "not live", so nothing may be cleared, archived,
 * or taken over behind it.
 */
export type LivenessState = "live" | "stopped" | "unknown";

/** A process Mandible can reach for this session: a `sessions` row. */
export interface SessionProcess {
  id: string;
  app: string;
  status: string;
  pid: number | null;
  task: string | null;
  agent_type: string | null;
  terminal: string | null;
  multiplexer: string | null;
  nav_session: string | null;
  nav_tab: string | null;
  nav_pane_id: string | null;
  worktree: string | null;
  created_at: string | null;
  ended_at: string | null;
  last_active: string | null;
  owner_user_id: string | null;
}

export const SESSION_EXECUTION_STATE_SCHEMA = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("unknown") }).strict(),
  z.object({ kind: z.literal("working") }).strict(),
  z.object({ kind: z.literal("stopped") }).strict(),
  z.object({ kind: z.literal("interrupted") }).strict(),
  z.object({ kind: z.literal("ended"), reason: z.string().nullable() }).strict(),
  z.object({ kind: z.literal("failure"), error: z.object({
    type: z.string().min(1).max(256).nullable(), message: z.string().nullable(),
    details: z.string().nullable(), data: z.record(z.string(), z.unknown()).nullable(),
  }).strict() }).strict(),
]);
export type SessionExecutionState = z.infer<typeof SESSION_EXECUTION_STATE_SCHEMA>;
export type ProviderFailure = Extract<SessionExecutionState, { kind: "failure" }>["error"];
export type SessionExecutionProvider = "claude" | "codex";
export type SessionExecutionSource = "claude_hook" | "claude_sdk_hook" | "codex_hook" | "codex_app_server";
export const SESSION_EXECUTION_OBSERVATION_SCHEMA = z.object({
  provider: z.enum(["claude", "codex"]),
  provider_session_id: z.string().min(1).max(256),
  source: z.enum(["claude_hook", "claude_sdk_hook", "codex_hook", "codex_app_server"]),
  controller_instance_id: z.string().min(1).nullable(),
  controller_generation: z.number().int().nonnegative().nullable(),
  state: SESSION_EXECUTION_STATE_SCHEMA,
  event: z.string().min(1).max(256),
  turn_id: z.string().min(1).max(256).nullable(),
  observed_at: z.number().int().nonnegative(),
}).strict();
export type SessionExecutionObservation = z.infer<typeof SESSION_EXECUTION_OBSERVATION_SCHEMA>;

export interface SessionSummary {
  /** The session's key: its provider session id when known (`sessionLinkKey`). */
  id: string;
  provider: string | null;
  provider_session_id: string | null;
  liveness: LivenessState;
  execution?: SessionExecutionObservation | null;
  /** The indexed conversation that records this session, when ingested. */
  conversation_id: string | null;
  title: string | null;
  /** The task its parent's spawn call named, when the session is a subagent whose provider records one. */
  task: string | null;
  /** The agent role or name: the process row's agent type, else the role its lineage marker declares, else the provider's agent name. */
  agent: string | null;
  cwd: string | null;
  branch: string | null;
  started_at: string | null;
  ended_at: string | null;
  last_activity: string | null;
  process: SessionProcess | null;
  /** The model of the session's conversation. */
  model: string | null;
  /** The reasoning effort of the conversation's latest turn, where its provider records one. */
  effort: string | null;
}

/** A session in a lineage listing: a child of `parent_id`, `depth` levels down. */
export interface SessionDescendant extends SessionSummary {
  parent_id: string;
  depth: number;
}

/** An issue the session or one of its descendants held a work unit for. */
export type SessionOverviewIssue = IssueStateFacts & {
  issue_id: string;
  short_id: string;
  title: string;
  kind: string;
  created_at: number;
  work_units: { id: string; repo_id: string; branch: string | null; kind: string; state: WorkUnitState; created_at: number }[];
};

/** A conversation forked from a session: a new session that started from a copy of its history. */
export type SessionOverviewFork = {
  id: string;
  title: string;
  started_at: string;
  /** As `SessionSummary.provider`; a fork has its origin's provider. */
  provider: string;
};

/**
 * `ask`: the user's move; `wait`: the agent waits on something Mandible does not track; `note`: for the user to keep in
 * mind; `rule`: the user's instruction for the work, in the user's words, in force until the user withdraws it.
 */
export const AGENDA_ITEM_KINDS = ["ask", "wait", "note", "rule"] as const;
export type AgendaItemKind = (typeof AGENDA_ITEM_KINDS)[number];

export const AGENDA_PROVIDERS = ["claude", "codex", "antigravity"] as const;

/** The session that writes to an agenda: a provider session, which a Claude subagent shares with its main thread. */
export type AgendaSession = { provider: (typeof AGENDA_PROVIDERS)[number]; provider_session_id: string };

/** Who acted on an agenda item: an agent, by its exact ref, or the user. */
export type AgendaActor = { kind: "agent"; agent_ref: string } | { kind: "user" };

/** A name an agenda is taken by: lowercase letters, digits, `.`, `_` and `-`, starting with a letter or digit. */
export const AGENDA_NAME = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "an agenda name is lowercase letters, digits, '.', '_' or '-'");

/**
 * The container agenda items belong to. A session writes to the agenda of its
 * latest attachment; the holder is the session whose latest attachment names
 * the agenda, most recent first, and is null when every session that took it
 * has since taken another. A named agenda outlives the runs that take it. A
 * signed agenda, which is named, accepts only submissions the user signed; the
 * property is fixed when the agenda is created.
 */
export type Agenda = {
  id: string;
  name: string | null;
  signed: boolean;
  holder: AgendaSession | null;
  created_at: number;
};

export type AgendaItemState =
  | { status: "open" }
  | { status: "closed"; outcome: string; closed_at: number; closed_by: AgendaActor };

/** A frozen review submission on one of an item's rounds. */
export type AgendaItemSubmission = { submission_id: string; round_id: string; ordinal: number; created_at: number };

/**
 * Where an item stands. An open item takes the first that applies: `rules`, a
 * rule; `orphaned`, its agenda has no name and no holder, or a holder that has
 * ended or is archived; `not_received`, a submission on it that no session has
 * received, or a hand-over to its holder that the holder has not received; `your_move`, an ask whose current text has no submission;
 * `waiting`, a wait, or an ask whose answer was received; `notes`, a note. A
 * closed item is `closed`.
 */
export const AGENDA_POSITIONS = ["rules", "orphaned", "not_received", "your_move", "waiting", "notes", "closed"] as const;
export type AgendaPosition = (typeof AGENDA_POSITIONS)[number];

/** The positions of open items that wait on the user, which the nav and the Chat tab count. */
export const AGENDA_ATTENTION_POSITIONS = ["orphaned", "not_received", "your_move"] as const satisfies readonly AgendaPosition[];

/** A place an item stood: an agenda and its number there. */
export type AgendaPlace = { agenda_id: string; ordinal: number };

/** One move of an item between agendas. */
export type AgendaItemMove = { item_id: string; from: AgendaPlace; to: AgendaPlace; moved_by: AgendaActor; moved_at: number };

/**
 * An entry an agent authors in an agenda, numbered within it. A move gives it
 * the next number of the agenda it moves to and keeps its id, text, author,
 * review rounds and submissions. The row holds only the current text; each
 * reviewed version is held by its review round.
 */
export type AgendaItem = {
  id: string;
  /** The shortest unique prefix of the id, at least 8 characters; `agenda-item:<short_id>` names the item. */
  short_id: string;
  agenda_id: string;
  ordinal: number;
  kind: AgendaItemKind;
  title: string;
  /** Markdown; an `ask` body may hold `mandible-briefing.v2` answer directives. */
  body: string;
  /** The body's answer directives, with offsets into the item's reviewed text (`agendaItemReviewText`). */
  directives: BriefingDirective[];
  /** Who added the item: an agent, by its exact ref, or the user, who adds only rules. */
  author: AgendaActor;
  created_at: number;
  updated_at: number;
  /** When the item was pinned, by the user or an agent; a pinned item comes first within its group. */
  pinned_at: number | null;
  state: AgendaItemState;
  /** The review round of the current title and body; it is stored once the user first reviews this version. */
  round_id: string;
  /** The latest submission on any of the item's rounds. */
  latest_submission: AgendaItemSubmission | null;
  position: AgendaPosition;
  /** The user's review of the item across its versions. */
  review: AgendaItemReview;
};

/** A comment or suggested replacement the user made on the current version of an item. */
export type AgendaItemAnnotation = {
  annotation_event_id: string;
  kind: "comment" | "suggest_replacement";
  /** Its range in the current reviewed text. */
  start_offset: number;
  end_offset: number;
  quote: string;
  body: string | null;
  replacement_text: string | null;
  created_at: number;
  /** Whether a submission holds it. */
  sent: boolean;
};

/** The user's current answer to one answer field of the item's current version. */
export type AgendaItemAnswer = { key: string; response_event_id: string; value: FeedbackResponseValue; sent: boolean };

/** A round whose effective annotations and answers differ from its latest submission: what a submit would send for it. */
export type AgendaReviewPending = { round_id: string; members: string[] };

export type AgendaItemReview = {
  /** The document binding of the current version's round. */
  binding_id: string;
  /** Annotations in effect on the current version, oldest first; an annotation is shown only on the text it was made on. */
  annotations: AgendaItemAnnotation[];
  answers: AgendaItemAnswer[];
  pending: AgendaReviewPending[];
  /** The earlier versions holding annotations in effect, oldest first, which the current text does not show. */
  earlier: Array<{ round_id: string; annotations: number }>;
};

/** One reviewed version of an item: a stored round's text, with the user's review of it. */
export type AgendaItemVersion = {
  round_id: string;
  /** The reviewed text, `# <title>\n\n<body>`. */
  text: string;
  /** Whether it is the item's current text. */
  current: boolean;
  annotations: AgendaItemAnnotation[];
  answers: AgendaItemAnswer[];
  /** When its latest submission was sent; null when none was. */
  submitted_at: number | null;
};

/** One frozen submission on an item, with what it held and how it is attested. */
export type AgendaItemSubmissionDetail = AgendaItemSubmission & {
  /** Whether the round is the item's current version. */
  current_version: boolean;
  /** Whether a session notice that carried it was delivered. */
  received: boolean;
  /** `signed` by the user's approval key, `unattested` (an unsigned checkpoint), or `invalid`; verified when read. */
  attestation: SubmissionAttestationView;
  answers: Array<{ key: string; value: FeedbackResponseValue }>;
  annotations: Array<Pick<AgendaItemAnnotation, "annotation_event_id" | "kind" | "quote" | "body" | "replacement_text">>;
};

const REVIEW_RANGE = { start_offset: z.number().int().nonnegative(), end_offset: z.number().int().positive(), quote: z.string().min(1) };

/** `POST /api/agenda/items/:item/annotations`: the user annotates a version of an item. */
export const AGENDA_ITEM_ANNOTATION_REQUEST = z.object({
  round_id: z.string().min(1),
  mutation: z.union([
    z.object({ operation: z.literal("retract"), annotation_event_id: z.string().min(1) }).strict(),
    z.object({ operation: z.literal("edit"), annotation_event_id: z.string().min(1), body: z.string().trim().min(1) }).strict(),
    z.object({ operation: z.literal("set"), kind: z.literal("comment"), ...REVIEW_RANGE, body: z.string().trim().min(1) }).strict(),
    z.object({ operation: z.literal("set"), kind: z.literal("suggest_replacement"), ...REVIEW_RANGE,
      body: z.string().trim().min(1).nullable(), replacement_text: z.string() }).strict(),
  ]),
}).strict();

export type AgendaItemAnnotationRequest = z.infer<typeof AGENDA_ITEM_ANNOTATION_REQUEST>;

/** `POST /api/agenda/items/:item/answers`: the user answers a field of the item's current version. */
export const AGENDA_ITEM_ANSWER_REQUEST = z.object({
  round_id: z.string().min(1),
  key: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
  mutation: z.discriminatedUnion("operation", [
    z.object({ operation: z.literal("set"), expected_response_event_id: z.string().min(1).nullable(), value: z.unknown() }).strict(),
    z.object({ operation: z.literal("retract"), expected_response_event_id: z.string().min(1) }).strict(),
  ]),
}).strict();

export type AgendaItemAnswerRequest = z.infer<typeof AGENDA_ITEM_ANSWER_REQUEST>;

/**
 * `POST /api/agenda/submit`: send every pending round, as the view showed them.
 * The rounds name their items; each item's holder gets one notice.
 */
export const AGENDA_SUBMIT_REQUEST = z.object({
  pending: z.array(z.object({ round_id: z.string().min(1), members: z.array(z.string().min(1)) }).strict()).min(1),
}).strict();

export type AgendaSubmitResponse = {
  submissions: Array<{ item_id: string; round_id: string; submission_id: string; ordinal: number }>;
};

export const AGENDA_ITEM_TITLE_MAX = 200;
export const AGENDA_ITEM_BODY_MAX = 64 * 1024;
const AGENDA_ITEM_TITLE = z.string().trim().min(1).max(AGENDA_ITEM_TITLE_MAX).refine((value) => !/[\r\n]/.test(value), "a title is one line");
const AGENDA_ITEM_BODY = z.string().max(AGENDA_ITEM_BODY_MAX);

const AGENDA_RULE_TEXT = z.string().trim().min(1).max(AGENDA_ITEM_BODY_MAX);

/**
 * `POST /api/agenda/items`, to the caller's agenda. An agent adds a rule only
 * by quoting the user: `quote` is the user's words, which become its body.
 */
export const AGENDA_ITEM_ADD_REQUEST = z.union([
  z.object({ kind: z.enum(["ask", "wait", "note"]), title: AGENDA_ITEM_TITLE, body: AGENDA_ITEM_BODY }).strict(),
  z.object({ kind: z.literal("rule"), title: AGENDA_ITEM_TITLE, quote: AGENDA_RULE_TEXT }).strict(),
]);
export type AgendaItemAddRequest = z.infer<typeof AGENDA_ITEM_ADD_REQUEST>;

/**
 * `POST /api/agenda/rules`: the user adds a rule to an agenda, named by its id
 * or by a session, whose agenda is created when it has none.
 */
export const AGENDA_RULE_ADD_REQUEST = z.union([
  z.object({ agenda_id: z.string().min(1), title: AGENDA_ITEM_TITLE, body: AGENDA_ITEM_BODY }).strict(),
  z.object({ session: z.string().trim().min(1), title: AGENDA_ITEM_TITLE, body: AGENDA_ITEM_BODY }).strict(),
]);
export type AgendaRuleAddRequest = z.infer<typeof AGENDA_RULE_ADD_REQUEST>;

/**
 * `PATCH /api/agenda/items/:item`: the fields to replace, at least one. An
 * agent edits only its own kinds, never a rule nor into one; the user edits
 * only a rule's title and body.
 */
export const AGENDA_ITEM_EDIT_REQUEST = z.object({
  kind: z.enum(AGENDA_ITEM_KINDS).optional(),
  title: AGENDA_ITEM_TITLE.optional(),
  body: AGENDA_ITEM_BODY.optional(),
}).strict().refine((edit) => edit.kind !== undefined || edit.title !== undefined || edit.body !== undefined, "an edit names a field");
export type AgendaItemEditRequest = z.infer<typeof AGENDA_ITEM_EDIT_REQUEST>;

/** `POST /api/agenda/items/:item/close`: an agent gives the outcome; the user's close records a fixed one. */
export const AGENDA_ITEM_CLOSE_REQUEST = z.object({
  outcome: z.string().trim().min(1).max(AGENDA_ITEM_TITLE_MAX * 5).optional(),
}).strict();

/**
 * `POST /api/agenda/take`: take an agenda, or move items into the caller's
 * agenda. Each target is an item ref (`agenda-item:<id>`), an agenda's name, or a
 * session ref, whose agenda is taken; `named` takes the agenda of that name,
 * creating it on first use, signed when `signed` is set. `signed` on an
 * existing agenda that is not signed is refused.
 */
export const AGENDA_TAKE_REQUEST = z.union([
  z.object({ targets: z.array(z.string().trim().min(1)).min(1) }).strict(),
  z.object({ named: AGENDA_NAME, signed: z.boolean().optional() }).strict(),
]);
export type AgendaTakeRequest = z.infer<typeof AGENDA_TAKE_REQUEST>;

/**
 * `POST /api/agenda/hand`: with items (numbers in the caller's agenda, or item
 * refs), move them to the agenda of the session `to`; without, make that
 * session the holder of the caller's agenda. The user hands items of any
 * agenda, by ref, and the session is woken with them.
 */
export const AGENDA_HAND_REQUEST = z.object({
  to: z.string().trim().min(1),
  items: z.array(z.string().trim().min(1)),
}).strict();
export type AgendaHandRequest = z.infer<typeof AGENDA_HAND_REQUEST>;

/** An item a take or hand moved: where it stood, and the item where it stands now. */
export type AgendaMovedItem = { from: AgendaPlace; item: AgendaItem };

/**
 * A take's or hand's result: the agenda the session now writes to, the agenda
 * a whole-agenda take or hand made it the holder of, and the items moved,
 * including the open items the taking session brought from the agenda it held.
 */
export type AgendaTransferResponse = {
  session: AgendaSession;
  agenda: Agenda;
  moved: AgendaMovedItem[];
  /** The rules in force on the agenda the session now writes to, which a take prints in full. */
  rules: AgendaItem[];
};

/** Refusals of an agenda write. */
export type AgendaItemError =
  | { code: "agent_identity_required"; error: string }
  | { code: "invalid_target"; error: string }
  | { code: "agenda_not_found"; error: string }
  | { code: "item_not_found"; error: string }
  | { code: "other_agenda"; error: string }
  | { code: "invalid_directives"; error: string }
  | { code: "item_state_conflict"; error: string }
  | { code: "user_required"; error: string }
  | { code: "invalid_answer"; error: string }
  | { code: "review_conflict"; error: string };

/**
 * `{ item }` for every item route; `GET` of one item adds its submissions and its moves, oldest first, and its reviewed
 * versions in the order they were first reviewed.
 */
export type AgendaItemResponse = {
  item: AgendaItem; submissions?: AgendaItemSubmissionDetail[]; moves?: AgendaItemMove[]; versions?: AgendaItemVersion[];
};

/** The session holding an item's agenda; `gone` when it has ended or its conversation is archived. */
export type AgendaHolderPresence = { session: AgendaSession; agent_ref: string; gone: boolean };

/** A project an agenda item is derived to belong to. */
export type AgendaItemProject = { id: string; project_key: string; display_name: string };

/** An item in the cross-session read, with where it stands. */
export type AgendaListedItem = AgendaItem & {
  agenda: { id: string; name: string | null; signed: boolean };
  holder: AgendaHolderPresence | null;
  /** The project of the latest session to take the item's agenda, from that session's conversation. */
  project: AgendaItemProject | null;
};

/**
 * `GET /api/agenda/items`: items across agendas, open items unless `closed=1`
 * asks for the closed ones instead, and the derived rows. With `session=<ref>`,
 * the items of every agenda the session held, and the derived rows of its family.
 */
export type AgendaItemsListing = {
  as_of: number;
  items: AgendaListedItem[];
  /** Requests awaiting the user's approval, oldest first. */
  approvals: SessionOverviewApproval[];
  /** Armed reminders, oldest first. */
  reminders: ManagedReminder[];
};

/** A request awaiting the user's approval, held by the session or a descendant. */
export type SessionOverviewApproval = {
  request_id: string;
  short_id: string;
  type: string;
  title: string;
  created_at: number;
  /** The exact agent ref responsible for the request. */
  responsibility_session_id: string;
};

/** `GET /api/sessions/:id/overview` for a ref naming one session. */
export type SessionOverview = {
  as_of: number;
  status: "resolved";
  session: SessionSummary;
  /** The overview page of this session. */
  url: string;
  /** The agenda the session writes to; null before its first item or take. */
  agenda: Agenda | null;
  /** Every item of the session's agenda, open first, each group by ordinal. */
  items: AgendaItem[];
  /** Requests awaiting the user's approval that the session or a descendant answers for, oldest first. */
  approvals: SessionOverviewApproval[];
  /** Armed reminders the session or a descendant created, oldest first. */
  reminders: ManagedReminder[];
  children: { items: SessionDescendant[]; truncated: boolean; depth_limit: number; count_limit: number };
  /** Issues with an open or committed work unit first, then the rest, each group by last activity, newest first. */
  issues: { items: SessionOverviewIssue[] };
  /** Conversations forked from this session that it did not spawn, oldest first. */
  forks: { items: SessionOverviewFork[] };
};

/**
 * Where a session's agenda stands on screen, from the pages connected to the daemon: `on_screen` when one shows
 * `/agenda` filtered to exactly that session (or Chat's Agenda tab for it) and is visible, `hidden` when one has it
 * open but is not visible, `absent` when none has it open.
 */
export type AgendaScreen = "on_screen" | "hidden" | "absent";

/** A session's agenda that holds items the user has not been shown: the items by ordinal, the page to show, and where it stands. */
export type AgendaNeedsShowing = {
  items: number[];
  url: string;
  screen: Exclude<AgendaScreen, "on_screen">;
  /** The line `mandible agenda` and the turn-end check print. */
  line: string;
};

/** `GET /api/agenda` and `POST /api/agenda/review`: the caller's overview, and whether its agenda needs showing; null for a subagent. */
export type AgendaReview = SessionOverview & { needs_showing: AgendaNeedsShowing | null };

/**
 * What a page reports over `/api/agenda/presence`, at connect and whenever either changes: the session refs, as the
 * `session` route parameter gives them, whose agenda it shows, and whether the document is visible.
 */
export const AGENDA_PRESENCE_REPORT = z.object({
  sessions: z.array(z.string().trim().min(1)).max(8),
  visible: z.boolean(),
}).strict();
export type AgendaPresenceReport = z.infer<typeof AGENDA_PRESENCE_REPORT>;

/** The path of the WebSocket a page reports its agenda presence over. */
export const AGENDA_PRESENCE_PATH = "/api/agenda/presence";

/** `GET /api/sessions/:id/overview` for a prefix naming several sessions. */
export type SessionOverviewAmbiguous = {
  as_of: number;
  status: "ambiguous";
  truncated: boolean;
  candidates: SessionSummary[];
};

export type WorkUnitLiveness = {
  state: LivenessState;
  agent_session_id: string | null;
  agent_status: string | null;
  is_processing: boolean;
  last_activity: number | null;
};

export type WorkUnitWithLiveness = WorkUnit & {
  liveness: WorkUnitLiveness;
};

/**
 * A work unit as the work-unit routes return it. Liveness answers whether an
 * agent is working the unit, so it is derived only while the unit is open or
 * committed; a resolved or abandoned unit has no work in progress to report.
 */
export type WorkUnitView =
  | (WorkUnitWithLiveness & { state: "open" | "committed" })
  | (WorkUnit & { state: "resolved" | "abandoned" });

export type {
  AcceptedConversationSubmission,
  ControllerOwnership,
  ControllerState,
  ConversationContinuationCapability,
  ConversationControlError,
  ConversationControlOperation,
  ConversationRuntimeOptions,
  ConversationControlSnapshot,
  ConversationSubmitRequest,
  ProviderAdapterCapabilities,
  ProviderAdapterEvent,
  ProviderAdapterMode,
  ProviderDeliveryReceipt,
  ProviderLiveProjection,
  TurnState,
} from "./conversation-control/types.js";

export type {
  ConversationSpawnError,
  ConversationSpawnProvider,
  ConversationSpawnReceipt,
  ConversationSpawnRequest,
  ConversationSpawnState,
} from "./conversation-spawn/types.js";


export type StoredConversationBlock = {
  id: string;
  conversation_id: string;
  type: BlockType;
  role: Role;
  content: string;
  position: number;
  timestamp: string | null;
  parent_id: string | null;
  metadata_json: string;
  dag_uuid?: string | null;
  dag_parent_uuid?: string | null;
  /** False when a display projection intentionally omits large block details. */
  details_loaded?: boolean;
};

export type ConversationExternalNavigation =
  | {
      kind: "codex-desktop-task";
      provider_session_id: string;
      label: "Open in Codex";
    }
  | {
      kind: "claude-native-background";
      provider_session_id: string;
      session_id: string;
      terminal: "iterm";
      label: "Go to terminal";
    };

export type Conversation = Partial<import("./conversations/retention-contract.js").RetentionNativeProjection> & {
  identity_aliases?: string[];
  id: string;
  source: ConversationSource;
  /** The transcript's current path; null while a created chat has none. */
  source_path: string | null;
  title: string;
  summary: string | null;
  started_at: string;
  ended_at: string | null;
  block_count: number;
  session_id: string;
  project_path: string | null;
  cwd: string | null;
  branch: string | null;
  model: string | null;
  cli_version: string | null;
  is_sidechain: boolean;
  agent_id: string | null;
  starred: boolean;
  archived_at?: number | null;
  tags: string[];
  notes: string | null;
  parent_conversation_id: string | null;
  children_count: number;
  /**
   * Server-projected exact navigation. Absence means that no external action
   * was proven for this conversation; clients must not infer one from source.
   */
  external_navigation?: ConversationExternalNavigation;
};

export type ConversationChild = {
  id: string;
  title: string;
  block_count: number;
  started_at: string;
  ended_at: string | null;
  source: string;
  model: string | null;
  agent_id: string | null;
  is_sidechain: boolean;
  status: "active" | "finished";
  duration_seconds: number | null;
};

export type ConversationParent = {
  id: string;
  title: string;
};

export type ConversationPositionTargetKind = "initial" | "latest" | "position" | "block" | "turn";

export type ConversationPositionTarget = {
  kind: ConversationPositionTargetKind;
  requested_value: string | number | null;
  position: number | null;
  block_id: string | null;
  turn_id: string | null;
};

export type ConversationSourceSnapshot = {
  position_space_id: string | null;
  publication_revision: number;
  source_version_id: string | null;
};

export type PositionSpaceChanged = { code: 'position_space_changed'; position_space_id: string | null };

export type ConversationPositionWindow = ConversationSourceSnapshot & {
  display_context: import('./conversations/display-context.js').ConversationDisplayContext;
  reading_context: import("./conversations/reading-context.js").ConversationReadingContext;
  conversation: Conversation;
  body_source: "source";
  source_version_id: string | null;
  children: ConversationChild[];
  parent: ConversationParent | null;
  /** The conversation of the session this one was forked from, when that session is indexed. */
  forked_from: ConversationParent | null;
  revision: number;
  total: number;
  target: ConversationPositionTarget;
  window: {
    start_position: number | null;
    end_position: number | null;
    has_before: boolean;
    has_after: boolean;
    after_count: number;
    limit: number;
  };
  blocks: StoredConversationBlock[];
};

export type ConversationMetadata = ConversationSourceSnapshot & Pick<ConversationPositionWindow,'conversation'|'children'|'parent'|'forked_from'|'total'|'target'> & {projection:'metadata'};

export type ConversationStructure = ConversationSourceSnapshot & {
  conversation_id: string;
  source_version_id: string | null;
  total: number;
  rows: Array<{
    id: string;
    position: number;
    type: string;
    role: string;
    parent_position: number | null;
    record_offset: number | null;
    record_length: number;
  }>;
};

export type WorkflowRunStatus = "pending" | "running" | "completed" | "failed" | "warning";
export type WorkflowWorkerStatus = "pending" | "running" | "completed" | "failed" | "warning";

export type WorkflowWarning = {
  code: string;
  message: string;
  path?: string;
};

export type WorkflowPhase = {
  id: string;
  workflow_id: string;
  phase_index: number;
  title: string;
  status: WorkflowRunStatus;
  worker_count: number;
  completed_count: number;
};

export type WorkflowWorker = {
  id: string;
  workflow_id: string;
  phase_id: string | null;
  worker_index: number;
  agent_id: string | null;
  label: string;
  status: WorkflowWorkerStatus;
  model: string | null;
  queued_at: number | null;
  started_at: number | null;
  last_progress_at: number | null;
  completed_at: number | null;
  duration_ms: number | null;
  tokens: number | null;
  tool_calls: number | null;
  last_tool_name: string | null;
  last_tool_summary: string | null;
  prompt_preview: string | null;
  result_preview: string | null;
  transcript_path: string | null;
  conversation_id: string | null;
  warnings: WorkflowWarning[];
};

export type WorkflowRun = {
  id: string;
  provider: "claude_code";
  provider_run_id: string;
  session_id: string;
  project_path: string | null;
  summary_path: string;
  script_path: string | null;
  workflow_name: string;
  status: WorkflowRunStatus;
  started_at: number | null;
  updated_at: number | null;
  completed_at: number | null;
  duration_ms: number | null;
  total_tokens: number | null;
  total_tool_calls: number | null;
  agent_count: number;
  completed_workers: number;
  total_workers: number;
  format_version: string;
  warnings: WorkflowWarning[];
  phases: WorkflowPhase[];
  workers: WorkflowWorker[];
};

export type WorkflowListResponse = { workflows: WorkflowRun[] };
export type WorkflowResponse = { workflow: WorkflowRun };

export type ArtifactAliasResolutionStatus = "resolved" | "unresolved" | "ambiguous" | "unsupported";

export type ArtifactAliasRecord = {
  id: string;
  blob_id: string | null;
  /** Historical HTTP projection; internal aliases carry blob_id. */
  artifact_id?: string | null;
  scheme: string;
  alias: string;
  normalized_ref: string;
  locator: Record<string, unknown>;
  resolution_status: ArtifactAliasResolutionStatus;
  source: string;
  created_at: number;
  updated_at: number;
};

export type ArtifactLinkRecord = {
  id: string;
  artifact_id: string;
  entity_type: string;
  entity_id: string;
  link_type: string;
  role: string | null;
  repo_id: string | null;
  provider_id: string | null;
  source: string;
  metadata: Record<string, unknown>;
  // Typed-link columns (migration v89, issue 10960ea). Canonical name is
  // `link_kind` (not `link_mode`). `pinned` (default) names one immutable
  // artifact version; `living` tracks a series head via `series_id`/`series_ref`
  // (both null for pinned links).
  link_kind: "pinned" | "living";
  series_id: string | null;
  series_ref: string | null;
  created_at: number;
  updated_at: number;
};

export type ArtifactRecord = {
  id: string;
  algorithm: string;
  content_hash: string;
  uri: string;
  media_type: string | null;
  role: string | null;
  size_bytes: number;
  provider_id: string | null;
  manifest_id: string | null;
  metadata: Record<string, unknown>;
  pinned: boolean;
  custody_mode: "git" | "managed" | null;
  home_repo_id: string | null;
  repo_locator: Record<string, unknown>;
  availability: "present" | "missing" | "stale" | "unchecked" | "remote_only" | "pinned";
  retention: Record<string, unknown>;
  reference: Record<string, unknown>;
  created_at: number;
  alias_schemes?: string[];
  aliases?: ArtifactAliasRecord[];
  links?: ArtifactLinkRecord[];
};

export type ArtifactIdentitySourceKind =
  | "tracked_repo"
  | "local_only"
  | "managed"
  | "external"
  | "mixed";

export type ArtifactBlobRecord = {
  id: string;
  algorithm: string;
  content_hash: string;
  storage_uri: string | null;
  media_type: string | null;
  role: string | null;
  size_bytes: number;
  provider_id: string | null;
  manifest_id: string | null;
  metadata: Record<string, unknown>;
  created_at: number;
};

export type ArtifactIdentityRecord = {
  id: string;
  identity_key: string;
  source_kind: ArtifactIdentitySourceKind;
  title: string | null;
  source_project_id: string | null;
  source_repo_id: string | null;
  logical_name: string | null;
  source_path: string | null;
  latest_version_id: string | null;
  version_count: number;
  metadata: Record<string, unknown>;
  created_at: number;
  updated_at: number;
};

export type CanonicalArtifactVersionRecord = {
  id: string;
  artifact_id: string;
  version_no: number;
  blob_id: string;
  source_kind: Exclude<ArtifactIdentitySourceKind, "mixed">;
  content_hash: string;
  source_project_id: string | null;
  repo_path: string | null;
  commit_sha: string | null;
  observed_path: string | null;
  parent_version_id: string | null;
  custody_mode: "git" | "managed";
  label: string | null;
  note: string | null;
  metadata: Record<string, unknown>;
  created_at: number;
};

export type Artifact = ArtifactIdentityRecord;
export type ArtifactVersion = CanonicalArtifactVersionRecord;

export type ProjectArtifactAssociationRecord = {
  id: string;
  project_id: string;
  target_type: "artifact" | "artifact_version";
  target_id: string;
  association_kind: "associated" | "canonical";
  role: string;
  title: string | null;
  description: string | null;
  rank: number | null;
  status: "active" | "superseded" | "archived";
  source: "user" | "agent_explicit" | "space_rule" | "migration" | "system";
  source_ref_type: string | null;
  source_ref_id: string | null;
  metadata: Record<string, unknown>;
  created_at: number;
  updated_at: number;
};

export type ProjectArtifactAssociation = ProjectArtifactAssociationRecord;

export type ArtifactVersionSourceKind = "tracked_repo" | "local_only" | "managed";
export type ArtifactSeriesSourceKind = ArtifactVersionSourceKind | "mixed";

export type ArtifactSeriesRecord = {
  id: string;
  series_key: string;
  source_kind: ArtifactSeriesSourceKind;
  title: string | null;
  repo_id: string | null;
  logical_name: string | null;
  latest_version_id: string | null;
  version_count: number;
  metadata: Record<string, unknown>;
  created_at: number;
  updated_at: number;
};

export type ArtifactVersionRecord = {
  id: string;
  series_id: string;
  artifact_id: string;
  version_no: number;
  parent_version_id: string | null;
  source_kind: ArtifactVersionSourceKind;
  content_hash: string;
  commit_sha: string | null;
  repo_path: string | null;
  observed_path: string | null;
  custody_mode: string | null;
  label: string | null;
  note: string | null;
  metadata: Record<string, unknown>;
  created_at: number;
};

/** An artifact's current text at its protected head; `version_id` is the newest version with its content, if any. */
export type ArtifactHistoryCurrent = { commit: string; blob: string; version_id: string | null };

export type CanonicalArtifactTargetType = "artifact" | "artifact_version" | "artifact_blob";
export type ArtifactIdentityKind = "logical" | "pinned-version" | "blob";
export type ArtifactRequestedKind = ArtifactIdentityKind | "alias" | "series" | "unknown";

interface ArtifactIdentityBase {
  ref: string;
  scheme: string;
  normalized_ref: string;
  warnings: string[];
  alias: ArtifactAliasRecord | null;
}

export type ResolvedArtifactIdentity = ArtifactIdentityBase & { status: "resolved" } & (
  | { kind: "logical"; target_type: "artifact"; target_id: string;
      logical_artifact: ArtifactIdentityRecord } & (
      | { artifact_version: CanonicalArtifactVersionRecord; artifact_blob: ArtifactBlobRecord }
      | { artifact_version: null; artifact_blob: null })
  | { kind: "pinned-version"; target_type: "artifact_version"; target_id: string;
      logical_artifact: ArtifactIdentityRecord; artifact_version: CanonicalArtifactVersionRecord;
      artifact_blob: ArtifactBlobRecord }
  | { kind: "blob"; target_type: "artifact_blob"; target_id: string;
      logical_artifact: null; artifact_version: null; artifact_blob: ArtifactBlobRecord }
);

/** A target an ambiguous artifact ref could name. */
export type ArtifactIdentityCandidate = { target_type: CanonicalArtifactTargetType; id: string };

export interface FailedArtifactIdentity extends ArtifactIdentityBase {
  status: "unresolved" | "ambiguous" | "unsupported";
  kind: "unresolved" | "ambiguous" | "unsupported";
  requested_kind: ArtifactRequestedKind;
  target_type: CanonicalArtifactTargetType | null;
  target_id: null;
  logical_artifact: ArtifactIdentityRecord | null;
  artifact_version: null;
  artifact_blob: null;
  candidates: ArtifactIdentityCandidate[];
}

export type ArtifactIdentityResolution = ResolvedArtifactIdentity | FailedArtifactIdentity;

export type ArtifactCustody =
  | { kind: "git"; project_id: string; commit: string; path: string; hash: string }
  | { kind: "managed"; storage_uri: string; hash: string };

export interface ArtifactMaterializationTarget {
  id: string;
  version_id: string | null;
  blob: ArtifactBlobRecord;
  custody: ArtifactCustody;
  metadata: Record<string, unknown>;
}

export type ArtifactMaterializationError = {
  code: "unknown_reference" | "unavailable_material" | "ambiguous_source" | "invalid_custody" | "hash_mismatch" | "size_limit";
  message: string;
};
export type ArtifactMaterializationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ArtifactMaterializationError };

/** Provider HTTP projection retained for historical and external consumers. */
export type ArtifactResolveResult = ArtifactIdentityResolution & {
  artifact: ArtifactRecord | null;
  series: ArtifactSeriesRecord | null;
  version: ArtifactVersionRecord | null;
};

export type ArtifactSeriesSummary = {
  id: string;
  ref: string;
  series_key: string;
  source_kind: ArtifactSeriesSourceKind;
  title: string | null;
  repo_id: string | null;
  logical_name: string | null;
  latest_version_id: string | null;
  version_count: number;
  metadata: Record<string, unknown>;
  created_at: number;
  updated_at: number;
  latest_version: ArtifactVersionRecord | null;
  latest_artifact: ArtifactRecord | null;
  links: ArtifactLinkRecord[];
  /** Every project the logical Artifact belongs to; it may have none or several. */
  project_ids: string[];
} & TaggedRow;

export type ArtifactDraftRecord = {
  standing_notes?: import("./feedback/review-types.js").ArtifactDraftStandingNote[];
  id: string;
  series_id: string;
  base_version_id: string;
  base_version_no: number;
  latest_version_id: string | null;
  latest_version_no: number | null;
  stale: boolean;
  content: string;
  media_type: string | null;
  label: string | null;
  note: string | null;
  metadata: Record<string, unknown>;
  created_at: number;
  updated_at: number;
};

export type ArtifactVersionWriteResult = Extract<ResolvedArtifactIdentity, { kind: "pinned-version" }> & {
  created: boolean;
};
export type ArtifactDraftWriteResult = { draft: ArtifactDraftRecord; result: ArtifactVersionWriteResult };

export type ArtifactVersionRecordResult = ArtifactVersionWriteResult & {
  series: ArtifactSeriesRecord;
  version: ArtifactVersionRecord;
  artifact: ArtifactRecord;
  created: boolean;
  warnings: string[];
};

export type ArtifactDraftPublishResult = {
  draft: ArtifactDraftRecord;
  result: ArtifactVersionRecordResult;
};

// ---------------------------------------------------------------------------
// Spaces (umbrella de56ffa) — shared records, request/response envelopes, and
// the seed/block/export contract surface.
//
// These types mirror the FROZEN C2 route shapes (`src/routes/spaces.ts` over
// `src/ledger/spaces.ts`). They are declared structurally here, in the
// dependency-light shared module, so daemon route code and browser UI code can
// import one contract without pulling the ledger storage layer into the bundle.
//
// The backend record types in `src/ledger/spaces.ts` are the source of truth;
// the record shapes below are kept structurally identical to them and are
// compile-checked against that module by the contract tests. The `SpaceBlock`
// (C11) and `SpaceExport` (C13a) records mirror the planned `space_blocks` /
// `space_exports` schemas (docs/spaces UMBRELLA-PLAN §3.5 and
// DOCUMENT-CUSTODY-DESIGN §2.1); those routes are added by later children and
// MUST consume these types rather than re-declaring them.
// ---------------------------------------------------------------------------

/** Space-level renderer. `document` is only valid at the Space level (occurrences use the narrower {@link SpaceOccurrenceRenderer}). */
export type SpaceRenderer = 'canvas' | 'document' | 'board' | 'collection';
/** Occurrence-level renderer. `document` is intentionally excluded — document structure lives in {@link SpaceBlock}, not occurrences. */
export type SpaceOccurrenceRenderer = 'canvas' | 'board' | 'collection';
export type SpaceItemRefType = 'issue' | 'comment' | 'artifact' | 'external_ref' | 'space';

export const SPACE_RENDERERS: readonly SpaceRenderer[] = ['canvas', 'document', 'board', 'collection'];
export const SPACE_OCCURRENCE_RENDERERS: readonly SpaceOccurrenceRenderer[] = ['canvas', 'board', 'collection'];
export const SPACE_ITEM_REF_TYPES: readonly SpaceItemRefType[] = ['issue', 'comment', 'artifact', 'external_ref', 'space'];

export type Space = {
  id: string;
  /** Owning project, or `null` for a top-level / global Space (issue 812df41). */
  project_id: string | null;
  title: string;
  default_renderer: SpaceRenderer;
  description: string | null;
  metadata: Record<string, unknown>;
  created_at: number;
  updated_at: number;
};

export type SpaceItem = {
  id: string;
  space_id: string;
  ref_type: SpaceItemRefType;
  ref_id: string;
  ref_uri: string | null;
  title: string | null;
  metadata: Record<string, unknown>;
  created_at: number;
  updated_at: number;
};

export type SpaceOccurrence = {
  id: string;
  space_id: string;
  item_id: string | null;
  renderer: SpaceOccurrenceRenderer;
  parent_id: string | null;
  x: number | null;
  y: number | null;
  width: number | null;
  height: number | null;
  z_index: number | null;
  sort_key: string | null;
  section_id: string | null;
  note: string | null;
  metadata: Record<string, unknown>;
  created_at: number;
  updated_at: number;
};

export type SpaceEdge = {
  id: string;
  space_id: string;
  source: string;
  target: string;
  label: string | null;
  style: string | null;
  metadata: Record<string, unknown>;
  created_at: number;
  updated_at: number;
};

/** A compatibility block projected from the saved Space Markdown. */
export type SpaceBlockType = import("./spaces/serialize.js").BlockType;

export type SpaceBlock = {
  id: string;
  space_id: string;
  parent_id: string | null;
  block_type: SpaceBlockType;
  item_id: string | null;
  /** Resolvable placeholder snapshot; non-null whenever `item_id` is set. */
  item_snapshot: Record<string, unknown> | null;
  sort_key: string;
  markdown: string | null;
  metadata: Record<string, unknown>;
  created_at: number;
  updated_at: number;
};

/**
 * Mutable export-tracking record (C13a `space_exports`). Mirrors the planned
 * schema at docs/spaces/DOCUMENT-CUSTODY-DESIGN.md §2.1. `authority` records who
 * owns the bytes; `status` is the drift state computed against live repo state.
 */
export type SpaceExportAuthority = 'mandible' | 'repo';
export type SpaceExportStatus = 'clean' | 'stale' | 'repo_changed' | 'worktree_dirty' | 'conflict';

export type SpaceExport = {
  id: string;
  space_id: string;
  /** References `ledger_project_checkouts.id` (the backed-up project-checkout identity), NOT `work_repos.id`. */
  repo_id: string;
  branch: string;
  path: string;
  authority: SpaceExportAuthority;
  status: SpaceExportStatus;
  last_export_artifact_id: string | null;
  pre_export_snapshot_artifact_id: string | null;
  last_export_commit: string | null;
  last_export_blob_sha: string | null;
  last_export_content_sha256: string | null;
  last_seen_commit: string | null;
  last_seen_content_sha256: string | null;
  created_at: number;
  updated_at: number;
};

// --- request bodies ---------------------------------------------------------

export type CreateSpaceRequest = {
  /** Owning project. Omit or pass `null` to create a top-level / global Space (issue 812df41). */
  project_id?: string | null;
  title: string;
  default_renderer?: SpaceRenderer;
  description?: string | null;
  metadata?: Record<string, unknown>;
};

export type UpdateSpaceRequest = {
  title?: string;
  default_renderer?: SpaceRenderer;
  description?: string | null;
  metadata?: Record<string, unknown>;
};

export type AddSpaceItemRequest = {
  ref_type: SpaceItemRefType;
  ref_id: string;
  ref_uri?: string | null;
  title?: string | null;
  metadata?: Record<string, unknown>;
};

export type UpdateSpaceItemRequest = {
  ref_uri?: string | null;
  title?: string | null;
  metadata?: Record<string, unknown>;
};

export type SpaceOccurrenceInput = {
  item_id?: string | null;
  renderer?: SpaceOccurrenceRenderer;
  parent_id?: string | null;
  x?: number | null;
  y?: number | null;
  width?: number | null;
  height?: number | null;
  z_index?: number | null;
  sort_key?: string | null;
  section_id?: string | null;
  note?: string | null;
  metadata?: Record<string, unknown>;
};

export type CreateSpaceOccurrenceRequest = SpaceOccurrenceInput;
export type UpdateSpaceOccurrenceRequest = SpaceOccurrenceInput;

/** One entry in a batch occurrence write; an `id` matching an existing occurrence updates it, otherwise it is created. */
export type BatchSpaceOccurrenceEntry = SpaceOccurrenceInput & { id?: string };

export type BatchSpaceOccurrenceRequest = {
  occurrences: BatchSpaceOccurrenceEntry[];
};

export type CreateSpaceEdgeRequest = {
  source: string;
  target: string;
  label?: string | null;
  style?: string | null;
  metadata?: Record<string, unknown>;
};

export type UpdateSpaceEdgeRequest = {
  source?: string;
  target?: string;
  label?: string | null;
  style?: string | null;
  metadata?: Record<string, unknown>;
};

/**
 * Seed request. The C2 route accepts the predicate under either `predicate` or
 * the legacy `scope` alias; the client helper sends `predicate`. The predicate
 * is the shared Timeline issue-predicate AST (`TimelineIssuePredicate`), kept as
 * an opaque object here so this contract module stays dependency-light.
 */
export type SeedSpaceRequest = {
  predicate: Record<string, unknown>;
  with_shelf_occurrences?: boolean;
  include_artifacts?: boolean;
};

// --- response envelopes -----------------------------------------------------

export type SpaceListResponse = { spaces: Space[] };

/**
 * One group in the grouped Spaces list (issue 812df41): a project (with id,
 * stable key, and name) or the top-level / global bucket (`project_id: null`,
 * `project_name: null`). `project_key` is the stable registry slug from
 * `ledger_projects.project_key` (null for the top-level group and for unresolvable
 * project rows). `project_name` is already disambiguated by the backend when
 * two project rows share the same `display_name` (issue 6fdd924).
 */
export type SpaceGroup = {
  project_id: string | null;
  /** Stable registry slug from `ledger_projects.project_key`, or null. */
  project_key: string | null;
  project_name: string | null;
  spaces: Array<Space & TaggedRow>;
};

/**
 * Grouped Spaces list response (`GET /api/spaces` with no `project_id`/`scope`,
 * issue 812df41). `groups` is the top-level group first (when non-empty) then one
 * group per owning project. `spaces` is every Space flattened across the groups so
 * existing flat-list callers keep working.
 */
export type SpaceGroupedListResponse = { groups: SpaceGroup[]; spaces: Array<Space & TaggedRow> };
export type SpaceResponse = { space: Space };
export type DeleteSpaceResponse = { ok: true; id: string };

export type AddSpaceItemResponse = {
  item: SpaceItem;
  created: boolean;
  already_present: boolean;
};
export type SpaceItemResponse = { item: SpaceItem };
export type DeleteSpaceItemResponse = { ok: true; id: string };

export type SpaceOccurrenceResponse = { occurrence: SpaceOccurrence };
export type DeleteSpaceOccurrenceResponse = { ok: true; id: string };
export type BatchSpaceOccurrenceResponse = {
  occurrences: SpaceOccurrence[];
  created: number;
  updated: number;
};

export type SpaceEdgeResponse = { edge: SpaceEdge };
export type DeleteSpaceEdgeResponse = { ok: true; id: string };

/** One diagnostic emitted by predicate evaluation during seeding (opaque shape mirroring `TimelineDiagnostic`). */
export type SpaceSeedDiagnostic = Record<string, unknown>;

export type SeedSpaceResult = {
  matched_issue_ids: string[];
  items: SpaceItem[];
  items_created: number;
  items_existing: number;
  occurrences: SpaceOccurrence[];
  diagnostics: SpaceSeedDiagnostic[];
};

/** Read-only fact packet for a Space (items/occurrences/edges) as returned by `loadSpaceFactPacket`. */
export type SpaceFactPacket = {
  space: Space;
  items: SpaceItem[];
  occurrences: SpaceOccurrence[];
  edges: SpaceEdge[];
};

// --- issue state facts -------------------------------------------------------

/** Direct children of an issue: `closed` counts every resolution; `claimed` counts open children that are claimed. */
export interface IssueChildProgress { total: number; closed: number; claimed: number }

/** What an issue's state mark shows, carried by every projection that shows one. */
export interface IssueStateFacts {
  status: LedgerIssueStatus;
  resolution: LedgerIssueResolution | null;
  /** The issue has a work unit in state open or committed. */
  claimed: boolean;
  /** Null when the issue has no children; otherwise total >= 1. */
  children: IssueChildProgress | null;
}

// --- unified ref resolver ---------------------------------------------------

export type ResolverRefKind = 'issue' | 'comment' | 'request' | 'briefing' | 'artifact' | 'agenda-item' | 'mandible' | 'repo' | 'submission' | 'unknown';

/** One candidate of an ambiguous ref: its shortest unambiguous ref, which opens it at `/<kind>/<ref>`. */
/**
 * One candidate of an ambiguous ref, with the facets its kind's list row shows
 * so a reader can tell same-prefix candidates apart.
 */
export type ResolverMatch = { ref: string; title: string | null; updated_at: number } & (
  | ({ kind: "issue"; project: string | null } & IssueStateFacts)
  | { kind: "request"; repo: string | null; type: string | null; status: string }
  | { kind: "artifact"; role: string | null }
  | { kind: "briefing" }
  | { kind: "agenda-item"; item_kind: AgendaItemKind; status: AgendaItemState["status"] }
);

export const RESOLVER_MATCH_LIMIT = 50;

type ResolverResultBase = { ref: string; kind: ResolverRefKind; detail?: Record<string, unknown> | null };

export type ResolverResult = ResolverResultBase & (
  | { status: "resolved"; entity: Record<string, unknown> }
  | { status: "not_found"; entity: null; error?: string }
  /** The most recently updated candidates, at most `RESOLVER_MATCH_LIMIT`, of `total`. */
  | { status: "ambiguous"; entity: null; matches: ResolverMatch[]; total: number }
);

export type ResolveRefResponse = { resolution: ResolverResult };

// --- Briefings: logical identity -> immutable artifact-backed rounds ---------

export type FeedbackResponseType = "verdict" | "single_choice" | "multi_choice" | "short_text" | "long_text" | "rating" | "text_variant";
export type FeedbackVerdictValue = { verdict: "keep" | "dismiss" };
export type FeedbackShortTextValue = { text: string };
export type FeedbackLongTextValue = { text: string };
export type FeedbackSingleChoiceValue = { option_key: string };
export type FeedbackMultiChoiceValue = { option_keys: string[] };
export type FeedbackRatingValue = { rating: number };
export type FeedbackTextVariantValue = { option_key: string };
export type FeedbackResponseValue = FeedbackVerdictValue | FeedbackShortTextValue | FeedbackLongTextValue
  | FeedbackSingleChoiceValue | FeedbackMultiChoiceValue | FeedbackRatingValue | FeedbackTextVariantValue;

export const BRIEFING_RUN_SCHEMA = "mandible-briefing-run@1" as const;
export type BriefingRunSourceHealth = {
  source: string;
  status: "healthy" | "degraded" | "unavailable";
  detail: string | null;
  observed_at: number;
};
export type BriefingRunRequest = {
  schema: typeof BRIEFING_RUN_SCHEMA;
  briefing_key: string;
  title: string;
  description?: string | null;
  task_identity: string;
  run_id: string;
  run_key: string;
  responder_user_ids: string[];
  evidence: { series_ref: string; version: number; digest: string };
  source_health: BriefingRunSourceHealth;
  document: { markdown: string } | null;
  quiet_reason: string | null;
  occurrences: Array<{ directive_key: string; evidence_digest: string; occurred_at: number; metadata: Record<string, unknown> }>;
};
export type BriefingRunReceipt = {
  receipt_id: string;
  briefing_id: string;
  run_id: string;
  round_id: string | null;
  artifact_version_id: string | null;
  quiet: boolean;
};
export type CreateBriefingFromArtifactVersionRequest = {
  artifact_version_ref: string;
  title: string;
  description?: string | null;
};
export type BriefingListEntry = {
  id: string;
  briefing_key: string;
  logical_artifact_id: string | null;
  /** The projects of the Briefing's logical Artifact; none when it has no Artifact or the Artifact no project. */
  project_ids: string[];
  title: string;
  description: string | null;
  latest_round_id: string | null;
  round_count: number;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
} & TaggedRow;
/** The repository file a member's artifact is registered to, when it has one. */
export type BriefingMemberSource = { project_id: string; project_key: string; path: string };
export type BriefingBundleMember = {
  position: number;
  briefing: BriefingListEntry;
  source: BriefingMemberSource | null;
};
export type BriefingBundleLayoutEntry =
  | { kind: "briefing"; position: number; briefing: BriefingListEntry; source: BriefingMemberSource | null }
  | { kind: "subgroup"; position: number; name: string; briefings: BriefingBundleMember[] };
export type BriefingBundleLayoutInputEntry =
  | { kind: "briefing"; briefing_ref: string }
  | { kind: "subgroup"; name: string; briefing_refs: string[] };

/** A group member whose source path a merge request changes; `file_indexes` index the request's change inventory. */
export type BriefingGroupMemberMatch = { project_id: string; path: string; file_indexes: number[] };
export type BriefingGroupRequestProposal = {
  request_id: string;
  request_ref: string;
  title: string;
  project_id: string;
  project_key: string;
  members: BriefingGroupMemberMatch[];
  files: Array<Pick<RequestChangeFile, "old_path" | "new_path" | "additions" | "deletions"> & { index: number }>;
  depends_on: RequestDependencyProjection[];
};
/** A group whose members a merge request changes; `briefing_ref` is the route ref of `/briefing/<ref>` and `file_indexes` index the request's change inventory. */
export type RequestBriefingGroup = {
  group_key: string;
  name: string;
  members: Array<{ briefing_ref: string; title: string; path: string; file_indexes: number[] }>;
};

export type BriefingBundle = {
  request_origin_json?: string | null;
  request_origin?: import("./request-origin.js").RequestOrigin | null;
  id: string;
  name: string;
  created_at: number;
  updated_at: number;
  /** Flattened compatibility projection. `layout` is the canonical ordered representation. */
  members: BriefingBundleMember[];
  layout: BriefingBundleLayoutEntry[];
};
export type BriefingGroup = {
  request_origin_json?: string | null;
  request_origin?: import("./request-origin.js").RequestOrigin | null;
  id: string;
  key: string;
  name: string;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  current: BriefingBundle | null;
  updates: BriefingBundle[];
  proposal_changes: BriefingGroupProposalChanges[];
  draft_comment_briefing_ids: string[];
  request_proposals: BriefingGroupRequestProposal[];
  destinations: BriefingGroupDestination[];
  destination_history: Array<{ id: string; logical_artifact_id: string; prior_group_id: string | null;
    resulting_group_id: string; actor_user_id: string; created_at: number }>;
  review_candidates: BriefingGroupReviewCandidate[];
  history: BriefingGroupDisposition[];
};
export type BriefingGroupProposalChanges = {
  proposal_bundle_id: string;
  members: BriefingGroupDocumentChange[];
};
export type BriefingGroupDocumentChange =
  | { kind: "added"; proposal_briefing_id: string }
  | { kind: "removed"; base_briefing_id: string }
  | { kind: "modified"; base_briefing_id: string; proposal_briefing_id: string;
      base_artifact_version_id: string | null; proposal_artifact_version_id: string | null };
export type BriefingGroupDestination = {
  logical_artifact_id: string;
  group_id: string;
  publication_mode: "reviewed-document" | "published-report" | null;
  route_keys: string[];
  created_at: number;
  updated_at: number;
};
export type BriefingGroupReviewLayoutEntry = {
  position: number;
  entry_kind: "briefing" | "subgroup";
  subgroup_name: string | null;
  subgroup_position: number;
  briefing_id: string;
  logical_artifact_id: string;
  artifact_version_id: string;
};
export type BriefingGroupDestinationChange = {
  position: number;
  logical_artifact_id: string;
  expected_group_id: string | null;
  resulting_group_id: string;
};
export type BriefingGroupReviewItem = {
  position: number;
  layout_position: number;
  subgroup_position: number;
  proposal_briefing_id: string;
  proposal_round_id: string;
  proposal_artifact_version_id: string;
  proposal_content_hash: string;
  base_briefing_id: string | null;
  base_round_id: string | null;
  base_artifact_version_id: string | null;
  base_content_hash: string | null;
  changed: boolean;
  submission_id: string | null;
};
export type BriefingGroupReviewCandidate = {
  proposal_bundle_id: string;
  expected_base_bundle_id: string | null;
  composition_run_id: string | null;
  binding_digest: string | null;
  ready: boolean;
  blocker_code: string | null;
  blocker_message: string | null;
  base_layout_digest: string | null;
  proposal_layout_digest: string | null;
  layout_changed: boolean;
  base_layout: BriefingGroupReviewLayoutEntry[];
  proposal_layout: BriefingGroupReviewLayoutEntry[];
  destination_changes: BriefingGroupDestinationChange[];
  items: BriefingGroupReviewItem[];
};
export type BriefingGroupDisposition = {
  request_origin_json?: string | null;
  request_origin?: import("./request-origin.js").RequestOrigin | null;
  id: string;
  kind: "promoted" | "dismissed" | "accepted" | "rejected";
  prior_base: BriefingBundle | null;
  proposal: BriefingBundle;
  resulting_base: BriefingBundle | null;
  request_id: string | null;
  merge_head_sha: string | null;
  review_binding_digest: string | null;
  composition_run_id: string | null;
  review_items: BriefingGroupReviewItem[];
  base_layout_digest: string | null;
  proposal_layout_digest: string | null;
  base_layout: BriefingGroupReviewLayoutEntry[];
  proposal_layout: BriefingGroupReviewLayoutEntry[];
  destination_changes: BriefingGroupDestinationChange[];
  actor_user_id: string | null;
  evidence_method: string | null;
  credential_id: string | null;
  created_at: number;
};
export const BRIEFING_EVENTS = Object.freeze({
  created: "briefing:created",
  bundleCreated: "briefing:bundle-created",
  bundleMemberAdded: "briefing:bundle-member-added",
  bundleMembersReplaced: "briefing:bundle-members-replaced",
  bundleNameUpdated: "briefing:bundle-name-updated",
  bundleDeleted: "briefing:bundle-deleted",
  groupCreated: "briefing:group-created",
  groupUpdateAdded: "briefing:group-update-added",
  groupConfigurationUpdated: "briefing:group-configuration-updated",
  groupProposalPromoted: "briefing:group-proposal-promoted",
  groupProposalAccepted: "briefing:group-proposal-accepted",
  groupProposalRejected: "briefing:group-proposal-rejected",
  groupNameUpdated: "briefing:group-name-updated",
  groupArchived: "briefing:group-archived",
  groupRestored: "briefing:group-restored",
  roundPublished: "briefing:round-published",
  answered: "briefing:answered",
  annotated: "briefing:annotated",
  submitted: "briefing:submitted",
  titleUpdated: "briefing:title-updated",
  descriptionUpdated: "briefing:description-updated",
  archived: "briefing:archived",
  restored: "briefing:restored",
} as const);
export type BriefingEvent = (typeof BRIEFING_EVENTS)[keyof typeof BRIEFING_EVENTS];
export const BRIEFING_EVENT_VALUES: readonly BriefingEvent[] = Object.freeze(Object.values(BRIEFING_EVENTS));
export function isBriefingEvent(value: unknown): value is BriefingEvent {
  return typeof value === "string" && (BRIEFING_EVENT_VALUES as readonly string[]).includes(value);
}

// --- executor task inventory (issue 0bc2279) --------------------------------
//
// TELEMETRY, NOT CONTROL. An executor (today: agent-schedule) is the authority
// on which recurring tasks exist and what state they are in. Mandible stores
// what the executor REPORTS, verifies who reported it and that the payload has
// the declared shape, and projects the latest generation into a read-only view.
// It never runs, enables, or edits a task, and it never infers a fact the
// executor did not state.
//
// Three rules make the stored facts honest:
//
//  1. ATOMIC GENERATIONS. One POST is one complete snapshot of every task the
//     executor manages. There is no per-task upsert, so the view can never mix
//     halves of two different observations.
//  2. EXPLICIT UNKNOWN. Every field that an executor may not be able to answer
//     accepts the literal string `'unknown'`. Absent, null, and empty are
//     REJECTED — a publisher that does not know must say so. This is what keeps
//     "no bundle binding recorded for runs older than the feature" visibly
//     different from "not deployed".
//  3. IMMUTABLE RECEIPTS. Generations are append-only rows carrying the
//     authenticated principal that posted them and a content digest. Re-posting
//     the same canonical generation for one executor is a no-op that returns
//     the original receipt.
//
// The publisher-facing spec is docs/executor-inventory-contract.md.

export const TASK_INVENTORY_SCHEMA_V1 = 'executor-inventory@1';
export const TASK_INVENTORY_SCHEMA_V2 = 'executor-inventory@2';
export const TASK_INVENTORY_SCHEMA = 'executor-inventory@3';
export type TaskInventorySchema =
  | typeof TASK_INVENTORY_SCHEMA_V1
  | typeof TASK_INVENTORY_SCHEMA_V2
  | typeof TASK_INVENTORY_SCHEMA;

/** The literal an executor sends when it cannot answer a field. */
export const TASK_INVENTORY_UNKNOWN = 'unknown';
export type TaskInventoryUnknown = typeof TASK_INVENTORY_UNKNOWN;

/** A value the executor knows, or an explicit statement that it does not. */
export type TaskInventoryMaybe<T> = T | TaskInventoryUnknown;

/**
 * Who manages the task's lifecycle. Slice 1 admits `external` only: the
 * executor owns the task and Mandible observes it. The union exists so a later
 * slice can add a Mandible-managed mode without a schema change at this layer.
 */
export type TaskManagementMode = 'external';

export type TaskCircuitState = 'closed' | 'open' | 'half_open';
export type TaskKillSwitchState = 'engaged' | 'clear';
/** The EXECUTOR's own judgment about this task, not Mandible's view age. */
export type TaskStalenessClaim = 'fresh' | 'stale';
export type TaskRunOutcome = 'success' | 'failure' | 'timeout' | 'cancelled';

/** The deployed code a task currently executes. */
export type TaskBundleFacts = {
  /** Commit of the repository the bundle was built from. */
  commit: TaskInventoryMaybe<string>;
  /** Hash of the bundle's content as deployed. */
  content_hash: TaskInventoryMaybe<string>;
  /** Hash of the executable form actually invoked. */
  execution_hash: TaskInventoryMaybe<string>;
  /** Epoch ms the bundle became active. */
  deployed_at: TaskInventoryMaybe<number>;
};

/**
 * Activation deliberately reports TWO facts that a single `enabled` flag would
 * conflate: what the checked-in configuration asks for, and what this host is
 * actually running right now.
 */
export type TaskActivationLegacyFacts = {
  config_enabled: TaskInventoryMaybe<boolean>;
  locally_activated: TaskInventoryMaybe<boolean>;
};

export type TaskActivationState =
  | 'never_activated'
  | 'activated'
  | 'operator_disabled'
  | 'deployment_invalidated';
export type TaskActivationReason =
  | 'never_activated'
  | 'operator_enabled'
  | 'operator_disabled'
  | 'execution_hash_changed';
export type TaskActivationAction = 'none' | 'dry_run' | 'enable';
export type TaskAttention = 'none' | 'important';

/** The v3 state machine and the deployment transition that produced it. */
export type TaskActivationHealthFacts = TaskActivationLegacyFacts & {
  state: TaskActivationState;
  reason: TaskActivationReason;
  changed_at: TaskInventoryMaybe<number | 'none'>;
  previous_execution_hash: string | 'none';
  required_execution_hash: string | 'none';
  deployment_commit: string | 'none';
  deployment_content_hash: string | 'none';
  deployed_at: TaskInventoryMaybe<number | 'none'>;
  required_action: TaskActivationAction;
  attention: TaskAttention;
};

export type TaskActivationFacts = TaskActivationLegacyFacts | TaskActivationHealthFacts;

export type TaskExecutorHealthCondition =
  | 'healthy'
  | 'no_active_bundle'
  | 'bundle_link_mismatch'
  | 'execution_path_mismatch';

export type TaskExecutorHealth = {
  status: 'healthy' | 'operational_failure';
  condition: TaskExecutorHealthCondition;
  attention: TaskAttention;
};

/** Executor-reported configuration that determines what fires and how. */
export type TaskConfigFacts = {
  schedule_text: TaskInventoryMaybe<string>;
  not_before: TaskInventoryMaybe<string>;
  max_lateness_minutes: TaskInventoryMaybe<number>;
  missed_run_policy: TaskInventoryMaybe<string>;
  timeout_seconds: TaskInventoryMaybe<number>;
  runner: TaskInventoryMaybe<string>;
  runner_profile: TaskInventoryMaybe<string>;
  model: TaskInventoryMaybe<string>;
  max_total_tokens: TaskInventoryMaybe<number>;
  max_turns: TaskInventoryMaybe<number>;
  publish: TaskInventoryMaybe<boolean>;
  output_as_source: TaskInventoryMaybe<boolean>;
};

/** Runtime guards the executor applies to the task. */
export type TaskGuardFacts = {
  circuit: TaskInventoryMaybe<TaskCircuitState>;
  /** Retry attempts already spent on the pending run; 0 means none. */
  retry_attempt: TaskInventoryMaybe<number>;
  /** Epoch ms of the scheduled retry, or `'none'` when nothing is queued. */
  retry_next_at: TaskInventoryMaybe<number | 'none'>;
  kill_switch: TaskInventoryMaybe<TaskKillSwitchState>;
  staleness: TaskInventoryMaybe<TaskStalenessClaim>;
};

/**
 * One run, bound to the identities it ran under. The binding fields are the
 * point: a failure that cannot name the bundle it ran is reported as
 * `'unknown'` rather than silently attributed to whatever is deployed now.
 */
export type TaskRunFacts = {
  run_id: TaskInventoryMaybe<string>;
  started_at: TaskInventoryMaybe<number>;
  finished_at: TaskInventoryMaybe<number>;
  outcome: TaskInventoryMaybe<TaskRunOutcome>;
  bundle_commit: TaskInventoryMaybe<string>;
  content_hash: TaskInventoryMaybe<string>;
  execution_hash: TaskInventoryMaybe<string>;
  config_hash: TaskInventoryMaybe<string>;
  /** Free text the executor logged. Untrusted; render as text, never HTML. */
  detail: TaskInventoryMaybe<string>;
};

/** `'never'` is a positive claim ("this has not happened"), not an unknown. */
export type TaskRunSlot = TaskRunFacts | 'never' | TaskInventoryUnknown;

export type TaskInventoryEntry = {
  /** Stable id in the executor's own namespace. Unique within a generation. */
  task_id: string;
  display_name: string;
  management_mode: TaskManagementMode;
  /** Absent only on a preserved executor-inventory@1 generation. */
  config_hash?: TaskInventoryMaybe<string>;
  /** Absent only on a preserved executor-inventory@1 generation. */
  prompt_hash?: TaskInventoryMaybe<string>;
  /** Absent only on a preserved executor-inventory@1 generation. */
  config?: TaskConfigFacts;
  bundle: TaskBundleFacts | TaskInventoryUnknown;
  activation: TaskActivationFacts;
  guards: TaskGuardFacts;
  last_run: TaskRunSlot;
  last_failure: TaskRunSlot;
};

export type TaskExecutorIdentity = {
  /** Stable executor name. The projection key: one latest generation each. */
  name: string;
  version: TaskInventoryMaybe<string>;
  /** Free-form capability tokens; empty array means "declared none". */
  capabilities: string[];
  /** Absent only on preserved executor-inventory@1/@2 generations. */
  health?: TaskExecutorHealth;
};

/** One atomic inventory generation, exactly as posted. */
export type TaskInventoryGeneration = {
  schema: TaskInventorySchema;
  executor: TaskExecutorIdentity;
  /** Epoch ms the executor took the snapshot. Doubles as its heartbeat. */
  observed_at: number;
  tasks: TaskInventoryEntry[];
};

/** POST receipt. A replayed digest returns the original with `stored: false`. */
export type TaskInventoryPostResult = {
  generation_id: string;
  digest: string;
  /** False when this exact generation was already on record. */
  stored: boolean;
  executor: string;
  task_count: number;
  observed_at: number;
};

/** Mandible's view-age judgment about an executor, from `observed_at` alone. */
export type TaskExecutorFreshness = 'current' | 'stale' | 'unknown';

export type TaskExecutorSummary = {
  name: string;
  version: TaskInventoryMaybe<string>;
  capabilities: string[];
  /** Absent only when the selected generation predates executor-inventory@3. */
  health?: TaskExecutorHealth;
  observed_at: number;
  observed_age_ms: number;
  freshness: TaskExecutorFreshness;
  generation_id: string;
  digest: string;
  received_at: number;
  /** The authenticated principal that posted the generation. */
  posted_by_user_id: string;
  posted_by_slug: string | null;
  task_count: number;
};

export type TaskActivationObservation = {
  id: string;
  generation_id: string;
  state: TaskActivationState;
  reason: TaskActivationReason;
  observed_at: number;
  recorded_at: number;
  facts: TaskActivationHealthFacts;
};

export type TaskActivationCondition = {
  id: string;
  dedupe_key: string;
  required_execution_hash: string;
  attention: 'important';
  state: 'active' | 'resolved' | 'superseded';
  next_action: 'dry_run' | 'enable';
  raised_at: number;
  resolved_at: number | null;
  resolution: 'matching_dry_run_and_enable' | null;
  enable_command_id: string | null;
};

/** A task as reported by its executor, carrying that executor's view age. */
export type ExecutorTaskInventoryView = {
  source_kind: 'executor';
  /** `${executor}/${task_id}` — stable across generations, unique in a view. */
  key: string;
  executor: string;
  freshness: TaskExecutorFreshness;
  observed_at: number;
  observed_age_ms: number;
  task: TaskInventoryEntry;
  activation_condition: TaskActivationCondition | null;
  activation_history: TaskActivationObservation[];
};

/** A first-party reminder projected beside executor-owned tasks. */
export type MandibleTaskInventoryView = {
  source_kind: 'mandible';
  /** `mandible-reminder:<id>` — deliberately outside executor/task identity. */
  key: string;
  reminder: ManagedReminder & TaggedRow;
};

/** Explicit source discrimination is required; field absence is never a source signal. */
export type TaskInventoryView = ExecutorTaskInventoryView | MandibleTaskInventoryView;

/**
 * The whole read surface. `executors` is empty exactly when no executor has
 * ever posted, which the view must state plainly rather than showing an empty
 * task list as though every task were gone.
 */
export type TaskInventoryResponse = {
  executors: TaskExecutorSummary[];
  tasks: TaskInventoryView[];
  /** Horizon used for `freshness`, so a client never guesses it. */
  stale_after_ms: number;
};

export const TASK_INVENTORY_EVENTS = Object.freeze({
  posted: 'tasks.inventory.posted',
} as const);

// --- operational incidents (issue 5308097) ---------------------------------

export const OPERATIONAL_INCIDENT_SCHEMA_V1 = 'operational-incidents@1';
export const OPERATIONAL_INCIDENT_SCHEMA = 'operational-incidents@2';
export type OperationalIncidentSchema =
  | typeof OPERATIONAL_INCIDENT_SCHEMA_V1
  | typeof OPERATIONAL_INCIDENT_SCHEMA;
export const OPERATIONAL_INCIDENT_RECEIPT_SCHEMA = 'operational-incidents-receipt@1';

export type OperationalIncidentCondition =
  | 'failed_permanent'
  | 'timeout'
  | 'circuit_open'
  | 'publish_stale'
  | 'publish_quarantined'
  | 'containment_blocked';

export type OperationalIncidentObservation = 'active' | 'recovered';
export type OperationalIncidentAttention = 'unacknowledged' | 'acknowledged';
export type OperationalIncidentRemediation =
  | 'none'
  | 'triaging'
  | 'fix_prepared'
  | 'awaiting_request'
  | 'request_expired'
  | 'awaiting_deploy'
  | 'awaiting_verification'
  | 'complete';
export type OperationalIncidentResolutionKind = 'successful_run' | 'operator_closure';

export type OperationalIncidentFacts = {
  run_id: string;
  run_status: string;
  exit_class: string;
  finished_at: number;
  /** Numbers the daemon measured for a fault it raised in itself; executors never send them. */
  measurements?: Record<string, number>;
  /** The work that held the daemon's event loop, for a stall it raised in itself. */
  holders?: EventLoopHolder[];
};

/** Work that held the daemon's event loop: its dispatch label, its on-loop time, and its slowest statement. */
export type EventLoopHolder = {
  label: string;
  on_loop_ms: number;
  /** Time its SQLite calls spent executing, lock waits excluded. */
  sql_ms: number;
  /** Time its SQLite calls spent waiting for a database lock. */
  lock_wait_ms: number;
  /** Time its synchronous child-process calls blocked the thread. */
  child_wait_ms: number;
  /** A whitespace-collapsed prefix of the slowest statement's SQL. */
  slowest_sql: string | null;
};

export type OperationalIncidentRecovery = {
  basis: 'newer_successful_run';
  run_id: string;
  run_status: 'succeeded';
  finished_at: number;
};

export type OperationalIncidentTelemetryEvent = {
  event_id: string;
  event_seq: 1 | 2;
  episode: {
    task: string;
    condition: OperationalIncidentCondition;
    first_seen: number;
  };
  observation: OperationalIncidentObservation;
  observed_at: number;
  facts: OperationalIncidentFacts;
  recovery: OperationalIncidentRecovery | null;
};

export type OperationalIncidentIngestEnvelope = {
  schema: OperationalIncidentSchema;
  executor: { name: string; version: string };
  generation: {
    inventory_schema: 'executor-inventory@2' | 'executor-inventory@3';
    inventory_digest: string;
    observed_at: number;
  };
  provenance: {
    basis: 'scheduler_computed';
    verification: 'unverified_by_mandible';
  };
  events: OperationalIncidentTelemetryEvent[];
};

export type OperationalIncidentReceipt = {
  event_id: string;
  incident_id: string;
  result: 'stored' | 'duplicate';
};

export type OperationalIncidentIngestResponse = {
  schema: typeof OPERATIONAL_INCIDENT_RECEIPT_SCHEMA;
  accepted: OperationalIncidentReceipt[];
};

export type OperationalIncidentProjection = {
  id: string;
  executor: string;
  task: string;
  condition: OperationalIncidentCondition;
  first_seen: number;
  observation: OperationalIncidentObservation;
  attention: OperationalIncidentAttention;
  remediation: OperationalIncidentRemediation;
  resolved: boolean;
  resolution_kind: OperationalIncidentResolutionKind | null;
  provenance: {
    label: 'Executor-reported; not verified by Mandible';
    value: 'executor_asserted_unverified';
  };
  latest_telemetry: { schema: OperationalIncidentSchema; event: unknown };
  latest_telemetry_sha256: string;
  latest_observed_at: number;
  recovered_at: number | null;
  recovery_run_id: string | null;
  acknowledged_at: number | null;
  acknowledged_by_user_id: string | null;
  resolved_at: number | null;
  operator_closed_at: number | null;
  operator_closed_by_user_id: string | null;
  updated_at: number;
};

export type OperationalIncidentCounts = {
  active_unacknowledged: number;
  active_acknowledged: number;
  resolved: number;
};

export type OperationalIncidentListResponse = {
  incidents: OperationalIncidentProjection[];
  counts: OperationalIncidentCounts;
  next_cursor: string | null;
};

export type OperationalIncidentAcknowledgementResponse = {
  incident_id: string;
  attention: 'acknowledged';
  event_id: string;
  acknowledged_at: number;
  acknowledged_by_user_id: string;
};

export type OperationalIncidentCloseResponse = {
  incident: OperationalIncidentProjection;
};

export const OPERATIONAL_INCIDENT_EVENTS = Object.freeze({
  ingested: 'operational-incident:ingested',
  acknowledged: 'operational-incident:acknowledged',
  remediationChanged: 'operational-incident:remediation-changed',
  closed: 'operational-incident:closed',
} as const);

export type OperationalIncidentEvent =
  (typeof OPERATIONAL_INCIDENT_EVENTS)[keyof typeof OPERATIONAL_INCIDENT_EVENTS];

// Immutable operator requests plus append-only executor receipts — issue
// 548bd73. These are deliberately separate from inventory telemetry: Mandible
// records the desired safety action, while only the addressed executor may
// attest acceptance and application.
export const TASK_COMMAND_SCHEMA_V1 = 'task-command@1';
export const TASK_COMMAND_SCHEMA = 'task-command@2';
export const TASK_COMMAND_EVENT_SCHEMA_V1 = 'task-command-event@1';
export const TASK_COMMAND_EVENT_SCHEMA = 'task-command-event@2';

export type TaskCommandSchema =
  | typeof TASK_COMMAND_SCHEMA_V1
  | typeof TASK_COMMAND_SCHEMA;
export type TaskCommandEventSchema =
  | typeof TASK_COMMAND_EVENT_SCHEMA_V1
  | typeof TASK_COMMAND_EVENT_SCHEMA;
export type Sha256 = string;
export type EmptyPayload = Record<string, never>;
export type ExecutionHashPayload = { execution_hash: Sha256 };

type TaskCommandCreateBase = {
  request_key: string;
  executor: string;
  task_id: string;
};

export type TaskCommandCreateRequest =
  | (TaskCommandCreateBase & {
      schema: typeof TASK_COMMAND_SCHEMA_V1;
      verb: 'disable';
      payload: EmptyPayload;
    })
  | (TaskCommandCreateBase & {
      schema: typeof TASK_COMMAND_SCHEMA;
      verb: 'disable';
      payload: EmptyPayload;
    })
  | (TaskCommandCreateBase & {
      schema: typeof TASK_COMMAND_SCHEMA;
      verb: 'dry_run' | 'enable';
      payload: ExecutionHashPayload;
    });

export type TaskCommandVerb = 'disable' | 'dry_run' | 'enable';
export type TaskCommandState =
  | 'requested'
  | 'accepted'
  | 'started'
  | 'applied'
  | 'rejected'
  | 'cancelled';
export type TaskCommandEventType =
  | 'accepted'
  | 'started'
  | 'progress'
  | 'applied'
  | 'rejected'
  | 'cancelled';
export type TaskCommandRejectionReason =
  | 'unknown_task'
  | 'unsupported_verb'
  | 'invalid_payload'
  | 'stale_target'
  | 'busy'
  | 'missing_receipt'
  | 'stale_receipt'
  | 'policy_refused'
  | 'dry_run_failed'
  | 'unknown';
export type TaskCommandFailureClass =
  | 'budget'
  | 'collector'
  | 'config'
  | 'containment'
  | 'limit'
  | 'output-source'
  | 'runner'
  | 'schema'
  | 'stale'
  | 'supervisor'
  | 'timeout'
  | 'unavailable'
  | 'validation';
/**
 * Which gate refused a `policy_refused` command. Closed and validated on both
 * sides: the executor's gates compute descriptive strings naming bundle roots,
 * symlink targets and individual file paths, and none of those may reach the
 * wire. Absent means the event came from an executor predating this field, not
 * that the gate is unknown.
 */
export type TaskCommandPolicyGate =
  | 'kill_switch'
  | 'no_bundle'
  | 'unprotected'
  | 'tampered'
  | 'misbound'
  | 'unreadable_config';
export type TaskCommandProgressStep =
  | 'preflight_passed'
  | 'collector_started'
  | 'snapshot_validated'
  | 'runner_started'
  | 'runner_completed'
  | 'output_validated';
export type TaskCommandProgressSequence = 1 | 2 | 3 | 4 | 5 | 6;

type TaskCommandExecutorEventRequestV1 = {
  schema: typeof TASK_COMMAND_EVENT_SCHEMA_V1;
  event_digest: Sha256;
} & (
  | { event: 'accepted' }
  | { event: 'applied'; no_op: boolean }
  | { event: 'rejected'; reason: TaskCommandRejectionReason }
);

type V2EventBase = {
  schema: typeof TASK_COMMAND_EVENT_SCHEMA;
  event_digest: Sha256;
};

export type TaskCommandExecutorEventRequestV2 =
  | (V2EventBase & { event: 'accepted' })
  | (V2EventBase & {
      event: 'started';
      execution_hash: Sha256;
      run_id: string;
    })
  | (V2EventBase & {
      event: 'progress';
      sequence: TaskCommandProgressSequence;
      step: TaskCommandProgressStep;
    })
  | (V2EventBase & { event: 'applied'; no_op: boolean })
  | (V2EventBase & {
      event: 'applied';
      execution_hash: Sha256;
      no_op: boolean;
    })
  | (V2EventBase & {
      event: 'applied';
      execution_hash: Sha256;
      run_id: string;
    })
  | (V2EventBase & {
      event: 'rejected';
      reason: Exclude<TaskCommandRejectionReason, 'dry_run_failed' | 'policy_refused'>;
    })
  | (V2EventBase & {
      event: 'rejected';
      reason: 'policy_refused';
      // Optional so an executor predating the field stays wire-compatible.
      // The amended executor supplies a member on every path it can take.
      policy_gate?: TaskCommandPolicyGate;
    })
  | (V2EventBase & {
      event: 'rejected';
      reason: 'dry_run_failed';
      failure_class: TaskCommandFailureClass;
    });

export type TaskCommandExecutorEventRequest =
  | TaskCommandExecutorEventRequestV1
  | TaskCommandExecutorEventRequestV2;

export type TaskCommandEvent = {
  id: string;
  schema: TaskCommandEventSchema;
  event: TaskCommandEventType;
  event_digest: string;
  payload: Record<string, unknown>;
  actor_user_id: string;
  actor_slug: string | null;
  created_at: number;
};

export type TaskCommand = {
  id: string;
  schema: TaskCommandSchema;
  request_key: string;
  request_digest: string;
  executor: string;
  task_id: string;
  verb: TaskCommandVerb;
  payload: EmptyPayload | ExecutionHashPayload;
  requested_by_user_id: string;
  requested_by_slug: string | null;
  requested_at: number;
  state: TaskCommandState;
  no_op: boolean | null;
  rejection_reason: TaskCommandRejectionReason | null;
  events: TaskCommandEvent[];
};

export type TaskCommandMutationResult = {
  command: TaskCommand;
  stored: boolean;
};

export type TaskCommandListResponse = {
  commands: TaskCommand[];
  polling: 'tick_aligned';
};

export const TASK_COMMAND_EVENTS = Object.freeze({
  changed: 'tasks.commands.changed',
} as const);

// --- managed reminders (umbrella d110073 / issue e257e5c) -------------------

export const MANAGED_REMINDER_SCHEMA = 'mandible-reminder@1';

export type ManagedReminderPredicate =
  | { kind: 'at'; at: string }
  | { kind: 'issue_closed'; issue_id: string }
  | {
      kind: 'request_merge_count_gte';
      project_id: string;
      base_branch?: string;
      canonical_message?: boolean;
      threshold: number;
    };

export type ManagedReminderPayload = {
  schema: typeof MANAGED_REMINDER_SCHEMA;
  message: string;
  predicate: ManagedReminderPredicate;
  effect: { kind: 'inbox_occurrence' };
};

export type ManagedReminderLifecycle = 'armed' | 'completed' | 'cancelled';

export type ManagedReminderOccurrence = {
  id: string;
  task_id: string;
  revision_id: string;
  occurrence_key: string;
  kind: 'inbox_occurrence';
  message: string;
  triggering_evidence: Record<string, unknown>;
  created_by_user_id: string;
  fired_by_user_id: string;
  created_at: number;
  acknowledged_by: string | null;
  acknowledged_at: number | null;
};

export type ManagedReminder = {
  id: string;
  project_id: string;
  project_key: string;
  kind: 'mandible-reminder';
  lifecycle: ManagedReminderLifecycle;
  created_by_user_id: string;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  cancelled_at: number | null;
  revision: {
    id: string;
    revision_no: 1;
    schema: typeof MANAGED_REMINDER_SCHEMA;
    payload_digest: string;
    payload: ManagedReminderPayload;
    created_by_user_id: string;
    created_at: number;
  };
  occurrence: ManagedReminderOccurrence | null;
};

export type ManagedReminderCreateRequest = {
  schema: typeof MANAGED_REMINDER_SCHEMA;
  idempotency_key: string;
  project: string;
  message: string;
  predicate:
    | { kind: 'at'; at: string }
    | { kind: 'issue_closed'; issue: string }
    | {
        kind: 'request_merge_count_gte';
        project: string;
        base_branch?: string;
        canonical_message?: boolean;
        threshold: number;
      };
};

export type ManagedReminderCreateResult = {
  reminder: ManagedReminder;
  stored: boolean;
  fired_immediately: boolean;
};

export const MANAGED_REMINDER_EVENTS = Object.freeze({
  changed: 'managed-reminders.changed',
  occurred: 'managed-reminders.occurred',
} as const);

const eventNameValues = Object.freeze([
  ...Object.values(DOMAIN_EVENTS), ...BRIEFING_EVENT_VALUES, ...SPACE_EVENT_VALUES,
  ...Object.values(USER_SETTING_EVENTS), ...Object.values(OPERATIONAL_INCIDENT_EVENTS),
  ...Object.values(TASK_INVENTORY_EVENTS), ...Object.values(TASK_COMMAND_EVENTS),
  ...Object.values(MANAGED_REMINDER_EVENTS), ...LEDGER_EVENT_VALUES,
]);
const eventNames = new Set<string>(eventNameValues);
export function isDomainEventType(value: unknown): value is MandibleEventType {
  return typeof value === "string" && eventNames.has(value);
}

const scopedChange = (key: string) => z.object({ [key]: z.string().min(1) }).passthrough();
const eventPayloadSchemas = new Map<MandibleEventType, z.ZodType>([
  [DOMAIN_EVENTS.REQUEST_RESOLVED, REQUEST_RESOLVED_PAYLOAD],
  [DOMAIN_EVENTS.MANDIBLE_SHUTTING_DOWN, z.object({ request_id: z.string().min(1), startup_epoch: z.string().min(1).optional() }).strict()],
  [DOMAIN_EVENTS.HEARTBEAT, z.object({ timestamp: z.number() })],
  [DOMAIN_EVENTS.SESSION_EXECUTION_UPDATED, z.object({ provider: z.enum(["claude", "codex"]), provider_session_id: z.string().min(1), observation: SESSION_EXECUTION_OBSERVATION_SCHEMA })],
  [DOMAIN_EVENTS.CONSOLE_STATUS, z.object({ console_session_id: z.string().min(1), kind: z.enum(["started", "stopped", "exit"]), status: z.enum(["running", "stopped", "crashed"]), exitCode: z.number().optional(), signal: z.union([z.string(), z.number()]).nullable().optional(), started_at: z.number().nullable().optional(), stopped_at: z.number().nullable().optional() })],
  [DOMAIN_EVENTS.CONVERSATION_UPDATED, scopedChange("id")],
  [DOMAIN_EVENTS.REPOS_SCAN_COMPLETED, REPOS_SCAN_PAYLOAD],
  [DOMAIN_EVENTS.DASHBOARD_BADGES, DASHBOARD_BADGE_COUNTS],
  [DOMAIN_EVENTS.NOTIFICATION_CHANGED, NOTIFICATION_CHANGED_PAYLOAD],
  [DOMAIN_EVENTS.AGENDA_CHANGED, AGENDA_CHANGED_PAYLOAD],
  // A source instance of an earlier build sends no `app`; null stands for any app.
  [DOMAIN_EVENTS.INTERFACE_NOTE_CHANGED, z.object({ ids: z.array(z.string().min(1)), app: z.string().min(1).nullable().optional(), issue_id: z.string().min(1).nullable() }).strict()],
  [DOMAIN_EVENTS.REPOS_REPO_SCANNED, REPO_SCAN_PAYLOAD],
  ...[DOMAIN_EVENTS.SESSION_REGISTERED, DOMAIN_EVENTS.SESSION_UPDATED, DOMAIN_EVENTS.SESSION_ENDED,
    ].map((event): [MandibleEventType, z.ZodType] => [event, scopedChange("id")]),
  ...[DOMAIN_EVENTS.SESSION_CHILD_ADDED, DOMAIN_EVENTS.SESSION_CHILD_ENDED].map((event): [MandibleEventType, z.ZodType] =>
    [event, z.object({ parent_id: z.string().min(1), child: scopedChange("id") })]),
  ...BRIEFING_EVENT_VALUES.map((event): [MandibleEventType, z.ZodType] => [event,
    scopedChange(event.startsWith("briefing:group-") ? "group_id"
      : event.startsWith("briefing:bundle-") ? "bundle_id" : "briefing_id")]),
  ...SPACE_EVENT_VALUES.map((event): [MandibleEventType, z.ZodType] => [event,
    event === SPACE_EVENTS.SPACE_DOCUMENT_SETTINGS_UPDATED
      ? z.object({ scope: z.enum(["repo", "global"]), repo_id: z.string().nullable() })
      : scopedChange("space_id")]),
]);

export function parseDomainEvent(value: unknown): { ok: true; value: MandibleEvent } | { ok: false; error: string } {
  if (!value || typeof value !== "object" || !Object.hasOwn(value, "data")) {
    return { ok: false, error: "Invalid domain event envelope" };
  }
  const envelope = z.object({ type: z.custom<MandibleEventType>(isDomainEventType),
    event: z.custom<MandibleEventType>(isDomainEventType).optional(),
    data: z.unknown(), timestamp: z.string().optional() }).safeParse(value);
  if (!envelope.success) return { ok: false, error: "Invalid domain event envelope" };
  if (envelope.data.event !== undefined && envelope.data.event !== envelope.data.type) {
    return { ok: false, error: "Conflicting domain event names" };
  }
  const schema = eventPayloadSchemas.get(envelope.data.type)
    ?? (envelope.data.type === DOMAIN_EVENTS.CONSOLE_TELEMETRY ? z.unknown() : z.object({}).passthrough());
  if (!schema.safeParse(envelope.data.data).success) {
    return { ok: false, error: `Invalid ${envelope.data.type} event payload` };
  }
  return { ok: true, value: envelope.data as MandibleEvent };
}

export const EXTERNAL_EDITOR_SETTING = "external_editor";
/** macOS applications a diff file can open in; the first opens each file in its default application. */
export const EXTERNAL_EDITORS = Object.freeze([
  "Default application", "Visual Studio Code", "Cursor", "Zed", "Sublime Text", "Nova", "BBEdit", "Xcode", "TextEdit",
] as const);
export type ExternalEditor = (typeof EXTERNAL_EDITORS)[number];
