import { REQUEST_MERGE_REVIEW } from "./helpers/request-queue-fixtures.js";
import { waitUntil } from "./helpers/wait-until.js";
/**
 * @vitest-environment node
 *
 * Issue 117ba80 — protected-base history audit. Every first-parent commit on
 * a merge request's protected base since the newest recorded Mandible merge
 * must be signed with an operator `ssh_key` credential; anything else is
 * listed on the request. A human approval refuses only findings it had not
 * shown; an approval with no human reviewer refuses any finding. An
 * unprotected target has no audit (issue 45570ad).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RequestQueue } from "../src/request-queue.js";
import type { Db } from "../src/db.js";
import { advanceMainViaAuthorizedMerge, advanceMainViaUngatedMerge, approveFixtureRequest, commitOnBranch, configureSigningCredential, createLedgerProject, createRequestCheckRepo, createMigratedDb, git, registerWorkRepo, trackTempPath, writeFile } from "./helpers/request-queue-fixtures.js";
import { createNoopHookManager } from "./helpers/noop-hook-manager.js";
import { protectionState, replaceProtectedBranches } from "../src/protected-branches.js";
import { repositoryIdentity } from "../src/protection-anchors.js";

function directCommit(repo: string, file: string, message: string, sign: "operator" | "none" | string): string {
  writeFile(repo, file, `${message}\n`);
  git(repo, ["add", file]);
  if (sign === "none") git(repo, ["commit", "-m", message]);
  else if (sign === "operator") git(repo, ["commit", "-S", "-m", message]);
  else git(repo, ["-c", `user.signingkey=${sign}`, "commit", "-S", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

/** What `wt merge` lands: an unsigned two-parent merge with no Mandible record. */
function ungatedMerge(repo: string, branch: string): string {
  commitOnBranch(repo, branch, { [`${branch.replace("/", "-")}.txt`]: `${branch}\n` });
  git(repo, ["-c", "commit.gpgsign=false", "merge", "--no-ff", "-m", `Merge ${branch}`, branch]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function fixture() {
  const repo = createRequestCheckRepo();
  const db = createMigratedDb();
  const projectId = createLedgerProject(db, repo).project.id;
  const calls: unknown[] = [];
  const queue = new RequestQueue({
    db,
    executor: async (options) => {
      calls.push(options.env);
      return { exit_code: 1, signal: null, stdout: "", stderr: "fixture stop\n", output: "fixture stop\n", started_at: Date.now(), finished_at: Date.now() };
    },
    hookManager: createNoopHookManager(),
  });
  registerWorkRepo(db, repo);
  configureSigningCredential(db, repo);
  const strangerKey = path.join(git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), "stranger-key");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", strangerKey]);
  const strangerFingerprint = execFileSync("ssh-keygen", ["-lf", `${strangerKey}.pub`, "-E", "sha256"], { encoding: "utf8" })
    .trim().split(/\s+/)[1]!;
  return {
    repo, db, queue, calls, strangerKey, strangerFingerprint,
    unprotect() {
      db.prepare("DELETE FROM project_protected_branches WHERE project_id = ?").run(projectId);
    },
    /** What the signed protect action stores: `main` anchored at the repository's first commit, with this tip. */
    protect(tip: string) {
      replaceProtectedBranches(db, projectId, protectionState(db, projectId), [], {}, null);
      replaceProtectedBranches(db, projectId, protectionState(db, projectId), ["main"], { main: { anchor: git(repo, ["rev-list", "--max-parents=0", "main"]), tip } }, repositoryIdentity(repo));
    },
    submit(branch: string, extra: { approval_required?: boolean } = {}) {
      return queue.submit({ ...REQUEST_MERGE_REVIEW,
        type: "merge",
        command: `mandible auth merge ${branch} --into main`,
        title: `Merge ${branch}`,
        repo: path.basename(repo),
        base_branch: "main",
        head_branch: branch,
        merge_head_sha: git(repo, ["rev-parse", branch]),
        cwd: repo,
        ...extra,
      });
    },
    async cleanup() {
      await queue.dispose();
      db.close();
      fs.rmSync(repo, { recursive: true, force: true });
    },
  };
}

function storedAudit(db: Db, requestId: string) {
  const row = db.prepare("SELECT result_json FROM request_base_audits WHERE request_id = ?").get(requestId) as { result_json: string } | undefined;
  return row ? JSON.parse(row.result_json) : null;
}

describe("protected-base history audit", () => {
  it("lists base commits since the last Mandible merge that are neither Mandible merges nor operator-signed", async () => {
    const f = fixture();
    try {
      commitOnBranch(f.repo, "feature/landed", { "landed.txt": "landed\n" });
      commitOnBranch(f.repo, "feature/topic", { "topic.txt": "topic\n" });
      const baseline = advanceMainViaAuthorizedMerge(f.db, f.repo, "feature/landed", "merge-landed");
      directCommit(f.repo, "operator.txt", "Operator hotfix", "operator");
      const unsigned = directCommit(f.repo, "unsigned.txt", "Unsigned direct commit", "none");
      const stranger = directCommit(f.repo, "stranger.txt", "Commit signed by another key", f.strangerKey);

      const request = await f.submit("feature/topic");
      const audit = f.queue.baseAuditForRequest(request)!;
      expect(audit).toMatchObject({
        status: "unexpected",
        base_sha: git(f.repo, ["rev-parse", "main"]),
        baseline_sha: baseline,
        checked_commits: 3,
        truncated: false,
        missing_merges: [],
      });
      expect(audit.unexpected).toEqual([
        { sha: stranger, subject: "Commit signed by another key", kind: "unknown_signer", fingerprint: f.strangerFingerprint },
        { sha: unsigned, subject: "Unsigned direct commit", kind: "unsigned" },
      ]);

      // The approved candidate binds the base the request showed, so the
      // warning is enough: approval proceeds to execution.
      await approveFixtureRequest(f.queue, request.id);
      await waitUntil(() => f.calls.length === 1, "the merge executor to run");
    } finally {
      await f.cleanup();
    }
  });

  // Issue 5526be7 — each commit says what it is.
  it("reports a recorded merge without an approval with its request, and names a key the ledger knows", async () => {
    const f = fixture();
    try {
      commitOnBranch(f.repo, "feature/landed", { "landed.txt": "landed\n" });
      commitOnBranch(f.repo, "feature/ungated", { "ungated.txt": "ungated\n" });
      commitOnBranch(f.repo, "feature/topic", { "topic.txt": "topic\n" });
      advanceMainViaAuthorizedMerge(f.db, f.repo, "feature/landed", "merge-landed");
      const ungated = advanceMainViaUngatedMerge(f.db, f.repo, "feature/ungated", "merge-ungated");
      f.db.prepare("INSERT INTO users (id, slug, kind, display_name, created_at, updated_at) VALUES ('colleague', 'colleague', 'human', 'Colleague', 1, 1)").run();
      f.db.prepare(`INSERT INTO user_credentials (id, user_id, type, fingerprint, public_material, label, created_at, custody)
        VALUES ('colleague-key', 'colleague', 'ssh_key', ?, ?, 'laptop', 1, 'external')`)
        .run(f.strangerFingerprint, fs.readFileSync(`${f.strangerKey}.pub`, "utf8").trim());
      const known = directCommit(f.repo, "known.txt", "Commit signed by a colleague", f.strangerKey);
      const unsigned = directCommit(f.repo, "unsigned.txt", "Unsigned direct commit", "none");

      const request = await f.submit("feature/topic");
      expect(f.queue.baseAuditForRequest(request)!.unexpected).toEqual([
        { sha: unsigned, subject: "Unsigned direct commit", kind: "unsigned" },
        { sha: known, subject: "Commit signed by a colleague", kind: "known_signer", fingerprint: f.strangerFingerprint, signer: "Colleague (laptop)" },
        { sha: ungated, subject: "Merge feature/ungated", kind: "unapproved_merge", request_id: "merge-ungated" },
      ]);
    } finally {
      await f.cleanup();
    }
  });

  it("refuses an approval whose base audit had not been shown, then proceeds once it is on the request", async () => {
    const f = fixture();
    try {
      commitOnBranch(f.repo, "feature/landed", { "landed.txt": "landed\n" });
      commitOnBranch(f.repo, "feature/topic", { "topic.txt": "topic\n" });
      advanceMainViaAuthorizedMerge(f.db, f.repo, "feature/landed", "merge-landed");
      const unsigned = directCommit(f.repo, "unsigned.txt", "Unsigned direct commit", "none");
      const request = await f.submit("feature/topic");
      // A request whose stored audit predates this base (or never existed).
      f.db.prepare("DELETE FROM request_base_audits WHERE request_id = ?").run(request.id);

      const refusal = approveFixtureRequest(f.queue, request.id);
      await expect(refusal).rejects.toThrow(/had not shown: 1 unsigned commit\. Review the base history on the request/);
      expect((await f.queue.getRequest(request.id))?.status).toBe("pending");
      expect(f.calls).toHaveLength(0);
      expect(storedAudit(f.db, request.id)?.unexpected.map((commit: { sha: string }) => commit.sha)).toEqual([unsigned]);

      await approveFixtureRequest(f.queue, request.id);
      await waitUntil(() => f.calls.length === 1, "the merge executor to run");
    } finally {
      await f.cleanup();
    }
  });

  it("reports a recorded Mandible merge that the protected branch no longer contains", async () => {
    const f = fixture();
    try {
      commitOnBranch(f.repo, "feature/first", { "first.txt": "first\n" });
      commitOnBranch(f.repo, "feature/second", { "second.txt": "second\n" });
      commitOnBranch(f.repo, "feature/topic", { "topic.txt": "topic\n" });
      const first = advanceMainViaAuthorizedMerge(f.db, f.repo, "feature/first", "merge-first");
      const second = advanceMainViaAuthorizedMerge(f.db, f.repo, "feature/second", "merge-second");
      f.db.prepare("UPDATE requests SET resolved_at = 200 WHERE id = 'merge-second'").run();
      git(f.repo, ["reset", "--hard", first]);

      const request = await f.submit("feature/topic");
      expect(f.queue.baseAuditForRequest(request)).toMatchObject({
        status: "unexpected", baseline_sha: first, unexpected: [], missing_merges: [{ sha: second, request_id: "merge-second" }],
      });
    } finally {
      await f.cleanup();
    }
  });

  it("has no audit on an unprotected target, and approval does not refuse on its history", async () => {
    const f = fixture();
    try {
      commitOnBranch(f.repo, "feature/landed", { "landed.txt": "landed\n" });
      commitOnBranch(f.repo, "feature/topic", { "topic.txt": "topic\n" });
      commitOnBranch(f.repo, "feature/fresh", { "fresh.txt": "fresh\n" });
      advanceMainViaAuthorizedMerge(f.db, f.repo, "feature/landed", "merge-landed");
      directCommit(f.repo, "unsigned.txt", "Unsigned direct commit", "none");
      // Stored while the target was protected; unprotecting it hides the audit.
      const request = await f.submit("feature/topic");
      expect(storedAudit(f.db, request.id)?.status).toBe("unexpected");
      f.unprotect();
      expect(f.queue.baseAuditForRequest(request)).toBeNull();

      const fresh = await f.submit("feature/fresh");
      expect(storedAudit(f.db, fresh.id)).toBeNull();

      directCommit(f.repo, "later.txt", "Later unsigned commit", "none");
      await approveFixtureRequest(f.queue, request.id);
      await waitUntil(() => f.calls.length === 1, "the merge executor to run");
    } finally {
      await f.cleanup();
    }
  });
});

describe("protected-base history at or below a signed tip (issue 2ee4a7a)", () => {
  it("does not list history the owner protected, and still lists and refuses an unsigned commit above the tip", async () => {
    const f = fixture();
    try {
      commitOnBranch(f.repo, "feature/topic", { "topic.txt": "topic\n" });
      commitOnBranch(f.repo, "feature/later", { "later.txt": "later\n" });
      commitOnBranch(f.repo, "feature/landed-early", { "early.txt": "early\n" });
      advanceMainViaAuthorizedMerge(f.db, f.repo, "feature/landed-early", "merge-early");
      directCommit(f.repo, "unsigned.txt", "Unsigned direct commit", "none");
      ungatedMerge(f.repo, "feature/wt-merged");
      directCommit(f.repo, "stranger.txt", "Commit signed by another key", f.strangerKey);
      const tip = git(f.repo, ["rev-parse", "main"]);
      f.protect(tip);

      const request = await f.submit("feature/topic");
      expect(f.queue.baseAuditForRequest(request)).toMatchObject({
        status: "clean", base_sha: tip, baseline_sha: tip, checked_commits: 0, unexpected: [], missing_merges: [],
      });

      const rogue = directCommit(f.repo, "rogue.txt", "Unsigned commit above the tip", "none");
      const later = await f.submit("feature/later");
      expect(f.queue.baseAuditForRequest(later)).toMatchObject({
        status: "unexpected", baseline_sha: tip, unexpected: [{ sha: rogue, kind: "unsigned" }],
      });
      await expect(approveFixtureRequest(f.queue, request.id)).rejects.toMatchObject({ refusal: { reason: "base_transition_unaccounted" } });
      expect(f.calls).toHaveLength(0);
    } finally {
      await f.cleanup();
    }
  });

  it("approves a request pending across the protect action when everything that landed meanwhile is below the tip", async () => {
    const f = fixture();
    try {
      commitOnBranch(f.repo, "feature/topic", { "topic.txt": "topic\n" });
      f.unprotect();
      const request = await f.submit("feature/topic", { approval_required: true });
      directCommit(f.repo, "unsigned.txt", "Unsigned direct commit", "none");
      ungatedMerge(f.repo, "feature/wt-merged");
      f.protect(git(f.repo, ["rev-parse", "main"]));

      await approveFixtureRequest(f.queue, request.id);
      await waitUntil(() => f.calls.length === 1, "the merge executor to run");
    } finally {
      await f.cleanup();
    }
  });

  it("lists a commit that was below an earlier tip and is re-added above the current one", async () => {
    const f = fixture();
    try {
      commitOnBranch(f.repo, "feature/topic", { "topic.txt": "topic\n" });
      const before = git(f.repo, ["rev-parse", "main"]);
      const readded = directCommit(f.repo, "unsigned.txt", "Unsigned direct commit", "none");
      f.protect(readded);
      git(f.repo, ["reset", "--hard", before]);
      f.protect(before);
      git(f.repo, ["reset", "--hard", readded]);

      const request = await f.submit("feature/topic");
      expect(f.queue.baseAuditForRequest(request)).toMatchObject({
        status: "unexpected", baseline_sha: before, unexpected: [{ sha: readded, kind: "unsigned" }],
      });
    } finally {
      await f.cleanup();
    }
  });

  // Issue 60e5e03 (review L2) — the audit walks the parents the commits record, not a replace object's.
  it("lists an unsigned commit that a replace graft on a signed tip hides", async () => {
    const f = fixture();
    try {
      commitOnBranch(f.repo, "feature/topic", { "topic.txt": "topic\n" });
      const tip = git(f.repo, ["rev-parse", "main"]);
      f.protect(tip);
      const hidden = directCommit(f.repo, "hidden.txt", "Unsigned commit under a replace graft", "none");
      const signed = directCommit(f.repo, "signed.txt", "Operator commit", "operator");
      git(f.repo, ["replace", "--graft", signed, tip]);

      const request = await f.submit("feature/topic");
      expect(f.queue.baseAuditForRequest(request)).toMatchObject({
        status: "unexpected", baseline_sha: tip, unexpected: [{ sha: hidden, kind: "unsigned" }],
      });
    } finally {
      await f.cleanup();
    }
  });

  it("treats a tip the repository does not hold as no tip", async () => {
    const f = fixture();
    try {
      commitOnBranch(f.repo, "feature/topic", { "topic.txt": "topic\n" });
      directCommit(f.repo, "unsigned.txt", "Unsigned direct commit", "none");
      f.protect("0".repeat(40));
      const request = await f.submit("feature/topic");
      expect(f.queue.baseAuditForRequest(request)).toMatchObject({ status: "no_baseline", baseline_sha: null });
    } finally {
      await f.cleanup();
    }
  });

  // Issue 60e5e03 — the guard cannot tell a forged remote-tracking ref from a fetched one, so a repository with no main
  // can create it from one; the branch is still protected there, and its base audit shows what the owner never signed.
  it("lists the rogue commit of a branch created from a forged remote-tracking ref in another repository", async () => {
    const f = fixture();
    try {
      const tip = git(f.repo, ["rev-parse", "main"]);
      f.protect(tip);
      const copy = trackTempPath(fs.realpathSync(fs.mkdtempSync(path.join(path.dirname(f.repo), "forged-"))));
      git(path.dirname(copy), ["clone", "-q", "-b", "main", f.repo, copy]);
      git(copy, ["checkout", "-q", "--detach"]);
      git(copy, ["branch", "-D", "main"]);
      const rogue = directCommit(copy, "rogue.txt", "Rogue commit behind a forged remote-tracking ref", "none");
      git(copy, ["update-ref", "refs/remotes/origin/main", rogue]);
      git(copy, ["branch", "main", "origin/main"]);
      createLedgerProject(f.db, copy);
      registerWorkRepo(f.db, copy);
      commitOnBranch(copy, "feature/topic", { "topic.txt": "topic\n" });

      const request = await f.queue.submit({ ...REQUEST_MERGE_REVIEW, type: "merge", command: "mandible auth merge feature/topic --into main",
        title: "Merge feature/topic", repo: path.basename(copy), base_branch: "main", head_branch: "feature/topic",
        merge_head_sha: git(copy, ["rev-parse", "feature/topic"]), cwd: copy });
      expect(request.approval_required).toBe(true);
      expect(f.queue.baseAuditForRequest(request)).toMatchObject({ status: "unexpected", baseline_sha: tip, unexpected: [{ sha: rogue, kind: "unsigned" }] });
    } finally {
      await f.cleanup();
    }
  });
});
