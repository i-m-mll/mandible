import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { REQUEST_COMMAND_REVIEW, REQUEST_MERGE_REVIEW } from "./helpers/request-queue-fixtures.js";
import { publishFixtureExecution, approveFixtureRequest } from "./helpers/request-queue-fixtures.js";
/**
 * @vitest-environment node
 *
 * Approval: execution mode, preflight reuse, native hooks, delegated leases.
 *
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { waitUntil } from "./helpers/wait-until.js";
import { composeMergeMessage } from "../src/request-change-message.js";
import { RequestQueue, RequestQueueError } from "../src/request-queue.js";
import { reviewSubmissionAnnotations } from "../src/feedback/review-store.js";
import { reviewedMergeMessage, verifyReviewSubmission } from "../src/feedback/review-attestation.js";
import type { SseEvent } from "../src/types.js";
import { setDb } from "../src/db.js";
import { resolveProjectForCheckout } from "../src/ledger/projects.js";
import { registerRequestRoutes } from "../src/routes/request.js";
import { addCredential } from "../src/users/store.js";
import { MERGE_CHANGE_MESSAGE } from "./helpers/request-delivery-fixtures.js";
import { authenticatedTestRouter } from "./helpers/authenticated-router.js";
import { createLedgerIssue as createSharedLedgerIssue, createMigratedDb as createSharedMigratedDb } from "./helpers/ledger-fixtures.js";
import { advanceMainViaAuthorizedMerge, commitOnBranch, configureSigningCredential, createRequestCheckRepo, createMigratedDb, createQueue, executionEvidenceChain, git, registerWorkRepo, uniqueMissingPath, waitForStatus, writeFile } from "./helpers/request-queue-fixtures.js";
import { createNoopHookManager } from "./helpers/noop-hook-manager.js";
import { approveAsFixtureOperator, fixtureOperatorSigning, operatorCaller, SoftwareOperatorSigner } from "./helpers/operator-signing-fixtures.js";
import { ScriptedSigner } from "./helpers/approval-gate-rig.js";
import { testCandidatePublication } from "./helpers/request-delivery-fixtures.js";
import { requestReviewRound } from "../src/feedback/request-review.js";
import { computeRequestMergeReviewMetadata } from "../src/request-context.js";
import type { MandibleRequest } from "../src/types.js";

function createMigratedDbWithAgent() {
  return createSharedMigratedDb({
    operator: { slug: "cmd-norm-operator", display_name: "Cmd Norm Operator" },
    agent: { slug: "cmd-norm-agent", display_name: "Cmd Norm Agent", sessionEnv: "cmd-norm-session" },
  });
}

describe("request queue", () => {

  it("blocks a staged post-submission edit before operator proof, leaving an unstaged edit the merge does not touch", async () => {
    const repo = createRequestCheckRepo();
    const db = createMigratedDb();
    let queue: RequestQueue | undefined;
    const signer = new SoftwareOperatorSigner();
    try {
      writeFile(repo, "notes.txt", "original notes\n");
      git(repo, ["add", "notes.txt"]); git(repo, ["commit", "-m", "Tracked review notes"]);
      commitOnBranch(repo, "feature/readiness", { "feature.txt": "reviewed feature\n" });
      registerWorkRepo(db, repo);
      const signing = configureSigningCredential(db, repo);
      queue = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false, operatorSigning: fixtureOperatorSigning(db, signer) });
      const request = await queue.submit({ ...REQUEST_MERGE_REVIEW, type: "merge", command: "mandible auth merge feature/readiness --into main",
        title: "Review retained candidate", cwd: repo, repo: path.basename(repo), base_branch: "main", head_branch: "feature/readiness",
        merge_head_sha: git(repo, ["rev-parse", "feature/readiness"]) });
      const base = git(repo, ["rev-parse", "main"]);
      const pin = request.merge_candidate_pin_sha;
      writeFile(repo, "shared.txt", "Unstaged edit added during review\n");
      writeFile(repo, "notes.txt", "Staged edit added during review\n"); git(repo, ["add", "notes.txt"]);
      const index = fs.readFileSync(path.join(repo, ".git", "index"));
      const blocker = await queue.publicationBlockerForRequest(request, "projection");
      expect(blocker).toMatchObject({ code: "checkout_not_ready" });
      expect(blocker!.message).toContain(fs.realpathSync(repo));
      expect(blocker!.message).not.toContain("shared.txt");
      expect(blocker!.message).toContain("staged [M ]: notes.txt");
      await expect(approveAsFixtureOperator(queue, request.id, signing.operatorId)).rejects.toMatchObject({
        code: "merge_check_failed", message: expect.stringContaining("notes.txt"),
      });
      expect(signer.touches).toEqual([]);
      expect(await queue.getRequest(request.id)).toMatchObject({ status: "pending", approved_by_user_id: null,
        execution_evidence_id: null, merge_candidate_pin_sha: pin, merge_preflight_base_sha: base });
      expect(git(repo, ["rev-parse", "main"])).toBe(base);
      expect(fs.readFileSync(path.join(repo, ".git", "index"))).toEqual(index);
      expect(fs.readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("Unstaged edit added during review\n");
      expect(fs.readFileSync(path.join(repo, "notes.txt"), "utf8")).toBe("Staged edit added during review\n");
    } finally { await queue?.dispose(); db.close(); fs.rmSync(repo, { recursive: true, force: true }); }
  });

  it("signs the exact merge commit with one touch, and a cancelled sheet leaves nothing behind", async () => {
    const repo = createRequestCheckRepo();
    const db = createMigratedDb();
    let queue: RequestQueue | undefined;
    const signer = new SoftwareOperatorSigner();
    try {
      commitOnBranch(repo, "feature/one-touch", { "feature.txt": "one touch\n" });
      registerWorkRepo(db, repo);
      const signing = configureSigningCredential(db, repo);
      git(repo, ["config", "--unset", "user.signingkey"]);
      queue = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false,
        operatorSigning: fixtureOperatorSigning(db, signer), executor: async (options) => publishFixtureExecution(queue!, options) });
      const request = await queue.submit({ ...REQUEST_MERGE_REVIEW, type: "merge", command: "mandible auth merge feature/one-touch --into main",
        title: "One touch", cwd: repo, repo: path.basename(repo), base_branch: "main", head_branch: "feature/one-touch",
        merge_head_sha: git(repo, ["rev-parse", "feature/one-touch"]) });
      const base = git(repo, ["rev-parse", "main"]);
      const objects = () => git(repo, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"]);
      const evidence = () => db.prepare("SELECT count(*) AS n FROM attribution_evidence").get();
      const [objectsBefore, evidenceBefore] = [objects(), evidence()];

      for (const result of ["cancelled", "biometry_unavailable", "key_invalidated"] as const) {
        signer.next.push({ result });
        await expect(queue.approveAsOperator(request.id, operatorCaller(signing.operatorId), queue.lifecycleRevision(request.id)!)).rejects.toMatchObject({ refusal: { code: result } });
        expect(await queue.getRequest(request.id)).toMatchObject({ status: "pending", approved_by_user_id: null, execution_evidence_id: null });
        expect([objects(), evidence(), git(repo, ["rev-parse", "main"])]).toEqual([objectsBefore, evidenceBefore, base]);
      }

      await queue.approveAsOperator(request.id, operatorCaller(signing.operatorId), queue.lifecycleRevision(request.id)!);
      await waitForStatus(queue, request.id, "completed");
      expect(signer.touches).toHaveLength(4);
      const approval = queue.listLifecycleEvents(request.id).find(event => event.event_type === "approved");
      expect(approval?.review_submission_id).toBeTruthy();
      expect(reviewSubmissionAnnotations(db, approval!.review_submission_id!)).toEqual([]);
      const touch = signer.touches.at(-1)!;
      expect(touch).toMatchObject({ namespace: "git" });
      const tip = git(repo, ["rev-parse", "main"]);
      const published = git(repo, ["cat-file", "commit", tip]);
      expect(published.replace(/^gpgsig [^]*?-----END SSH SIGNATURE-----\n/m, "")).toBe(touch.message.toString("utf8").trimEnd());
      expect(touch.message.toString("utf8")).toMatch(new RegExp(`^tree ${request.merge_candidate_tree_sha}\nparent ${base}\nparent ${request.merge_head_sha}\n`));
      const message = touch.message.toString("utf8").slice(touch.message.indexOf("\n\n") + 2);
      expect(message).not.toBe(composeMergeMessage(request));
      expect(reviewedMergeMessage(message)).toBe(composeMergeMessage(request));
      expect(await verifyReviewSubmission(db, approval!.review_submission_id!)).toMatchObject({ state: "signed", statement: { outcome: { kind: "approve" } } });
      const signers = path.join(repo, ".git", "approval-signers");
      fs.writeFileSync(signers, `${signing.credentialId} ${fs.readFileSync(`${signing.keyPath}.pub`, "utf8").trim()}\n`);
      expect(git(repo, ["-c", "gpg.format=ssh", "-c", `gpg.ssh.allowedSignersFile=${signers}`, "verify-commit", tip])).toBe("");
    } finally { await queue?.dispose(); db.close(); fs.rmSync(repo, { recursive: true, force: true }); }
  });

  it("executes from the re-resolved target root with verified credential-signature evidence", async () => {
    const repo = createRequestCheckRepo();
    const featureWorktree = uniqueMissingPath("mandible-request-approval");
    const db = createMigratedDb();
    const events: SseEvent[] = [];
    const cwds: Array<string | null | undefined> = [];
    try {
      git(repo, ["worktree", "add", "-b", "feature/signed-interactive", featureWorktree]);
      git(featureWorktree, ["commit", "--allow-empty", "-m", "typed trailer\n\nMandible-Issue: abc1234"]);
      registerWorkRepo(db, repo);
      const signing = configureSigningCredential(db, repo);
      // Ambient git signing names a key Mandible does not know; approval never reads it.
      git(repo, ["config", "user.signingkey", "/nonexistent/ambient-signing-key"]);
      git(repo, ["config", "commit.gpgsign", "true"]);
      const queue = new RequestQueue({
        db,
        broadcast: (event) => events.push(event),
        executor: async (options) => {
          cwds.push(options.cwd);
          expect(options.mandibleArgs).toEqual(["request", "land", "feature/signed-interactive", "--into", "main"]);
          expect(options.env?.MANDIBLE_REQUEST_SIGNED_MERGE_SHA).toMatch(/^[0-9a-f]{40}$/);
          return publishFixtureExecution(queue, options);
        },
        hookManager: createNoopHookManager(),
      });

      // Submitted from the feature worktree; executed from the protected root.
      const request = (await queue.submit({ ...REQUEST_MERGE_REVIEW,  merge_head_sha: git(featureWorktree, ["rev-parse", "feature/signed-interactive"]),
        type: "merge",
        command: "mandible auth merge feature/signed-interactive --into main",
        title: "Merge signed interactive",
        repo: path.basename(repo),
        base_branch: "main",
        head_branch: "feature/signed-interactive",
        cwd: featureWorktree,
      }));
      const approved = await approveFixtureRequest(queue, request.id);
      expect(approved.cwd).toBe(fs.realpathSync(repo));
      const resolved = await waitForStatus(queue, request.id, "completed");
      expect(cwds).toEqual([fs.realpathSync(repo)]);
      expect(resolved).toMatchObject({ requested_by_user_id: signing.operatorId, approved_by_user_id: signing.operatorId });
      const chain = executionEvidenceChain(db, resolved!.execution_evidence_id!);
      expect(chain.signature).toMatchObject({
        evidence_method: "credential_signature",
        credential_id: signing.credentialId,
      });
      const signatureDetails = JSON.parse(chain.signature.details_json);
      expect(signatureDetails).toMatchObject({
        verified: true,
        signer_user_id: signing.operatorId,
        authorization_evidence_method: "credential_signature",
      });
      expect(signatureDetails.commit_sha).toBe(git(repo, ["rev-parse", "main"]));
      expect(signatureDetails.target_head_sha).toBe(signatureDetails.commit_sha);
      expect(chain.authorization.evidence_method).toBe("credential_signature");
      expect(JSON.parse(chain.authorization.details_json).signed_commit_sha).toBe(signatureDetails.commit_sha);
      expect(queue.getSignatureVerification(request.id)).toMatchObject({
        verified: true,
        credential_id: signing.credentialId,
        user_id: signing.operatorId,
      });
      await waitUntil(() => events.some(event => event.event === "request:resolved" && (event.data as { request_id?: string }).request_id === request.id), "the resolved lifecycle event");
      const resolvedEvent = events.findLast((event) => event.event === "request:resolved");
      expect(resolvedEvent?.data).toMatchObject({
        execution_evidence_id: resolved!.execution_evidence_id,
        signature_verification: {
          verified: true,
          credential_id: signing.credentialId,
          user_id: signing.operatorId,
        },
      });
      (await queue.dispose());
    } finally {
      db.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("binds the reviewed base while rerunning preflight after queue fingerprint drift", async () => {
    const repo = createRequestCheckRepo();
    const db = createMigratedDb();
    const calls: Array<NodeJS.ProcessEnv | undefined> = [];
    try {
      commitOnBranch(repo, "feature/fingerprint-first", { "first.txt": "first\n" });
      commitOnBranch(repo, "feature/fingerprint-second", { "second.txt": "second\n" });
      registerWorkRepo(db, repo);
      const nativeHook = path.join(repo, ".git", "hooks", "post-merge");
      writeFile(repo, path.relative(repo, nativeHook), "#!/bin/sh\nexit 0\n");
      fs.chmodSync(nativeHook, 0o755);

      const queue = new RequestQueue({
        db,
        executor: async (options) => {
          calls.push(options.env);
          return { exit_code: 1, output: "fixture stop\n" };
        },
        hookManager: createNoopHookManager(),
      });
      const first = (await queue.submit({ ...REQUEST_MERGE_REVIEW,  merge_head_sha: git(repo, ["rev-parse", "feature/fingerprint-first"]),
        type: "merge",
        command: "mandible auth merge feature/fingerprint-first --into main",
        title: "Merge feature/fingerprint-first",
        repo: path.basename(repo),
        base_branch: "main",
        head_branch: "feature/fingerprint-first",
        cwd: repo,
      }));
      const reviewedBase = first.merge_preflight_base_sha!;
      (await queue.submit({ ...REQUEST_MERGE_REVIEW,  merge_head_sha: git(repo, ["rev-parse", "feature/fingerprint-second"]),
        type: "merge",
        command: "mandible auth merge feature/fingerprint-second --into main",
        title: "Merge feature/fingerprint-second",
        repo: path.basename(repo),
        base_branch: "main",
        head_branch: "feature/fingerprint-second",
        cwd: repo,
      }));

      await approveFixtureRequest(queue, first.id);
      await waitForStatus(queue, first.id, "failed");

      expect(calls).toHaveLength(1);
      expect(calls[0]?.MANDIBLE_REQUEST_PREFLIGHT_BASE_SHA).toBe(reviewedBase);
      expect(calls[0]?.MANDIBLE_REQUEST_SKIP_MERGE_PREFLIGHT).toBeUndefined();
      expect(git(repo, ["rev-parse", "main"])).toBe(reviewedBase);
      (await queue.dispose());
    } finally {
      db.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("recomputes a stale pinned candidate on approve after an authorized sibling merge", async () => {
    const repo = createRequestCheckRepo();
    const db = createMigratedDb();
    const calls: Array<NodeJS.ProcessEnv | undefined> = [];
    try {
      commitOnBranch(repo, "feature/base-drift", { "feature.txt": "feature\n" });
      commitOnBranch(repo, "feature/sibling", { "sibling.txt": "sibling\n" });
      registerWorkRepo(db, repo);
      git(repo, ["config", "core.hooksPath", ".git/hooks"]);
      configureSigningCredential(db, repo);

      const queue = new RequestQueue({
        db,
        executor: async (options) => {
          calls.push(options.env);
          return {
            exit_code: 1,
            signal: null,
            stdout: "",
            stderr: "fixture stop\n",
            output: "fixture stop\n",
            started_at: Date.now(),
            finished_at: Date.now(),
          };
        },
        hookManager: createNoopHookManager(),
      });

      const request = (await queue.submit({ ...REQUEST_MERGE_REVIEW,
        type: "merge",
        command: "mandible auth merge feature/base-drift --into main",
        title: "Merge feature/base-drift",
        repo: path.basename(repo),
        base_branch: "main",
        head_branch: "feature/base-drift",
        merge_head_sha: git(repo, ["rev-parse", "feature/base-drift"]),
        cwd: repo,
      }));
      const originalPin = request.merge_candidate_pin_sha;
      const originalBase = request.merge_preflight_base_sha;
      expect(originalPin).toMatch(/^[0-9a-f]{40,64}$/);
      // Genuine authorized queue merge: signed merge commit + completed
      // request recording it (review F1 — raw SHA movement is refused now).
      const newBase = advanceMainViaAuthorizedMerge(db, repo, "feature/sibling", "merge-sibling");
      expect(newBase).not.toBe(originalBase);

      const approved = await approveFixtureRequest(queue, request.id);
      expect(approved.status).toBe("executing");
      await waitForStatus(queue, request.id, "failed");

      expect(calls).toHaveLength(1);
      const env = calls[0]!;
      // Fresh preflight reuse against the recomputed base.
      expect(env.MANDIBLE_REQUEST_SKIP_MERGE_PREFLIGHT).toBe("1");
      expect(env.MANDIBLE_REQUEST_PREFLIGHT_BASE_SHA).toBe(newBase);
      // Fresh candidate pin: base parent moved, pin sha replaced.
      expect(env.MANDIBLE_REQUEST_CANDIDATE_BASE_SHA).toBe(newBase);
      expect(env.MANDIBLE_REQUEST_CANDIDATE_PIN_SHA).toMatch(/^[0-9a-f]{40,64}$/);
      expect(env.MANDIBLE_REQUEST_CANDIDATE_PIN_SHA).not.toBe(originalPin);
      expect(git(repo, ["rev-parse", `${env.MANDIBLE_REQUEST_CANDIDATE_PIN_SHA}^1`])).toBe(newBase);
      expect(git(repo, ["rev-parse", `${env.MANDIBLE_REQUEST_CANDIDATE_PIN_SHA}^2`]))
        .toBe(request.merge_head_sha);
      // Review F3 — the reviewed head accompanies every daemon-started merge.
      expect(env.MANDIBLE_REQUEST_EXPECTED_HEAD_SHA).toBe(request.merge_head_sha);
      // Atomic mode re-evaluated with the fresh pin.
      expect(env.MANDIBLE_REQUEST_ATOMIC).toBe("1");
      (await queue.dispose());
    } finally {
      db.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("fails approval with conflict context when the recomputed candidate conflicts", async () => {
    const repo = createRequestCheckRepo();
    const db = createMigratedDb();
    const calls: string[] = [];
    try {
      commitOnBranch(repo, "feature/base-conflict", { "shared.txt": "feature\n" });
      commitOnBranch(repo, "feature/conflicting-sibling", { "shared.txt": "conflicting main change\n" });
      registerWorkRepo(db, repo);
      configureSigningCredential(db, repo);

      const queue = new RequestQueue({
        db,
        executor: async () => {
          calls.push("called");
          return {
            exit_code: 0,
            signal: null,
            stdout: "",
            stderr: "",
            output: "",
            started_at: Date.now(),
            finished_at: Date.now(),
          };
        },
        hookManager: createNoopHookManager(),
      });

      const request = (await queue.submit({ ...REQUEST_MERGE_REVIEW,
        type: "merge",
        command: "mandible auth merge feature/base-conflict --into main",
        title: "Merge feature/base-conflict",
        repo: path.basename(repo),
        base_branch: "main",
        head_branch: "feature/base-conflict",
        merge_head_sha: git(repo, ["rev-parse", "feature/base-conflict"]),
        cwd: repo,
      }));
      expect(request.merge_candidate_pin_sha).toMatch(/^[0-9a-f]{40,64}$/);
      // Authorized queue merge whose content conflicts with the reviewed head:
      // provenance passes, the recomputed candidate does not merge cleanly.
      advanceMainViaAuthorizedMerge(db, repo, "feature/conflicting-sibling", "merge-conflicting");

      let thrown: unknown;
      try {
        await approveFixtureRequest(queue, request.id);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(RequestQueueError);
      const requestError = thrown as RequestQueueError;
      expect(requestError.code).toBe("merge_check_failed");
      expect(requestError.message).toContain("conflicts with the target branch");
      expect(requestError.message).toContain("shared.txt");
      expect(requestError.details).toBeDefined();
      expect((await queue.getRequest(request.id))?.status).toBe("pending");
      expect(calls).toHaveLength(0);
      (await queue.dispose());
    } finally {
      db.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("enables atomic execution only for fresh single-source requests without native hooks", async () => {
    const repo = createRequestCheckRepo();
    const db = createMigratedDb();
    const envs: Array<NodeJS.ProcessEnv | undefined> = [];
    try {
      commitOnBranch(repo, "feature/atomic-eligibility", { "atomic.txt": "atomic\n" });
      registerWorkRepo(db, repo);
      git(repo, ["config", "core.hooksPath", ".git/hooks"]);
      configureSigningCredential(db, repo);
      const queue = new RequestQueue({
        db,
        executor: async (options) => {
          envs.push(options.env);
          return {
            exit_code: 1,
            signal: null,
            stdout: "",
            stderr: "fixture stop\n",
            output: "fixture stop\n",
            started_at: Date.now(),
            finished_at: Date.now(),
          };
        },
        hookManager: createNoopHookManager(),
      });
      const submit = async (suffix: string) => (await queue.submit({ ...REQUEST_MERGE_REVIEW,
        type: "merge",
        command: "mandible auth merge feature/atomic-eligibility --into main",
        title: `Atomic eligibility ${suffix}`,
        repo: path.basename(repo),
        base_branch: "main",
        head_branch: "feature/atomic-eligibility",
        merge_head_sha: git(repo, ["rev-parse", "feature/atomic-eligibility"]),
        cwd: repo,
      }));

      const ordinary = (await submit("ordinary"));
      await approveFixtureRequest(queue, ordinary.id);
      await waitForStatus(queue, ordinary.id, "failed");
      expect(envs.at(-1)?.MANDIBLE_REQUEST_ATOMIC).toBe("1");
      expect((await queue.getRequest(ordinary.id))?.merge_candidate_pin_sha).toBeTruthy();

      const hook = path.join(repo, ".git", "hooks", "pre-merge-commit");
      fs.writeFileSync(hook, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const hooked = (await submit("hooked"));
      await expect(approveFixtureRequest(queue, hooked.id)).rejects.toThrow(/unsupported native hooks/);
      expect((await queue.getRequest(hooked.id))?.status).toBe('pending');
      expect(envs).toHaveLength(1);
      fs.rmSync(hook);

      const rejected = (await submit("rejected"));
      const rejectedPin = rejected.merge_candidate_pin_sha!;
      (await queue.reject(rejected.id));
      expect((await queue.getRequest(rejected.id))?.merge_candidate_pin_sha).toBeNull();
      // Rejection queues the ref deletion on the request's candidate chain.
      await (queue as unknown as { candidateChains: Map<string, Promise<void>> }).candidateChains.get(rejected.id);
      expect(() => git(repo, ["cat-file", "-e", `${rejectedPin}^{commit}`])).not.toThrow();
      expect(() => git(repo, ["rev-parse", `refs/mandible/request-candidates/${rejected.id}`])).toThrow();
      (await queue.dispose());
    } finally {
      db.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("rejects daemon merge approval before spawning when context is incomplete", async () => {
    const calls: string[] = [];
    const queue = createQueue({
      executor: async () => {
        calls.push("called");
        return {
          exit_code: 0,
          signal: null,
          stdout: "",
          stderr: "",
          output: "",
          started_at: Date.now(),
          finished_at: Date.now(),
        };
      },
    });

    const request = (await queue.submit({ ...REQUEST_MERGE_REVIEW,
      command: "mandible auth merge feature/no-context --into main",
      title: "No context",
    }));
    configureSigningCredential((queue as unknown as { db: Parameters<typeof configureSigningCredential>[0] }).db, createRequestCheckRepo());

    await expect(approveFixtureRequest(queue, request.id)).rejects.toThrow(RequestQueueError);
    expect((await queue.getRequest(request.id))?.status).toBe("pending");
    expect(calls).toHaveLength(0);
  });

  // A merge is executed from its fields, so submission keeps the command as
  // given and approval does not read it; a missing base defaults to the
  // repository's merge base.
  it("approves merge submissions whatever their stored command", async () => {
    const repo = fs.realpathSync(createRequestCheckRepo());
    const db = createMigratedDbWithAgent();
    setDb(db);
    const branches = ["feature/channel-legacy", "feature/channel-canonical"];
    for (const branch of branches) {
      git(repo, ["checkout", "-b", branch, "main"]);
      writeFile(repo, `${branch.replace(/\//g, "_")}.txt`, `${branch}\n`);
      git(repo, ["add", "."]);
      git(repo, ["commit", "-m", `work on ${branch}\n\nMandible-Issue: abc1234`]);
      git(repo, ["checkout", "main"]);
    }
    const agent = db.prepare("SELECT id, slug FROM users WHERE slug = 'cmd-norm-agent'").get() as { id: string; slug: string };
    const credential = addCredential(db, agent.id, { type: "api_token", fingerprint: "cmd-norm-channel" });
    const project = resolveProjectForCheckout(db, {
      root: repo, name: path.basename(repo), workRepoId: path.basename(repo), defaultBranch: "main",
    });
    registerWorkRepo(db, repo);
    const issue = createSharedLedgerIssue(db, {
      project_id: project.project.id,
      title: "Command normalization delivery",
      aliases: [{ alias_kind: "git_bug_short", alias: "abc1234" }],
    });
    for (const branch of branches) {
      db.prepare(
        `INSERT INTO work_units
          (id, issue_id, repo_id, branch, kind, state, created_at, activated_at, last_commit_at,
           ledger_issue_id, owner_user_id, responsibility_session_id, custody_generation)
         VALUES (?, 'abc1234', ?, ?, 'solo', 'committed', 1, 1, 1, ?, ?, ?, 1)`,
      ).run(`wu-${branch}`, project.project.id, branch, issue.id, agent.id, "agent:codex:cmd-norm-session");
    }
    const router = authenticatedTestRouter(agent, { credentialId: credential.id });
    const queue = new RequestQueue({
      db,
      executor: async () => ({
        exit_code: 1, signal: null, stdout: "", stderr: "fixture stop\n", output: "fixture stop\n",
        started_at: Date.now(), finished_at: Date.now(),
      }),
      hookManager: createNoopHookManager(),
    });
    registerRequestRoutes(router, queue, inlineLedgerReader(() => queue.db));
    try {
      const submissions = [
        { command: "mandible auth merge feature/channel-legacy", head_branch: "feature/channel-legacy" },
        { command: "land the reviewed branch", head_branch: "feature/channel-canonical", base_branch: "main" },
      ];
      for (const submission of submissions) {
        const result = await router.invoke({
          method: "POST",
          url: "/api/requests",
          body: {
            ...MERGE_CHANGE_MESSAGE,
            command: submission.command, head_branch: submission.head_branch, base_branch: submission.base_branch,
            title: `Merge ${submission.head_branch}`,
            cwd: repo,
            session_id: "agent:codex:cmd-norm-session",
            issue_references: ["abc1234"],
          },
          ambient_identity: { provider: "codex", agent_id: "cmd-norm-session", session_id: null },
        });
        expect(result.status, JSON.stringify(result.body)).toBe(201);
        const requestId = (result.body as { request_id: string }).request_id;
        expect((await queue.getRequest(requestId))).toMatchObject({
          base_branch: "main",
          command: submission.command,
        });
        expect((await approveFixtureRequest(queue, requestId)).status).toBe("executing");
        await waitForStatus(queue, requestId, "failed");
      }
    } finally {
      (await queue.dispose());
      db.close();
    }
  });
});

describe("approval behind a same-repo publication", () => {
  type Step = "before_ref" | "after_ref" | "after_sync";
  type Gate = { at: Step; reached: Promise<void>; release(): void; pass(): Promise<void> };

  function rig() {
    const repo = createRequestCheckRepo();
    const db = createMigratedDb();
    for (const branch of ["feature/a", "feature/b", "feature/c"]) commitOnBranch(repo, branch, { [`${branch.slice(8)}.txt`]: `${branch}\n` });
    registerWorkRepo(db, repo);
    const { operatorId } = configureSigningCredential(db, repo);
    const signer = new ScriptedSigner();
    const phases: Array<{ request_id: string; phase: string }> = [];
    const gates = new Map<string, Gate>();
    const merges = new Map<string, string>();
    const queue: RequestQueue = new RequestQueue({
      db, hookManager: createNoopHookManager(), backgroundMaintenance: false, operatorSigning: fixtureOperatorSigning(db, signer),
      broadcast: (event) => { if (event.event === "request:approval_phase") phases.push(event.data as { request_id: string; phase: string }); },
      executor: async (options) => {
        const publication = testCandidatePublication(db, repo, (await queue.getRequest(options.request_id))!);
        const gate = gates.get(options.request_id);
        const pause = async (step: Step) => { if (gate?.at === step) await gate.pass(); };
        await pause("before_ref");
        publication.advanceRef();
        await pause("after_ref");
        publication.syncCheckout();
        await pause("after_sync");
        merges.set(options.request_id, publication.mergeSha);
        options.onOutput?.({ request_id: options.request_id, stream: "stderr", text: publication.output, timestamp: Date.now() });
        return { exit_code: 0, signal: null, stdout: "", stderr: publication.output, output: publication.output, started_at: Date.now(), finished_at: Date.now() };
      },
    });
    const hold = (id: string, at: Step): Gate => {
      let reached!: () => void;
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      const gate: Gate = { at, reached: new Promise<void>(resolve => { reached = resolve; }), release, pass: () => { reached(); return released; } };
      gates.set(id, gate);
      return gate;
    };
    const submit = async (branch: string, reviewed = false) => queue.submit({ ...REQUEST_MERGE_REVIEW, type: "merge", command: `mandible auth merge ${branch} --into main`,
      title: `Merge ${branch}`, cwd: repo, repo: path.basename(repo), base_branch: "main", head_branch: branch,
      merge_head_sha: git(repo, ["rev-parse", branch]),
      ...(reviewed ? { target_repo_root: repo, change_report: (await computeRequestMergeReviewMetadata(repo, "main", branch)).changeReport } : {}) });
    const approve = (id: string) => queue.approveAsOperator(id, operatorCaller(operatorId), queue.lifecycleRevision(id)!);
    const awaiting = (id: string) => waitUntil(() => phases.some(p => p.request_id === id && p.phase === "awaiting_publication"), `${id} to await publication`);
    const dispose = async () => { for (const gate of gates.values()) gate.release(); await queue.dispose(); db.close(); fs.rmSync(repo, { recursive: true, force: true }); };
    return { repo, db, queue, signer, phases, merges, operatorId, hold, submit, approve, awaiting, dispose };
  }

  it.each(["before_ref", "after_ref", "after_sync"] as const)("approves B on A's merge when A is held %s", async (step) => {
    const r = rig();
    try {
      const a = await r.submit("feature/a");
      const b = await r.submit("feature/b");
      const gate = r.hold(a.id, step);
      await r.approve(a.id);
      await gate.reached;
      const approving = r.approve(b.id);
      await r.awaiting(b.id);
      expect(r.signer.touches).toHaveLength(1);
      gate.release();
      await approving;
      await waitForStatus(r.queue, b.id, "completed");
      expect(r.signer.touches).toHaveLength(2);
      expect(r.phases.filter(p => p.request_id === b.id).map(p => p.phase)).toEqual(["awaiting_publication", "updating_candidate", "awaiting_signature"]);
      expect(git(r.repo, ["rev-parse", "main"])).toBe(r.merges.get(b.id));
      expect(git(r.repo, ["rev-parse", "main^1"])).toBe(r.merges.get(a.id));
    } finally { await r.dispose(); }
  });

  it("publishes B on the base it signed when another approval is admitted during its signature", async () => {
    const r = rig();
    try {
      const b = await r.submit("feature/b");
      const c = await r.submit("feature/c");
      const base = git(r.repo, ["rev-parse", "main"]);
      const sheet = r.signer.block();
      const approvingB = r.approve(b.id);
      await sheet.entered;
      const approvingC = r.approve(c.id);
      await r.awaiting(c.id);
      sheet.release();
      await Promise.all([approvingB, approvingC]);
      await waitForStatus(r.queue, c.id, "completed");
      expect((await r.queue.getRequest(b.id))!.status).toBe("completed");
      expect(git(r.repo, ["rev-parse", `${r.merges.get(b.id)}^1`])).toBe(base);
      expect(git(r.repo, ["rev-parse", `${r.merges.get(c.id)}^1`])).toBe(r.merges.get(b.id));
      expect(git(r.repo, ["rev-parse", "main"])).toBe(r.merges.get(c.id));
    } finally { await r.dispose(); }
  });

  it("cancels an approval waiting behind a publication without signing", async () => {
    const r = rig();
    try {
      const a = await r.submit("feature/a");
      const b = await r.submit("feature/b");
      const gate = r.hold(a.id, "after_ref");
      await r.approve(a.id);
      await gate.reached;
      const approving = r.approve(b.id);
      await r.awaiting(b.id);
      r.queue.cancelOperatorProof(b.id, r.operatorId);
      await expect(approving).rejects.toMatchObject({ refusal: { code: "cancelled" } });
      expect((await r.queue.getRequest(b.id))!.status).toBe("pending");
      gate.release();
      await waitForStatus(r.queue, a.id, "completed");
      await r.approve(b.id);
      await waitForStatus(r.queue, b.id, "completed");
      expect(r.signer.touches).toHaveLength(2);
    } finally { await r.dispose(); }
  });

  it("projects a pending merge's checkout blocker only from reads no publication overlapped", async () => {
    const r = rig();
    try {
      const a = await r.submit("feature/a");
      const b = await r.submit("feature/b");
      const blocker = async () => (await r.queue.publicationBlockersForRequests([{ request: (await r.queue.getRequest(b.id))!, selfUpdates: false, changesBuildInputs: false }], "projection")).get(b.id);
      let gate = r.hold(a.id, "after_ref");
      await r.approve(a.id);
      await gate.reached;
      expect(git(r.repo, ["diff", "--cached", "--name-only"])).toContain("a.txt");
      expect(await blocker()).toBeNull();
      gate.release();
      await waitForStatus(r.queue, a.id, "completed");

      const c = await r.submit("feature/c");
      writeFile(r.repo, "notes.txt", "staged\n");
      git(r.repo, ["add", "notes.txt"]);
      await waitUntil(async () => (await blocker())?.code === "checkout_not_ready", "an idle read of the staged change");
      git(r.repo, ["reset", "-q", "notes.txt"]);
      gate = r.hold(c.id, "before_ref");
      await r.approve(c.id);
      await gate.reached;
      expect(await blocker()).toMatchObject({ code: "checkout_not_ready" });
      gate.release();
      await waitForStatus(r.queue, c.id, "completed");
      await waitUntil(async () => (await blocker()) === null, "an idle read of the clean checkout");
    } finally { await r.dispose(); }
  });

  /** B's approval waits behind A, held after its ref advance; `during` runs while B waits. */
  async function approveBehind(r: ReturnType<typeof rig>, b: MandibleRequest, during: () => Promise<void> | void, approveB = () => r.approve(b.id)) {
    const a = await r.submit("feature/a");
    const gate = r.hold(a.id, "after_sync");
    await r.approve(a.id);
    await gate.reached;
    const approving = approveB();
    await r.awaiting(b.id);
    await during();
    gate.release();
    const settled = await approving.then(() => null, (error: unknown) => error);
    await waitForStatus(r.queue, a.id, "completed");
    expect(r.signer.touches).toHaveLength(1);
    expect((await r.queue.getRequest(b.id))!.status).toBe("pending");
    return settled;
  }

  it("refuses an approval whose request was revised while it waited", async () => {
    const r = rig();
    try {
      const b = await r.submit("feature/b");
      const project = resolveProjectForCheckout(r.db, { root: r.repo, name: path.basename(r.repo), workRepoId: path.basename(r.repo), defaultBranch: "main" });
      const issue = createSharedLedgerIssue(r.db, { project_id: project.project.id, title: "Late action target" });
      const refusal = await approveBehind(r, b, async () => {
        await r.queue.addAction(b.id, { kind: "tag_add", target_issue_ref: issue.id, payload: { tag: "late" } },
          { user_id: r.operatorId, evidence_method: "local_default", authority_path: "operator" },
          r.queue.lifecycleRevision(b.id)!, r.queue.requestResponsibility((await r.queue.getRequest(b.id))!).custody_generation);
      });
      expect(refusal).toMatchObject({ code: "lifecycle_conflict", message: expect.stringContaining("changed since it was shown") });
    } finally { await r.dispose(); }
  });

  it("refuses an approval of frozen review edits that a sibling refresh re-pinned while it waited", async () => {
    const r = rig();
    try {
      const b = await r.submit("feature/b", true);
      const actor = { user_id: r.operatorId, evidence_method: "local_default" as const, authority_path: "operator" as const };
      const generation = r.queue.requestResponsibility(b).custody_generation;
      const round = requestReviewRound(b).id;
      const draft = await r.queue.mutateRequestReviewDraft(b.id, actor, { expected_revision: r.queue.lifecycleRevision(b.id)!,
        expected_custody_generation: generation, round_id: round, path: "b.txt", expected_generation: 0,
        mutation: { operation: "save", text: "operator edit\n" } });
      const frozen = await r.queue.freezeRequestReview(b.id, actor, { expected_revision: r.queue.lifecycleRevision(b.id)!,
        expected_custody_generation: generation, proof_digest: r.queue.reviewApprovalProof(b), round_id: round,
        annotation_event_ids: [], draft_snapshot: [{ path: draft.path, generation: draft.generation }] });
      expect(frozen.merge_effective_head_sha).toBeTruthy();
      const shown = { proof_digest: r.queue.reviewApprovalProof(frozen), round_id: requestReviewRound(frozen).id, annotation_event_ids: [] };
      const revision = r.queue.lifecycleRevision(b.id)!;
      // A sibling lands, and its refresh holds the chain ahead of B's approval.
      advanceMainViaAuthorizedMerge(r.db, r.repo, "feature/a", "merge-a");
      const internals = r.queue as unknown as {
        reserveRepoAdmission(request: MandibleRequest, install: (key: string) => void): Promise<void>;
        executionChains: Map<string, Promise<void>>;
        revalidatePendingMergeRequestsSerialized(completed: MandibleRequest): Promise<void>;
      };
      let release!: () => void;
      const refresh = new Promise<void>(resolve => { release = resolve; });
      await internals.reserveRepoAdmission(frozen, key => { internals.executionChains.set(key, refresh); });
      const approving = r.queue.approveAsOperator(b.id, operatorCaller(r.operatorId), revision, shown).then(() => null, (error: unknown) => error);
      await r.awaiting(b.id);
      await internals.revalidatePendingMergeRequestsSerialized((await r.queue.getRequest("merge-a"))!);
      expect((await r.queue.getRequest(b.id))!.merge_preflight_base_sha).toBe(git(r.repo, ["rev-parse", "main"]));
      release();
      expect(await approving).toMatchObject({ code: "lifecycle_conflict", message: expect.stringContaining("changed since it was shown") });
      expect(r.signer.touches).toHaveLength(0);
      expect((await r.queue.getRequest(b.id))!.status).toBe("pending");
    } finally { await r.dispose(); }
  });

  it("refuses an approval when unrecorded history reaches the protected base while it waits", async () => {
    const r = rig();
    try {
      const b = await r.submit("feature/b");
      const refusal = await approveBehind(r, b, () => {
        writeFile(r.repo, "unsigned.txt", "unsigned\n");
        git(r.repo, ["add", "unsigned.txt"]);
        git(r.repo, ["-c", "commit.gpgsign=false", "commit", "-m", "Unsigned protected commit"]);
      });
      expect(refusal).toMatchObject({ code: "merge_check_failed" });
    } finally { await r.dispose(); }
  });

  it("refuses at once to approve behind a publication a merge that needs candidate acceptance", async () => {
    const r = rig();
    try {
      const a = await r.submit("feature/a");
      const b = await r.submit("feature/b");
      const gate = r.hold(a.id, "after_ref");
      await r.approve(a.id);
      await gate.reached;
      (r.queue as unknown as { candidateAcceptanceApplies(request: { id: string }): boolean }).candidateAcceptanceApplies = request => request.id === b.id;
      await expect(r.approve(b.id)).rejects.toMatchObject({ code: "merge_check_failed", message: expect.stringContaining(a.id.slice(0, 8)) });
      expect(r.signer.touches).toHaveLength(1);
      expect((await r.queue.getRequest(b.id))!.status).toBe("pending");
    } finally { await r.dispose(); }
  });
});
