/**
 * Issue 672154b — a merge into an unprotected landing target needs no
 * approval: its submitter makes the merge commit over the admitted candidate,
 * and the daemon publishes it through the same routine and finalizer as an
 * approved merge.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { RequestQueue } from "../src/request-queue.js";
import { composeMergeMessage } from "../src/request-change-message.js";
import { defaultMergeTarget } from "../src/request-context.js";
import type { Db } from "../src/db.js";
import { LedgerStore } from "../src/ledger/store.js";
import type { RequestLifecycleActor, MandibleRequest } from "../src/types.js";
import {
  REQUEST_MERGE_REVIEW, commitOnBranch, createRequestCheckRepo, createLedgerProject, createMigratedDb, git, registerWorkRepo,
} from "./helpers/request-queue-fixtures.js";
import { createLedgerIssue, SYSTEM_ACTOR } from "./helpers/ledger-fixtures.js";
import { createOutcomeReporter } from "../src/notices/report.js";
import { renderNotice } from "../src/notices/render.js";

const REQUEST_MERGE = path.join(process.cwd(), "cli", "request-land.sh");

let db: Db;
let repo: string;
let projectId: string;
let queue: RequestQueue;

/** The real publication script, with the daemon's output endpoint and preflight replaced by the queue's own state. */
const scriptExecutor: ConstructorParameters<typeof RequestQueue>[0]["executor"] = (options) => new Promise((resolve, reject) => {
  const started = Date.now();
  const child = spawn("bash", ["-c", [
    "export MANDIBLE_REQUEST_MERGE_SOURCE_ONLY=1",
    `source ${JSON.stringify(REQUEST_MERGE)}`,
    "run_merge_preflight() { :; }",
    "persist_atomic_marker() { printf '%s\\n' \"$1\" >&2; }",
    "collect_declared_issues() { :; }",
    `main ${options.mandibleArgs!.slice(2).map((arg) => JSON.stringify(arg)).join(" ")}`,
  ].join("\n")], {
    cwd: options.cwd ?? undefined,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", MANDIBLE_CLI_DIR: path.dirname(REQUEST_MERGE), MANDIBLE_REQUEST_ID: options.request_id, ...options.env },
  });
  let stderr = "";
  child.stdout.resume();
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  child.on("error", reject);
  child.on("close", (code) => {
    options.onOutput?.({ request_id: options.request_id, stream: "stderr", text: stderr, timestamp: Date.now() });
    resolve({ exit_code: code, signal: null, stdout: "", stderr, output: stderr, started_at: started, finished_at: Date.now() });
  });
});

beforeEach(() => {
  db = createMigratedDb();
  repo = fs.realpathSync(createRequestCheckRepo());
  projectId = createLedgerProject(db, repo).project.id;
  registerWorkRepo(db, repo);
  db.prepare("DELETE FROM project_protected_branches WHERE project_id = ?").run(projectId);
  queue = new RequestQueue({ db, executor: scriptExecutor });
});

afterEach(async () => {
  await queue.dispose();
  db.close();
});

function deliverable(branch: string) {
  const issue = createLedgerIssue(db, { project_id: projectId, title: `Deliver ${branch}`, kind: "feature" });
  new LedgerStore(db).setWorkerStatus(issue.id, "done", SYSTEM_ACTOR);
  commitOnBranch(repo, branch, { [`${branch.replace("/", "-")}.txt`]: `${branch}\n` });
  db.prepare(`INSERT INTO work_units (id, issue_id, ledger_issue_id, repo_id, branch, kind, state, created_at)
    VALUES (?, ?, ?, ?, ?, 'solo', 'committed', 1)`).run(`wu-${branch}`, issue.id, issue.id, path.basename(repo), branch);
  return issue;
}

function submit(head: string, approvalRequired = false, evidenceMethod?: "session_claim" | "local_default") {
  return queue.submit({ ...REQUEST_MERGE_REVIEW, type: "merge", title: `Merge ${head}`,
    command: `mandible auth merge ${head} --into main`, repo: path.basename(repo), cwd: repo, target_repo_root: repo,
    base_branch: "main", head_branch: head, merge_head_sha: git(repo, ["rev-parse", head]), execution_mode: "daemon",
    approval_required: approvalRequired, requester_evidence_method: evidenceMethod });
}

/** What the submitter's process does with the admitted candidate. */
function commitCandidate(request: MandibleRequest, patch: { tree?: string; parents?: string[]; message?: string } = {}): string {
  const parents = patch.parents ?? [request.merge_preflight_base_sha!, request.merge_head_sha!];
  return git(repo, ["-c", "commit.gpgsign=false", "commit-tree", patch.tree ?? request.merge_candidate_tree_sha!,
    ...parents.flatMap((parent) => ["-p", parent]), "-m", patch.message ?? composeMergeMessage(request)]);
}

/** The submitter executing its request at the revision it last read. */
async function execute(request: MandibleRequest, mergeSha: string): Promise<MandibleRequest> {
  const actor: RequestLifecycleActor = { user_id: request.requested_by_user_id!, evidence_method: "api_token" };
  const current = (await queue.getRequest(request.id))!;
  return queue.executeUngated(request.id, mergeSha, actor, queue.lifecycleRevision(request.id)!, queue.requestResponsibility(current).custody_generation);
}

describe("ungated merge", () => {
  it.each(["session_claim", "local_default"] as const)("publishes the %s submitter's commit and closes the issue it lands", async (evidenceMethod) => {
    const issue = deliverable("feature/notes");
    const request = await submit("feature/notes", false, evidenceMethod);
    expect(request.approval_required).toBe(false);
    expect(request.status).toBe("pending");
    await expect(queue.approve(request.id)).rejects.toThrow("needs no approval");

    const merge = commitCandidate(request);
    const executed = await execute(request, merge);
    expect(executed.status, executed.error ?? "").toBe("completed");
    expect(git(repo, ["rev-parse", "main"])).toBe(merge);
    await queue.drainFinalizers();
    expect(new LedgerStore(db).getIssue(issue.id)).toMatchObject({ status: "closed" });
    expect(db.prepare("SELECT state FROM work_units WHERE id = 'wu-feature/notes'").get()).toEqual({ state: "resolved" });
  });

  it("refuses a commit that is not the admitted candidate and leaves the target and request unchanged", async () => {
    deliverable("feature/wrong");
    const request = await submit("feature/wrong");
    const base = git(repo, ["rev-parse", "main"]);
    const wrong = [
      commitCandidate(request, { tree: git(repo, ["rev-parse", `${base}^{tree}`]) }),
      commitCandidate(request, { parents: [request.merge_head_sha!, request.merge_preflight_base_sha!] }),
      commitCandidate(request, { message: "Something else\n" }),
    ];
    for (const sha of wrong) {
      await expect(execute(request, sha)).rejects.toThrow("No ref or worktree was changed");
      expect(git(repo, ["rev-parse", "main"])).toBe(base);
      expect((await queue.getRequest(request.id))!.status).toBe("pending");
    }
  });

  it("refuses execution of a merge whose submitter asked for approval", async () => {
    deliverable("feature/asked");
    const request = await submit("feature/asked", true);
    expect(request.approval_required).toBe(true);
    await expect(execute(request, commitCandidate(request)))
      .rejects.toThrow("waits for approval");
  });

  it("leaves the request pending for approval when its target became protected after admission", async () => {
    deliverable("feature/late");
    const request = await submit("feature/late");
    const base = git(repo, ["rev-parse", "main"]);
    db.prepare("INSERT INTO project_protected_branches (project_id, branch, created_at) VALUES (?, 'main', 0)").run(projectId);
    await expect(execute(request, commitCandidate(request))).rejects.toThrow("became protected");
    expect(git(repo, ["rev-parse", "main"])).toBe(base);
    expect(await queue.getRequest(request.id)).toMatchObject({ status: "pending", approval_required: true });
  });
});

/** Install an executable native hook in the target checkout. */
function nativeHook(name: string, body: string): void {
  const hookPath = path.join(repo, ".git", "hooks", name);
  fs.mkdirSync(path.dirname(hookPath), { recursive: true });
  fs.writeFileSync(hookPath, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

function hookRun(requestId: string, hookId: string) {
  return db.prepare("SELECT state, attempts, exit_code FROM request_hook_executions WHERE request_id = ? AND hook_id = ?").get(requestId, hookId);
}

describe("ungated merge native hooks", () => {
  it("runs the target's post-merge hook on the published checkout", async () => {
    const marker = path.join(repo, ".git", "post-merge-ran");
    nativeHook("post-merge", `git rev-parse HEAD > ${JSON.stringify(marker)}`);
    deliverable("feature/hooked");
    const request = await submit("feature/hooked");
    const merge = commitCandidate(request);
    const executed = await execute(request, merge);
    expect(executed.status, executed.error ?? "").toBe("completed");
    expect(hookRun(request.id, "native-git-post-merge")).toEqual({ state: "complete", attempts: 1, exit_code: 0 });
    expect(fs.readFileSync(marker, "utf8").trim()).toBe(merge);
  });

  it("reports a failed post-merge hook with its stderr to the request's notice after one attempt", async () => {
    nativeHook("post-merge", "echo 'deploy: studio build failed' >&2\nexit 3");
    deliverable("feature/broken-hook");
    const request = await submit("feature/broken-hook");
    const executed = await execute(request, commitCandidate(request));
    expect(executed.status, executed.error ?? "").toBe("completed");
    expect(hookRun(request.id, "native-git-post-merge")).toEqual({ state: "failed", attempts: 1, exit_code: 3 });
    const report = createOutcomeReporter(db)(request.id)!;
    expect(report.steps).toContainEqual(expect.objectContaining({
      kind: "hook", hook_id: "native-git-post-merge", state: "failed", reason: "exit 3", detail: "deploy: studio build failed",
    }));
    const notice = renderNotice(report, { provider: "claude", session_id: "s", agent_id: null }, "main");
    expect(notice).toContain("deploy: studio build failed");
  });
});

describe("default merge target", () => {
  it("is the head's recorded parent branch, else the checkout's default branch", () => {
    expect(defaultMergeTarget(db, repo, "feature/top")).toBe("main");
    db.prepare(`INSERT INTO work_units (id, issue_id, repo_id, branch, parent_branch, kind, state, created_at)
      VALUES ('wu-lane', 'x', ?, 'feature/top', 'integration/stack', 'solo', 'open', 1)`).run(path.basename(repo));
    expect(defaultMergeTarget(db, repo, "feature/top")).toBe("integration/stack");
  });
});
