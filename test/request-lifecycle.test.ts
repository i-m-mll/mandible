import { computeRequestMergeReviewMetadata } from "../src/request-context.js";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RequestReview } from "../src/feedback/request-review.js";
import { createOutcomeReporter } from "../src/notices/report.js";
import { normalizeAmbientProviderIdentity } from "../src/ambient-provider-identity.js";
import { fileRpc, runCli, startStubDaemon } from "./helpers/cli-process.js";
import { createRequestCheckRepo, commitOnBranch, git, writeFile, registerWorkRepo } from "./helpers/request-queue-fixtures.js";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { ClientAuthenticator } from "../src/client-auth/authenticator.js";
import { Router } from "../src/server.js";
import { uniqueMissingPath } from "./helpers/request-queue-fixtures.js";
import { registerRequestRoutes } from "../src/routes/request.js";
import { registerWorkUnitRoutes } from "../src/routes/work-units.js";
import { requestHistory } from "../src/ledger-reads/request-history.js";
import { setDb } from "../src/db.js";
import { authenticatedTestRouter } from "./helpers/authenticated-router.js";
import { REQUEST_COMMAND_REVIEW, REQUEST_MERGE_REVIEW } from "./helpers/request-queue-fixtures.js";
/**
 * @vitest-environment node
 *
 * Issue f15617a — requests are immutable reviewed records. Requester
 * withdrawal and explicit replacement are the only requester-owned terminal
 * transitions, and every accepted transition leaves a hashed lifecycle receipt.
 */
import { describe, expect, it, vi } from "vitest";

import { fixtureOperatorSigning } from "./helpers/operator-signing-fixtures.js";
import { RequestQueue, RequestQueueError } from "../src/request-queue.js";
import { appendRequestLifecycleEvent } from "../src/request-lifecycle.js";
import { requestSnapshotDigest } from "../src/request-snapshot.js";
import type { RequestLifecycleActor, RequestInput } from "../src/types.js";
import { addCredential, createUser, getOperator } from "../src/users/store.js";
import { createLedgerIssue, createLedgerProject, createMigratedDb } from "./helpers/request-queue-fixtures.js";

function requesterFixture(root = process.cwd(), exactReviewRequester?: string) {
  const db = createMigratedDb();
  const operator = getOperator(db)!;
  const credential = addCredential(db, operator.id, {
    type: "api_token",
    fingerprint: `requester-${crypto.randomUUID()}`,
  });
  const otherCredential = addCredential(db, operator.id, {
    type: "api_token",
    fingerprint: `other-${crypto.randomUUID()}`,
  });
  const reviewRequester = exactReviewRequester
    ? createUser(db, { slug: "review-requester", kind: "agent", display_name: "Review Requester" }) : operator;
  const reviewCredential = exactReviewRequester ? addCredential(db, reviewRequester.id, {
    type: "api_token", fingerprint: `review-${crypto.randomUUID()}`,
  }) : credential;
  const actor: RequestLifecycleActor = {
    user_id: operator.id,
    evidence_method: "api_token",
    credential_id: credential.id,
  };
  const project = createLedgerProject(db, root);
  const issue = createLedgerIssue(db, project.project.id, "f15617a", "Request lifecycle");
  const operatorSigning = fixtureOperatorSigning(db);
  const queue = new RequestQueue({ db, outcomeReporter: createOutcomeReporter(db), operatorSigning });
  const submitExisting = async (patch: Partial<RequestInput> = {}) => {
    return (await queue.submit({ ...REQUEST_MERGE_REVIEW,
    command: "mandible auth merge feature/original --into main",
    title: "Original",
    repo: project.project.project_key,
    base_branch: "main",
    head_branch: "feature/original",
    requester_evidence_method: "api_token",
    requester_credential_id: reviewCredential.id,
    session_id: exactReviewRequester,
    require_delivery_custody: true,
    issue_references: ["f15617a"],
    ...patch,
  }, reviewRequester.id));
  };
  const submit = async (patch: Partial<RequestInput> = {}) => {
    const head = patch.head_branch ?? "feature/original";
    if (!patch.supersedes_request_id) {
      db.prepare(`INSERT INTO work_units
        (id, issue_id, repo_id, branch, kind, state, created_at, activated_at,
         ledger_issue_id, owner_user_id, responsibility_session_id, custody_generation)
        VALUES (?, 'f15617a', ?, ?, 'solo', 'committed', 1, 1, ?, ?, ?, 1)`)
        .run(crypto.randomUUID(), project.project.project_key, head, issue.id, reviewRequester.id, exactReviewRequester ?? null);
    }
    return submitExisting(patch);
  };
  return { db, queue, operator, credential, otherCredential, actor, submit, submitExisting, operatorSigning, reviewRequester, reviewCredential };
}

describe("request immutable lifecycle", () => {

  it("returns exact edits and carries drafts and comment threads across pinned revisions", async () => {
    const repo = createRequestCheckRepo();
    const session = "agent:claude:review-requester:review-requester";
    const { db, queue, operator, credential, submit, operatorSigning, reviewRequester, reviewCredential } = requesterFixture(repo, session);
    expect((await operatorSigning.enroll(undefined, { confirmBootstrap: true })).ok).toBe(true);
    registerWorkRepo(db, repo);
    setDb(db);
    const router = authenticatedTestRouter(operator, { credentialId: credential.id });
    const agentRouter = authenticatedTestRouter(reviewRequester, { credentialId: reviewCredential.id });
    registerRequestRoutes(router, queue, inlineLedgerReader(() => queue.db));
    registerRequestRoutes(agentRouter, queue, inlineLedgerReader(() => queue.db));
    const branch = "feature/original";
    git(repo, ["checkout", "main"]);
    writeFile(repo, "notes.md", "# Notes\n\nReview the base note.\n");
    git(repo, ["add", "notes.md"]);
    git(repo, ["commit", "-m", "A reviewable original note"]);
    const notesHead = "# Notes\r\n\nReview the proposed note.\r\n";
    const scriptHead = "a\r\ncheck this line\nseparator\r\nanother separator\nz\r\n";
    const notesEdit = "# Notes\r\n\nReview the operator note.\r\nLast line";
    const scriptEdit = scriptHead.replace("z\r\n", "operator check\r\n");
    commitOnBranch(repo, branch, { "notes.md": notesHead, "script.txt": scriptHead });
    git(repo, ["checkout", branch]);
    chmodSync(join(repo, "script.txt"), 0o755);
    git(repo, ["add", "script.txt"]);
    git(repo, ["commit", "-m", "Make the script executable"]);
    git(repo, ["checkout", "main"]);
    const candidate = async () => {
      const metadata = await computeRequestMergeReviewMetadata(repo, "main", branch);
      return { cwd: repo, target_repo_root: repo, merge_head_sha: metadata.changeReport.comparison.head_sha, change_report: metadata.changeReport };
    };
    const invoke = (method: string, path: string, body?: unknown) => router.invoke({ method, url: path, body });
    const read = async (id: string) => {
      const response = await invoke("GET", `/api/requests/${id}/review`);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body as RequestReview & { precondition: { expected_revision: number; expected_custody_generation: number } };
    };
    const command = async (id: string) => {
      const response = await invoke("GET", `/api/requests/${id}/review/returned`);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const rpc = fileRpc(request => ({ status: response.status, body: response.body }));
      try { return await runCli(["request", "review", "show", id.slice(0, 8)], { env: rpc.env }); }
      finally { await rpc.responder.stop(); }
    };
    const context = { provider: "claude", agent_id: "review-requester", session_id: "review-requester" };
    const agentCli = await startStubDaemon(async ({ method, url, body, headers }) => {
      const signal = headers["x-mandible-execution-context"];
      const ambient_identity = typeof signal === "string" ? normalizeAmbientProviderIdentity(JSON.parse(signal)) : null;
      return agentRouter.invoke({ method, url, body, ambient_identity });
    });
    const requestCommand = (args: string[]) => runCli(["request", "review", ...args], {
      env: { ...agentCli.env, MANDIBLE_EXECUTION_CONTEXT: JSON.stringify(context), MANDIBLE_NO_KEYCHAIN_TOKEN: "1" },
    });

    try {
      const request = await submit(await candidate());
      const base = `/api/requests/${request.id}`;
      const readBefore = await read(request.id);
      const before = readBefore.round.bindings.find(binding => binding.source.kind === "request_file"
        && binding.source.path === "notes.md" && binding.source.side === "before")!;
      const lines = readBefore.round.bindings.find(binding => binding.source.kind === "request_file"
        && binding.source.path === "script.txt" && binding.source.side === "after")!;
      const add = (binding: string, start: number, end: number, quote: string, body: string) =>
        invoke("POST", `${base}/review/annotations`, {
          ...readBefore.precondition, document_binding_id: binding,
          mutation: { operation: "set", kind: "comment", start_offset: start, end_offset: end, quote, body },
        });
      const markdown = await add(before.id, 9, 29, "Review the base note", "Explain the original wording.");
      const code = await add(lines.id, 1, 2, "check this line\n", "Keep this check visible.");
      expect(markdown.status, JSON.stringify(markdown.body)).toBe(201);
      expect(code.status, JSON.stringify(code.body)).toBe(201);
      const annotate = (mutation: unknown) => invoke("POST", `${base}/review/annotations`,
        { ...readBefore.precondition, document_binding_id: before.id, mutation });
      const eventId = (response: { body: unknown }) => (response.body as { annotation_event_id: string }).annotation_event_id;
      const extra = await add(before.id, 9, 15, "Review", "First thought.");
      const edited = await annotate({ operation: "edit", annotation_event_id: eventId(extra), body: "Second thought." });
      expect(edited.status, JSON.stringify(edited.body)).toBe(201);
      expect((await read(request.id)).annotations.filter(note => note.quote === "Review")).toEqual([expect.objectContaining({
        annotation_event_id: eventId(edited), start_offset: 9, end_offset: 15, body: "Second thought." })]);
      expect((await annotate({ operation: "edit", annotation_event_id: eventId(extra), body: "Third." })).status).toBe(409);
      expect((await annotate({ operation: "retract", annotation_event_id: eventId(edited) })).status).toBe(201);
      const save = (path: string, expected_generation: number, mutation: { operation: "save"; text: string } | { operation: "revert" }) =>
        invoke("POST", `${base}/review/drafts`, {
          ...readBefore.precondition, round_id: readBefore.round.id, path, expected_generation, mutation,
        });
      const notesDraft = await save("notes.md", 0, { operation: "save", text: notesEdit });
      expect(notesDraft.status, JSON.stringify(notesDraft.body)).toBe(200);
      expect((await save("notes.md", 0, { operation: "save", text: "Stale writer" })).status).toBe(409);
      expect((await save("notes.md", 1, { operation: "revert" })).body).toMatchObject({ generation: 2, text: null });
      expect((await save("notes.md", 0, { operation: "save", text: "Stale writer after revert" })).status).toBe(409);
      expect((await save("notes.md", 2, { operation: "save", text: notesEdit })).status).toBe(200);
      expect((await save("script.txt", 0, { operation: "save", text: scriptEdit })).status).toBe(200);
      const reviewed = await read(request.id);
      const annotation_event_ids = reviewed.annotations.map(annotation => annotation.annotation_event_id);
      const draft_snapshot = reviewed.drafts.map(({ path, generation }) => ({ path, generation }));
      const returnBody = { ...readBefore.precondition, round_id: readBefore.round.id, annotation_event_ids, draft_snapshot, reason: "Clarify the note." };
      expect((await invoke("POST", `${base}/return`, { ...returnBody, draft_snapshot: [] })).status).toBe(409);
      const staleReturn = await invoke("POST", `${base}/return`, { ...returnBody, expected_custody_generation: readBefore.precondition.expected_custody_generation - 1 });
      expect(staleReturn.status).toBe(409);
      let entered!: () => void;
      let release!: () => void;
      const checkingKey = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      vi.spyOn(operatorSigning, "readyToSign").mockImplementationOnce(async () => {
        entered();
        await gate;
        return { ok: true, value: { credential, state: "usable", detail: null } };
      });
      const signer = vi.spyOn(operatorSigning, "commitSigner");
      const approving = invoke("POST", `${base}/approve`, { lifecycle_revision: readBefore.precondition.expected_revision });
      try {
        await Promise.race([checkingKey, approving.then(() => { throw new Error("Approval did not reach the key check."); })]);
        const returned = await invoke("POST", `${base}/return`, returnBody);
        expect(returned.status, JSON.stringify(returned.body)).toBe(200);
      } finally { release(); }
      expect((await approving).status).toBe(409);
      expect(signer).not.toHaveBeenCalled();
      expect((await invoke("POST", `${base}/approve`, { lifecycle_revision: readBefore.precondition.expected_revision })).status).toBe(409);
      expect((await invoke("POST", `${base}/review/annotations`, {
        ...readBefore.precondition, document_binding_id: before.id,
        mutation: { operation: "retract", annotation_event_id: annotation_event_ids[0] },
      })).status).toBe(409);

      const first = await command(request.id);
      expect(first.status, first.stderr).toBe(0);
      expect(first.stdout).toContain("notes.md (before)");
      expect(first.stdout).toContain("Review the base note");
      expect(first.stdout).toContain("script.txt (after) lines 2–2");
      expect(first.stdout).toContain("Keep this check visible.");
      const commentId = (code.body as { annotation_event_id: string }).annotation_event_id;
      expect(first.stdout).toContain(`Comment ${commentId.slice(0, 8)} [open]`);
      const reply = await requestCommand(["reply", request.id.slice(0, 8), commentId.slice(0, 8), "--message", "I will remove the outdated check."]);
      expect(reply.status, reply.stderr).toBe(0);
      expect(first.stdout).toContain("+Review the operator note.");
      expect(first.stdout).toContain("+operator check");
      const ref = /^Git ref (refs\/mandible\/change-edits\/\S+)$/m.exec(first.stdout)?.[1];
      expect(ref).toBeDefined();
      const requester = createRequestCheckRepo();
      git(requester, ["fetch", repo, ref!]);
      expect(git(requester, ["rev-parse", "FETCH_HEAD^"])).toBe(request.merge_head_sha);
      expect(git(requester, ["diff", "--name-only", "FETCH_HEAD^", "FETCH_HEAD"])).toBe("notes.md\nscript.txt");
      expect(git(requester, ["ls-tree", "FETCH_HEAD", "script.txt"])).toMatch(/^100755 blob /);
      git(requester, ["checkout", "--detach", "FETCH_HEAD"]);
      expect(readFileSync(join(requester, "notes.md"))).toEqual(Buffer.from(notesEdit));
      expect(readFileSync(join(requester, "script.txt"))).toEqual(Buffer.from(scriptEdit));

      git(repo, ["checkout", branch]);
      writeFile(repo, "notes.md", notesHead.replace("proposed", "successor"));
      writeFile(repo, "script.txt", `first line\n${scriptHead.replace("check this line\n", "")}`);
      git(repo, ["add", "notes.md", "script.txt"]);
      git(repo, ["commit", "-m", "Address the review"]);
      git(repo, ["checkout", "main"]);
      const replacement = await submit({ ...await candidate(), supersedes_request_id: request.id,
        expected_revision: readBefore.precondition.expected_revision + 1, expected_custody_generation: readBefore.precondition.expected_custody_generation });
      const next = await read(replacement.id);
      expect(next.versions.map(version => [version.id, version.status])).toEqual([[request.id, "superseded"], [replacement.id, "pending"]]);
      expect(next.annotations).toMatchObject([
        { body: "Explain the original wording." },
        { annotation_event_id: commentId, document_binding_id: lines.id,
          thread: { resolved: false, events: [{ operation: "reply", actor_role: "requester", body: "I will remove the outdated check." }] } },
      ]);
      const addressed = await requestCommand(["address", replacement.id.slice(0, 8), commentId.slice(0, 8)]);
      expect(addressed.status, addressed.stderr).toBe(0);
      const threadPath = `/api/requests/${replacement.id}/review/thread-events`;
      const resolve = { ...next.precondition, comment_id: commentId, mutation: { operation: "resolve" } };
      const impersonation = await agentRouter.invoke({ method: "POST", url: threadPath, ambient_identity: context, body: resolve });
      expect(impersonation.status).toBe(403);
      expect((await invoke("POST", threadPath, resolve)).status).toBe(201);
      const resolvedThread = (await read(replacement.id)).annotations.find(note => note.annotation_event_id === commentId)?.thread;
      expect(resolvedThread).toMatchObject({ resolved: true, events: [
        { operation: "reply", actor_role: "requester" },
        { operation: "address", actor_role: "requester", request_ref: next.versions.at(-1)?.short_id },
        { operation: "resolve", actor_role: "operator" },
      ] });
      const conflict = next.drafts.find(draft => draft.path === "notes.md");
      expect(conflict).toMatchObject({ conflict: "overlap" });
      expect(conflict?.text).toMatch(/<<<<<<< Requester[\s\S]*Review the successor note\.[\s\S]*Review the operator note\./);
      expect(next.drafts.find(draft => draft.path === "script.txt")).toMatchObject({
        conflict: null, text: `first line\n${scriptEdit.replace("check this line\n", "")}`,
      });
      const compared = await invoke("GET", `/api/requests/${replacement.id}/review/changes?against=${request.id}`);
      expect(compared.status, JSON.stringify(compared.body)).toBe(200);
      expect(compared.body).toMatchObject({
        comparison: { merge_base_sha: request.merge_head_sha, head_sha: replacement.merge_head_sha },
        files: [{ old_path: "notes.md", new_path: "notes.md", additions: 1, deletions: 1 },
          { old_path: "script.txt", new_path: "script.txt", additions: 1, deletions: 1 }],
      });
      const second = await command(request.id);
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).toContain("superseded");
      expect(second.stdout).toContain("Explain the original wording.");
      expect(second.stdout).toContain(`Comment ${commentId.slice(0, 8)} [resolved]`);
      const reopened = await invoke("POST", threadPath, { ...resolve, mutation: { operation: "reopen" } });
      expect(reopened.status).toBe(201);
      const operatorReply = await invoke("POST", threadPath, { ...resolve,
        mutation: { operation: "reply", body: "Please explain the replacement check." } });
      expect(operatorReply.status).toBe(201);
      const historicalThread = (await read(request.id)).annotations.find(note => note.annotation_event_id === commentId)?.thread;
      expect(historicalThread?.resolved).toBe(false);
      expect(historicalThread?.events.at(-1)).toMatchObject({ operation: "reply", actor_role: "operator",
        body: "Please explain the replacement check." });
      expect(second.stdout).toContain(ref);

      const unbound = await queue.submit({ ...REQUEST_COMMAND_REVIEW, type: "config-change", command: "echo revise", title: "Empty review", session_id: session }, operator.id);
      const unboundUrl = `/api/requests/${unbound.id}`;
      const empty = await read(unbound.id);
      const emptyReturn = await invoke("POST", `${unboundUrl}/return`, {
        ...empty.precondition, round_id: empty.round.id, annotation_event_ids: [],
      });
      expect(emptyReturn.status, JSON.stringify(emptyReturn.body)).toBe(200);
      const emptyCli = await command(unbound.id);
      expect(emptyCli.status, emptyCli.stderr).toBe(0);
      expect(emptyCli.stdout).toContain("No comments");
      expect(emptyCli.stdout).toContain("Review notice undelivered");
      const notices = queue.notices!.collect({ provider: "claude", session_id: "review-requester" });
      expect(notices.map(notice => notice.text).join("\n")).toContain(`mandible request review show ${unbound.id.slice(0, 8)}`);
      queue.notices!.delivered(notices.map(notice => notice.id));
      queue.assumeRequestResponsibility(unbound.id, { kind: "user", user_id: operator.id }, "Take responsibility", 2, 0);
      const durable = await invoke("GET", `${unboundUrl}/review/returned`);
      expect(durable.body).toMatchObject({ submission_id: (emptyReturn.body as { submission_id: string }).submission_id,
        delivered: true, responsibility: { custody_generation: 1 } });
    } finally {
      await agentCli.close();
      await queue.dispose();
      db.close();
    }
  });


  it("preserves canonical Description revisions by the existing durable credential owner", async () => {
    const { db, queue, operator, credential, submit } = requesterFixture();
    setDb(db);
    const request = (await submit());
    const router = authenticatedTestRouter(operator, { credentialId: credential.id });
    registerRequestRoutes(router, queue, inlineLedgerReader(() => queue.db));
    const edited = "Explain the reviewed change.\r\n\r\nWhy:\r\nMake the action understandable.\r\n";
    const result = await router.invoke({ method: "PUT", url: `/api/requests/${request.id}`,
      body: { commit_message: edited, verification: "The edited document's checks pass.", expected_revision: 1, expected_custody_generation: 1 } });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect((await queue.getRequest(request.id))?.verification).toBe("The edited document's checks pass.\n");
    expect((await queue.getRequest(request.id))?.commit_message).not.toContain("\r");
    expect((await queue.getRequest(request.id))?.commit_message_digest).not.toBe(request.commit_message_digest);
    (await queue.dispose());
  });

  // Issue 8ae6b5f — new requests carry no spec, but a spec stored by an older
  // request is part of its reviewed record: it stays readable, its lifecycle
  // receipts still verify, and guarded transitions neither need nor change it.
  it("keeps a stored spec readable and verifiable on an older request", async () => {
    const { db, queue, operator, credential } = requesterFixture();
    const spec = "# Intent\n\nReviewed before specs were removed.\n";
    // Recreate a request exactly as the former submission path stored it: the
    // spec column and the submitted receipt both carry the reviewed bytes.
    db.prepare(`INSERT INTO requests
      (id, type, command, title, spec_content, status, created_at, updated_at, expires_at)
      VALUES ('spec-request', 'commit', 'echo old', 'Old request', ?, 'pending', 10, 20, ?)`)
      .run(spec, Date.now() + 86_400_000);
    appendRequestLifecycleEvent(db, {
      requestId: "spec-request", eventType: "submitted", priorStatus: null,
      nextStatus: "pending", occurredAt: 20,
    });

    expect((await queue.getRequest("spec-request"))?.spec_content).toBe(spec);
    const [submitted] = queue.listLifecycleEvents("spec-request");
    expect(JSON.parse(submitted!.snapshot_json).request.spec_content).toBe(spec);

    // The guarded transition re-derives the snapshot digest; it must still match.
    queue.assumeRequestResponsibility("spec-request", { kind: "user", user_id: operator.id }, "Retire old request", 1, 0);
    const withdrawn = (await queue.withdraw("spec-request", "Operator retired an old request", {
      user_id: operator.id,
      evidence_method: "api_token",
      credential_id: credential.id,
      authority_path: "operator",
    }, 1, 1));
    expect(withdrawn).toMatchObject({ status: "withdrawn", spec_content: spec });
    const last = queue.listLifecycleEvents("spec-request").at(-1)!;
    expect(last.snapshot_sha256).toBe(requestSnapshotDigest(last.snapshot_json));
    expect(JSON.parse(last.snapshot_json).request.spec_content).toBe(spec);
  });


  it("resubmits the same branch and delivery work unit after withdrawal", async () => {
    const { db, queue, actor, submit, submitExisting } = requesterFixture();
    const original = await submit();
    const custodyBefore = db.prepare("SELECT * FROM work_units WHERE id = ?")
      .get(original.custody_work_unit_id!);
    await queue.withdraw(original.id, "Revise the submission", actor, 1, 1);
    expect(db.prepare("SELECT * FROM work_units WHERE id = ?")
      .get(original.custody_work_unit_id!)).toEqual({ ...custodyBefore!, request_id: null });
    expect((await queue.getRequest(original.id))?.custody_work_unit_id).toBe(original.custody_work_unit_id);

    const resubmitted = await submitExisting();
    expect(resubmitted.id).not.toBe(original.id);
    expect(resubmitted.status).toBe("pending");
    expect(resubmitted.custody_work_unit_id).toBe(original.custody_work_unit_id);
    expect(db.prepare("SELECT request_id FROM work_units WHERE id = ?")
      .get(original.custody_work_unit_id!)).toEqual({ request_id: resubmitted.id });
    expect((await queue.getRequest(original.id))?.status).toBe("withdrawn");
  });

  // Issue 52da308 — a pending merge request's head branch is at its reviewed head.
  it("returns a request whose head branch moved, at any read, and lets the agent supersede it", async () => {
    const repo = createRequestCheckRepo();
    const { db, queue, submit } = requesterFixture(repo, "agent:claude:root-session:child-agent");
    registerWorkRepo(db, repo);
    const branch = "feature/original";
    commitOnBranch(repo, branch, { "a.txt": "a\n" });
    const candidate = async () => {
      const metadata = await computeRequestMergeReviewMetadata(repo, "main", branch);
      return { cwd: repo, target_repo_root: repo, merge_head_sha: metadata.changeReport.comparison.head_sha, change_report: metadata.changeReport };
    };
    const original = await submit(await candidate());
    const reviewed = original.merge_head_sha!;

    writeFile(repo, "base.txt", "base\n");
    git(repo, ["add", "base.txt"]);
    git(repo, ["commit", "-m", "Advance main"]);
    expect((await queue.getRequest(original.id))?.status).toBe("pending");

    git(repo, ["checkout", branch]);
    writeFile(repo, "a.txt", "revised\n");
    git(repo, ["commit", "-am", "Revise"]);
    git(repo, ["checkout", "main"]);
    const moved = git(repo, ["rev-parse", branch]);
    const preview = new RequestQueue({ db, allowExternalEffects: false, backgroundMaintenance: false });
    try { expect((await preview.getRequest(original.id))?.status).toBe("pending"); }
    finally { await preview.dispose(); }

    setDb(db);
    const router = new Router();
    registerWorkUnitRoutes(router, {} as never, vi.fn(), { requestQueue: queue });
    await router.invoke({ method: "POST", url: "/api/work-units/activate", body: { issue_id: "f15617a", repo_id: "mandible", branch } });
    expect(queue.getRequestExact(original.id)?.status).toBe("returned");
    expect(db.prepare("SELECT recipient_id FROM notifications WHERE subject_id = ?").all(original.id)).toEqual([{ recipient_id: "root-session" }]);
    expect((await queue.listPending()).map(request => request.id)).not.toContain(original.id);
    const cause = { kind: "head_moved", from_sha: reviewed, to_sha: moved };
    expect(queue.listLifecycleEvents(original.id).at(-1)).toMatchObject({ event_type: "returned", return_cause: cause, authority_path: "system" });
    expect(createOutcomeReporter(db)(original.id)).toMatchObject({ status: "returned", return_cause: cause });
    expect(requestHistory(db, { limit: 50 }).find(row => row.request.id === original.id)?.request.return_cause).toEqual(cause);

    const replacement = await submit({ ...await candidate(), supersedes_request_id: original.id,
      expected_revision: queue.lifecycleRevision(original.id)!, expected_custody_generation: 1 });
    expect(replacement.status).toBe("pending");
    expect((await queue.getRequest(original.id))?.status).toBe("superseded");
  });

  it("keeps rejected delivery work units bound and blocks resubmission", async () => {
    const { db, queue, submit, submitExisting } = requesterFixture();
    const original = await submit();
    await queue.reject(original.id, "Requires operator review");

    await expect(submitExisting()).rejects.toMatchObject({ code: "custody_required" });
    expect(db.prepare("SELECT request_id FROM work_units WHERE id = ?")
      .get(original.custody_work_unit_id!)).toEqual({ request_id: original.id });
    expect((await queue.getRequest(original.id))?.status).toBe("rejected");
  });

  it("binds delivery custody for a request that only closes its issue", async () => {
    const { submit } = requesterFixture();
    const request = (await submit({ issue_references: null, issue_closures: ["f15617a"] }));
    expect(request.custody_work_unit_id).toBeTruthy();
  });




  it("rejects stale lifecycle and custody preconditions", async () => {
    const { queue, actor, submit } = requesterFixture();
    const request = (await submit({ head_branch: "feature/stale-cas" }));
    await expect((async () => (await queue.withdraw(request.id, "stale revision", actor, 0, 1))())).rejects.toThrow(RequestQueueError);
    await expect((async () => (await queue.withdraw(request.id, "stale custody", actor, 1, 0))())).rejects.toThrow(RequestQueueError);
    expect((await queue.getRequest(request.id))?.status).toBe("pending");
  });


  it("inherits prerequisites on supersession and leaves dependent identities unchanged", async () => {
    const { db, queue, actor, submit } = requesterFixture();
    try {
      const source = await queue.submit({ ...REQUEST_COMMAND_REVIEW, type: "config-change", command: "echo source", title: "Source" });
      const validation = await queue.submit({ ...REQUEST_COMMAND_REVIEW, type: "config-change", command: "echo validation", title: "Validation" });
      const original = await submit({ depends_on_ids: [source.id, validation.id] });
      const dependent = await queue.submit({ ...REQUEST_COMMAND_REVIEW, type: "config-change", command: "echo consumer", title: "Consumer", depends_on_ids: [original.id] });
      const replacement = await submit({ supersedes_request_id: original.id, expected_revision: 1, expected_custody_generation: 1 });
      expect(replacement.depends_on_ids).toEqual(original.depends_on_ids);
      expect((await queue.getRequest(dependent.id))?.depends_on_ids).toEqual([original.id]);
      expect(queue.dependenciesForRequest((await queue.getRequest(dependent.id))!)[0]?.state).toBe("failed");
      const cleared = await submit({ supersedes_request_id: replacement.id, expected_revision: 1,
        expected_custody_generation: 1, depends_on_ids: [] });
      expect(cleared.depends_on_ids).toEqual([]);
      await expect(queue.update(cleared.id, { depends_on_ids: [source.id] }, actor, 99, 1))
        .rejects.toMatchObject({ code: "lifecycle_conflict" });
      expect((await queue.getRequest(cleared.id))?.depends_on_ids).toEqual([]);
    } finally { await queue.dispose(); db.close(); }
  });

  it("atomically supersedes a pending request and carries staged actions exactly", async () => {
    const { queue, actor, submit } = requesterFixture();
    const carried = { kind: "issue_close" as const, target_issue_ref: "f15617a", payload: {} };
    const original = (await submit({ actions: [carried] }));

    await expect((async () => (await submit({
      supersedes_request_id: original.id,
      expected_revision: 1,
      expected_custody_generation: 1,
    }))())).rejects.toThrow(RequestQueueError);
    expect((await queue.getRequest(original.id))?.status).toBe("pending");

    const replacement = (await submit({
      command: "mandible auth merge feature/original --into main",
      title: "Replacement",
      supersedes_request_id: original.id,
      expected_revision: 1,
      expected_custody_generation: 1,
      actions: [carried],
    }));

    expect((await queue.getRequest(original.id))).toMatchObject({
      status: "superseded",
      superseded_by_request_id: replacement.id,
    });
    expect((await queue.getRequest(replacement.id))).toMatchObject({
      status: "pending",
      supersedes_request_id: original.id,
    });
    expect(queue.listActions(replacement.id)).toMatchObject([
      { ordinal: 1, kind: "issue_close", target_issue_ref: "f15617a", state: "staged" },
    ]);
    expect(queue.listLifecycleEvents(original.id).at(-1)).toMatchObject({
      event_type: "superseded",
      related_request_id: replacement.id,
      credential_id: actor.credential_id,
    });
  });

  it("requires an explicit reason for every dropped staged action", async () => {
    const { queue, submit } = requesterFixture();
    const original = (await submit({
      head_branch: "feature/drop-original",
      actions: [{ kind: "issue_close", target_issue_ref: "f15617a", payload: {} }],
    }));
    const replacement = (await submit({
      head_branch: "feature/drop-original",
      supersedes_request_id: original.id,
      expected_revision: 1,
      expected_custody_generation: 1,
      superseded_action_dispositions: [{ ordinal: 1, reason: "Issue remains open for delivery" }],
    }));

    expect((await queue.getRequest(original.id))?.superseded_by_request_id).toBe(replacement.id);
    expect(queue.listActions(original.id)[0]).toMatchObject({
      state: "vetoed",
      outcome_detail: "Disposed by replacement: Issue remains open for delivery",
    });
  });

  it("rejects replacements aimed at a different protected target", async () => {
    const { queue, submit } = requesterFixture();
    const original = (await submit({ head_branch: "feature/target-original" }));
    await expect((async () => (await submit({
      base_branch: "develop",
      head_branch: "feature/wrong-target",
      supersedes_request_id: original.id,
      expected_revision: 1,
      expected_custody_generation: 1,
    }))())).rejects.toThrow(RequestQueueError);
    expect((await queue.getRequest(original.id))?.status).toBe("pending");
  });
});
