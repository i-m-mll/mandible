import { createHash } from "node:crypto";

import { canonicalJson } from "../canonical-json.js";
import type { Db } from "../db.js";
import { OPERATOR_STATEMENT_NAMESPACE, verifySshSignature } from "../operator-signing/authority.js";
import {
  decisionFitsOwner, reviewSubmissionContent, reviewSubmissionTargets, signedReviewStatement, submittedChangeEdit,
  type ReviewRoundOwner, type ReviewSubmissionStatement, type SubmissionAttestation,
} from "./review-store.js";

export type SubmissionVerification =
  | { state: "signed"; statement: ReviewSubmissionStatement; fingerprint: string; credential_id: string; issued_at: number }
  | { state: "unattested"; reason: "legacy" | "checkpoint" }
  | { state: "invalid"; reason: string };

/** The merge-commit trailer that binds a review statement into the one signature over the commit. */
export const REVIEW_TRAILER_KEY = "Mandible-Review";

export function reviewStatementDigest(statement: string): string {
  return `sha256:${createHash("sha256").update(statement).digest("hex")}`;
}

/** A merge message with the trailer that binds `digest`, as its own last paragraph. */
export function withReviewTrailer(message: string, digest: string): string {
  return `${message.replace(/\n+$/, "")}\n\n${REVIEW_TRAILER_KEY}: ${digest}\n`;
}

const TRAILING_REVIEW_TRAILER = new RegExp(`\\n\\n${REVIEW_TRAILER_KEY}: sha256:[0-9a-f]{64}\\n?$`);

/** The reviewed message of a published merge: the message without the trailer `withReviewTrailer` appends. */
export function reviewedMergeMessage(published: string): string {
  return published.replace(TRAILING_REVIEW_TRAILER, "\n");
}

function roundOwner(db: Db, roundId: string): ReviewRoundOwner | null {
  const row = db.prepare("SELECT owner_kind, briefing_round_id, request_id, standing_document_key, overview_item_id FROM review_rounds WHERE id = ?")
    .get(roundId) as { owner_kind: ReviewRoundOwner["kind"]; request_id: string | null; standing_document_key: string | null;
      overview_item_id: string | null } | undefined;
  if (!row) return null;
  if (row.owner_kind === "request_revision") return { kind: "request_revision", request_id: row.request_id! };
  if (row.owner_kind === "standing_document") return { kind: "standing_document", document_key: row.standing_document_key! };
  if (row.owner_kind === "overview_item") return { kind: "overview_item", item_id: row.overview_item_id! };
  const briefing = db.prepare("SELECT briefing_id FROM briefing_rounds WHERE id = ?").get(roundId) as { briefing_id: string } | undefined;
  return briefing ? { kind: "briefing", briefing_id: briefing.briefing_id } : null;
}

const invalid = (reason: string): SubmissionVerification => ({ state: "invalid", reason });

/**
 * Whether the operator's enrolled approval key signed exactly this submission,
 * checked from the stored submission alone: the signature against the recorded
 * credential, the credential's enrollment as an approval key, the statement's
 * submission and round, and the stored rows against the statement's content.
 * `null` when no such submission exists.
 */
export async function verifyReviewSubmission(db: Db, submissionId: string): Promise<SubmissionVerification | null> {
  const row = db.prepare(`SELECT id, round_id, ordinal, supersedes_submission_id, actor_user_id,
      attestation_kind, attestation_evidence_id, attestation_commit_sha FROM briefing_submissions WHERE id = ?`).get(submissionId) as {
    id: string; round_id: string; ordinal: number; supersedes_submission_id: string | null; actor_user_id: string;
    attestation_kind: SubmissionAttestation["kind"]; attestation_evidence_id: string | null; attestation_commit_sha: string | null;
  } | undefined;
  if (!row) return null;
  if (row.attestation_kind === "legacy" || row.attestation_kind === "checkpoint") return { state: "unattested", reason: row.attestation_kind };
  const signed = signedReviewStatement(db, row.attestation_evidence_id!);
  if (!signed) return invalid("The evidence does not record a review statement.");
  const credential = signed.credential_id === null ? undefined : db.prepare(
    "SELECT id, user_id, fingerprint, public_material FROM user_credentials WHERE id = ?",
  ).get(signed.credential_id) as { id: string; user_id: string; fingerprint: string; public_material: string | null } | undefined;
  if (!credential?.public_material || credential.user_id !== signed.operator_user_id) {
    return invalid("The signing credential is not the operator's.");
  }
  const enrolled = db.prepare(`SELECT 1 FROM operator_trust_changes c, json_each(c.signatures_json) s
    WHERE c.kind = 'approval_key_enrollment' AND c.operator_user_id = ?
      AND json_extract(s.value, '$.credential_id') = ? AND json_extract(s.value, '$.role') = 'new_key'`)
    .get(signed.operator_user_id, credential.id);
  if (!enrolled) return invalid("The signing credential was not enrolled as an approval key.");
  if (row.attestation_kind === "operator_statement") {
    if (signed.details.namespace !== OPERATOR_STATEMENT_NAMESPACE
        || !(await verifySshSignature(credential.public_material, OPERATOR_STATEMENT_NAMESPACE, signed.statement, signed.signature))) {
      return invalid("The signature does not verify over the statement.");
    }
  } else {
    const payload = signed.details.commit_payload;
    if (typeof payload !== "string" || !(await verifySshSignature(credential.public_material, "git", payload, signed.signature))) {
      return invalid("The signature does not verify over the merge commit.");
    }
    const trailers = payload.split("\n").filter((line) => line.startsWith(`${REVIEW_TRAILER_KEY}: `));
    if (trailers.length !== 1 || trailers[0] !== `${REVIEW_TRAILER_KEY}: ${reviewStatementDigest(signed.statement)}`) {
      return invalid("The merge commit does not carry the statement's digest.");
    }
  }
  const { content } = signed;
  if (signed.operator_user_id !== row.actor_user_id || content.submission_id !== row.id || content.round_id !== row.round_id) {
    return invalid("The statement names another submission.");
  }
  const owner = roundOwner(db, row.round_id);
  if (!owner || !decisionFitsOwner(owner, content)) return invalid("The statement names another review.");
  const stored = reviewSubmissionContent(db, {
    submission_id: row.id, round_id: row.round_id, ordinal: row.ordinal, supersedes_submission_id: row.supersedes_submission_id,
  }, {
    annotationEventIds: (db.prepare("SELECT annotation_event_id FROM briefing_submission_annotations WHERE submission_id = ?")
      .all(row.id) as Array<{ annotation_event_id: string }>).map((annotation) => annotation.annotation_event_id),
    answers: db.prepare("SELECT directive_instance_id, response_event_id FROM briefing_submission_answers WHERE submission_id = ?")
      .all(row.id) as Array<{ directive_instance_id: string; response_event_id: string }>,
    comparisonTargets: reviewSubmissionTargets(db, row.id),
    changeEdit: submittedChangeEdit(db, row.id),
  });
  const { owner: _owner, outcome: _outcome, ...signedContent } = content;
  if (canonicalJson(stored) !== canonicalJson(signedContent)) return invalid("The stored submission differs from the signed statement.");
  return { state: "signed", statement: content, fingerprint: credential.fingerprint, credential_id: credential.id, issued_at: signed.issued_at };
}

/** A submission's attestation as API projections carry it: the verification without the statement the submission's own rows already show. */
export type SubmissionAttestationView =
  | Omit<Extract<SubmissionVerification, { state: "signed" }>, "statement">
  | Exclude<SubmissionVerification, { state: "signed" }>;

/** The attestation of a submission that exists; computed by `verifyReviewSubmission`, never read from a stored flag. */
export async function submissionAttestation(db: Db, submissionId: string): Promise<SubmissionAttestationView> {
  const verified = await verifyReviewSubmission(db, submissionId);
  if (!verified) throw new Error(`Review submission ${submissionId} does not exist.`);
  if (verified.state !== "signed") return verified;
  const { statement: _statement, ...view } = verified;
  return view;
}
