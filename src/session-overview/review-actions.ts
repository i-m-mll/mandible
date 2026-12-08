import { randomUUID } from "node:crypto";
import { canonicalJson } from "../canonical-json.js";
import {
  DOMAIN_EVENTS, type FeedbackResponseValue, type OverviewItem, type OverviewItemAnnotationRequest, type OverviewItemAnswerRequest,
  type OverviewItemError, type OverviewReviewPending, type OverviewSubmitResponse,
} from "../contracts.js";
import type { Db } from "../db.js";
import type { NotificationSubjectKind } from "../notices/contract.js";
import type { BriefingDirective } from "../feedback/briefing-directives.js";
import { BriefingStoreError } from "../feedback/briefing-errors.js";
import { appendDirectiveAnswer } from "../feedback/review-answers.js";
import {
  appendReviewAnnotation, commitReviewSubmission, createReviewRound, prepareReviewSubmission, type ReviewActor,
} from "../feedback/review-store.js";
import { broadcast } from "../sse.js";
import type { Result } from "../tags/tag.js";
import { itemRoundStates, pendingMembers, storedItemRounds, type ItemRoundState } from "./item-review.js";
import {
  closeOverviewItem, itemRow, overviewItemRows, overviewSessionRef, reopenOverviewItem, type OverviewSession,
} from "./items.js";
import { overviewItemReviewRound, reviewTextDirectives, type OverviewItemReviewRound } from "./review.js";

/** Subject kinds of the session notices the user's overview actions raise; a submission wakes the session. */
export const OVERVIEW_NOTICE_KINDS = {
  submission: "overview_submission", close: "overview_close", reopen: "overview_reopen",
} as const satisfies Record<string, NotificationSubjectKind>;

/** The outcome recorded when the user closes an item from the overview. */
export const USER_CLOSE_OUTCOME = "Closed by the user.";

type Refusal = { ok: false; error: OverviewItemError };
const conflict = (error: string): Refusal => ({ ok: false, error: { code: "review_conflict", error } });
const notFound = (ordinal: number): Refusal =>
  ({ ok: false, error: { code: "item_not_found", error: `This session has no overview item ${ordinal}.` } });
const closed = (ordinal: number): Refusal =>
  ({ ok: false, error: { code: "item_state_conflict", error: `Item ${ordinal} is closed.` } });

function ensureRound(db: Db, round: OverviewItemReviewRound): void {
  if (!db.prepare("SELECT 1 FROM review_rounds WHERE id = ?").get(round.id)) {
    createReviewRound(db, round.id, round.owner, [round.binding]);
  }
}

function actor(round: Pick<OverviewItemReviewRound, "id" | "owner">, reviewer: string): ReviewActor & { owner: OverviewItemReviewRound["owner"] } {
  return { roundId: round.id, owner: round.owner, actorUserId: reviewer };
}

/**
 * Appends the user's annotation event on a version of the item. A new
 * annotation is made on the current version, whose round is stored on first
 * use; a retraction or edit may name any version's round, so drafts made
 * before an agent's edit of the item keep their anchor.
 */
export function annotateOverviewItem(db: Db, session: OverviewSession, ordinal: number, reviewer: string,
  input: OverviewItemAnnotationRequest, now: number): Result<string, OverviewItemError> {
  return db.transaction((): Result<string, OverviewItemError> => {
    const row = itemRow(db, session, ordinal);
    if (!row) return notFound(ordinal);
    const { mutation } = input;
    if (mutation.operation === "edit" && row.closed_at !== null) return closed(ordinal);
    if (mutation.operation === "retract" || mutation.operation === "edit") {
      const round = storedItemRounds(db, row.id).find(({ id }) => id === input.round_id);
      if (!round) return conflict("That version of the item has no review.");
      const result = appendReviewAnnotation(db, actor({ id: round.id, owner: { kind: "overview_item", item_id: row.id } }, reviewer),
        { id: round.binding_id, source: round.text }, mutation, now);
      return result.ok ? { ok: true, value: result.id }
        : conflict(`The annotation could not be ${mutation.operation === "edit" ? "edited" : "withdrawn"} (${result.reason}).`);
    }
    if (row.closed_at !== null) return closed(ordinal);
    const round = overviewItemReviewRound(row);
    if (round.id !== input.round_id) return conflict("The item changed. Select the text again.");
    ensureRound(db, round);
    const result = appendReviewAnnotation(db, actor(round, reviewer), { id: round.binding.id, source: round.binding.source.text }, mutation, now);
    return result.ok ? { ok: true, value: result.id } : conflict(`The annotation could not be saved (${result.reason}).`);
  }).immediate();
}

/** Sets or retracts the user's answer to a field of the item's current version, storing its round on first use. */
export function answerOverviewItem(db: Db, session: OverviewSession, ordinal: number, reviewer: string,
  input: OverviewItemAnswerRequest, now: number): Result<string, OverviewItemError> {
  return db.transaction((): Result<string, OverviewItemError> => {
    const row = itemRow(db, session, ordinal);
    if (!row) return notFound(ordinal);
    if (row.closed_at !== null) return closed(ordinal);
    const round = overviewItemReviewRound(row);
    if (round.id !== input.round_id) return conflict("The item changed. Answer it again.");
    const directive = reviewTextDirectives(round.binding.source.text).find(({ key }) => key === input.key);
    if (!directive) return { ok: false, error: { code: "invalid_answer", error: `Item ${ordinal} has no field ${input.key}.` } };
    ensureRound(db, round);
    try {
      const id = appendDirectiveAnswer(db, { roundId: round.id, actorUserId: reviewer, bindingId: round.binding.id }, {
        id: `${round.binding.id}:${directive.key}`, response_type: directive.type,
        options_json: JSON.stringify(directive.options), variants_json: JSON.stringify(directive.variants),
      }, input.mutation, now);
      return { ok: true, value: id };
    } catch (error) {
      if (!(error instanceof BriefingStoreError)) throw error;
      return error.status === 409 ? conflict(error.message) : { ok: false, error: { code: "invalid_answer", error: error.message } };
    }
  }).immediate();
}

const QUOTE_LIMIT = 160;

function quoted(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return `"${flat.length > QUOTE_LIMIT ? `${flat.slice(0, QUOTE_LIMIT - 1)}…` : flat}"`;
}

function answerText(value: FeedbackResponseValue, directive: BriefingDirective | undefined): string {
  const label = (key: string) => directive?.options.find((option) => option.key === key)?.label ?? key;
  if ("verdict" in value) return value.verdict;
  if ("option_key" in value) return label(value.option_key);
  if ("option_keys" in value) return value.option_keys.map(label).join(", ");
  if ("rating" in value) return `${value.rating} of 5`;
  return quoted(value.text);
}

/** What one round's submission tells the agent: answers and annotations new since the round's last submission, and withdrawals. */
function roundLines(state: ItemRoundState, earlier: boolean): string[] {
  const sent = state.latest?.members ?? new Set<string>();
  const directives = new Map(reviewTextDirectives(state.round.text).map((directive) => [directive.key, directive]));
  const lines = [
    ...state.answers.filter((answer) => !sent.has(answer.response_event_id))
      .map((answer) => `answered ${answer.key}: ${answerText(answer.value, directives.get(answer.key))}`),
    ...state.annotations.filter((note) => !sent.has(note.annotation_event_id)).map((note) => note.kind === "comment"
      ? `commented on ${quoted(note.quote)}: ${note.body}`
      : `suggested replacing ${quoted(note.quote)} with ${quoted(note.replacement_text ?? "")}${note.body ? `: ${note.body}` : ""}`),
  ];
  const kept = new Set([...state.annotations.map((note) => note.annotation_event_id), ...state.answers.map((answer) => answer.response_event_id)]);
  const withdrawn = [...sent].filter((id) => !kept.has(id)).length;
  if (withdrawn > 0) lines.push(`withdrew ${withdrawn} earlier ${withdrawn === 1 ? "answer or annotation" : "answers or annotations"}`);
  return lines.map((line) => `- ${earlier ? "(on an earlier version) " : ""}${line}`);
}

function raiseSessionNotice(db: Db, session: OverviewSession, kind: string, subjectId: string, text: string, now: number): string {
  const id = randomUUID();
  db.prepare(`INSERT INTO notifications (id, subject_kind, subject_id, recipient_kind, recipient_provider, recipient_id,
    responsible_agent_ref, raised_at, text) VALUES (?, ?, ?, 'session', ?, ?, ?, ?, ?)`)
    .run(id, kind, subjectId, session.provider, session.provider_session_id, overviewSessionRef(session), now, text);
  db.afterCommit(() => broadcast(DOMAIN_EVENTS.NOTIFICATION_CHANGED, { id }));
  return id;
}

const pendingKey = (pending: readonly OverviewReviewPending[]) =>
  canonicalJson([...pending].sort((a, b) => a.round_id.localeCompare(b.round_id)).map(({ round_id, members }) => [round_id, [...members].sort()]));

/**
 * Sends everything the user has not sent across the session's items, as the
 * overview showed it (`expected`): one unsigned checkpoint submission per
 * round with pending changes, and one session notice listing them per item.
 */
export function submitOverviewReview(db: Db, session: OverviewSession, reviewer: string, expected: readonly OverviewReviewPending[],
  now: number): Result<OverviewSubmitResponse, OverviewItemError> {
  return db.transaction((): Result<OverviewSubmitResponse, OverviewItemError> => {
    const work = overviewItemRows(db, session).sort((a, b) => a.ordinal - b.ordinal).flatMap((row) => {
      const states = itemRoundStates(db, row.id, reviewer).flatMap((state) => {
        const members = pendingMembers(state);
        return members ? [{ state, members }] : [];
      });
      return states.length > 0 ? [{ row, states }] : [];
    });
    const actual = work.flatMap(({ states }) => states.map(({ state, members }) => ({ round_id: state.round.id, members })));
    if (pendingKey(actual) !== pendingKey(expected)) return conflict("The review changed since it was shown. Look again before sending.");
    const submissions: OverviewSubmitResponse["submissions"] = [];
    const sections: string[] = [];
    for (const { row, states } of work) {
      const current = overviewItemReviewRound(row).id;
      const lines: string[] = [];
      for (const { state } of states) {
        const owner = { kind: "overview_item" as const, item_id: row.id };
        const input = {
          annotationEventIds: state.annotations.map((note) => note.annotation_event_id),
          answers: state.answers.map(({ directive_instance_id, response_event_id }) => ({ directive_instance_id, response_event_id })),
          comparisonTargets: [{ document_binding_id: state.round.binding_id, target: null }],
          supersedesSubmissionId: state.latest?.id ?? null,
        };
        const submitter = actor({ id: state.round.id, owner }, reviewer);
        const prepared = prepareReviewSubmission(db, submitter, input);
        if (!prepared.ok) throw new Error(`Overview item round ${state.round.id} could not be prepared: ${prepared.reason}`);
        const committed = commitReviewSubmission(db, submitter, input, prepared.content, { kind: "checkpoint" }, now);
        if (!committed.ok) throw new Error(`Overview item round ${state.round.id} could not be submitted: ${committed.reason}`);
        submissions.push({ item_ordinal: row.ordinal, round_id: state.round.id, submission_id: committed.submission.submission_id,
          ordinal: committed.submission.ordinal });
        lines.push(...roundLines(state, state.round.id !== current));
      }
      sections.push([`Item ${row.ordinal}, ${quoted(row.title)}${row.closed_at === null ? "" : " (closed)"}:`, ...lines].join("\n"));
    }
    const text = [
      "Mandible: the user sent a review of this session's overview items. It is a reply, not an approval.",
      ...sections,
      `Run \`mandible overview show <n>\` for an item and its submissions.`,
    ].join("\n\n");
    raiseSessionNotice(db, session, OVERVIEW_NOTICE_KINDS.submission, submissions[0].submission_id, text, now);
    return { ok: true, value: { submissions } };
  }).immediate();
}

/** The user closes an item; the session is told at its next hook, without a wake. */
export function userCloseOverviewItem(db: Db, session: OverviewSession, ordinal: number, now: number): Result<OverviewItem, OverviewItemError> {
  return db.transaction((): Result<OverviewItem, OverviewItemError> => {
    const result = closeOverviewItem(db, session, ordinal, { kind: "user" }, USER_CLOSE_OUTCOME, now);
    if (!result.ok) return result;
    raiseSessionNotice(db, session, OVERVIEW_NOTICE_KINDS.close, result.value.id,
      `Mandible: the user closed overview item ${ordinal}, ${quoted(result.value.title)}.`, now);
    return result;
  }).immediate();
}

/** The user reopens a closed item from the overview; the session is told at its next turn, without a wake. */
export function userReopenOverviewItem(db: Db, session: OverviewSession, ordinal: number, now: number): Result<OverviewItem, OverviewItemError> {
  return db.transaction((): Result<OverviewItem, OverviewItemError> => {
    const result = reopenOverviewItem(db, session, ordinal, now);
    if (!result.ok) return result;
    raiseSessionNotice(db, session, OVERVIEW_NOTICE_KINDS.reopen, result.value.id,
      `Mandible: the user reopened overview item ${ordinal}, ${quoted(result.value.title)}.`, now);
    return result;
  }).immediate();
}
