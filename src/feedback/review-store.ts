import type { ReviewChangeEdit } from "./request-draft-types.js";
import { createHash, randomUUID } from "node:crypto";
import type { Db } from "../db.js";
import { canonicalJson } from "../canonical-json.js";
import { reviewRangeMatches } from "./review-ranges.js";
import { requestOriginJson } from "../request-origin.js";
import type {
  ReviewAnnotation, ReviewDocumentBinding, ReviewDocumentReference, ReviewRange,
  ReviewThreadActor, ReviewThreadEvent, ReviewThreadMutation, StandingDraftOrigin,
} from "./review-types.js";

export type ReviewRoundOwner = { kind: "briefing"; briefing_id: string }
  | { kind: "request_revision"; request_id: string }
  | { kind: "standing_document"; document_key: string }
  | { kind: "agenda_item"; item_id: string };
export type ReviewActor = { roundId: string; owner: ReviewRoundOwner; actorUserId: string };

export function createBriefingReviewRound(
  db: Db,
  roundId: string,
  binding: Omit<ReviewDocumentBinding, "round_id" | "id" | "position">,
): void {
  createReviewRound(db, roundId, { kind: "briefing", briefing_id: binding.document_key }, [
    { ...binding, id: roundId, round_id: roundId, position: 0 },
  ]);
}

export function createReviewRound(db: Db, roundId: string, owner: ReviewRoundOwner,
  bindings: readonly ReviewDocumentBinding[],
): void {
  db.prepare(`INSERT INTO review_rounds (id, owner_kind, briefing_round_id, request_id, standing_document_key, agenda_item_id)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run(roundId, owner.kind, owner.kind === "briefing" ? roundId : null,
      owner.kind === "request_revision" ? owner.request_id : null,
      owner.kind === "standing_document" ? owner.document_key : null,
      owner.kind === "agenda_item" ? owner.item_id : null);
  const insert = db.prepare(`INSERT INTO review_document_bindings
    (id, round_id, position, document_key, source_json, comparison_target_json)
    VALUES (?, ?, ?, ?, ?, ?)`);
  for (const binding of bindings) insert.run(binding.id, roundId, binding.position, binding.document_key, canonicalJson(binding.source),
    binding.comparison_target === null ? null : canonicalJson(binding.comparison_target));
}

export function reviewDocumentBindings(db: Db, roundId: string): ReviewDocumentBinding[] {
  const rows = db.prepare(`SELECT id, round_id, position, document_key, source_json, comparison_target_json
    FROM review_document_bindings WHERE round_id = ? ORDER BY position`).all(roundId) as Array<
      Omit<ReviewDocumentBinding, "source" | "comparison_target"> & {
        source_json: string; comparison_target_json: string | null;
      }>;
  return rows.map(({ source_json, comparison_target_json, ...row }) => ({
    ...row,
    source: JSON.parse(source_json),
    comparison_target: comparison_target_json === null ? null : JSON.parse(comparison_target_json),
  }));
}

const EFFECTIVE_REVIEW_ANNOTATION = `e.operation = 'set'
  AND NOT EXISTS (SELECT 1 FROM briefing_annotation_events r WHERE r.retracts_event_id = e.id)`;

export function effectiveReviewAnnotations(db: Db, roundId: string, actorUserId: string): ReviewAnnotation[] {
  return db.prepare(
    `SELECT id AS annotation_event_id, document_binding_id, annotation_kind, start_offset, end_offset,
            quote, body, replacement_text, created_at
       FROM briefing_annotation_events e
      WHERE round_id = ? AND actor_user_id = ? AND ${EFFECTIVE_REVIEW_ANNOTATION}
      ORDER BY created_at, rowid`,
  ).all(roundId, actorUserId) as ReviewAnnotation[];
}

/** The rounds among `roundIds` where the actor holds annotations, of `kind` when given, outside their latest submission. */
export function reviewRoundsWithUnsentAnnotations(db: Db, roundIds: readonly string[], actorUserId: string,
  kind?: ReviewAnnotation["annotation_kind"]): Set<string> {
  if (roundIds.length === 0) return new Set();
  const rows = db.prepare(`SELECT DISTINCT e.round_id FROM briefing_annotation_events e
    WHERE e.round_id IN (SELECT value FROM json_each(?)) AND e.actor_user_id = ?
      AND (? IS NULL OR e.annotation_kind = ?) AND ${EFFECTIVE_REVIEW_ANNOTATION}
      AND NOT EXISTS (
        SELECT 1 FROM briefing_submission_annotations a WHERE a.annotation_event_id = e.id
          AND a.submission_id = (SELECT id FROM briefing_submissions
            WHERE round_id = e.round_id AND actor_user_id = e.actor_user_id ORDER BY ordinal DESC LIMIT 1)
      )`).all(JSON.stringify(roundIds), actorUserId, kind ?? null, kind ?? null) as Array<{ round_id: string }>;
  return new Set(rows.map(({ round_id }) => round_id));
}

export function reviewSubmissionAnnotations(db: Db, submissionId: string): ReviewAnnotation[] {
  return db.prepare(`SELECT e.id AS annotation_event_id, e.document_binding_id, e.annotation_kind,
    e.start_offset, e.end_offset, e.quote, e.body, e.replacement_text, e.created_at
    FROM briefing_submission_annotations a JOIN briefing_annotation_events e ON e.id = a.annotation_event_id
    WHERE a.submission_id = ? ORDER BY e.created_at, e.rowid`).all(submissionId) as ReviewAnnotation[];
}

export function reviewThreadEvents(db: Db, commentIds: readonly string[]) {
  const threads = new Map<string, ReviewThreadEvent[]>();
  if (!commentIds.length) return threads;
  const rows = db.prepare(`SELECT id, comment_id, round_id, operation, body, actor_role, actor_user_id, created_at
    FROM review_thread_events WHERE comment_id IN (SELECT value FROM json_each(?)) ORDER BY sequence`)
    .all(JSON.stringify(commentIds)) as Array<ReviewThreadEvent & { comment_id: string }>;
  for (const { comment_id, ...event } of rows) {
    const thread = threads.get(comment_id) ?? [];
    thread.push(event);
    threads.set(comment_id, thread);
  }
  return threads;
}

export function reviewThreadResolved(events: readonly ReviewThreadEvent[]): boolean {
  return events.filter(event => event.operation === "resolve" || event.operation === "reopen").at(-1)?.operation === "resolve";
}

/** Append in the caller's transaction after authorizing the actor and comment. */
export function appendReviewThreadEvent(db: Db, commentId: string, roundId: string, actor: ReviewThreadActor,
  mutation: ReviewThreadMutation, now: number,
): { ok: true; id: string } | { ok: false; reason: "thread_state_conflict" } {
  const events = reviewThreadEvents(db, [commentId]).get(commentId) ?? [];
  const resolved = reviewThreadResolved(events);
  if ((mutation.operation === "resolve" && resolved) || (mutation.operation === "reopen" && !resolved)
      || (mutation.operation === "address" && (resolved
        || events.some(event => event.operation === "address" && event.round_id === roundId)))) {
    return { ok: false, reason: "thread_state_conflict" };
  }
  const id = randomUUID();
  db.prepare(`INSERT INTO review_thread_events
    (id, comment_id, round_id, operation, body, actor_user_id, actor_role, actor_session_id, created_at, request_origin_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, commentId, roundId, mutation.operation, mutation.operation === "reply" ? mutation.body : null,
      actor.user_id, actor.role, actor.role === "requester" ? actor.session_id : null, now, requestOriginJson());
  return { ok: true, id };
}

export type ReviewAnnotationMutation =
  | { operation: "retract"; annotation_event_id: string }
  | { operation: "edit"; annotation_event_id: string; body: string }
  | (ReviewRange & ({ operation: "set"; kind: "comment"; body: string }
    | { operation: "set"; kind: "suggest_replacement"; body: string | null; replacement_text: string }));

export type ReviewAnnotationResult = { ok: true; id: string }
  | { ok: false; reason: "stale_annotation" | "quote_mismatch" | "annotation_noop" };

/**
 * Append the mutation's events in the caller's write transaction, after checking owner access. An edit retracts its
 * target and sets the same range and quote with the new body on the target's round; the result is the new event.
 */
export function appendReviewAnnotation(db: Db, actor: ReviewActor, document: { id: string; source: string; rangeKind?: "lines" },
  mutation: ReviewAnnotationMutation, now: number, draftOrigin?: StandingDraftOrigin,
): ReviewAnnotationResult {
  if (mutation.operation === "retract" || mutation.operation === "edit") {
    const target = db.prepare(`SELECT annotation_kind, start_offset, end_offset, quote, body, replacement_text, standing_note_draft_origin
      FROM briefing_annotation_events e
      WHERE id = ? AND round_id = ? AND document_binding_id = ? AND actor_user_id = ? AND operation = 'set'
      AND NOT EXISTS (SELECT 1 FROM briefing_annotation_events r WHERE r.retracts_event_id = e.id)`)
      .get(mutation.annotation_event_id, actor.roundId, document.id, actor.actorUserId) as StoredAnnotation | undefined;
    if (!target) return { ok: false, reason: "stale_annotation" };
    if (db.prepare("SELECT 1 FROM review_thread_events WHERE comment_id = ? LIMIT 1").get(mutation.annotation_event_id)) {
      return { ok: false, reason: "stale_annotation" };
    }
    if (mutation.operation === "edit" && mutation.body === target.body) return { ok: false, reason: "annotation_noop" };
    const id = randomUUID();
    db.prepare(`INSERT INTO briefing_annotation_events
      (request_origin_json, id, round_id, briefing_id, document_binding_id, operation, retracts_event_id, actor_user_id, created_at)
      VALUES (?, ?, ?, ?, ?, 'retract', ?, ?, ?)`)
      .run(requestOriginJson(), id, actor.roundId, actor.owner.kind === "briefing" ? actor.owner.briefing_id : null, document.id,
        mutation.annotation_event_id, actor.actorUserId, now);
    if (mutation.operation === "retract") return { ok: true, id };
    return insertAnnotation(db, actor, document.id, { ...target, body: mutation.body }, now);
  }
  const { kind, start_offset, end_offset, quote, body } = mutation;
  const replacement_text = kind === "suggest_replacement" ? mutation.replacement_text : null;
  if (!draftOrigin && !reviewRangeMatches(document.source, mutation, document.rangeKind ?? "text")) {
    return { ok: false, reason: "quote_mismatch" };
  }
  const origin = draftOrigin ? canonicalJson(draftOrigin) : null;
  const duplicate = db.prepare(`SELECT 1 FROM briefing_annotation_events e
    WHERE round_id = ? AND document_binding_id = ? AND actor_user_id = ? AND operation = 'set'
      AND annotation_kind = ? AND start_offset = ? AND end_offset = ? AND quote = ? AND body IS ? AND replacement_text IS ? AND standing_note_draft_origin IS ?
      AND NOT EXISTS (SELECT 1 FROM briefing_annotation_events r WHERE r.retracts_event_id = e.id) LIMIT 1`)
    .get(actor.roundId, document.id, actor.actorUserId, kind, start_offset, end_offset, quote, body, replacement_text, origin);
  if (duplicate) return { ok: false, reason: "annotation_noop" };
  return insertAnnotation(db, actor, document.id, {
    annotation_kind: kind, start_offset, end_offset, quote, body, replacement_text, standing_note_draft_origin: origin,
  }, now);
}

type StoredAnnotation = {
  annotation_kind: "comment" | "suggest_replacement"; start_offset: number; end_offset: number; quote: string;
  body: string | null; replacement_text: string | null; standing_note_draft_origin: string | null;
};

function insertAnnotation(db: Db, actor: ReviewActor, bindingId: string, annotation: StoredAnnotation, now: number): ReviewAnnotationResult {
  const id = randomUUID();
  db.prepare(`INSERT INTO briefing_annotation_events
    (request_origin_json, id, round_id, briefing_id, document_binding_id, operation, annotation_kind, start_offset,
     end_offset, quote, body, replacement_text, actor_user_id, created_at, standing_note_draft_origin)
    VALUES (?, ?, ?, ?, ?, 'set', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(requestOriginJson(), id, actor.roundId, actor.owner.kind === "briefing" ? actor.owner.briefing_id : null, bindingId,
      annotation.annotation_kind, annotation.start_offset, annotation.end_offset, annotation.quote, annotation.body,
      annotation.replacement_text, actor.actorUserId, now, annotation.standing_note_draft_origin);
  return { ok: true, id };
}

export type ReviewSubmissionTarget = {
  document_binding_id: string;
  target: ReviewDocumentReference | null;
};

export function reviewSubmissionTargets(db: Db, submissionId: string): ReviewSubmissionTarget[] {
  return (db.prepare(`SELECT t.document_binding_id, t.comparison_target_json FROM review_submission_targets t
    JOIN review_document_bindings b ON t.document_binding_id = b.id AND t.round_id = b.round_id
    WHERE t.submission_id = ? ORDER BY b.position`).all(submissionId) as Array<{
      document_binding_id: string; comparison_target_json: string | null;
    }>).map(({ document_binding_id, comparison_target_json }) => ({
      document_binding_id,
      target: comparison_target_json === null ? null : JSON.parse(comparison_target_json),
    }));
}

function sameMembers(expected: readonly string[], supplied: readonly string[]): boolean {
  return expected.length === supplied.length && canonicalJson([...expected].sort()) === canonicalJson([...supplied].sort());
}

export type FrozenReviewSubmission = {
  submission_id: string;
  ordinal: number;
  supersedes_submission_id: string | null;
  actor_user_id: string;
  created_at: number;
};

export function submittedChangeEdit(db: Db, submissionId: string): ReviewChangeEdit | null {
  const edit = db.prepare(`SELECT e.* FROM review_submission_change_edits s JOIN request_review_change_edits e
      ON e.request_id = s.request_id AND e.commit_sha = s.commit_sha WHERE s.submission_id = ?`)
    .get(submissionId) as ReviewChangeEdit | undefined;
  return edit ?? null;
}

export type SubmissionStatementOwner =
  | { kind: "briefing"; briefing_id: string }
  | { kind: "agenda_item"; item_id: string }
  | { kind: "request_revision"; auth_request_id: string; lifecycle_revision: number; proof_digest: string };

export type SubmissionOutcome = { kind: "submit" } | { kind: "return" } | { kind: "approve"; approval_digest: string };

/** What the operator decided, beyond the rows a submission freezes. */
export type SubmissionDecision = { owner: SubmissionStatementOwner; outcome: SubmissionOutcome };

/** Everything a submission freezes, as its statement names it: bodies and values, not only ids. */
export type SubmissionContent = {
  submission_id: string;
  round_id: string;
  ordinal: number;
  supersedes_submission_id: string | null;
  documents: Array<{
    binding_id: string;
    document_key: string;
    source: ReviewDocumentReference;
    /** The source's content digest where its reference is not already content-addressed. */
    source_digest: string | null;
    comparison_target: ReviewDocumentReference | null;
  }>;
  annotations: Array<{
    event_id: string;
    binding_id: string;
    kind: "comment" | "suggest_replacement";
    start_offset: number;
    end_offset: number;
    quote: string;
    body: string | null;
    replacement_text: string | null;
  }>;
  answers: Array<{ directive_instance_id: string; directive_key: string | null; response_event_id: string; value: unknown }>;
  change_edit: { commit_sha: string; parent_sha: string } | null;
};

/** The content of a `review_submission` operator statement. */
export type ReviewSubmissionStatement = SubmissionContent & SubmissionDecision;

export function reviewSubmissionStatement(content: SubmissionContent, decision: SubmissionDecision): ReviewSubmissionStatement {
  return { ...content, owner: decision.owner, outcome: decision.outcome };
}

/**
 * The content of a `review_submissions` operator statement: several
 * submissions under one signature, each verified by its membership.
 */
export type ReviewSubmissionsStatement = { submissions: ReviewSubmissionStatement[] };

/** How a submission is attested. `legacy` marks submissions that predate attestation; no code path records one. */
export type SubmissionAttestation =
  | { kind: "operator_statement"; evidence_id: string }
  | { kind: "merge_commit"; evidence_id: string; commit_sha: string }
  | { kind: "checkpoint" }
  | { kind: "legacy" };

/** What a caller attests a new submission with; a signed kind names the decision its statement records. */
export type SubmissionAttestationClaim =
  | { kind: "operator_statement"; evidence_id: string; decision: SubmissionDecision }
  | { kind: "merge_commit"; evidence_id: string; commit_sha: string; decision: SubmissionDecision }
  | { kind: "checkpoint" };

type SubmissionMembers = {
  annotationEventIds: readonly string[];
  answers: readonly { directive_instance_id: string; response_event_id: string }[];
  comparisonTargets: readonly ReviewSubmissionTarget[];
  changeEdit: ReviewChangeEdit | null;
};

function sourceDigest(db: Db, source: ReviewDocumentReference): string | null {
  switch (source.kind) {
    case "artifact_version": {
      const row = db.prepare("SELECT content_hash FROM artifact_version WHERE id = ?").get(source.artifact_version_id) as { content_hash: string } | undefined;
      if (!row) throw new Error(`Review source artifact version ${source.artifact_version_id} is missing.`);
      return row.content_hash;
    }
    case "space_saved_source": {
      const row = db.prepare("SELECT content FROM space_document_history WHERE id = ? AND generation = ?")
        .get(source.history_id, source.generation) as { content: string } | undefined;
      if (!row) throw new Error(`Review source history ${source.history_id} is missing.`);
      return createHash("sha256").update(row.content).digest("hex");
    }
    default: return null;
  }
}

/** The content a submission with these members freezes; a member that does not exist is a defect of the caller. */
export function reviewSubmissionContent(
  db: Db,
  identity: Pick<SubmissionContent, "submission_id" | "round_id" | "ordinal" | "supersedes_submission_id">,
  members: SubmissionMembers,
): SubmissionContent {
  const targets = new Map(members.comparisonTargets.map((target) => [target.document_binding_id, target.target]));
  const documents = reviewDocumentBindings(db, identity.round_id).map((binding) => ({
    binding_id: binding.id,
    document_key: binding.document_key,
    source: binding.source,
    source_digest: sourceDigest(db, binding.source),
    comparison_target: targets.get(binding.id) ?? null,
  }));
  const annotations = (db.prepare(`SELECT id AS event_id, document_binding_id AS binding_id, annotation_kind AS kind,
      start_offset, end_offset, quote, body, replacement_text
    FROM briefing_annotation_events WHERE round_id = ? AND id IN (SELECT value FROM json_each(?)) ORDER BY id`)
    .all(identity.round_id, JSON.stringify(members.annotationEventIds)) as SubmissionContent["annotations"]);
  const answerRows = db.prepare(`SELECT e.directive_instance_id, e.id AS response_event_id, e.value_json,
      COALESCE(i.directive_key, CASE WHEN e.document_binding_id IS NOT NULL
        THEN substr(e.directive_instance_id, length(e.document_binding_id) + 2) END) AS directive_key
    FROM briefing_response_events e LEFT JOIN briefing_directive_instances i ON i.id = e.directive_instance_id
    WHERE e.round_id = ? AND e.id IN (SELECT value FROM json_each(?)) ORDER BY e.directive_instance_id`)
    .all(identity.round_id, JSON.stringify(members.answers.map((answer) => answer.response_event_id))) as Array<{
      directive_instance_id: string; response_event_id: string; value_json: string; directive_key: string | null;
    }>;
  if (annotations.length !== members.annotationEventIds.length || answerRows.length !== members.answers.length) {
    throw new Error("Review submission members are not events of its round.");
  }
  return {
    ...identity,
    documents,
    annotations,
    answers: answerRows.map(({ value_json, ...answer }) => ({
      directive_instance_id: answer.directive_instance_id, directive_key: answer.directive_key,
      response_event_id: answer.response_event_id, value: JSON.parse(value_json) as unknown,
    })),
    change_edit: members.changeEdit ? { commit_sha: members.changeEdit.commit_sha, parent_sha: members.changeEdit.parent_sha } : null,
  };
}

export type ReviewSubmissionInput = {
  annotationEventIds: readonly string[];
  answers: readonly { directive_instance_id: string; response_event_id: string }[];
  comparisonTargets: readonly ReviewSubmissionTarget[];
  supersedesSubmissionId: string | null;
  changeEdit?: ReviewChangeEdit | null;
};

export type SubmissionRefusal =
  | "stale_submission_annotations" | "submission_empty" | "stale_submission" | "submission_noop" | "invalid_submission_targets";

type SubmittingActor = ReviewActor & { owner: Exclude<ReviewRoundOwner, { kind: "standing_document" }> };

/**
 * Read the actor's exact effective membership and the comparison shown for
 * every document, and allocate the submission's id, without writing. The
 * owner authenticates the actor and validates answers and targets first.
 * Resubmitting a briefing round's unchanged review is a noop; a request's
 * submission records the review at a lifecycle event (freeze, return,
 * approval), which is new even when the review is not.
 */
export function prepareReviewSubmission(
  db: Db,
  actor: SubmittingActor,
  input: ReviewSubmissionInput,
  submissionId: string = randomUUID(),
): { ok: true; content: SubmissionContent } | { ok: false; reason: SubmissionRefusal } {
  const { roundId, actorUserId, owner } = actor;
  const current = effectiveReviewAnnotations(db, roundId, actorUserId);
  const currentIds = current.map((event) => event.annotation_event_id);
  if (!sameMembers(currentIds, input.annotationEventIds)) return { ok: false, reason: "stale_submission_annotations" };
  if (owner.kind === "briefing" && input.answers.length === 0 && current.length === 0) {
    return { ok: false, reason: "submission_empty" };
  }
  const bindingIds = reviewDocumentBindings(db, roundId).map((binding) => binding.id);
  if (!sameMembers(bindingIds, input.comparisonTargets.map((target) => target.document_binding_id))) {
    return { ok: false, reason: "invalid_submission_targets" };
  }
  if (input.changeEdit && (owner.kind !== "request_revision" || owner.request_id !== input.changeEdit.request_id)) {
    throw new Error("Change edit belongs to a different review.");
  }
  const latest = db.prepare(
    "SELECT id FROM briefing_submissions WHERE round_id = ? AND actor_user_id = ? ORDER BY ordinal DESC LIMIT 1",
  ).get(roundId, actorUserId) as { id: string } | undefined;
  if ((latest?.id ?? null) !== input.supersedesSubmissionId) return { ok: false, reason: "stale_submission" };
  if (latest && owner.kind === "briefing") {
    const priorAnswers = db.prepare(
      "SELECT response_event_id FROM briefing_submission_answers WHERE submission_id = ?",
    ).all(latest.id) as Array<{ response_event_id: string }>;
    const priorAnnotations = db.prepare(
      "SELECT annotation_event_id FROM briefing_submission_annotations WHERE submission_id = ?",
    ).all(latest.id) as Array<{ annotation_event_id: string }>;
    const targetKeys = (targets: readonly ReviewSubmissionTarget[]) => targets.map((target) => canonicalJson(target));
    if (sameMembers(priorAnswers.map((row) => row.response_event_id), input.answers.map((answer) => answer.response_event_id))
        && sameMembers(priorAnnotations.map((row) => row.annotation_event_id), currentIds)
        && sameMembers(targetKeys(reviewSubmissionTargets(db, latest.id)), targetKeys(input.comparisonTargets))
        && (submittedChangeEdit(db, latest.id)?.commit_sha ?? null) === (input.changeEdit?.commit_sha ?? null)) {
      return { ok: false, reason: "submission_noop" };
    }
  }
  const ordinal = (db.prepare("SELECT COALESCE(MAX(ordinal), 0) + 1 AS n FROM briefing_submissions WHERE round_id = ?")
    .get(roundId) as { n: number }).n;
  return { ok: true, content: reviewSubmissionContent(db, {
    submission_id: submissionId, round_id: roundId, ordinal, supersedes_submission_id: input.supersedesSubmissionId,
  }, { ...input, changeEdit: input.changeEdit ?? null }) };
}

/** Whether a decision names this round's owner and an outcome that owner can have. */
export function decisionFitsOwner(owner: ReviewRoundOwner, decision: SubmissionDecision): boolean {
  if (owner.kind === "briefing") {
    return decision.owner.kind === "briefing" && decision.owner.briefing_id === owner.briefing_id && decision.outcome.kind === "submit";
  }
  if (owner.kind === "agenda_item") {
    return decision.owner.kind === "agenda_item" && decision.owner.item_id === owner.item_id && decision.outcome.kind === "submit";
  }
  return owner.kind === "request_revision" && decision.owner.kind === "request_revision"
    && decision.owner.auth_request_id === owner.request_id && decision.outcome.kind !== "submit";
}

/**
 * The review statement a signature's evidence records, if it records one: a
 * `review_submission` names one submission, a `review_submissions` several.
 */
export function signedReviewStatement(db: Db, evidenceId: string): {
  operator_user_id: string; issued_at: number; credential_id: string | null; details: Record<string, unknown>;
  statement: string; signature: string; submissions: ReviewSubmissionStatement[];
} | null {
  const row = db.prepare("SELECT credential_id, details_json FROM attribution_evidence WHERE id = ? AND evidence_method = 'credential_signature'")
    .get(evidenceId) as { credential_id: string | null; details_json: string } | undefined;
  if (!row) return null;
  const details = JSON.parse(row.details_json) as { statement?: unknown; signature?: unknown };
  if (typeof details.statement !== "string" || typeof details.signature !== "string") return null;
  let parsed: { statement?: unknown; kind?: unknown; operator_user_id?: unknown; issued_at?: unknown; content?: unknown };
  try { parsed = JSON.parse(details.statement) as typeof parsed; } catch { return null; }
  if (parsed.statement !== "mandible-operator-statement@1"
      || typeof parsed.operator_user_id !== "string" || typeof parsed.issued_at !== "number"
      || !parsed.content || typeof parsed.content !== "object") return null;
  let submissions: ReviewSubmissionStatement[];
  if (parsed.kind === "review_submission") submissions = [parsed.content as ReviewSubmissionStatement];
  else if (parsed.kind === "review_submissions" && Array.isArray((parsed.content as { submissions?: unknown }).submissions)) {
    submissions = (parsed.content as ReviewSubmissionsStatement).submissions;
  } else return null;
  return { operator_user_id: parsed.operator_user_id, issued_at: parsed.issued_at, credential_id: row.credential_id, details,
    statement: details.statement, signature: details.signature, submissions };
}

/** The one statement of `submissions` that names the submission; null when none or several do. */
export function statementNaming(submissions: readonly ReviewSubmissionStatement[], submissionId: string): ReviewSubmissionStatement | null {
  const named = submissions.filter((entry) => entry && typeof entry === "object" && entry.submission_id === submissionId);
  return named.length === 1 ? named[0]! : null;
}

/**
 * Insert a prepared submission with its attestation, in the owner's write
 * transaction. The content is recomputed from current state and must equal
 * what was prepared (`stale` otherwise); a signed attestation's statement must
 * name exactly that content, by the actor, for this round's owner, alone or
 * among the other submissions it names.
 */
export function commitReviewSubmission(
  db: Db,
  actor: SubmittingActor,
  input: ReviewSubmissionInput,
  prepared: SubmissionContent,
  attestation: SubmissionAttestationClaim,
  now: number,
): { ok: true; submission: FrozenReviewSubmission } | { ok: false; reason: SubmissionRefusal | "stale" | "attestation_mismatch" } {
  const recomputed = prepareReviewSubmission(db, actor, input, prepared.submission_id);
  if (!recomputed.ok) return recomputed;
  if (canonicalJson(recomputed.content) !== canonicalJson(prepared)) return { ok: false, reason: "stale" };
  if (attestation.kind !== "checkpoint") {
    const signed = signedReviewStatement(db, attestation.evidence_id);
    const named = signed && statementNaming(signed.submissions, prepared.submission_id);
    if (!signed || !named || signed.operator_user_id !== actor.actorUserId || !decisionFitsOwner(actor.owner, attestation.decision)
        || canonicalJson(named) !== canonicalJson(reviewSubmissionStatement(prepared, attestation.decision))) {
      return { ok: false, reason: "attestation_mismatch" };
    }
  }
  const { roundId, actorUserId, owner } = actor;
  const submissionId = prepared.submission_id;
  db.prepare(`INSERT INTO briefing_submissions
    (request_origin_json, id, round_id, briefing_id, ordinal, supersedes_submission_id, actor_user_id, created_at,
     attestation_kind, attestation_evidence_id, attestation_commit_sha)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(requestOriginJson(), submissionId, roundId, owner.kind === "briefing" ? owner.briefing_id : null,
    prepared.ordinal, input.supersedesSubmissionId, actorUserId, now, attestation.kind,
    attestation.kind === "checkpoint" ? null : attestation.evidence_id, attestation.kind === "merge_commit" ? attestation.commit_sha : null);
  if (input.changeEdit) db.prepare(`INSERT INTO review_submission_change_edits (submission_id, request_id, commit_sha)
    VALUES (?, ?, ?)`).run(submissionId, input.changeEdit.request_id, input.changeEdit.commit_sha);
  const addAnswer = db.prepare(`INSERT INTO briefing_submission_answers
    (submission_id, round_id, actor_user_id, directive_instance_id, response_event_id, position)
    VALUES (?, ?, ?, ?, ?, ?)`);
  input.answers.forEach((answer, position) => addAnswer.run(submissionId, roundId, actorUserId,
    answer.directive_instance_id, answer.response_event_id, position));
  const addAnnotation = db.prepare(`INSERT INTO briefing_submission_annotations
    (submission_id, round_id, document_binding_id, actor_user_id, annotation_event_id, position)
    VALUES (?, ?, ?, ?, ?, ?)`);
  prepared.annotations.forEach((annotation, position) =>
    addAnnotation.run(submissionId, roundId, annotation.binding_id, actorUserId, annotation.event_id, position));
  const addTarget = db.prepare(`INSERT INTO review_submission_targets
    (submission_id, round_id, actor_user_id, document_binding_id, comparison_target_json) VALUES (?, ?, ?, ?, ?)`);
  for (const { document_binding_id, target } of input.comparisonTargets) {
    addTarget.run(submissionId, roundId, actorUserId, document_binding_id, target === null ? null : canonicalJson(target));
  }
  return { ok: true, submission: { submission_id: submissionId, ordinal: prepared.ordinal,
    supersedes_submission_id: input.supersedesSubmissionId, actor_user_id: actorUserId, created_at: now } };
}
