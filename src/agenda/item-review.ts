import type {
  FeedbackResponseValue, AgendaItemAnnotation, AgendaItemAnswer, AgendaItemReview, AgendaItemSubmissionDetail, AgendaItemVersion, AgendaReviewPending,
} from "../contracts.js";
import type { Db } from "../db.js";
import { submissionAttestation } from "../feedback/review-attestation.js";
import { agendaItemReviewRound } from "./review.js";

type ItemVersion = { id: string; title: string; body: string };

/** A stored round of an item: one version's reviewed text and its single binding. */
export type StoredItemRound = { id: string; binding_id: string; text: string };

type EffectiveAnnotation = Omit<AgendaItemAnnotation, "sent">;
type EffectiveAnswer = { response_event_id: string; directive_instance_id: string; key: string; value: FeedbackResponseValue };

/** What the reviewer holds in effect on one stored round of an item, beside the round's latest submission. */
export type ItemRoundState = {
  round: StoredItemRound;
  annotations: EffectiveAnnotation[];
  answers: EffectiveAnswer[];
  latest: { id: string; members: ReadonlySet<string> } | null;
};

/** The item's stored rounds, in the order they were stored. */
export function storedItemRounds(db: Db, itemId: string): StoredItemRound[] {
  return db.prepare(`SELECT r.id, b.id AS binding_id, json_extract(b.source_json, '$.text') AS text
    FROM review_rounds r JOIN review_document_bindings b ON b.round_id = r.id
    WHERE r.agenda_item_id = ? ORDER BY r.rowid`).all(itemId) as StoredItemRound[];
}

const EFFECTIVE = (table: string) => `e.round_id = ? AND e.actor_user_id = ? AND e.operation = 'set'
  AND NOT EXISTS (SELECT 1 FROM ${table} r WHERE r.retracts_event_id = e.id)`;

/** The reviewer's annotations and answers in effect on each of the item's stored rounds. */
export function itemRoundStates(db: Db, itemId: string, reviewer: string | null): ItemRoundState[] {
  const annotations = db.prepare(`SELECT e.id AS annotation_event_id, e.annotation_kind AS kind, e.start_offset, e.end_offset,
      e.quote, e.body, e.replacement_text, e.created_at
    FROM briefing_annotation_events e WHERE ${EFFECTIVE("briefing_annotation_events")} ORDER BY e.created_at, e.rowid`);
  const answers = db.prepare(`SELECT e.id AS response_event_id, e.directive_instance_id,
      substr(e.directive_instance_id, length(e.document_binding_id) + 2) AS key, e.value_json
    FROM briefing_response_events e WHERE ${EFFECTIVE("briefing_response_events")} ORDER BY e.created_at, e.rowid`);
  const latest = db.prepare(`SELECT id FROM briefing_submissions WHERE round_id = ? AND actor_user_id = ?
    ORDER BY ordinal DESC LIMIT 1`);
  const members = db.prepare(`SELECT annotation_event_id AS id FROM briefing_submission_annotations WHERE submission_id = ?1
    UNION ALL SELECT response_event_id FROM briefing_submission_answers WHERE submission_id = ?1`);
  return storedItemRounds(db, itemId).map((round) => {
    if (reviewer === null) return { round, annotations: [], answers: [], latest: null };
    const submission = latest.get(round.id, reviewer) as { id: string } | undefined;
    return {
      round,
      annotations: annotations.all(round.id, reviewer) as EffectiveAnnotation[],
      answers: (answers.all(round.id, reviewer) as Array<Omit<EffectiveAnswer, "value"> & { value_json: string }>)
        .map(({ value_json, ...answer }) => ({ ...answer, value: JSON.parse(value_json) as FeedbackResponseValue })),
      latest: submission
        ? { id: submission.id, members: new Set((members.all(submission.id) as Array<{ id: string }>).map((row) => row.id)) }
        : null,
    };
  });
}

/** The ids a submission of this round would hold now, when they differ from its latest submission. */
export function pendingMembers(state: ItemRoundState): string[] | null {
  const members = [...state.annotations.map((note) => note.annotation_event_id), ...state.answers.map((answer) => answer.response_event_id)].sort();
  const sent = state.latest?.members ?? new Set<string>();
  return members.length === sent.size && members.every((id) => sent.has(id)) ? null : members;
}

/** A round's annotations and answers as the reviewer holds them, each marked sent when its latest submission holds it. */
function reviewedState(state: ItemRoundState | undefined): { annotations: AgendaItemAnnotation[]; answers: AgendaItemAnswer[] } {
  const sent = (id: string) => state?.latest?.members.has(id) ?? false;
  return {
    annotations: (state?.annotations ?? []).map((note): AgendaItemAnnotation => ({ ...note, sent: sent(note.annotation_event_id) })),
    answers: (state?.answers ?? []).map(({ key, response_event_id, value }) => ({ key, response_event_id, value, sent: sent(response_event_id) })),
  };
}

/** The reviewer's review of an item: the current version's annotations and answers, and what a submit would send on any version. */
export function agendaItemReview(db: Db, item: ItemVersion, reviewer: string | null): AgendaItemReview {
  const current = agendaItemReviewRound(item);
  const states = itemRoundStates(db, item.id, reviewer);
  const pending = states.flatMap(({ round, ...state }): AgendaReviewPending[] => {
    const members = pendingMembers({ round, ...state });
    return members ? [{ round_id: round.id, members }] : [];
  });
  return {
    binding_id: current.binding.id,
    ...reviewedState(states.find(({ round }) => round.id === current.id)),
    pending,
    earlier: states.flatMap(({ round, annotations }) => round.id === current.id || annotations.length === 0
      ? [] : [{ round_id: round.id, annotations: annotations.length }]),
  };
}

/** The item's reviewed versions, in the order they were first reviewed, each with the reviewer's review of it. */
export function agendaItemVersions(db: Db, item: ItemVersion, reviewer: string | null): AgendaItemVersion[] {
  const current = agendaItemReviewRound(item).id;
  const submitted = db.prepare("SELECT max(created_at) AS at FROM briefing_submissions WHERE round_id = ?");
  return itemRoundStates(db, item.id, reviewer).map((state) => ({
    round_id: state.round.id,
    text: state.round.text,
    current: state.round.id === current,
    ...reviewedState(state),
    submitted_at: (submitted.get(state.round.id) as { at: number | null }).at,
  }));
}

/** A submission on an item as its rows hold it, before its attestation is verified. */
export type AgendaItemSubmissionRecord = Omit<AgendaItemSubmissionDetail, "attestation">;

/** Every submission on the item's rounds, oldest first, with the answers and annotations each froze. */
export function agendaItemSubmissions(db: Db, item: ItemVersion): AgendaItemSubmissionRecord[] {
  const current = agendaItemReviewRound(item).id;
  const rows = db.prepare(`SELECT s.id AS submission_id, s.round_id, s.ordinal, s.created_at,
      EXISTS (SELECT 1 FROM agenda_submission_notices l JOIN notifications n ON n.id = l.notification_id
        WHERE l.submission_id = s.id AND n.delivered_at IS NOT NULL) AS received
    FROM review_rounds r JOIN briefing_submissions s ON s.round_id = r.id
    WHERE r.agenda_item_id = ? ORDER BY s.created_at, s.rowid`).all(item.id) as Array<{
      submission_id: string; round_id: string; ordinal: number; created_at: number; received: number;
    }>;
  const answers = db.prepare(`SELECT substr(e.directive_instance_id, length(e.document_binding_id) + 2) AS key, e.value_json
    FROM briefing_submission_answers a JOIN briefing_response_events e ON e.id = a.response_event_id
    WHERE a.submission_id = ? ORDER BY a.position`);
  const annotations = db.prepare(`SELECT e.id AS annotation_event_id, e.annotation_kind AS kind, e.quote, e.body, e.replacement_text
    FROM briefing_submission_annotations a JOIN briefing_annotation_events e ON e.id = a.annotation_event_id
    WHERE a.submission_id = ? ORDER BY a.position`);
  return rows.map((row) => ({
    ...row,
    received: row.received === 1,
    current_version: row.round_id === current,
    answers: (answers.all(row.submission_id) as Array<{ key: string; value_json: string }>)
      .map(({ key, value_json }) => ({ key, value: JSON.parse(value_json) as FeedbackResponseValue })),
    annotations: annotations.all(row.submission_id) as AgendaItemSubmissionDetail["annotations"],
  }));
}

/** Every submission on the item's rounds, as `agendaItemSubmissions`, each with its verified attestation. */
export async function attestedAgendaItemSubmissions(db: Db, item: ItemVersion): Promise<AgendaItemSubmissionDetail[]> {
  return Promise.all(agendaItemSubmissions(db, item).map(async (record) => ({ ...record, attestation: await submissionAttestation(db, record.submission_id) })));
}
