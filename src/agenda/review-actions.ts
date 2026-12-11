import { randomUUID } from "node:crypto";
import { canonicalJson } from "../canonical-json.js";
import {
  DOMAIN_EVENTS, type AgendaItem, type AgendaItemAnnotationRequest, type AgendaItemAnswerRequest, type AgendaItemError,
  type AgendaItemEditRequest, type AgendaReviewPending, type AgendaRuleAddRequest, type AgendaSession, type AgendaSubmitResponse, type FeedbackResponseValue,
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
import { agendaHolder, agendaSessionRef, ensureSessionAgenda } from "./agendas.js";
import { itemRoundStates, pendingMembers, storedItemRounds, type ItemRoundState } from "./item-review.js";
import {
  checkDirectives, closeAgendaItem, editAgendaItem, insertAgendaItem, itemRowById, reopenAgendaItem, writableItem, type ItemRow,
} from "./items.js";
import { ruleText } from "./rules.js";
import { agendaItemReviewRound, reviewTextDirectives, type AgendaItemReviewRound } from "./review.js";

/** Subject kinds of the session notices the user's agenda actions raise; a submission wakes the session. */
export const AGENDA_NOTICE_KINDS = {
  submission: "agenda_submission", close: "agenda_close", reopen: "agenda_reopen", rule: "agenda_rule",
} as const satisfies Record<string, NotificationSubjectKind>;

/** The outcome recorded when the user closes an item. */
export const USER_CLOSE_OUTCOME = "Closed by the user.";

type Refusal = { ok: false; error: AgendaItemError };
const conflict = (error: string): Refusal => ({ ok: false, error: { code: "review_conflict", error } });
const closed = (row: ItemRow): Refusal =>
  ({ ok: false, error: { code: "item_state_conflict", error: `Item ${row.ordinal} is closed.` } });
const USER = { kind: "user" } as const;

function ensureRound(db: Db, round: AgendaItemReviewRound): void {
  if (!db.prepare("SELECT 1 FROM review_rounds WHERE id = ?").get(round.id)) {
    createReviewRound(db, round.id, round.owner, [round.binding]);
  }
}

function actor(round: Pick<AgendaItemReviewRound, "id" | "owner">, reviewer: string): ReviewActor & { owner: AgendaItemReviewRound["owner"] } {
  return { roundId: round.id, owner: round.owner, actorUserId: reviewer };
}

/**
 * Appends the user's annotation event on a version of the item. A new
 * annotation is made on the current version, whose round is stored on first
 * use; a retraction or edit may name any version's round, so drafts made
 * before an agent's edit of the item keep their anchor.
 */
export function annotateAgendaItem(db: Db, ref: string, reviewer: string,
  input: AgendaItemAnnotationRequest, now: number): Result<string, AgendaItemError> {
  return db.transaction((): Result<string, AgendaItemError> => {
    const found = writableItem(db, USER, ref);
    if (!found.ok) return found;
    const row = found.value;
    const { mutation } = input;
    if (mutation.operation === "edit" && row.closed_at !== null) return closed(row);
    if (mutation.operation === "retract" || mutation.operation === "edit") {
      const round = storedItemRounds(db, row.id).find(({ id }) => id === input.round_id);
      if (!round) return conflict("That version of the item has no review.");
      const result = appendReviewAnnotation(db, actor({ id: round.id, owner: { kind: "agenda_item", item_id: row.id } }, reviewer),
        { id: round.binding_id, source: round.text }, mutation, now);
      return result.ok ? { ok: true, value: result.id }
        : conflict(`The annotation could not be ${mutation.operation === "edit" ? "edited" : "withdrawn"} (${result.reason}).`);
    }
    if (row.closed_at !== null) return closed(row);
    const round = agendaItemReviewRound(row);
    if (round.id !== input.round_id) return conflict("The item changed. Select the text again.");
    ensureRound(db, round);
    const result = appendReviewAnnotation(db, actor(round, reviewer), { id: round.binding.id, source: round.binding.source.text }, mutation, now);
    return result.ok ? { ok: true, value: result.id } : conflict(`The annotation could not be saved (${result.reason}).`);
  }).immediate();
}

/** Sets or retracts the user's answer to a field of the item's current version, storing its round on first use. */
export function answerAgendaItem(db: Db, ref: string, reviewer: string,
  input: AgendaItemAnswerRequest, now: number): Result<string, AgendaItemError> {
  return db.transaction((): Result<string, AgendaItemError> => {
    const found = writableItem(db, USER, ref);
    if (!found.ok) return found;
    const row = found.value;
    if (row.closed_at !== null) return closed(row);
    const round = agendaItemReviewRound(row);
    if (round.id !== input.round_id) return conflict("The item changed. Answer it again.");
    const directive = reviewTextDirectives(round.binding.source.text).find(({ key }) => key === input.key);
    if (!directive) return { ok: false, error: { code: "invalid_answer", error: `Item ${row.ordinal} has no field ${input.key}.` } };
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

/** Raises a session notice to the holder of the item's agenda; an agenda no session holds gets none. */
function raiseHolderNotice(db: Db, agendaId: string, kind: NotificationSubjectKind, subjectId: string, text: string,
  now: number): AgendaSession | null {
  const holder = agendaHolder(db, agendaId);
  if (!holder) return null;
  const id = randomUUID();
  db.prepare(`INSERT INTO notifications (id, subject_kind, subject_id, recipient_kind, recipient_provider, recipient_id,
    responsible_agent_ref, raised_at, text) VALUES (?, ?, ?, 'session', ?, ?, ?, ?, ?)`)
    .run(id, kind, subjectId, holder.provider, holder.provider_session_id, agendaSessionRef(holder), now, text);
  db.afterCommit(() => broadcast(DOMAIN_EVENTS.NOTIFICATION_CHANGED, { id }));
  return holder;
}

const pendingKey = (pending: readonly AgendaReviewPending[]) =>
  canonicalJson([...pending].sort((a, b) => a.round_id.localeCompare(b.round_id)).map(({ round_id, members }) => [round_id, [...members].sort()]));

/** The items whose rounds `pending` names, by agenda and ordinal; null when a round is not an agenda item's. */
function pendingItems(db: Db, pending: readonly AgendaReviewPending[]): ItemRow[] | null {
  const rounds = db.prepare(`SELECT id, agenda_item_id FROM review_rounds WHERE id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(pending.map((entry) => entry.round_id))) as Array<{ id: string; agenda_item_id: string | null }>;
  if (rounds.length !== new Set(pending.map((entry) => entry.round_id)).size || rounds.some((round) => round.agenda_item_id === null)) return null;
  return [...new Set(rounds.map((round) => round.agenda_item_id!))].map((id) => itemRowById(db, id)!)
    .sort((a, b) => a.agenda_id.localeCompare(b.agenda_id) || a.ordinal - b.ordinal);
}

/** What a submit did: its submissions, and the holders it raised a waking notice to. */
export type AgendaSubmit = { response: AgendaSubmitResponse; holders: AgendaSession[] };

/**
 * Sends everything the user has not sent on the items whose rounds `expected`
 * names, as the view showed it: one unsigned checkpoint submission per round
 * with pending changes, and one notice per agenda to its holder, listing them
 * per item.
 */
export function submitAgendaReview(db: Db, reviewer: string, expected: readonly AgendaReviewPending[],
  now: number): Result<AgendaSubmit, AgendaItemError> {
  return db.transaction((): Result<AgendaSubmit, AgendaItemError> => {
    const rows = pendingItems(db, expected);
    if (!rows) return conflict("The review changed since it was shown. Look again before sending.");
    const work = rows.flatMap((row) => {
      const states = itemRoundStates(db, row.id, reviewer).flatMap((state) => {
        const members = pendingMembers(state);
        return members ? [{ state, members }] : [];
      });
      return states.length > 0 ? [{ row, states }] : [];
    });
    const actual = work.flatMap(({ states }) => states.map(({ state, members }) => ({ round_id: state.round.id, members })));
    if (pendingKey(actual) !== pendingKey(expected)) return conflict("The review changed since it was shown. Look again before sending.");
    const submissions: AgendaSubmitResponse["submissions"] = [];
    const agendas = new Map<string, { first: string; sections: string[] }>();
    for (const { row, states } of work) {
      const current = agendaItemReviewRound(row).id;
      const start = submissions.length;
      const lines: string[] = [];
      for (const { state } of states) {
        const owner = { kind: "agenda_item" as const, item_id: row.id };
        const input = {
          annotationEventIds: state.annotations.map((note) => note.annotation_event_id),
          answers: state.answers.map(({ directive_instance_id, response_event_id }) => ({ directive_instance_id, response_event_id })),
          comparisonTargets: [{ document_binding_id: state.round.binding_id, target: null }],
          supersedesSubmissionId: state.latest?.id ?? null,
        };
        const submitter = actor({ id: state.round.id, owner }, reviewer);
        const prepared = prepareReviewSubmission(db, submitter, input);
        if (!prepared.ok) throw new Error(`Agenda item round ${state.round.id} could not be prepared: ${prepared.reason}`);
        const committed = commitReviewSubmission(db, submitter, input, prepared.content, { kind: "checkpoint" }, now);
        if (!committed.ok) throw new Error(`Agenda item round ${state.round.id} could not be submitted: ${committed.reason}`);
        submissions.push({ item_id: row.id, round_id: state.round.id, submission_id: committed.submission.submission_id,
          ordinal: committed.submission.ordinal });
        lines.push(...roundLines(state, state.round.id !== current));
      }
      const agenda = agendas.get(row.agenda_id) ?? { first: submissions[start].submission_id, sections: [] };
      agenda.sections.push([`Item ${row.ordinal}, ${quoted(row.title)}${row.closed_at === null ? "" : " (closed)"}:`, ...lines].join("\n"));
      agendas.set(row.agenda_id, agenda);
    }
    const holders = [...agendas].flatMap(([agendaId, { first, sections }]) => {
      const text = [
        "Mandible: the user sent a review of this session's agenda items. It is a reply, not an approval.",
        ...sections,
        "Run `mandible agenda show <n>` for an item and its submissions.",
      ].join("\n\n");
      const holder = raiseHolderNotice(db, agendaId, AGENDA_NOTICE_KINDS.submission, first, text, now);
      return holder ? [holder] : [];
    });
    return { ok: true, value: { response: { submissions }, holders } };
  }).immediate();
}

/** Tells the holder of a rule's agenda, at its next hook and without a wake, what the user did to the rule, with its full text. */
function raiseRuleNotice(db: Db, rule: AgendaItem, what: string, now: number): void {
  raiseHolderNotice(db, rule.agenda_id, AGENDA_NOTICE_KINDS.rule, rule.id, `Mandible: the user ${what} this rule of the session's agenda:\n${ruleText(rule)}`, now);
}

/** The user closes an item, which for a rule withdraws it; its agenda's holder is told at its next hook, without a wake. */
export function userCloseAgendaItem(db: Db, ref: string, now: number): Result<AgendaItem, AgendaItemError> {
  return db.transaction((): Result<AgendaItem, AgendaItemError> => {
    const result = closeAgendaItem(db, USER, ref, USER, USER_CLOSE_OUTCOME, now);
    if (!result.ok) return result;
    if (result.value.kind === "rule") raiseRuleNotice(db, result.value, "withdrew", now);
    else raiseHolderNotice(db, result.value.agenda_id, AGENDA_NOTICE_KINDS.close, result.value.id,
      `Mandible: the user closed agenda item ${result.value.ordinal}, ${quoted(result.value.title)}.`, now);
    return result;
  }).immediate();
}

/** The user reopens a closed item, which for a rule puts it back in force; its agenda's holder is told at its next turn, without a wake. */
export function userReopenAgendaItem(db: Db, ref: string, now: number): Result<AgendaItem, AgendaItemError> {
  return db.transaction((): Result<AgendaItem, AgendaItemError> => {
    const result = reopenAgendaItem(db, USER, ref, now);
    if (!result.ok) return result;
    if (result.value.kind === "rule") raiseRuleNotice(db, result.value, "reinstated", now);
    else raiseHolderNotice(db, result.value.agenda_id, AGENDA_NOTICE_KINDS.reopen, result.value.id,
      `Mandible: the user reopened agenda item ${result.value.ordinal}, ${quoted(result.value.title)}.`, now);
    return result;
  }).immediate();
}

/** The user adds a rule to an agenda, named by its id or by a session; the holder is told without a wake. */
export function userAddRule(db: Db, input: AgendaRuleAddRequest, resolveSession: (ref: string) => AgendaSession | null,
  now: number): Result<AgendaItem, AgendaItemError> {
  const text = { kind: "rule" as const, title: input.title, body: input.body };
  const refused = checkDirectives(text);
  if (refused) return { ok: false, error: refused };
  return db.transaction((): Result<AgendaItem, AgendaItemError> => {
    let agendaId: string;
    if ("agenda_id" in input) {
      if (!db.prepare("SELECT 1 FROM agendas WHERE id = ?").get(input.agenda_id)) {
        return { ok: false, error: { code: "agenda_not_found", error: `No agenda ${input.agenda_id}.` } };
      }
      agendaId = input.agenda_id;
    } else {
      const session = resolveSession(input.session);
      if (!session) return { ok: false, error: { code: "invalid_target", error: `${input.session} names no agent session.` } };
      agendaId = ensureSessionAgenda(db, session, now);
    }
    const rule = insertAgendaItem(db, agendaId, text, USER, now);
    raiseRuleNotice(db, rule, "added", now);
    return { ok: true, value: rule };
  }).immediate();
}

/** The user edits or confirms a rule's text; the holder is told without a wake. */
export function userEditRule(db: Db, ref: string, edit: AgendaItemEditRequest, now: number): Result<AgendaItem, AgendaItemError> {
  return db.transaction((): Result<AgendaItem, AgendaItemError> => {
    const before = writableItem(db, USER, ref);
    if (!before.ok) return before;
    if (before.value.closed_at !== null) return closed(before.value);
    const result = editAgendaItem(db, USER, ref, edit, now);
    if (!result.ok) return result;
    const unchanged = before.value.title === result.value.title && before.value.body === result.value.body;
    raiseRuleNotice(db, result.value, unchanged ? "confirmed" : "changed", now);
    return result;
  }).immediate();
}
