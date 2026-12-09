import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const gitStarts = vi.hoisted(() => [] as string[]);
vi.mock("../src/child-observation.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/child-observation.js")>();
  return {
    ...actual,
    observeChild: (program: string, args: readonly string[], options: Parameters<typeof actual.observeChild>[2]) => {
      // The subcommand, after `-C <repository>` and any `-c` settings.
      if (program === "git") gitStarts.push(args.slice(2).find((arg) => /^[a-z][a-z-]*$/.test(arg)) ?? "");
      return actual.observeChild(program, args, options);
    },
  };
});

import type { Db } from "../src/db.js";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import type { RepoInfo, RepoScanner } from "../src/repo-scanner.js";
import { registerRepoRoutes } from "../src/routes/repos.js";
import { Router } from "../src/server.js";
import { createMigratedDb } from "./helpers/ledger-fixtures.js";

let root = "";
let db: Db;
beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mandible-repo-protection-")));
  db = createMigratedDb({ setGlobal: true });
  gitStarts.length = 0;
});
afterEach(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

// Issue 60e5e03 — the view shows what the merge gate does, and a repository that holds no rule's anchor costs two Git starts.
it("marks a clone of a protected repository filed as its own project, reads every ruled name, and reads an unrelated repository with two Git starts", async () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const repository = (name: string, make: (dir: string) => void): RepoInfo => {
    const dir = path.join(root, name);
    make(dir);
    addProject(db, { project_key: name });
    addOrUpdateCheckout(db, name, { root: dir });
    return { id: name, name, root: dir, exists: true, default_branch: "main", excluded: false, user_modified: false, last_scanned_at: null };
  };
  const init = (dir: string) => {
    fs.mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", path.basename(dir));
  };
  const ruled = repository("ruled", (dir) => {
    init(dir);
    for (const branch of ["develop", "release"]) git(dir, "branch", branch);
  });
  const clone = repository("clone", (dir) => git(root, "clone", "-q", ruled.root, dir));
  const unrelated = repository("unrelated", init);
  // main and develop are anchored at ruled's root; release at a commit ruled holds outside release's history.
  const rule = db.prepare(`INSERT INTO project_protected_branches (project_id, branch, anchor_sha, repository, created_at)
    SELECT project_id, ?, ?, ?, 0 FROM ledger_project_checkouts WHERE root = ?`);
  for (const branch of ["main", "develop"]) rule.run(branch, git(ruled.root, "rev-parse", "main"), fs.realpathSync.native(path.join(ruled.root, ".git")), ruled.root);
  const orphan = git(ruled.root, "commit-tree", git(ruled.root, "rev-parse", "main^{tree}"), "-m", "orphan");
  rule.run("release", orphan, fs.realpathSync.native(path.join(ruled.root, ".git")), ruled.root);
  const repos = [ruled, clone, unrelated];
  const scanner = {
    getRepoById: (id: string) => repos.find((repo) => repo.id === id),
    getBranches: () => [{ branch: "main" }, { branch: "develop" }, { branch: "release" }, { branch: "feature" }],
  } as unknown as RepoScanner;
  const router = new Router();
  registerRepoRoutes(router, scanner);

  const answers: Array<[string, unknown, string[]]> = [];
  for (const repo of repos) {
    const before = gitStarts.length;
    const response = await router.invoke({ method: "GET", url: `/api/repos/${repo.id}/protection` });
    answers.push([repo.id, response.body, gitStarts.slice(before)]);
  }
  // Each repository is read once for all its ruled names. release asks about its own anchor only, twice for a no, and
  // is listed here; one identity read serves it, and develop in the clone.
  expect(answers).toEqual([
    ["ruled", { branches: { main: "protected", develop: "protected", release: "not_confirmed" } }, ["cat-file", "for-each-ref", "merge-base", "merge-base", "merge-base", "rev-parse"]],
    // The ancestry answer for this anchor and tip is already known from the first read.
    ["clone", { branches: { main: "protected" } }, ["cat-file", "for-each-ref", "rev-parse"]],
    ["unrelated", { branches: {} }, ["cat-file", "rev-parse"]],
  ]);
});
