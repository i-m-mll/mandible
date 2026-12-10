/**
 * @vitest-environment node
 *
 * Issue 45570ad (review F1) — whether a merge's target is protected is read
 * from the repository it runs in, never from the `repo` name its submitter
 * gives. A request naming another project is refused, and a row stored with
 * such a name still gets the protected checks.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RequestQueue } from "../src/request-queue.js";
import { repositoryIdentity } from "../src/protection-anchors.js";
import { composeMergeMessage } from "../src/request-change-message.js";
import type { RequestLifecycleActor } from "../src/types.js";
import {
  REQUEST_COMMAND_REVIEW, REQUEST_MERGE_REVIEW, advanceMainViaAuthorizedMerge, approveFixtureRequest, commitOnBranch, configureSigningCredential,
  createLedgerProject, createMigratedDb, createRequestCheckRepo, git, registerWorkRepo, writeFile, protectFixtureBranch } from "./helpers/request-queue-fixtures.js";
import { createNoopHookManager } from "./helpers/noop-hook-manager.js";
import { addOrUpdateCheckout } from "../src/ledger/project-registry.js";

/** Project P protects main in the checkout the merges run in; project D, elsewhere, protects nothing. */
function fixture() {
  const repo = createRequestCheckRepo();
  const decoyRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mandible-decoy-")));
  execFileSync("git", ["init", "-q", "-b", "main", decoyRoot]);
  const db = createMigratedDb();
  const project = createLedgerProject(db, repo).project;
  const decoy = createLedgerProject(db, decoyRoot).project;
  db.prepare("DELETE FROM project_protected_branches WHERE project_id = ?").run(decoy.id);
  const calls: Array<NodeJS.ProcessEnv | undefined> = [];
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
  return {
    repo, db, queue, calls, decoyRoot, decoyKey: decoy.project_key,
    setMainProtected(on: boolean) {
      if (on) protectFixtureBranch(db, project.id, repo, "main");
      else db.prepare("DELETE FROM project_protected_branches WHERE project_id = ?").run(project.id);
    },
    /** P lists main with no anchor: what the upgrade leaves where it could not read the checkout. */
    listMainUnanchored() {
      db.prepare("INSERT INTO project_protected_branches (project_id, branch, anchor_sha, repository, created_at) VALUES (?, 'main', NULL, ?, 0)")
        .run(project.id, repositoryIdentity(repo));
    },
    /** What the signed protect action stores: main anchored at its first commit, with `tip`, read from this repository. */
    protectMainAt(tip: string) {
      db.prepare("DELETE FROM project_protected_branches WHERE project_id = ?").run(project.id);
      db.prepare(`INSERT INTO project_protected_branches (project_id, branch, anchor_sha, protected_tip_sha, repository, created_at)
        VALUES (?, 'main', ?, ?, ?, 0)`).run(project.id, git(repo, ["rev-list", "--max-parents=0", "main"]), tip, repositoryIdentity(repo));
    },
    submit(branch: string, repoRef: string, approvalRequired: boolean, mode: "daemon" | "remote" = "daemon") {
      return queue.submit({ ...REQUEST_MERGE_REVIEW, type: "merge", approval_required: approvalRequired, execution_mode: mode,
        command: `mandible auth merge ${branch} --into main`, title: `Merge ${branch}`, repo: repoRef, cwd: repo,
        base_branch: "main", head_branch: branch, merge_head_sha: git(repo, ["rev-parse", branch]) });
    },
    async cleanup() {
      await queue.dispose();
      db.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(decoyRoot, { recursive: true, force: true });
    },
  };
}

/** An ungated merge submitted into an unprotected main whose protection then changes is refused at execution, leaving main alone. */
async function executionRefused(f: ReturnType<typeof fixture>, change: "protected" | "listed") {
  commitOnBranch(f.repo, "feature/quiet", { "quiet.txt": "quiet\n" });
  (f.queue as unknown as { assertRepoNamesTarget(): void }).assertRepoNamesTarget = () => {};
  f.setMainProtected(false);
  const request = await f.submit("feature/quiet", f.decoyKey, false);
  expect(request.approval_required).toBe(false);
  if (change === "protected") f.setMainProtected(true);
  else f.listMainUnanchored();

  const merge = git(f.repo, ["-c", "commit.gpgsign=false", "commit-tree", request.merge_candidate_tree_sha!,
    "-p", request.merge_preflight_base_sha!, "-p", request.merge_head_sha!, "-m", composeMergeMessage(request)]);
  const actor: RequestLifecycleActor = { user_id: request.requested_by_user_id!, evidence_method: "api_token" };
  await expect(f.queue.executeUngated(request.id, merge, actor, f.queue.lifecycleRevision(request.id)!,
    f.queue.requestResponsibility(request).custody_generation)).rejects.toThrow(/became protected/);
  expect(git(f.repo, ["rev-parse", "main"])).toBe(request.merge_preflight_base_sha);
}

describe("merge target protection", () => {
  it("refuses a merge whose repo names a project other than its checkout's", async () => {
    const f = fixture();
    try {
      commitOnBranch(f.repo, "feature/topic", { "topic.txt": "topic\n" });
      for (const approval of [true, false]) {
        for (const mode of ["daemon", "remote"] as const) {
          await expect(f.submit("feature/topic", f.decoyKey, approval, mode)).rejects.toThrow(/is not the project of the repository/);
        }
      }
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM requests").get()).toEqual({ n: 0 });
    } finally {
      await f.cleanup();
    }
  });

  it("refuses an update that makes a request a merge whose repo names another project", async () => {
    const f = fixture();
    try {
      commitOnBranch(f.repo, "feature/topic", { "topic.txt": "topic\n" });
      const request = await f.queue.submit({ ...REQUEST_COMMAND_REVIEW, type: "config-change", command: "git config core.autocrlf false",
        title: "Set a repository option", repo: f.decoyKey, cwd: f.repo });
      await expect(f.queue.update(request.id, { type: "merge", base_branch: "main", head_branch: "feature/topic" }))
        .rejects.toThrow(/is not the project of the repository/);
      expect((await f.queue.getRequest(request.id))?.type).toBe("config-change");
    } finally {
      await f.cleanup();
    }
  });

  it("keeps the protected checks for a stored request whose repo names another project", async () => {
    const f = fixture();
    try {
      commitOnBranch(f.repo, "feature/landed", { "landed.txt": "landed\n" });
      commitOnBranch(f.repo, "feature/topic", { "topic.txt": "topic\n" });
      commitOnBranch(f.repo, "feature/quiet", { "quiet.txt": "quiet\n" });
      advanceMainViaAuthorizedMerge(f.db, f.repo, "feature/landed", "merge-landed");
      // A row stored before submission checked the name against the checkout.
      (f.queue as unknown as { assertRepoNamesTarget(): void }).assertRepoNamesTarget = () => {};
      const request = await f.submit("feature/topic", f.decoyKey, true);
      expect(f.queue.baseAuditForRequest(request)).not.toBeNull();
      expect((await f.submit("feature/quiet", f.decoyKey, false)).approval_required).toBe(true);

      git(f.repo, ["checkout", "main"]);
      writeFile(f.repo, "rogue.txt", "rogue\n");
      git(f.repo, ["add", "rogue.txt"]);
      git(f.repo, ["-c", "commit.gpgsign=false", "commit", "-m", "Rogue unsigned commit"]);
      await expect(approveFixtureRequest(f.queue, request.id)).rejects.toMatchObject({ refusal: { reason: "base_transition_unaccounted" } });
      expect(f.calls).toHaveLength(0);
    } finally {
      await f.cleanup();
    }
  });

  // Issue 60e5e03 (review d7ea0d10) — the walk reads the parents the commits record; a replace object cannot hide one.
  it("refuses a base transition whose unsigned commit a replace graft hides below the protected tip", async () => {
    const f = fixture();
    try {
      commitOnBranch(f.repo, "feature/topic", { "topic.txt": "topic\n" });
      const reviewed = git(f.repo, ["rev-parse", "main"]);
      const request = await f.submit("feature/topic", "", true);
      git(f.repo, ["checkout", "main"]);
      git(f.repo, ["-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "Protected tip"]);
      const tip = git(f.repo, ["rev-parse", "main"]);
      git(f.repo, ["-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "Rogue unsigned commit"]);
      f.protectMainAt(tip);
      git(f.repo, ["replace", "--graft", tip, reviewed, git(f.repo, ["rev-parse", "main"])]);
      await expect(approveFixtureRequest(f.queue, request.id)).rejects.toMatchObject({ refusal: { reason: "base_transition_unaccounted" } });
      expect(f.calls).toHaveLength(0);
    } finally {
      await f.cleanup();
    }
  });

  it("does not publish an ungated merge into a checkout protected, or listed and not confirmed, after submission, whatever its repo names", async () => {
    for (const change of ["protected", "listed"] as const) {
      const f = fixture();
      try {
        await executionRefused(f, change);
      } finally {
        await f.cleanup();
      }
    }
  });

  it("reports a pending merge's target coverage and registered repository on the detail read only", async () => {
    const f = fixture();
    try {
      f.setMainProtected(false);
      f.listMainUnanchored();
      commitOnBranch(f.repo, "feature/topic", { "topic.txt": "topic\n" });
      const request = await f.submit("feature/topic", "", true);
      const work_repo_id = path.basename(f.repo);
      expect(f.queue.baseCoverageForRequest(request)).toEqual({ kind: "not_confirmed", repo: work_repo_id });
      f.setMainProtected(true);
      expect(f.queue.baseCoverageForRequest(request)).toEqual({ kind: "protected", repo: work_repo_id });
      expect(f.queue.baseCoverageForRequest({ ...request, status: "completed" })).toBeNull();
    } finally {
      await f.cleanup();
    }
  });

  it("reads protection from the target repository, not the request's working directory", async () => {
    const f = fixture();
    try {
      expect(f.queue.mergeGated({ cwd: f.decoyRoot, target_repo_root: f.repo, base_branch: "main" }, false)).toBe(true);
      expect(f.queue.mergeGated({ cwd: f.repo, target_repo_root: f.decoyRoot, base_branch: "main" }, false)).toBe(false);
    } finally {
      await f.cleanup();
    }
  });

  // Issue 60e5e03 — protection follows the repository's history; no registry write or request field reaches it.
  it("keeps a merge into P's main gated and audited when its checkout moves to D, its row is relocated, or the request names D", async () => {
    const f = fixture();
    try {
      commitOnBranch(f.repo, "feature/landed", { "landed.txt": "landed\n" });
      advanceMainViaAuthorizedMerge(f.db, f.repo, "feature/landed", "merge-landed");
      const gatedAndAudited = async (branch: string) => {
        commitOnBranch(f.repo, branch, { [`${branch.replace("/", "-")}.txt`]: `${branch}\n` });
        const request = await f.submit(branch, f.decoyKey, false);
        expect(request.approval_required).toBe(true);
        expect(f.queue.baseAuditForRequest(request)).not.toBeNull();
      };

      addOrUpdateCheckout(f.db, f.decoyKey, { root: f.repo });
      await gatedAndAudited("feature/moved");

      f.db.prepare("UPDATE ledger_project_checkouts SET root = ? WHERE root = ?").run(path.join(path.dirname(f.repo), "relocated"), f.repo);
      addOrUpdateCheckout(f.db, f.decoyKey, { root: f.repo });
      await gatedAndAudited("feature/relocated");
    } finally {
      await f.cleanup();
    }
  });

  it("refuses a request of a type Mandible does not run", async () => {
    const f = fixture();
    try {
      commitOnBranch(f.repo, "feature/topic", { "topic.txt": "topic\n" });
      await expect(f.queue.submit({ ...REQUEST_MERGE_REVIEW, type: "command" as never, command: "true", title: "Run a command",
        repo: path.basename(f.repo), cwd: f.repo, base_branch: "main", head_branch: "feature/topic" })).rejects.toThrow(/Unknown request type: command/);
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM requests").get()).toEqual({ n: 0 });
    } finally {
      await f.cleanup();
    }
  });
});
