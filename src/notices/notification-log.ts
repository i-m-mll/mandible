import type { z } from "zod";
import type { Db } from "../db.js";
import { sessionDisplayName } from "../session-name.js";
import { summarizeSessionKey } from "../session-summary.js";
import type {
  NoticeProvider,
  NotificationGroupBy,
  NotificationRecord,
  NotificationSubjectKind,
  NOTIFICATION_LIST_QUERY,
} from "./contract.js";

/** The entity a notification's subject opens in the app. */
export type NotificationTarget =
  | { kind: "request"; id: string }
  | { kind: "conversation"; id: string }
  | { kind: "reminder"; id: string };

/** A recipient as the view names it. `key` is its group under Group by Recipient. */
export type NotificationRecipient =
  | { kind: "user"; key: "user"; user_id: string }
  | {
      kind: "session";
      key: string;
      provider: NoticeProvider;
      session_id: string;
      responsible_agent_ref: string;
      /** The session's display name. */
      name: string;
      /** The indexed conversation that records the session, when ingested. */
      conversation_id: string | null;
    };

/** A list row: the first line of its text stands for the text, which the detail serves. */
export type NotificationListItem = Omit<NotificationRecord, "recipient" | "text"> & {
  recipient: NotificationRecipient;
  title: string;
  target: NotificationTarget | null;
};

export type NotificationDetail = NotificationListItem & { text: string | null };

export interface NotificationListResponse {
  notifications: NotificationListItem[];
  /** Each group's row count under the filters: one group, keyed "", without `group_by`. */
  groups: Array<{ key: string; total: number }>;
}

const DEFAULT_PAGE = 100;

interface NotificationRow {
  id: string;
  subject_kind: NotificationSubjectKind;
  subject_id: string;
  recipient_kind: "session" | "user";
  recipient_provider: NoticeProvider | null;
  recipient_id: string;
  responsible_agent_ref: string | null;
  sender_agent_ref: string | null;
  raised_at: number;
  delivered_at: number | null;
  text: string | null;
  target_request: string | null;
  target_conversation: string | null;
}

const TARGETS = `CASE n.subject_kind WHEN 'request' THEN n.subject_id WHEN 'convergence_failure' THEN alert.request_id END AS target_request,
    CASE n.subject_kind WHEN 'credential_leak' THEN json_extract(leak.data_json, '$.conversation_id') END AS target_conversation`;
const TARGET_JOINS = `LEFT JOIN request_hook_alerts alert ON n.subject_kind = 'convergence_failure' AND alert.id = n.subject_id
  LEFT JOIN webhook_events leak ON n.subject_kind = 'credential_leak' AND leak.id = n.subject_id`;

const RECIPIENT_KEY_SQL = "CASE n.recipient_kind WHEN 'user' THEN 'user' ELSE n.recipient_provider || ':' || n.recipient_id END";

const GROUP_KEY_SQL: Record<NotificationGroupBy | "none", string> = {
  recipient: RECIPIENT_KEY_SQL,
  kind: "n.subject_kind",
  none: "''",
};

/** The first nonblank line of a notification's text. */
export function notificationTitle(text: string | null): string {
  return text?.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
}

/** Names a row's recipient, summarizing each session once. */
function recipientNamer(db: Db): (row: NotificationRow) => NotificationRecipient {
  const sessions = new Map<string, { name: string; conversation_id: string | null }>();
  return (row) => {
    if (row.recipient_kind === "user") return { kind: "user", key: "user", user_id: row.recipient_id };
    let session = sessions.get(row.recipient_id);
    if (!session) {
      const summary = summarizeSessionKey(db, row.recipient_id);
      session = { name: sessionDisplayName(summary), conversation_id: summary.conversation_id };
      sessions.set(row.recipient_id, session);
    }
    return {
      kind: "session",
      key: `${row.recipient_provider}:${row.recipient_id}`,
      provider: row.recipient_provider as NoticeProvider,
      session_id: row.recipient_id,
      responsible_agent_ref: row.responsible_agent_ref as string,
      ...session,
    };
  };
}

function target(row: NotificationRow, recipient: NotificationRecipient): NotificationTarget | null {
  if (row.target_request) return { kind: "request", id: row.target_request };
  if (row.target_conversation) return { kind: "conversation", id: row.target_conversation };
  if (row.subject_kind === "reminder") return { kind: "reminder", id: row.subject_id };
  if ((row.subject_kind === "message" || row.subject_kind === "agenda_submission" || row.subject_kind === "agenda_close"
    || row.subject_kind === "agenda_reopen" || row.subject_kind === "agenda_rule" || row.subject_kind === "agenda_hand")
    && recipient.kind === "session" && recipient.conversation_id) {
    return { kind: "conversation", id: recipient.conversation_id };
  }
  return null;
}

function detail(row: NotificationRow, recipient: NotificationRecipient): NotificationDetail {
  return {
    id: row.id,
    subject: { kind: row.subject_kind, id: row.subject_id },
    recipient,
    sender_agent_ref: row.sender_agent_ref,
    raised_at: row.raised_at,
    delivered_at: row.delivered_at,
    title: notificationTitle(row.text),
    text: row.text,
    target: target(row, recipient),
  };
}

function listItem(row: NotificationRow, recipient: NotificationRecipient): NotificationListItem {
  const { text: _text, ...item } = detail(row, recipient);
  return item;
}

/** The log, newest first: the first page of each group, or of one group, under the filters. */
export function listNotifications(db: Db, query: z.infer<typeof NOTIFICATION_LIST_QUERY>): NotificationListResponse {
  const groupKey = GROUP_KEY_SQL[query.group_by ?? "none"];
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (query.recipient_kind) {
    clauses.push("n.recipient_kind = ?");
    params.push(query.recipient_kind);
  }
  if (query.subject_kind?.length) {
    clauses.push(`n.subject_kind IN (${query.subject_kind.map(() => "?").join(", ")})`);
    params.push(...query.subject_kind);
  }
  if (query.unread) {
    const unread = "(n.recipient_kind = 'user' AND n.delivered_at IS NULL)";
    clauses.push(query.unread === "true" ? unread : `NOT ${unread}`);
  }
  if (query.q) {
    clauses.push("instr(lower(COALESCE(n.text, '')), lower(?)) > 0");
    params.push(query.q);
  }
  if (query.group !== undefined) {
    clauses.push(`${groupKey} = ?`);
    params.push(query.group);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const totals = db.prepare(`SELECT ${groupKey} AS key, COUNT(*) AS total FROM notifications n ${where} GROUP BY 1`)
    .all(...params) as Array<{ key: string; total: number }>;

  const page = [...clauses];
  const pageParams = [...params];
  if (query.before !== undefined) {
    const split = query.before.indexOf(":");
    page.push("(n.raised_at < ? OR (n.raised_at = ? AND n.id < ?))");
    const raisedAt = Number(query.before.slice(0, split));
    pageParams.push(raisedAt, raisedAt, query.before.slice(split + 1));
  }
  const rows = db.prepare(`SELECT * FROM (
      SELECT n.*, ${TARGETS},
        ROW_NUMBER() OVER (PARTITION BY ${groupKey} ORDER BY n.raised_at DESC, n.id DESC) AS rank
      FROM notifications n ${TARGET_JOINS}
      ${page.length ? `WHERE ${page.join(" AND ")}` : ""}
    ) WHERE rank <= ? ORDER BY raised_at DESC, id DESC`)
    .all(...pageParams, query.limit ?? DEFAULT_PAGE) as NotificationRow[];
  const recipient = recipientNamer(db);
  return { notifications: rows.map((row) => listItem(row, recipient(row))), groups: totals };
}

/** One notification with its full text. */
export function readNotification(db: Db, id: string): NotificationDetail | null {
  const row = db.prepare(`SELECT n.*, ${TARGETS} FROM notifications n ${TARGET_JOINS} WHERE n.id = ?`).get(id) as
    NotificationRow | undefined;
  return row ? detail(row, recipientNamer(db)(row)) : null;
}

export type ReadMarkResult =
  | { ok: true; notification: NotificationDetail; changed: boolean }
  | { ok: false; error: "not_found" | "not_user_notification" };

/** The user's read mark. Reading again keeps the first mark. */
export function markUserNotificationRead(db: Db, id: string, now: number = Date.now()): ReadMarkResult {
  const recipient = db.prepare("SELECT recipient_kind FROM notifications WHERE id = ?").get(id) as
    { recipient_kind: string } | undefined;
  if (!recipient) return { ok: false, error: "not_found" };
  if (recipient.recipient_kind !== "user") return { ok: false, error: "not_user_notification" };
  const changed = db.prepare(
    "UPDATE notifications SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL",
  ).run(now, id).changes > 0;
  return { ok: true, notification: readNotification(db, id)!, changed };
}

export interface ReadAllResult {
  ids: string[];
  read_at: number;
}

/** Marks every unread notification for the user read at one time. */
export function markUserNotificationsRead(db: Db, userId: string, now: number = Date.now()): ReadAllResult {
  const ids = (db.prepare(
    "UPDATE notifications SET delivered_at = ? WHERE recipient_kind = 'user' AND recipient_id = ? AND delivered_at IS NULL RETURNING id",
  ).all(now, userId) as Array<{ id: string }>).map((row) => row.id);
  return { ids, read_at: now };
}
