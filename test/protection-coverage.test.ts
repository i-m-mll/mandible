/**
 * @vitest-environment node
 *
 * Issue 60e5e03 (review bb36529d) — whether a branch of a repository is
 * protected is read from the parents its commits record, whatever the
 * repository's shallow file, grafts or replace objects say. When that cannot
 * be confirmed, or a rule row for the branch carries the repository, a merge
 * into it waits for approval.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db.js";
import { addOrUpdateCheckout, addProject, repairRegistry } from "../src/ledger/project-registry.js";
import { execFileSync } from "node:child_process";
import {
  branchCoverage, branchCoverageAsync, readBranchAnchors, repositoryIdentity, runGit, runGitAsync, type AsyncGitRunner, type GitOutcome, type GitRunner,
} from "../src/protection-anchors.js";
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

/** A clone of the source with a commit of its own on main, so that no two scenarios ask Git the same question. */
function own(name: string, ...options: string[]): string {
  const dir = clone(name, ...options);
  git(dir, ["-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", `${name} own`]);
  return dir;
}

/** A row listing main for project `key` in `repo`, with no anchor. */
function listUnanchored(key: string, repo: string): void {
  db.prepare("INSERT INTO project_protected_branches (project_id, branch, repository, created_at) SELECT id, 'main', ?, 0 FROM ledger_projects WHERE project_key = ?")
    .run(repositoryIdentity(repo), key);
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
    const fetched = own("fetched");
    git(fetched, ["fetch", "-q", "--depth=1", "origin"]);
    const shallow = own("shallow");
    fs.writeFileSync(path.join(shallow, ".git/shallow"), `${git(shallow, ["rev-parse", "main"])}\n`);
    const grafted = own("grafted");
    fs.writeFileSync(path.join(grafted, ".git/info/grafts"), `${git(grafted, ["rev-parse", "main"])}\n`);
    const replaced = own("replaced");
    git(replaced, ["replace", "--graft", git(replaced, ["rev-parse", "main"])]);
    const tips = [fetched, shallow, grafted, replaced].map((repo) => git(repo, ["rev-parse", "main"]));
    expect(new Set(tips).size).toBe(4);
    for (const repo of [fetched, shallow, grafted, replaced]) expect([repo, coverage(repo)]).toEqual([repo, "protected"]);
  });

  it("answers the same whatever GIT_DIR, GIT_OBJECT_DIRECTORY and GIT_GRAFT_FILE the daemon's environment holds", () => {
    const protectedCopy = own("protected-copy");
    const unrelated = repository("unrelated");
    const graft = path.join(root, "graft");
    fs.writeFileSync(graft, `${git(protectedCopy, ["rev-parse", "main"])}\n`);
    const saved = { GIT_DIR: process.env.GIT_DIR, GIT_OBJECT_DIRECTORY: process.env.GIT_OBJECT_DIRECTORY, GIT_GRAFT_FILE: process.env.GIT_GRAFT_FILE };
    Object.assign(process.env, { GIT_DIR: path.join(unrelated, ".git"), GIT_OBJECT_DIRECTORY: path.join(unrelated, ".git/objects"), GIT_GRAFT_FILE: graft });
    try {
      expect([coverage(protectedCopy), coverage(unrelated)]).toEqual(["protected", "unprotected"]);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("is not confirmed, and gates merges, where it cannot be read, the history is cut short, Git fails, or the branch is listed there", () => {
    const listed = clone("listed");
    addProject(db, { project_key: "listing" });
    listUnanchored("listing", listed);
    const orphan = git(listed, ["commit-tree", git(listed, ["rev-parse", "main^{tree}"]), "-m", "orphan"]);
    fs.writeFileSync(path.join(listed, ".git/refs/heads/main"), `${orphan}\n`);

    const unanchored = repository("unanchored");
    addProject(db, { project_key: "unanchored" });
    listUnanchored("unanchored", unanchored);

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

    // A branch only listed: a path Git cannot name is not confirmed, a repository the rows do not carry is unprotected.
    db.prepare("INSERT INTO project_protected_branches (project_id, branch, repository, created_at) SELECT id, 'release', ?, 0 FROM ledger_projects WHERE project_key = 'listing'")
      .run(repositoryIdentity(listed));
    expect([listed, notRepository, unrelated].map((repo) => branchCoverage(db, repo, "release").kind)).toEqual(["not_confirmed", "not_confirmed", "unprotected"]);
  });

  // Issue 60e5e03 (review d7ea0d10 F1) — the listing is the signed row's repository; no registry write ends it.
  it("keeps a branch listed in R gated in R, its worktrees and subdirectories after R's checkout is moved, deleted or merged away", async () => {
    const gatedEverywhere = (repo: string) => {
      const sub = path.join(repo, "sub");
      fs.mkdirSync(sub, { recursive: true });
      const worktree = path.join(root, `${path.basename(repo)}-worktree`);
      if (!fs.existsSync(worktree)) git(repo, ["worktree", "add", "-q", "--detach", worktree]);
      // On a case-insensitive volume a path typed in another case names the same repository.
      const respelled = path.join(path.dirname(repo), path.basename(repo).toUpperCase());
      const places = fs.existsSync(respelled) ? [repo, worktree, sub, respelled] : [repo, worktree, sub];
      for (const place of places) expect([place, coverage(place), gated(place)]).toEqual([place, "not_confirmed", true]);
    };
    const scenarios: Record<string, (repo: string) => Promise<void>> = {
      moved: async (repo) => {
        addProject(db, { project_key: "other" });
        addOrUpdateCheckout(db, "other", { root: repo });
      },
      deleted: async () => {
        db.prepare("DELETE FROM ledger_project_checkouts WHERE project_id = (SELECT id FROM ledger_projects WHERE project_key = 'lister')").run();
      },
      merged: async () => {
        const into = addProject(db, { project_key: "merged-into" });
        const from = db.prepare("SELECT id FROM ledger_projects WHERE project_key = 'lister'").get() as { id: string };
        const result = await repairRegistry(db, { merge: { source: from.id, target: into.id }, apply: true });
        expect(result.ok, JSON.stringify(result)).toBe(true);
      },
    };
    for (const [name, change] of Object.entries(scenarios)) {
      const repo = repository(`r-${name}`);
      addProject(db, { project_key: "lister" });
      addOrUpdateCheckout(db, "lister", { root: repo });
      listUnanchored("lister", repo);
      gatedEverywhere(repo);
      await change(repo);
      gatedEverywhere(repo);
      db.prepare("DELETE FROM project_protected_branches WHERE branch = 'main' AND anchor_sha IS NULL").run();
      db.prepare("DELETE FROM ledger_project_checkouts WHERE root = ?").run(repo);
      db.prepare("UPDATE ledger_projects SET project_key = ? WHERE project_key = 'lister'").run(`retired-${name}`);
    }
  });

  // Issue 60e5e03 (review 898549de) — a Git read that fails is never read as a no, through either driver.
  it("is not confirmed when any one of its Git reads fails, read now or later", async () => {
    const holder = own("holder");
    const unrelated = repository("unrelated");
    const failed: GitOutcome = { kind: "failed", detail: "git exited on SIGKILL" };
    const subcommand = (args: readonly string[]) => args.find((arg) => /^[a-z][a-z-]*$/.test(arg));
    const cases: Array<[string, string, string]> = [
      ["merge-base", holder, "the ancestry"],
      ["cat-file", holder, "the anchors held"],
      ["for-each-ref", holder, "the branch's value"],
      ["rev-parse", unrelated, "the identity of a repository holding no anchor"],
    ];
    for (const [failing, repo, read] of cases) {
      const now: GitRunner = (where, args, input) => subcommand(args) === failing ? failed : runGit(where, args, input);
      const later: AsyncGitRunner = async (where, args, input) => subcommand(args) === failing ? failed : runGitAsync(where, args, input);
      expect([read, branchCoverage(db, repo, "main", now), await branchCoverageAsync(db, repo, "main", later)])
        .toEqual([read, { kind: "not_confirmed", reason: "unreadable" }, { kind: "not_confirmed", reason: "unreadable" }]);
    }
    // A Git child the asynchronous runner sees killed is a failure, not an exit.
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in *merge-base*) kill -9 $$ ;; esac\nexec '${execFileSync("which", ["git"], { encoding: "utf8" }).trim()}' "$@"\n`, { mode: 0o755 });
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      expect(await branchCoverageAsync(db, own("killed"), "main")).toEqual({ kind: "not_confirmed", reason: "unreadable" });
    } finally {
      process.env.PATH = saved;
    }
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
