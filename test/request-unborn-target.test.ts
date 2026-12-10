/**
 * Issue c8817ff — a new repository, registered as a project checkout while its
 * protected branch has no commits, receives its first history only through an
 * request. The reviewed result is an approval-signed commit whose only
 * parent is the reviewed head, and its publication creates the branch.
 * Issue 45570ad: on an unprotected target, a candidate reviewed on the unborn
 * base is not carried onto history the branch gains later.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { RequestQueue } from "../src/request-queue.js";
import { executeRequestCommand } from "../src/request-executor.js";
import { ClientAuthenticator } from "../src/client-auth/authenticator.js";
import { setDb } from "../src/db.js";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { registerRequestRoutes } from "../src/routes/request.js";
import { registerProjectRoutes } from "../src/routes/projects.js";
import { Router } from "../src/server.js";
import { getOperator } from "../src/users/store.js";
import { RepoScanner } from "../src/repo-scanner.js";
import { MERGE_CHANGE_MESSAGE } from "./helpers/request-delivery-fixtures.js";
import { REQUEST_MERGE_REVIEW, approveFixtureRequest, configureSigningCredential, createLedgerIssue, createLedgerProject, createMigratedDb, git, registerWorkRepo } from "./helpers/request-queue-fixtures.js";
import { createNoopHookManager } from "./helpers/noop-hook-manager.js";
import { approveAsFixtureOperator } from "./helpers/operator-signing-fixtures.js";
import { waitUntil } from "./helpers/wait-until.js";

const REQUEST_MERGE = path.join(process.cwd(), "cli", "request-land.sh");

let root: string;
let repo: string;
let db: ReturnType<typeof createMigratedDb>;
let queue: RequestQueue | undefined;
let scanner: RepoScanner | undefined;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mandible-unborn-")));
  repo = path.join(root, "repo");
  git(root, ["init", "-q", "-b", "main", repo]);
  git(repo, ["config", "user.name", "Mandible Test"]);
  git(repo, ["config", "user.email", "mandible-test@localhost"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  git(repo, ["config", "core.hooksPath", ".git/hooks"]);
  db = createMigratedDb();
  setDb(db);
});

afterEach(async () => {
  await queue?.dispose();
  queue = undefined;
  await scanner?.stop();
  scanner = undefined;
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** The feature's first commit, written without touching the unborn checkout. */
function commitFeature(branch: string, file: string, content: string): string {
  const input = (args: string[], stdin: string) => execFileSync("git", args, { cwd: repo, input: stdin, encoding: "utf8" }).trim();
  const blob = input(["hash-object", "-w", "--stdin"], content);
  const tree = input(["mktree"], `100644 blob ${blob}\t${file}\n`);
  const commit = git(repo, ["commit-tree", tree, "-m", `Add ${file}`]);
  git(repo, ["update-ref", `refs/heads/${branch}`, commit, ""]);
  return commit;
}

it("creates the target branch of a newly registered unborn repository from the approved head", async () => {
  const { operatorId } = configureSigningCredential(db, repo);
  fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), "\n.mandible-test-signing-key*\n");
  const authenticator = new ClientAuthenticator(db, { secretsDir: path.join(root, "secrets") });
  const { token } = authenticator.mintApiToken(getOperator(db)!.id);
  const router = new Router({ clientAuth: authenticator });
  // The tracked-repository list exists and predates the project, as on a configured machine.
  const reposJson = path.join(root, "repos.json");
  fs.writeFileSync(reposJson, JSON.stringify({ repos: [] }));
  scanner = new RepoScanner({ db, config_path: reposJson, config_root: root });
  registerProjectRoutes(router, null);
  const call = (method: "POST", url: string, body: Record<string, unknown>) =>
    router.invoke({ method, url, body, credential: token, transport: "http" });

  // `mandible project add --key unborn --root <repo>`, then the daemon's refresh on checkout:add.
  const added = await call("POST", "/api/projects", { key: "unborn" });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  const registered = await call("POST", "/api/projects/unborn/checkouts", { root: repo });
  expect(registered.status, JSON.stringify(registered.body)).toBe(200);
  await scanner.refreshRepoInfos();
  // The scan records the unborn branch HEAD names as the checkout's default branch, a base a merge may target.
  expect(db.prepare("SELECT default_branch FROM ledger_project_checkouts WHERE root = ?").get(repo)).toEqual({ default_branch: "main" });
  const project = { project: (added.body as { project: { id: string; project_key: string } }).project };
  const issue = createLedgerIssue(db, project.project.id, "c8817ff", "Unborn target");
  db.prepare(`INSERT INTO work_units
    (id, issue_id, repo_id, branch, kind, state, created_at, activated_at,
     ledger_issue_id, owner_user_id, responsibility_session_id, custody_generation)
    VALUES (?, 'c8817ff', ?, 'feature/first', 'solo', 'committed', 1, 1, ?, ?, NULL, 1)`)
    .run(crypto.randomUUID(), project.project.project_key, issue.id, operatorId);
  const head = commitFeature("feature/first", "first.txt", "first history\n");

  const results: Awaited<ReturnType<typeof executeRequestCommand>>[] = [];
  queue = new RequestQueue({
    db, hookManager: createNoopHookManager(), backgroundMaintenance: false, broadcast: () => {},
    executor: async (options) => {
      const snippet = [
        "export MANDIBLE_REQUEST_MERGE_SOURCE_ONLY=1",
        `source ${JSON.stringify(REQUEST_MERGE)}`,
        "persist_atomic_marker() { printf '%s\\n' \"$1\" >&2; }",
        "collect_declared_issues() { :; }",
        "main feature/first --into main",
      ].join("\n");
      const result = await executeRequestCommand({ ...options, mandibleArgs: undefined, command: snippet,
        env: { ...options.env, MANDIBLE_CLI_DIR: path.dirname(REQUEST_MERGE) } });
      results.push(result);
      return result;
    },
  });
  registerRequestRoutes(router, queue, inlineLedgerReader(() => queue!.db));

  const submitted = await router.invoke({
    method: "POST", url: "/api/requests", credential: token, transport: "http",
    body: {
      ...MERGE_CHANGE_MESSAGE, type: "merge", title: "First history", command: "mandible auth merge feature/first --into main",
      cwd: repo, repo: project.project.project_key, base_branch: "main", head_branch: "feature/first",
      issue_references: ["c8817ff"], execution_mode: "local", approval_required: true,
    },
  });
  expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
  const id = (submitted.body as { request_id: string }).request_id;
  const request = (await queue.getRequest(id))!;
  expect(request.change_report?.totals.files).toBe(1);
  expect(request.merge_candidate_pin_sha).toBeTruthy();

  await approveAsFixtureOperator(queue, id, operatorId);
  await waitUntil(() => results.length > 0, "the approved merge to execute");
  expect(results[0]!.exit_code, results[0]!.output).toBe(0);

  const main = git(repo, ["rev-parse", "refs/heads/main"]);
  expect(git(repo, ["rev-list", "--parents", "-n", "1", main])).toBe(`${main} ${head}`);
  expect(git(repo, ["rev-parse", `${main}^{tree}`])).toBe(git(repo, ["rev-parse", `${head}^{tree}`]));
  expect(fs.readFileSync(path.join(repo, "first.txt"), "utf8")).toBe("first history\n");
  expect(git(repo, ["status", "--porcelain", "--untracked-files=no"])).toBe("");
  await waitUntil(async () => !["approved", "executing"].includes((await queue!.getRequest(id))?.status ?? ""), "the merge to settle");
  const settled = (await queue.getRequest(id))!;
  expect(settled.status, `${settled.error}\n${settled.output}`).toBe("completed");
  await waitUntil(async () => (await queue!.getRequest(id))?.merge_finalized_at, "the merge to finalize");
});

it("refuses to carry a candidate reviewed on an unborn unprotected base onto history it later gained", async () => {
  const project = createLedgerProject(db, repo).project;
  registerWorkRepo(db, repo);
  db.prepare("DELETE FROM project_protected_branches WHERE project_id = ?").run(project.id);
  configureSigningCredential(db, repo);
  const head = commitFeature("feature/first", "first.txt", "first history\n");
  const calls: unknown[] = [];
  queue = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false, broadcast: () => {},
    executor: async (options) => {
      calls.push(options.env);
      return { exit_code: 1, signal: null, stdout: "", stderr: "fixture stop\n", output: "fixture stop\n", started_at: Date.now(), finished_at: Date.now() };
    } });
  const request = await queue.submit({ ...REQUEST_MERGE_REVIEW, type: "merge", title: "Merge feature/first", command: "mandible auth merge feature/first --into main",
    repo: project.project_key, cwd: repo, base_branch: "main", head_branch: "feature/first", merge_head_sha: head });
  expect(request.merge_preflight_base_sha).toMatch(/^0+$/);

  git(repo, ["update-ref", "refs/heads/main", commitFeature("feature/other", "other.txt", "other history\n")]);
  await expect(approveFixtureRequest(queue, request.id)).rejects.toMatchObject({ refusal: { reason: "reviewed_base_unborn" } });
  expect(calls).toHaveLength(0);
});
