// @vitest-environment node
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { RequestQueue } from "../src/request-queue.js";
import { appendRequestLifecycleEvent } from "../src/request-lifecycle.js";
import { verifyReviewSubmission } from "../src/feedback/review-attestation.js";
import { ensureRequestReviewRound, readRequestReview, requestReviewRound } from "../src/feedback/request-review.js";
import { commitReviewSubmission, prepareReviewSubmission } from "../src/feedback/review-store.js";
import type { RequestLifecycleActor, MandibleRequest } from "../src/types.js";
import { REQUEST_COMMAND_REVIEW, configureSigningCredential, createRequestCheckRepo, createMigratedDb } from "./helpers/request-queue-fixtures.js";
import { createNoopHookManager } from "./helpers/noop-hook-manager.js";
import { fixtureOperatorSigning, operatorCaller, SoftwareOperatorSigner } from "./helpers/operator-signing-fixtures.js";
import type { SignOutcome, SignRequest } from "../src/operator-signing/signer.js";

/** A signer that changes the ledger while the touch is pending. */
class InterleavedSigner extends SoftwareOperatorSigner {
  during: (() => Promise<void> | void) | null = null;
  override async sign(request: SignRequest, signal?: AbortSignal): Promise<SignOutcome> {
    await this.during?.();
    this.during = null;
    return super.sign(request, signal);
  }
}

let repo: string;
let db: ReturnType<typeof createMigratedDb>;
let queue: RequestQueue;
let signer: InterleavedSigner;
let operatorId: string;
let actor: RequestLifecycleActor;

beforeEach(() => {
  repo = createRequestCheckRepo();
  db = createMigratedDb();
  operatorId = configureSigningCredential(db, repo).operatorId;
  actor = { user_id: operatorId, evidence_method: "local_default", authority_path: "operator" };
  signer = new InterleavedSigner();
  queue = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false,
    operatorSigning: fixtureOperatorSigning(db, signer), executor: async () => new Promise(() => {}) });
});
afterEach(async () => { await queue.dispose(); db.close(); fs.rmSync(repo, { recursive: true, force: true }); });

const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

function submit(title = "Change configuration"): Promise<MandibleRequest> {
  return queue.submit({ ...REQUEST_COMMAND_REVIEW, type: "config-change", title, command: "echo approved", cwd: repo });
}

async function precondition(request: MandibleRequest) {
  const shown = await readRequestReview(db, queue.getRequestExact(request.id)!, operatorId);
  return { expected_revision: queue.lifecycleRevision(request.id)!,
    expected_custody_generation: queue.requestResponsibility(queue.getRequestExact(request.id)!).custody_generation,
    round: shown.round };
}

/** A comment on the request's description, as the operator. */
async function comment(request: MandibleRequest, body: string): Promise<string> {
  const { round, ...expected } = await precondition(request);
  const description = round.bindings.find((binding) => binding.source.kind === "request_description")!;
  const quote = "requested action";
  const start = REQUEST_COMMAND_REVIEW.commit_message.indexOf(quote);
  return queue.annotateRequestReview(request.id, actor, { ...expected, document_binding_id: description.id,
    mutation: { operation: "set", kind: "comment", start_offset: start, end_offset: start + quote.length, quote, body } });
}

/** The enrolled approval key reports its file missing. */
async function missingKey(): Promise<void> {
  const [status] = await fixtureOperatorSigning(db).approvalKeyStatus();
  signer.states.set(fixtureOperatorSigning(db).keyPath(status!.credential.fingerprint), { state: "key_missing" });
}

async function returnInput(request: MandibleRequest, annotation_event_ids: string[]) {
  const { round, ...expected } = await precondition(request);
  return { ...expected, round_id: round.id, annotation_event_ids, draft_snapshot: [], reason: "Clarify the action." };
}

describe("returning a request", () => {
  it("takes one touch that signs the return statement with the comment it carries", async () => {
    const request = await submit();
    const note = await comment(request, "Name the setting this changes.");
    const returned = await queue.returnRequestReview(request.id, actor, await returnInput(request, [note]));
    expect(signer.touches.map((touch) => touch.namespace)).toEqual(["mandible-operator"]);
    expect(returned.request.status).toBe("returned");
    expect(await verifyReviewSubmission(db, returned.submission_id)).toMatchObject({ state: "signed", statement: {
      owner: { kind: "request_revision", auth_request_id: request.id }, outcome: { kind: "return" },
      annotations: [{ event_id: note, body: "Name the setting this changes." }] } });
  });

  it.each([
    ["cancelled", () => { signer.next.push({ result: "cancelled" }); }, "cancelled"],
    ["locked out", () => { signer.next.push({ result: "biometry_locked_out" }); }, "biometry_locked_out"],
    ["without a usable key", missingKey, "key_missing"],
  ] as const)("leaves the request pending when signing is %s", async (_label, script, code) => {
    const request = await submit();
    const note = await comment(request, "Name the setting this changes.");
    const input = await returnInput(request, [note]);
    const before = { evidence: count("attribution_evidence"), submissions: count("briefing_submissions"), revision: queue.lifecycleRevision(request.id) };
    await script();
    await expect(queue.returnRequestReview(request.id, actor, input)).rejects.toMatchObject({ refusal: { code } });
    expect(queue.getRequestExact(request.id)?.status).toBe("pending");
    expect({ evidence: count("attribution_evidence"), submissions: count("briefing_submissions"), revision: queue.lifecycleRevision(request.id) })
      .toEqual(before);
  });

  it("writes nothing when a comment is added during the touch", async () => {
    const request = await submit();
    const note = await comment(request, "Name the setting this changes.");
    const input = await returnInput(request, [note]);
    signer.during = async () => { await comment(request, "And its default."); };
    await expect(queue.returnRequestReview(request.id, actor, input)).rejects.toMatchObject({ code: "lifecycle_conflict" });
    expect(queue.getRequestExact(request.id)?.status).toBe("pending");
    expect(count("briefing_submissions")).toBe(0);
  });
});

describe("approving a request", () => {
  it("refuses before signing without a usable key", async () => {
    const request = await submit();
    await missingKey();
    await expect(queue.approveAsOperator(request.id, operatorCaller(operatorId), queue.lifecycleRevision(request.id)!))
      .rejects.toMatchObject({ refusal: { code: "key_missing" } });
    expect(signer.touches).toEqual([]);
    expect(queue.getRequestExact(request.id)).toMatchObject({ status: "pending", execution_evidence_id: null });
  });
});

describe("the request submission boundary", () => {
  it("refuses an outcome that is unsigned or signed over another request's review", async () => {
    const returnedRequest = await submit();
    const returned = await queue.returnRequestReview(returnedRequest.id, actor, await returnInput(returnedRequest, []));
    const evidenceId = (db.prepare("SELECT attestation_evidence_id AS id FROM briefing_submissions WHERE id = ?")
      .get(returned.submission_id) as { id: string }).id;

    const other = await submit("Another configuration change");
    const round = requestReviewRound(other);
    ensureRequestReviewRound(db, round);
    const submitting = { roundId: round.id, owner: round.owner as { kind: "request_revision"; request_id: string }, actorUserId: operatorId };
    const input = { annotationEventIds: [], answers: [], supersedesSubmissionId: null,
      comparisonTargets: round.bindings.map((binding) => ({ document_binding_id: binding.id, target: binding.comparison_target })) };
    const prepared = prepareReviewSubmission(db, submitting, input);
    if (!prepared.ok) throw new Error(prepared.reason);
    const decision = { owner: { kind: "request_revision" as const, auth_request_id: other.id, lifecycle_revision: 1, proof_digest: "shown" },
      outcome: { kind: "return" as const } };
    expect(commitReviewSubmission(db, submitting, input, prepared.content, { kind: "operator_statement", evidence_id: evidenceId, decision }, 1))
      .toEqual({ ok: false, reason: "attestation_mismatch" });

    const checkpoint = commitReviewSubmission(db, submitting, input, prepared.content, { kind: "checkpoint" }, 1);
    if (!checkpoint.ok) throw new Error(checkpoint.reason);
    for (const eventType of ["returned", "approved"] as const) {
      expect(() => appendRequestLifecycleEvent(db, { requestId: other.id, eventType, priorStatus: "pending", nextStatus: eventType,
        actor, reviewSubmissionId: checkpoint.submission.submission_id, occurredAt: 1 })).toThrow(/signed review submission/);
    }
    expect(() => appendRequestLifecycleEvent(db, { requestId: returnedRequest.id, eventType: "revised", priorStatus: "returned",
      nextStatus: "returned", actor, reviewSubmissionId: returned.submission_id, occurredAt: 1 })).toThrow(/checkpoint review submission/);
  });
});
