/** @vitest-environment node */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { computeRequestMergeReviewMetadata } from "../src/request-context.js";
import { setSetting } from "../src/client-auth/settings-kv.js";
import { applyBriefingAnnotations, publishBriefingFromArtifactVersion, submitBriefingRound } from "../src/feedback/briefings.js";
import { readRequestReview } from "../src/feedback/request-review.js";
import { verifyReviewSubmission } from "../src/feedback/review-attestation.js";
import { recordArtifactVersion } from "./helpers/artifact-http-write-fixtures.js";
import { REQUEST_MERGE_REVIEW, commitOnBranch } from "./helpers/request-queue-fixtures.js";
import { operatorCliRig, type OperatorCliRig } from "./helpers/operator-cli-rig.js";
import { fixtureOperatorSigning } from "./helpers/operator-signing-fixtures.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";

let harness: OperatorCliRig;
beforeEach(async () => { harness = await operatorCliRig(); });
afterEach(async () => harness.close());

const run = (args: string[]) => harness.mandible(args).done;

it("verifies a briefing submission from its stored rows, in review verify and briefing show", async () => {
  const { r } = harness;
  setSetting(r.db, "artifact_root", fs.mkdtempSync(path.join(testRuntimeRoot, "review-read-surfaces-")));
  const markdown = "# Release plan\n\nShip on Tuesday after the rehearsal.\n";
  const artifact = recordArtifactVersion(r.db, { source_kind: "managed", series_key: "release", logical_name: "plan.md", content: markdown });
  const round = publishBriefingFromArtifactVersion(r.db, { profile: "mandible-briefing.v3", title: "Release", briefing_key: "release",
    artifact_version_ref: artifact.artifact_version.id, responder_user_ids: [r.operatorId] });
  const start = markdown.indexOf("Tuesday");
  const { annotation_event_ids } = applyBriefingAnnotations(r.db, round.briefing_id, round.round_id!, r.operatorId,
    [{ operation: "set", kind: "comment", start_offset: start, end_offset: start + 7, quote: "Tuesday", body: "Wednesday is safer." }]);
  const signing = fixtureOperatorSigning(r.db, r.signer);
  const enrolled = await signing.enroll(undefined, { confirmBootstrap: true });
  if (!enrolled.ok) throw new Error(enrolled.error.detail);
  const submission = await submitBriefingRound(r.db, signing, round.briefing_id, round.round_id!,
    r.operatorId, { answers: [], annotation_event_ids });

  const signed = await run(["review", "verify", submission.submission_id.slice(0, 8)]);
  expect(signed.code, signed.stderr + signed.stdout).toBe(0);
  expect(signed.stdout).toMatch(/^signed  submission \S+  submit  briefing /);
  expect(signed.stdout).toContain("Wednesday is safer.");
  expect((await run(["briefing", "show", round.briefing_id])).stdout).toContain("attestation: signed");

  for (const { name } of r.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%immutable%'").all() as Array<{ name: string }>) {
    r.db.exec(`DROP TRIGGER ${name}`);
  }
  r.db.prepare("UPDATE briefing_annotation_events SET body = 'Ship it anyway.' WHERE operation = 'set'").run();
  const tampered = await run(["review", "verify", submission.submission_id]);
  expect(tampered.code).toBe(1);
  expect(tampered.stdout).toMatch(/^invalid /);
  expect((await run(["briefing", "show", round.briefing_id])).stdout).toContain("attestation: invalid");
});

it("reports a returned request's attestation alike in request review show and review verify", async () => {
  const { r } = harness;
  const repo = fs.realpathSync(r.repo);
  const branch = "feature/returned-review";
  commitOnBranch(repo, branch, { "proposal.md": "# Proposed wording\n" });
  const { changeReport } = await computeRequestMergeReviewMetadata(repo, "main", branch);
  const request = await r.queue.submit({ ...REQUEST_MERGE_REVIEW, type: "merge", cwd: repo, target_repo_root: repo,
    repo: path.basename(r.repo), head_branch: branch, base_branch: "main", merge_head_sha: changeReport.comparison.head_sha,
    command: `mandible auth merge ${branch} --into main`, title: "Returned review", change_report: changeReport,
  }, r.operatorId);
  const actor = { user_id: r.operatorId, evidence_method: "local_default", authority_path: "operator" as const };
  const precondition = () => ({ expected_revision: r.queue.lifecycleRevision(request.id)!,
    expected_custody_generation: r.queue.requestResponsibility(request).custody_generation });
  const review = await readRequestReview(r.db, request, actor.user_id);
  const binding = review.round.bindings.find(item => item.source.kind === "request_file" && item.source.side === "after")!;
  const annotationEventId = await r.queue.annotateRequestReview(request.id, actor, {
    ...precondition(), document_binding_id: binding.id,
    mutation: { operation: "set", kind: "comment", start_offset: 2, end_offset: 18, quote: "Proposed wording", body: "Say why." },
  });
  const returned = await r.queue.returnRequestReview(request.id, actor, {
    ...precondition(), round_id: review.round.id, annotation_event_ids: [annotationEventId], draft_snapshot: [],
  });

  expect((await verifyReviewSubmission(r.db, returned.submission_id))!.state).toBe("signed");
  const shown = await run(["request", "review", "show", request.id.slice(0, 8)]);
  expect(shown.code, shown.stderr).toBe(0);
  expect(shown.stdout).toContain("Signed by the approval key");
  const verified = await run(["review", "verify", returned.submission_id]);
  expect(verified.code, verified.stderr).toBe(0);
  expect(verified.stdout).toContain("Say why.");
});
