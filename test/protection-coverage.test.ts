/**
 * @vitest-environment node
 *
 * Issue 60e5e03 (review bb36529d) — whether a branch of a repository is
 * protected is read from the parents its commits record, whatever the
 * repository's shallow file, grafts or replace objects say. When that cannot
 * be confirmed, or the repository is a registered checkout of a project that
 * lists the branch, a merge into it waits for approval.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db.js";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import { branchCoverage, readBranchAnchors, runGit, type GitRunner } from "../src/protection-anchors.js";
import { RequestQueue } from "../src/request-queue.js";
import { createNoopHookManager } from "./helpers/noop-hook-manager.js";
import { createMigratedDb, git } from "./helpers/request-queue-fixtures.js";

let root = "";
let db: Db;
let queue: RequestQueue;
let source = "";
let anchor = "";
let tip = "";

function repository(name: string): string {
  const dir = path.join(root, name);
  git(root, ["init", "-q", "-b", "main", dir]);
  for (const message of ["first", "second", "third"]) git(dir, ["-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", `${name} ${message}`]);
  return dir;
}

function clone(name: string, ...options: string[]): string {
  const dir = path.join(root, name);
  git(root, ["clone", "-q", ...options, `file://${source}`, dir]);
  return dir;
}

const coverage = (repo: string, run?: GitRunner) => branchCoverage(db, repo, "main", run).kind;
const gated = (repo: string) => queue.mergeGated({ cwd: repo, base_branch: "main" }, false);

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mandible-coverage-")));
  db = createMigratedDb();
  queue = new RequestQueue({
    db, hookManager: createNoopHookManager(),
    executor: async () => ({ exit_code: 1, signal: null, stdout: "", stderr: "", output: "", started_at: 0, finished_at: 0 }),
  });
  source = repository("source");
  anchor = git(source, ["rev-list", "--max-parents=0", "main"]);
  tip = git(source, ["rev-parse", "main"]);
  const project = addProject(db, { project_key: "source" });
  db.prepare("INSERT INTO project_protected_branches (project_id, branch, anchor_sha, protected_tip_sha, created_at) VALUES (?, 'main', ?, ?, 0)")
    .run(project.id, anchor, tip);
});

afterEach(async () => {
  await queue.dispose();
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("branch coverage", () => {
  it("stays protected after a depth-1 fetch, a shallow file, a grafts line and a replace graft on the tip", () => {
    const fetched = clone("fetched");
    git(fetched, ["fetch", "-q", "--depth=1", "origin"]);
    const shallow = clone("shallow");
    fs.writeFileSync(path.join(shallow, ".git/shallow"), `${tip}\n`);
    const grafted = clone("grafted");
    fs.writeFileSync(path.join(grafted, ".git/info/grafts"), `${tip}\n`);
    const replaced = clone("replaced");
    git(replaced, ["replace", "--graft", tip]);
    for (const repo of [fetched, shallow, grafted, replaced]) expect([repo, coverage(repo)]).toEqual([repo, "protected"]);
  });

  it("is not confirmed, and gates merges, where it cannot be read, the history is cut short, Git fails, or a listing checkout disagrees", () => {
    const listed = clone("listed");
    addProject(db, { project_key: "listing" });
    addOrUpdateCheckout(db, "listing", { root: listed });
    db.prepare("INSERT INTO project_protected_branches (project_id, branch, created_at) SELECT id, 'main', 0 FROM ledger_projects WHERE project_key = 'listing'").run();
    const orphan = git(listed, ["commit-tree", git(listed, ["rev-parse", "main^{tree}"]), "-m", "orphan"]);
    fs.writeFileSync(path.join(listed, ".git/refs/heads/main"), `${orphan}\n`);

    const unanchored = repository("unanchored");
    addProject(db, { project_key: "unanchored" });
    addOrUpdateCheckout(db, "unanchored", { root: unanchored });
    db.prepare("INSERT INTO project_protected_branches (project_id, branch, created_at) SELECT id, 'main', 0 FROM ledger_projects WHERE project_key = 'unanchored'").run();

    const notRepository = path.join(root, "plain");
    fs.mkdirSync(notRepository);
    for (const repo of [notRepository, clone("truncated", "--depth", "1"), listed, unanchored]) {
      expect([repo, coverage(repo), gated(repo)]).toEqual([repo, "not_confirmed", true]);
    }

    const timedOut: GitRunner = () => ({ kind: "failed", detail: "spawnSync git ETIMEDOUT" });
    const failing = branchCoverage(db, source, "main", timedOut);
    expect(failing.kind).toBe("not_confirmed");
    expect(queue.mergeGated({ cwd: source, base_branch: "main" }, false, failing)).toBe(true);

    const unrelated = repository("unrelated");
    expect([coverage(unrelated), gated(unrelated)]).toEqual(["unprotected", false]);
  });

  it("believes a no only when the commits say so without the commit-graph", () => {
    const commitGraphSaysNo: GitRunner = (repo, args, input) => args.includes("merge-base") && !args.includes("core.commitGraph=false") ? { kind: "exit", code: 1, stdout: "" } : runGit(repo, args, input);
    expect(coverage(clone("graph"), commitGraphSaysNo)).toBe("protected");
  });
});

describe("reading a branch's anchor", () => {
  it("reads the root a clean clone gives from a grafted repository and one with a shallow file, and refuses a depth-1 clone", () => {
    const grafted = clone("grafted");
    const second = git(grafted, ["rev-parse", "main~1"]);
    fs.writeFileSync(path.join(grafted, ".git/info/grafts"), `${second}\n`);
    const shallow = clone("shallow");
    fs.writeFileSync(path.join(shallow, ".git/shallow"), `${second}\n`);
    for (const repo of [grafted, shallow]) expect(readBranchAnchors(repo, ["main"])).toEqual({ ok: true, value: { main: { anchor, tip } } });
    expect(readBranchAnchors(clone("truncated", "--depth", "1"), ["main"])).toMatchObject({ ok: false, error: { code: "shallow_repository" } });
  });

  it("reads main from refs/heads/main only, never from a tag of that name", () => {
    const copy = clone("tagged");
    git(copy, ["checkout", "-q", "--detach"]);
    git(copy, ["update-ref", "-d", "refs/heads/main"]);
    git(copy, ["tag", "refs/heads/main", "HEAD"]);
    expect(readBranchAnchors(copy, ["main"])).toMatchObject({ ok: false, error: { code: "branch_has_no_commits" } });
  });
});
