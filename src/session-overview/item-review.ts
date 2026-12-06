import type { FeedbackResponseValue, OverviewItemAnnotation, OverviewItemReview, OverviewItemSubmissionDetail, OverviewReviewPending } from "../contracts.js";
import type { Db } from "../db.js";
import { carryReviewRanges } from "../feedback/review-ranges.js";
import type { CarriedReviewRange } from "../feedback/review-types.js";
import { overviewItemReviewRound } from "./review.js";
import { overviewItemReviewText } from "./review-text.js";

type ItemVersion = { id: string; title: string; body: string };

/** A stored round of an item: one version's reviewed text and its single binding. */
export type StoredItemRound = { id: string; binding_id: string; text: string };

type EffectiveAnnotation = Omit<OverviewItemAnnotation, "anchor" | "sent" | "round_id"> & { start_offset: number; end_offset: number };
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
    WHERE r.overview_item_id = ? ORDER BY r.rowid`).all(itemId) as StoredItemRound[];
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

/** The reviewer's review of an item: annotations on every version placed in the current text, and the current answers. */
export function overviewItemReview(db: Db, item: ItemVersion, reviewer: string | null): OverviewItemReview {
  const current = overviewItemReviewRound(item);
  const text = overviewItemReviewText(item);
  const states = itemRoundStates(db, item.id, reviewer);
  const annotations = states.flatMap(({ round, annotations: notes, latest }) => {
    const carry = round.id === current.id ? null : carryReviewRanges(round.text, text);
    return notes.map(({ start_offset, end_offset, ...note }): OverviewItemAnnotation => {
      const range = { start_offset, end_offset, quote: note.quote };
      const anchor: CarriedReviewRange = carry ? carry(range) : { status: "preserved", ...range };
      return { ...note, round_id: round.id, anchor, sent: latest?.members.has(note.annotation_event_id) ?? false };
    });
  });
  const currentState = states.find(({ round }) => round.id === current.id);
  const pending = states.flatMap(({ round, ...state }): OverviewReviewPending[] => {
    const members = pendingMembers({ round, ...state });
    return members ? [{ round_id: round.id, members }] : [];
  });
  return {
    binding_id: current.binding.id,
    annotations: annotations.sort((a, b) => a.created_at - b.created_at),
    answers: (currentState?.answers ?? []).map(({ key, response_event_id, value }) => ({
      key, response_event_id, value, sent: currentState?.latest?.members.has(response_event_id) ?? false,
    })),
    pending,
  };
}

/** Every submission on the item's rounds, oldest first, with the answers and annotations each froze. */
export function overviewItemSubmissions(db: Db, item: ItemVersion): OverviewItemSubmissionDetail[] {
  const current = overviewItemReviewRound(item).id;
  const rows = db.prepare(`SELECT s.id AS submission_id, s.round_id, s.ordinal, s.created_at
    FROM review_rounds r JOIN briefing_submissions s ON s.round_id = r.id
    WHERE r.overview_item_id = ? ORDER BY s.created_at, s.rowid`).all(item.id) as Array<{
      submission_id: string; round_id: string; ordinal: number; created_at: number;
    }>;
  const answers = db.prepare(`SELECT substr(e.directive_instance_id, length(e.document_binding_id) + 2) AS key, e.value_json
    FROM briefing_submission_answers a JOIN briefing_response_events e ON e.id = a.response_event_id
    WHERE a.submission_id = ? ORDER BY a.position`);
  const annotations = db.prepare(`SELECT e.id AS annotation_event_id, e.annotation_kind AS kind, e.quote, e.body, e.replacement_text
    FROM briefing_submission_annotations a JOIN briefing_annotation_events e ON e.id = a.annotation_event_id
    WHERE a.submission_id = ? ORDER BY a.position`);
  return rows.map((row) => ({
    ...row,
    current_version: row.round_id === current,
    answers: (answers.all(row.submission_id) as Array<{ key: string; value_json: string }>)
      .map(({ key, value_json }) => ({ key, value: JSON.parse(value_json) as FeedbackResponseValue })),
    annotations: annotations.all(row.submission_id) as OverviewItemSubmissionDetail["annotations"],
  }));
}
