import { describe, expect, it } from "vitest";
import { describeRecomputeRefusal, type RefusalRemedy } from "../src/request-recompute-refusal.js";

const transition = (transition_reason: string, extra: Record<string, unknown> = {}) =>
  ({ reason: "base_transition_unaccounted", detail: { transition_reason, ...extra } });

const CASES: Array<[string, { reason: string; detail?: Record<string, unknown> }, RefusalRemedy]> = [
  ["strict pin", { reason: "strict_pin_requested" }, "new_revision"],
  ["not recomputable", { reason: "not_recomputable_request", detail: { missing: ["execution_mode=remote"] } }, "new_revision"],
  ["retained candidate invalid", { reason: "retained_candidate_invalid" }, "new_revision"],
  ["head moved", { reason: "head_branch_moved" }, "new_revision"],
  ["busy", { reason: "execution_chain_busy" }, "approve_again"],
  ["base head unresolvable", { reason: "base_head_unresolvable" }, "approve_again"],
  ["base unchanged", { reason: "base_unchanged" }, "new_revision"],
  ["base rewritten", { reason: "base_not_descendant" }, "new_revision"],
  ["reviewed base unborn", { reason: "reviewed_base_unborn" }, "fresh_request"],
  ["base history unresolvable", { reason: "base_history_unresolvable" }, "approve_again"],
  ["preflight unavailable", { reason: "recomputed_preflight_unavailable" }, "approve_again"],
  ["base moved again", { reason: "base_moved_again" }, "approve_again"],
  ["stale after signing", { reason: "candidate_stale_after_signing" }, "approve_again"],
  ["repin failed", { reason: "repin_failed" }, "new_revision"],
  ["unknown reason", { reason: "something_new" }, "new_revision"],
  ["unregistered signer", transition("signature_not_authorized", { signature_reason: "signature_not_trusted" }), "verify_base_history"],
  ["not the signed merge", transition("signature_not_authorized", { signature_reason: "not_the_signed_merge" }), "verify_base_history"],
  ["other user's key", transition("signature_not_authorized", { signature_reason: "signer_is_not_approving_user" }), "verify_base_history"],
  ["unverified signature", transition("signature_not_authorized", { signature_reason: "bad" }), "verify_base_history"],
  ["unrecorded merge", transition("commit_not_a_recorded_queue_merge"), "new_revision"],
  ["direct commit", transition("not_a_two_parent_merge"), "new_revision"],
  ["wrong second parent", transition("merge_second_parent_not_reviewed_head"), "new_revision"],
  ["provenance reused", transition("merge_provenance_reused"), "new_revision"],
  ["missing reviewed head", transition("recorded_merge_missing_reviewed_head"), "new_revision"],
  ["missing approver", transition("recorded_merge_missing_approver"), "new_revision"],
  ["chain mismatch", transition("first_parent_chain_mismatch"), "new_revision"],
  ["chain broken", transition("first_parent_chain_broken"), "new_revision"],
  ["chain unresolvable", transition("first_parent_chain_unresolvable"), "approve_again"],
  ["parents unresolvable", transition("parents_unresolvable"), "approve_again"],
  ["too long", transition("transition_too_long"), "new_revision"],
  ["empty transition", transition("empty_transition"), "new_revision"],
  ["missing repo context", transition("missing_repo_context"), "new_revision"],
  ["unknown transition", transition("something_new"), "new_revision"],
];

describe("describeRecomputeRefusal", () => {
  it.each(CASES)("%s: one remedy, of the expected class", (_label, refusal, remedy) => {
    const described = describeRecomputeRefusal(refusal);
    expect(described).toMatchObject({ reason: refusal.reason, remedy });
    // "Requeue" names an action no approver or requester can take.
    expect(described.message).not.toMatch(/requeue/i);
    // A transient refusal must not also ask for a new revision, and a revision refusal must not invite approving again.
    if (remedy === "approve_again") expect(described.message).not.toMatch(/revision|fresh request/i);
    else expect(described.message).not.toMatch(/approve again/i);
  });
});
