/** @vitest-environment node */
/**
 * Issue 672154b — `mandible request merge` through the real routes: a merge into
 * an unprotected default branch lands before the command returns, with the
 * same issue accounting as an approved merge; a request that names no target
 * goes to the parent branch recorded on its work unit.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { LedgerStore } from "../src/ledger/store.js";
import { MERGE_CHANGE_MESSAGE_FLAGS } from "./helpers/request-delivery-fixtures.js";
import { commitOnBranch, git, trackTempPath } from "./helpers/request-queue-fixtures.js";
import { createLedgerIssue, SYSTEM_ACTOR } from "./helpers/ledger-fixtures.js";
import { operatorCliRig, type OperatorCliRig } from "./helpers/operator-cli-rig.js";

let harness: OperatorCliRig;
let projectId: string;
let gitEnv: Record<string, string>;

beforeEach(async () => {
  harness = await operatorCliRig();
  const { db, repo } = harness.r;
  projectId = (db.prepare("SELECT project_id FROM ledger_project_checkouts").get() as { project_id: string }).project_id;
  db.prepare("DELETE FROM project_protected_branches WHERE project_id = ?").run(projectId);
  const globalConfig = path.join(trackTempPath(fs.mkdtempSync(path.join(os.tmpdir(), "ungated-cli-git-"))), "config");
  fs.writeFileSync(globalConfig, "");
  gitEnv = { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" };
  git(repo, ["config", "commit.gpgsign", "false"]);
});
afterEach(async () => harness.close());

/** A branch with a committed work unit for a fresh issue, as `wt new --issue` and `commit-linked` leave it. */
async function workOn(branch: string, parent: string | null, from = "main") {
  const { db, repo } = harness.r;
  const store = new LedgerStore(db);
  const issue = createLedgerIssue(db, { store, project_id: projectId, title: `Deliver ${branch}`, kind: "feature" });
  store.setWorkerStatus(issue.id, "done", SYSTEM_ACTOR);
  commitOnBranch(repo, branch, { [`${branch.replace("/", "-")}.txt`]: `${branch}\n` });
  if (from !== "main") git(repo, ["rebase", "--onto", from, "main", branch]);
  git(repo, ["checkout", "main"]);
  const activated = await harness.mandible(["work-unit", "activate", "--issue", issue.id, "--repo", path.basename(repo), "--branch", branch],
    { cwd: repo, env: gitEnv }).done;
  expect(activated.code, activated.stderr).toBe(0);
  db.prepare("UPDATE work_units SET parent_branch = ? WHERE branch = ? AND resolved_at IS NULL").run(parent, branch);
  return issue;
}

async function approvalLine(branch: string): Promise<string | undefined> {
  const checked = await harness.mandible(["request", "check", branch], { cwd: harness.r.repo, env: gitEnv }).done;
  expect(checked.code, checked.stderr).toBe(0);
  return checked.stdout.split("\n").find((line) => line.startsWith("Approval:"));
}

function request(branch: string, args: string[]) {
  return harness.mandible(["request", "merge", branch, "--title", `Land ${branch}`, ...MERGE_CHANGE_MESSAGE_FLAGS, ...args],
    { cwd: harness.r.repo, env: gitEnv }).done;
}

async function settled(): Promise<void> {
  const inFlight = (harness.r.queue as unknown as { inFlight: Map<string, Promise<unknown>> }).inFlight;
  while (inFlight.size) await Promise.allSettled([...inFlight.values()]);
  await harness.r.queue.drainFinalizers();
}

const issueStatus = (id: string) => new LedgerStore(harness.r.db).getIssue(id)!.status;
const unitState = (branch: string) => (harness.r.db.prepare("SELECT state FROM work_units WHERE branch = ?").get(branch) as { state: string }).state;

it("lands a merge into an unprotected default branch at submission and closes the issue it names", async () => {
  const { r } = harness;
  const issue = await workOn("feature/notes", null);
  const head = git(r.repo, ["rev-parse", "feature/notes"]);
  expect(await approvalLine("feature/notes")).toMatch(/^Approval: none/);

  const result = await request("feature/notes", ["--closes-issue", issue.id]);
  expect(result.code, result.stderr).toBe(0);

  const main = git(r.repo, ["rev-parse", "main"]);
  expect(result.stdout).toContain(`Landed: ${main}`);
  expect(git(r.repo, ["rev-parse", "main^2"])).toBe(head);
  expect(r.signer.touches).toHaveLength(0);
  await settled();
  expect(issueStatus(issue.id)).toBe("closed");
  expect(unitState("feature/notes")).toBe("resolved");
});

it("targets the parent branch recorded on the work unit when no target is named", async () => {
  const { r } = harness;
  git(r.repo, ["branch", "develop", "main"]);
  commitOnBranch(r.repo, "develop-tip", { "develop.txt": "develop\n" });
  git(r.repo, ["checkout", "main"]);
  git(r.repo, ["branch", "-f", "develop", "develop-tip"]);
  const developTree = trackTempPath(fs.mkdtempSync(path.join(os.tmpdir(), "ungated-cli-develop-")));
  fs.rmSync(developTree, { recursive: true });
  git(r.repo, ["worktree", "add", developTree, "develop"]);
  r.db.prepare("INSERT INTO project_protected_branches (project_id, branch, created_at) VALUES (?, 'develop', 0)").run(projectId);
  const issue = await workOn("feature/lane", "develop", "develop");
  expect(await approvalLine("feature/lane")).toBe("Approval: required (into develop)");
  const main = git(r.repo, ["rev-parse", "main"]);

  const result = await request("feature/lane", ["--closes-issue", issue.id, "--json"]);
  expect(result.code, result.stderr).toBe(0);
  const submitted = JSON.parse(result.stdout) as { request_id: string; gated: boolean; request: { base_branch: string } };
  expect(submitted).toMatchObject({ gated: true, request: { base_branch: "develop" } });

  await r.approve(submitted.request_id);
  await settled();
  expect(git(r.repo, ["rev-parse", "develop^2"])).toBe(git(r.repo, ["rev-parse", "feature/lane"]));
  expect(git(r.repo, ["rev-parse", "main"])).toBe(main);
  expect(issueStatus(issue.id)).toBe("closed");
});
