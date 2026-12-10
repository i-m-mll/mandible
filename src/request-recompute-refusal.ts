/**
 * Issue 2205073 — honest approval errors for approve-time candidate recompute.
 *
 * Issue 08a5f04 gave approval a stale-candidate recompute path with a dozen
 * fail-closed guards. This module turns each guard's structured refusal into
 * the message the approver reads: what happened, then the one remedy that
 * applies (issue 3d288eb). The reason and the remedy's class travel beside the
 * message as data, so clients decide on the class, never on the prose.
 */

export interface RecomputeRefusal {
  /** Machine-readable guard identity, e.g. "head_branch_moved". */
  reason: string;
  detail?: Record<string, unknown>;
}

/**
 * The one thing that can make a refused approval succeed:
 * - `approve_again`: the cause is transient; the same approval can succeed later.
 * - `new_revision`: the reviewed inputs cannot be carried forward; the requester submits a new revision.
 * - `fresh_request`: the request cannot be revised in place; the requester submits a fresh request.
 * - `verify_base_history`: the protected base carries a merge whose signature did not verify.
 */
export type RefusalRemedy = "approve_again" | "new_revision" | "fresh_request" | "verify_base_history";

export interface ClassifiedRefusal {
  reason: string;
  remedy: RefusalRemedy;
}

export interface DescribedRefusal extends ClassifiedRefusal {
  message: string;
}

const NEW_REVISION = "The requester must submit a new revision of this request.";

const HEALTH = "If it persists, check repository and daemon health.";

/** Signature failures that mean "this key is not a registered credential". */
const UNREGISTERED_KEY_REASONS = new Set([
  "signature_not_trusted",
  "no_active_registered_signing_credentials",
  "verified_principal_not_registered",
  "registered_fingerprint_mismatch",
]);

type Remedied = [RefusalRemedy, string];

const needsRevision = (explanation: string): Remedied => ["new_revision", `${explanation} ${NEW_REVISION}`];

export function describeRecomputeRefusal(refusal: RecomputeRefusal): DescribedRefusal {
  const [remedy, message] = explain(refusal);
  return { reason: refusal.reason, remedy, message };
}

function explain(refusal: RecomputeRefusal): Remedied {
  const detail = refusal.detail ?? {};
  switch (refusal.reason) {
    case "strict_pin_requested":
      return needsRevision("This request opted into strict pin behavior, so any reviewed-input change blocks approval.");
    case "not_recomputable_request": {
      const missing = stringList(detail.missing);
      const because = missing ? ` (missing or unsupported: ${missing})` : "";
      return needsRevision(
        `Its merge candidate is stale, and automatic recompute needs a local-mode merge request with complete reviewed merge inputs${because}.`,
      );
    }
    case "retained_candidate_invalid":
      return needsRevision(
        "The retained merge candidate no longer matches the reviewed candidate — its candidate ref or pin " +
        "commit was deleted, rewritten, or re-pointed. This is tamper evidence, not drift.",
      );
    case "head_branch_moved":
      return needsRevision(
        `Head branch '${text(detail.head_branch) ?? "?"}' now points at ${shortSha(detail.current_head)}, ` +
        `not the reviewed ${shortSha(detail.reviewed_head)}: the reviewed content itself changed.`,
      );
    case "execution_chain_busy":
      return ["approve_again",
        "Another merge or revalidation for this repository is still in flight, so the candidate cannot be " +
        "recomputed safely right now. Approve again once it finishes."];
    case "base_head_unresolvable":
      return ["approve_again",
        `Could not resolve the current head of base branch '${text(detail.base_branch) ?? "?"}' in ` +
        `${text(detail.cwd) ?? "the target repo"}. Approve again. ${HEALTH}`];
    case "base_unchanged":
      return needsRevision(
        "The base branch has not moved, so the retained candidate is stale for some other reason: the pin " +
        "or preflight record no longer matches the reviewed inputs.",
      );
    case "base_not_descendant":
      return needsRevision(
        `${text(detail.base_branch) ?? "The base branch"} was rewritten: the reviewed base ` +
        `${shortSha(detail.old_base)} is no longer in its history.`,
      );
    case "reviewed_base_unborn":
      return ["fresh_request",
        `This request was reviewed before ${text(detail.base_branch) ?? "the base branch"} had any commit, so its ` +
        "candidate cannot be carried onto the current base. The requester must submit a fresh request."];
    case "base_history_unresolvable":
      return ["approve_again",
        `Git could not compare the reviewed base ${shortSha(detail.old_base)} with the current base ` +
        `${shortSha(detail.new_base)}${text(detail.error) ? ` (${text(detail.error)})` : ""}. Approve again. ${HEALTH}`];
    case "base_transition_unaccounted":
      return explainBaseTransition(detail);
    case "recomputed_preflight_unavailable":
      return ["approve_again",
        `The recomputed merge preflight did not complete (status: ${text(detail.status) ?? "unknown"}` +
        `${text(detail.reason) ? `: ${text(detail.reason)}` : ""}), so the candidate could not be re-attested. ` +
        `Approve again. ${HEALTH}`];
    case "base_moved_again":
      return ["approve_again",
        "The base branch moved again between provenance verification and the recomputed preflight. Approve " +
        "again once the base settles."];
    case "candidate_stale_after_signing":
      return ["approve_again",
        "The base branch moved after the approval was signed, so the signed candidate is no longer the one that " +
        "would merge. Approve again to sign the updated candidate."];
    case "repin_failed":
      return needsRevision(
        `The refreshed merge candidate could not be pinned (${text(detail.repin_reason) ?? "unknown failure"}). ` +
        "The previous pin state is intact and still blocking.",
      );
    default:
      return needsRevision(`The merge candidate could not be recomputed (${refusal.reason}).`);
  }
}

function explainBaseTransition(detail: Record<string, unknown>): Remedied {
  const reason = text(detail.transition_reason) ?? "unknown";
  const commit = shortSha(detail.commit);
  const range =
    `The protected base advanced from ${shortSha(detail.old_base)} to ${shortSha(detail.new_base)}, but that ` +
    "transition is not fully accounted for by recorded, signature-verified queue merges";
  switch (reason) {
    case "signature_not_authorized": {
      const signatureReason = text(detail.signature_reason) ?? "unknown";
      const fingerprint = text(detail.signature_fingerprint);
      const key = fingerprint ? `key ${fingerprint}` : "an unidentified key";
      const verify = (finding: string, check = "how that commit reached the branch"): Remedied =>
        ["verify_base_history", `${range}: ${finding} Verify ${check} before approving.`];
      if (UNREGISTERED_KEY_REASONS.has(signatureReason)) {
        return verify(
          `merge commit ${commit} on the base is signed by ${key}, which is not an active registered signing ` +
          `credential (${signatureReason}). Mandible trusts only the Touch ID approval key.`,
        );
      }
      if (signatureReason === "not_the_signed_merge" || signatureReason === "signer_is_not_approving_credential") {
        return verify(
          `merge commit ${commit} is not the merge commit its recorded approval signed with the approval key (${signatureReason}).`,
        );
      }
      if (signatureReason === "signer_is_not_approving_user") {
        return verify(
          `merge commit ${commit} is signed by ${key}, which belongs to a different user than the approver recorded for that merge.`,
          "who actually performed that merge",
        );
      }
      return verify(
        `the signature on merge commit ${commit} (${key}) did not verify against the approving user's signing ` +
        `credentials (${signatureReason}).`,
      );
    }
    case "commit_not_a_recorded_queue_merge":
      return needsRevision(
        `${range}: commit ${commit} on the base is not a completed queue merge recorded by Mandible. A merge ` +
        "performed outside the approvals queue cannot be attested.",
      );
    case "not_a_two_parent_merge":
      return needsRevision(
        `${range}: commit ${commit} is not a two-parent merge (parents: ${text(detail.parent_count) ?? "?"}) — a ` +
        "direct commit Mandible did not record, or an octopus merge, on the protected branch.",
      );
    case "merge_second_parent_not_reviewed_head":
      return needsRevision(`${range}: merge commit ${commit} does not merge the head that its recorded request reviewed.`);
    case "merge_provenance_reused":
      return needsRevision(
        `${range}: merge commit ${commit} is claimed by more than one completed request, which is reuse evidence.`,
      );
    case "recorded_merge_missing_reviewed_head":
    case "recorded_merge_missing_approver":
      return needsRevision(
        `${range}: the completed request recorded for merge commit ${commit} is missing the provenance ` +
        `fields needed to attest it (${reason}).`,
      );
    case "first_parent_chain_mismatch":
    case "first_parent_chain_broken":
      return needsRevision(
        `${range}: the first-parent chain from the new base does not lead back to the reviewed base ` +
        `(${reason}), which means the protected branch history was rewritten.`,
      );
    case "first_parent_chain_unresolvable":
    case "parents_unresolvable":
      return ["approve_again",
        `${range}: git could not resolve the base history (${reason}${commit === "(unknown)" ? "" : ` at ${commit}`}). ` +
        `Approve again. ${HEALTH}`];
    case "transition_too_long":
      return needsRevision(
        `${range}: the transition is ${text(detail.commits) ?? "too many"} commits long, beyond the cap for automatic attestation.`,
      );
    case "empty_transition":
      return needsRevision(`${range}: the new base is not a descendant of the reviewed base.`);
    case "missing_repo_context":
      return needsRevision(
        `${range}: the request has no repository path or base branch recorded, so provenance cannot be checked.`,
      );
    default:
      return needsRevision(`${range} (${reason}).`);
  }
}

function text(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function shortSha(value: unknown): string {
  const sha = text(value);
  if (!sha) return "(unknown)";
  return /^[0-9a-f]{7,64}$/i.test(sha) ? sha.slice(0, 12) : sha;
}

function stringList(value: unknown): string | null {
  if (!Array.isArray(value)) return text(value);
  const items = value.map((entry) => text(entry)).filter((entry): entry is string => Boolean(entry));
  return items.length > 0 ? items.join(", ") : null;
}
