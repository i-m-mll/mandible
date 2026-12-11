import { randomUUID } from "node:crypto";
import { DOMAIN_EVENTS, type AgendaActor, type AgendaSession, type FeedbackResponseValue } from "../contracts.js";
import type { Db } from "../db.js";
import type { BriefingDirective } from "../feedback/briefing-directives.js";
import type { NotificationSubjectKind } from "../notices/contract.js";
import { broadcast } from "../sse.js";
import { agendaHolder, agendaSessionRef } from "./agendas.js";
import { storedAttestationState } from "../feedback/review-attestation.js";
import { agendaItemSubmissions, type AgendaItemSubmissionRecord } from "./item-review.js";
import { agendaItemMoves, type ItemRow } from "./items.js";
import { agendaItemDirectives } from "./review.js";

/** Subject kinds of the session notices the user's agenda actions raise; a submission or a hand-over wakes the session. */
export const AGENDA_NOTICE_KINDS = {
  submission: "agenda_submission", close: "agenda_close", reopen: "agenda_reopen", rule: "agenda_rule", hand: "agenda_hand",
} as const satisfies Record<string, NotificationSubjectKind>;

const QUOTE_LIMIT = 160;

export function quoted(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return `"${flat.length > QUOTE_LIMIT ? `${flat.slice(0, QUOTE_LIMIT - 1)}…` : flat}"`;
}

export function answerText(value: FeedbackResponseValue, directive: BriefingDirective | undefined): string {
  const label = (key: string) => directive?.options.find((option) => option.key === key)?.label ?? key;
  if ("verdict" in value) return value.verdict;
  if ("option_key" in value) return label(value.option_key);
  if ("option_keys" in value) return value.option_keys.map(label).join(", ");
  if ("rating" in value) return `${value.rating} of 5`;
  return quoted(value.text);
}

/** A notice carries an item's body up to this many characters; a hook call holds at most `MESSAGE_SIZE.hook_call_bytes`. */
const BODY_EXCERPT_LIMIT = 1000;

const excerpt = (body: string) => body.length > BODY_EXCERPT_LIMIT ? `${body.slice(0, BODY_EXCERPT_LIMIT - 1)}…` : body;

/** A notice raised to the holder of an agenda. */
export type HolderNotice = { id: string; holder: AgendaSession };

/** Raises a session notice to the holder of the agenda; an agenda no session holds gets none. */
export function raiseHolderNotice(db: Db, agendaId: string, kind: NotificationSubjectKind, subjectId: string, text: string,
  now: number): HolderNotice | null {
  const holder = agendaHolder(db, agendaId);
  if (!holder) return null;
  const id = randomUUID();
  db.prepare(`INSERT INTO notifications (id, subject_kind, subject_id, recipient_kind, recipient_provider, recipient_id,
    responsible_agent_ref, raised_at, text) VALUES (?, ?, ?, 'session', ?, ?, ?, ?, ?)`)
    .run(id, kind, subjectId, holder.provider, holder.provider_session_id, agendaSessionRef(holder), now, text);
  db.afterCommit(() => broadcast(DOMAIN_EVENTS.NOTIFICATION_CHANGED, { id }));
  return { id, holder };
}

/** Records that the notice carries the submissions. */
export function linkSubmissions(db: Db, noticeId: string, submissionIds: readonly string[]): void {
  const link = db.prepare("INSERT INTO agenda_submission_notices (submission_id, notification_id) VALUES (?, ?)");
  for (const id of submissionIds) link.run(id, noticeId);
}

/** The submissions on the items' rounds that no delivered notice carried, by item, oldest first. */
export function unreceivedSubmissions(db: Db, itemIds: readonly string[]): Map<string, string[]> {
  const rows = db.prepare(`SELECT r.agenda_item_id AS item_id, s.id FROM review_rounds r JOIN briefing_submissions s ON s.round_id = r.id
    WHERE r.agenda_item_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (
      SELECT 1 FROM agenda_submission_notices l JOIN notifications n ON n.id = l.notification_id
       WHERE l.submission_id = s.id AND n.delivered_at IS NOT NULL)
    ORDER BY s.created_at, s.rowid`).all(JSON.stringify(itemIds)) as Array<{ item_id: string; id: string }>;
  const byItem = new Map<string, string[]>();
  for (const row of rows) byItem.set(row.item_id, [...byItem.get(row.item_id) ?? [], row.id]);
  return byItem;
}

/** The submissions, of those given, that a notice owed to `session` already carries. */
function owedTo(db: Db, session: AgendaSession, submissionIds: readonly string[]): Set<string> {
  return new Set((db.prepare(`SELECT l.submission_id FROM agenda_submission_notices l JOIN notifications n ON n.id = l.notification_id
    WHERE l.submission_id IN (SELECT value FROM json_each(?)) AND n.delivered_at IS NULL
      AND n.recipient_provider = ? AND n.recipient_id = ?`)
    .all(JSON.stringify(submissionIds), session.provider, session.provider_session_id) as Array<{ submission_id: string }>)
    .map((row) => row.submission_id));
}

/** What one submission held, as the notice that carries it again tells it. */
function submissionLines(db: Db, detail: AgendaItemSubmissionRecord, directives: readonly BriefingDirective[]): string[] {
  const directive = (key: string) => detail.current_version ? directives.find((entry) => entry.key === key) : undefined;
  return [
    `- submission ${detail.ordinal} (${detail.current_version ? "" : "on an earlier version, "}${storedAttestationState(db, detail.submission_id)}):`,
    ...detail.answers.map((answer) => `  answered ${answer.key}: ${answerText(answer.value, directive(answer.key))}`),
    ...detail.annotations.map((note) => note.kind === "comment"
      ? `  commented on ${quoted(note.quote)}: ${note.body}`
      : `  suggested replacing ${quoted(note.quote)} with ${quoted(note.replacement_text ?? "")}${note.body ? `: ${note.body}` : ""}`),
  ];
}

/**
 * Raises, to the holder of the agenda, every submission on its open items
 * `rows` that no session has received and no notice owed to that holder
 * already carries, in one waking notice with each item's text. Returns the
 * holder when it raised one.
 */
export function raiseUnreceived(db: Db, agendaId: string, rows: readonly ItemRow[], now: number): AgendaSession | null {
  const holder = agendaHolder(db, agendaId);
  const open = rows.filter((row) => row.agenda_id === agendaId && row.closed_at === null);
  if (!holder || open.length === 0) return null;
  const unreceived = unreceivedSubmissions(db, open.map((row) => row.id));
  const owed = owedTo(db, holder, [...unreceived.values()].flat());
  const carried: string[] = [];
  const sections = open.flatMap((row) => {
    const pending = new Set((unreceived.get(row.id) ?? []).filter((id) => !owed.has(id)));
    if (pending.size === 0) return [];
    carried.push(...pending);
    const details = agendaItemSubmissions(db, row).filter((detail) => pending.has(detail.submission_id));
    return [[`Item ${row.ordinal}, ${quoted(row.title)}:`, excerpt(row.body), ...details.flatMap((detail) => submissionLines(db, detail, agendaItemDirectives(row)))]
      .filter((line) => line !== "").join("\n")];
  });
  if (carried.length === 0) return null;
  const text = [
    "Mandible: this session's agenda holds answers the user sent that no session has received. They are replies, not approvals.",
    ...sections,
    "Run `mandible agenda show <n>` for an item and its submissions.",
  ].join("\n\n");
  const notice = raiseHolderNotice(db, agendaId, AGENDA_NOTICE_KINDS.submission, carried[0], text, now)!;
  linkSubmissions(db, notice.id, carried);
  return notice.holder;
}

const shortAgenda = (agendaId: string) => agendaId.slice(0, 8);

const moverName = (mover: AgendaActor) => mover.kind === "user" ? "the user" : mover.agent_ref;

/**
 * Raises, to the holder of the agenda the item was handed into, one waking
 * notice with the item as its subject, naming the mover, with the item's
 * text, its moves and every submission on it, and links the submissions no
 * session has received to it, so that the notice delivers them. Returns the holder.
 */
export function raiseHandNotice(db: Db, row: ItemRow, mover: AgendaActor, now: number): AgendaSession | null {
  const unreceived = unreceivedSubmissions(db, [row.id]).get(row.id) ?? [];
  const moves = agendaItemMoves(db, row.id).map((move) => `- moved from item ${move.from.ordinal} of agenda ${shortAgenda(move.from.agenda_id)}`
    + ` to item ${move.to.ordinal} of agenda ${shortAgenda(move.to.agenda_id)} by ${moverName(move.moved_by)}`);
  const submissions = agendaItemSubmissions(db, row).flatMap((detail) => [
    ...submissionLines(db, detail, agendaItemDirectives(row)),
    ...(unreceived.includes(detail.submission_id) ? ["  (not yet received by any session)"] : []),
  ]);
  const text = [
    `Mandible: ${moverName(mover)} handed agenda item ${row.ordinal} to this session. Submissions on it are replies, not approvals.`,
    [`Item ${row.ordinal}, ${quoted(row.title)} (${row.kind}):`, excerpt(row.body), ...moves, ...submissions].filter((line) => line !== "").join("\n"),
    "Run `mandible agenda show <n>` for the item and its submissions.",
  ].join("\n\n");
  const notice = raiseHolderNotice(db, row.agenda_id, AGENDA_NOTICE_KINDS.hand, row.id, text, now);
  if (!notice) return null;
  linkSubmissions(db, notice.id, unreceived);
  return notice.holder;
}
