// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";
import { recordArtifactVersion } from "./helpers/artifact-http-write-fixtures.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";
import { enrolledFixtureSigning, fixtureOperatorSigning, SoftwareOperatorSigner, unsignedStatementEvidence } from "./helpers/operator-signing-fixtures.js";
import { setSetting } from "../src/client-auth/settings-kv.js";
import type { Db } from "../src/db.js";
import {
  applyBriefingAnnotations, applyBriefingAnswers, publishBriefingFromArtifactVersion, submitBriefingRound,
} from "../src/feedback/briefings.js";
import { verifyReviewSubmission } from "../src/feedback/review-attestation.js";
import { commitReviewSubmission, prepareReviewSubmission, reviewDocumentBindings } from "../src/feedback/review-store.js";
import { enrollPreviewApprovalKey, instanceOperatorSigning } from "../src/operator-signing/instance-signing.js";
import type { SignOutcome, SignRequest } from "../src/operator-signing/signer.js";
import { createUser } from "../src/users/store.js";

const MARKDOWN = `# Release plan

Ship on Tuesday after the rehearsal.

:::spec-item{key="ship" type="verdict" required="false"}
Ship it?
:::
`;

let db: Db;
let root: string;
let operatorId: string;

/** A signer that changes the ledger while the touch is pending. */
class InterleavedSigner extends SoftwareOperatorSigner {
  during: (() => void) | null = null;
  override async sign(request: SignRequest, signal?: AbortSignal): Promise<SignOutcome> {
    this.during?.();
    this.during = null;
    return super.sign(request, signal);
  }
}

function publish(content = MARKDOWN, key = "release") {
  const artifact = recordArtifactVersion(db, { source_kind: "managed", series_key: key, logical_name: "plan.md", content });
  const receipt = publishBriefingFromArtifactVersion(db, { profile: "mandible-briefing.v3", title: "Release", briefing_key: key,
    artifact_version_ref: artifact.artifact_version.id, responder_user_ids: [operatorId] });
  return { briefingId: receipt.briefing_id, roundId: receipt.round_id!, artifactId: artifact.artifact_version.artifact_id };
}

function comment(round: { briefingId: string; roundId: string }, quote: string, body: string) {
  const start = MARKDOWN.indexOf(quote);
  return applyBriefingAnnotations(db, round.briefingId, round.roundId, operatorId,
    [{ operation: "set", kind: "comment", start_offset: start, end_offset: start + quote.length, quote, body }]);
}

function answer(round: { briefingId: string; roundId: string }, verdict: "keep" | "dismiss", expected: string | null = null) {
  return applyBriefingAnswers(db, round.briefingId, round.roundId, operatorId,
    [{ directive_key: "ship", operation: "set", expected_response_event_id: expected, value: { verdict } }]).answers[0] as { response_event_id: string };
}

/** A round with one comment and one answer, and the payload that submits them. */
function reviewed() {
  const round = publish();
  const { annotation_event_ids } = comment(round, "Tuesday", "Wednesday is safer.");
  const shipped = answer(round, "keep");
  return { round, shipped, payload: { answers: [{ directive_key: "ship", response_event_id: shipped.response_event_id }], annotation_event_ids } };
}

const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(testRuntimeRoot, "review-attestation-"));
  db = migratedMemoryDb();
  setSetting(db, "artifact_root", root);
  operatorId = createUser(db, { slug: "operator", kind: "human", display_name: "Operator" }).id;
  setSetting(db, "user.operator_id", operatorId);
});

afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("signed briefing submission", () => {
  it("takes one touch and verifies as the operator's word over the comment and answer it carries", async () => {
    const signer = new SoftwareOperatorSigner();
    const signing = await enrolledFixtureSigning(db, signer);
    const enrollmentTouches = signer.touches.length;
    const { round, payload } = reviewed();
    const submission = await submitBriefingRound(db, signing, round.briefingId, round.roundId, operatorId, payload);
    expect(signer.touches.length - enrollmentTouches).toBe(1);
    const verified = await verifyReviewSubmission(db, submission.submission_id);
    expect(verified).toMatchObject({ state: "signed", statement: {
      submission_id: submission.submission_id, round_id: round.roundId, outcome: { kind: "submit" },
      owner: { kind: "briefing", briefing_id: round.briefingId },
      annotations: [{ body: "Wednesday is safer.", quote: "Tuesday" }],
      answers: [{ directive_key: "ship", value: { verdict: "keep" } }],
    } });
  });

  it("refuses a submitter who is not the operator", async () => {
    const signing = await enrolledFixtureSigning(db);
    const other = createUser(db, { slug: "other", kind: "human", display_name: "Other" }).id;
    const round = publish();
    await expect(submitBriefingRound(db, signing, round.briefingId, round.roundId, other, { answers: [], annotation_event_ids: [] }))
      .rejects.toMatchObject({ code: "operator_required" });
  });

  it.each([
    ["cancelled", (signer: SoftwareOperatorSigner) => { signer.next.push({ result: "cancelled" }); }, "cancelled"],
    ["locked out", (signer: SoftwareOperatorSigner) => { signer.next.push({ result: "biometry_locked_out" }); }, "biometry_locked_out"],
  ] as const)("leaves the round unchanged when signing is %s", async (_label, script, code) => {
    const signer = new SoftwareOperatorSigner();
    const signing = await enrolledFixtureSigning(db, signer);
    const { round, payload } = reviewed();
    const evidence = count("attribution_evidence");
    script(signer);
    await expect(submitBriefingRound(db, signing, round.briefingId, round.roundId, operatorId, payload))
      .rejects.toMatchObject({ refusal: { code } });
    expect(count("briefing_submissions")).toBe(0);
    expect(count("attribution_evidence")).toBe(evidence);
  });

  it("refuses before signing when no approval key is enrolled", async () => {
    const signer = new SoftwareOperatorSigner();
    const { round, payload } = reviewed();
    await expect(submitBriefingRound(db, fixtureOperatorSigning(db, signer), round.briefingId, round.roundId, operatorId, payload))
      .rejects.toMatchObject({ refusal: { code: "approval_key_required" } });
    expect(signer.touches).toEqual([]);
    expect(count("briefing_submissions")).toBe(0);
  });

  it.each([
    ["a comment is added", (round: { briefingId: string; roundId: string }) => { comment(round, "rehearsal", "Which rehearsal?"); }],
    ["the answer changes", (round: { briefingId: string; roundId: string }, shipped: { response_event_id: string }) => {
      answer(round, "dismiss", shipped.response_event_id);
    }],
    ["another submission of the round lands", (round: { briefingId: string; roundId: string }) => {
      db.prepare(`INSERT INTO briefing_submissions (id, round_id, briefing_id, ordinal, actor_user_id, created_at, attestation_kind, attestation_evidence_id)
        VALUES ('concurrent', ?, ?, 1, ?, 1, 'operator_statement', ?)`).run(round.roundId, round.briefingId, operatorId, unsignedStatementEvidence(db));
    }],
  ] as const)("refuses with stale and writes nothing when %s during the touch", async (_label, change) => {
    const signer = new InterleavedSigner();
    const signing = await enrolledFixtureSigning(db, signer);
    const { round, shipped, payload } = reviewed();
    const evidence = count("attribution_evidence");
    signer.during = () => change(round, shipped);
    await expect(submitBriefingRound(db, signing, round.briefingId, round.roundId, operatorId, payload))
      .rejects.toMatchObject({ refusal: { code: "stale" } });
    expect(db.prepare("SELECT id FROM briefing_submissions WHERE id <> 'concurrent'").all()).toEqual([]);
    expect(count("attribution_evidence")).toBe(evidence + (count("briefing_submissions")));
  });
});

describe("the submission boundary", () => {
  it("refuses a briefing submission that is unattested, a checkpoint, or signed over other content", async () => {
    const signing = await enrolledFixtureSigning(db);
    const first = reviewed();
    const signed = await submitBriefingRound(db, signing, first.round.briefingId, first.round.roundId, operatorId, first.payload);
    const evidenceId = (db.prepare("SELECT attestation_evidence_id AS id FROM briefing_submissions WHERE id = ?")
      .get(signed.submission_id) as { id: string }).id;

    const second = publish(MARKDOWN, "other");
    const { annotation_event_ids } = comment(second, "Tuesday", "Wednesday is safer.");
    const actor = { roundId: second.roundId, actorUserId: operatorId, owner: { kind: "briefing" as const, briefing_id: second.briefingId } };
    const binding = reviewDocumentBindings(db, second.roundId)[0]!;
    const input = { annotationEventIds: annotation_event_ids, answers: [], supersedesSubmissionId: null,
      comparisonTargets: [{ document_binding_id: binding.id, target: binding.comparison_target }] };
    const prepared = prepareReviewSubmission(db, actor, input);
    if (!prepared.ok) throw new Error(prepared.reason);
    const decision = { owner: { kind: "briefing" as const, briefing_id: second.briefingId }, outcome: { kind: "submit" as const } };
    expect(commitReviewSubmission(db, actor, input, prepared.content, { kind: "operator_statement", evidence_id: evidenceId, decision }, 1))
      .toEqual({ ok: false, reason: "attestation_mismatch" });
    expect(() => commitReviewSubmission(db, actor, input, prepared.content, { kind: "checkpoint" }, 1))
      .toThrow(/must be signed by the operator/);
    expect(() => db.prepare(`INSERT INTO briefing_submissions (id, round_id, briefing_id, ordinal, actor_user_id, created_at)
      VALUES ('unattested', ?, ?, 1, ?, 1)`).run(second.roundId, second.briefingId, operatorId)).toThrow(/must be attested/);
    expect(count("briefing_submissions")).toBe(1);
  });
});

describe("verifyReviewSubmission", () => {
  async function signedSubmission() {
    const signing = await enrolledFixtureSigning(db);
    const { round, payload } = reviewed();
    return submitBriefingRound(db, signing, round.briefingId, round.roundId, operatorId, payload);
  }

  function tamper(sql: string, ...params: unknown[]) {
    const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%immutable%'").all() as Array<{ name: string; sql: string }>;
    for (const trigger of triggers) db.exec(`DROP TRIGGER ${trigger.name}`);
    db.prepare(sql).run(...params);
  }

  it.each([
    ["comment body", "UPDATE briefing_annotation_events SET body = 'Ship it anyway.' WHERE operation = 'set'"],
    ["answer value", `UPDATE briefing_response_events SET value_json = '{"verdict":"dismiss"}' WHERE operation = 'set'`],
  ])("reports a tampered %s as invalid", async (_label, sql) => {
    const submission = await signedSubmission();
    tamper(sql);
    expect(await verifyReviewSubmission(db, submission.submission_id)).toMatchObject({ state: "invalid" });
  });

  it("does not accept one round's statement on a submission of another round", async () => {
    const first = await signedSubmission();
    const signing = await enrolledFixtureSigning(db);
    const other = publish(MARKDOWN, "other");
    const { annotation_event_ids } = comment(other, "Tuesday", "Wednesday is safer.");
    const second = await submitBriefingRound(db, signing, other.briefingId, other.roundId, operatorId, { answers: [], annotation_event_ids });
    const firstEvidence = (db.prepare("SELECT attestation_evidence_id AS id FROM briefing_submissions WHERE id = ?")
      .get(first.submission_id) as { id: string }).id;
    tamper("UPDATE briefing_submissions SET attestation_evidence_id = NULL WHERE id = ?", first.submission_id);
    tamper("UPDATE briefing_submissions SET attestation_evidence_id = ? WHERE id = ?", firstEvidence, second.submission_id);
    expect(await verifyReviewSubmission(db, second.submission_id)).toMatchObject({ state: "invalid" });
  });

  it("reports a submission recorded before attestation as unattested", async () => {
    const submission = await signedSubmission();
    tamper("UPDATE briefing_submissions SET attestation_kind = 'legacy', attestation_evidence_id = NULL WHERE id = ?", submission.submission_id);
    expect(await verifyReviewSubmission(db, submission.submission_id)).toEqual({ state: "unattested", reason: "legacy" });
  });
});

describe("preview signing", () => {
  it("enrolls and signs with a software key under the preview root, never the approval helper", async () => {
    const previewRoot = path.join(root, "preview");
    const signing = instanceOperatorSigning(db, { role: "preview", preview_root: previewRoot });
    expect(await enrollPreviewApprovalKey(signing)).toEqual({ ok: true });
    const ready = await signing.readyToSign();
    if (!ready.ok) throw new Error(ready.error.detail);
    expect(path.dirname(signing.keyPath(ready.value.credential.fingerprint))).toBe(path.join(previewRoot, "approval-keys"));
    const { round, payload } = reviewed();
    const submission = await submitBriefingRound(db, signing, round.briefingId, round.roundId, operatorId, payload);
    expect(await verifyReviewSubmission(db, submission.submission_id)).toMatchObject({ state: "signed" });
  });
});
