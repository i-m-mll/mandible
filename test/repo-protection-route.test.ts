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
      if (program === "git") gitStarts.push(String(args[1]));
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

// Issue 60e5e03 — the projects view's protection reads cost Git only for repositories whose project lists a protected branch.
it("reads protection with no Git for the repositories whose project lists no protected branch", async () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const repos: RepoInfo[] = ["a", "b", "c", "d", "e"].map((name, index) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", name);
    addProject(db, { project_key: name });
    addOrUpdateCheckout(db, name, { root: dir });
    return { id: String(index), name, root: dir, exists: true, default_branch: "main", excluded: false, user_modified: false, last_scanned_at: null };
  });
  const ruled = repos.slice(0, 2);
  for (const repo of ruled) {
    db.prepare(`INSERT INTO project_protected_branches (project_id, branch, anchor_sha, repository, created_at)
      SELECT project_id, 'main', ?, ?, 0 FROM ledger_project_checkouts WHERE root = ?`)
      .run(git(repo.root, "rev-parse", "main"), fs.realpathSync.native(path.join(repo.root, ".git")), repo.root);
  }
  const scanner = {
    getCachedRepos: () => repos,
    getRepoDiscoveryStatus: () => "ready",
    getRepoById: (id: string) => repos.find((repo) => repo.id === id),
    getBranches: () => [{ branch: "main" }],
  } as unknown as RepoScanner;
  const router = new Router();
  registerRepoRoutes(router, scanner);

  const listed = await router.invoke({ method: "GET", url: "/api/repos" });
  expect((listed.body as Array<{ lists_protected_branches: boolean }>).map((repo) => repo.lists_protected_branches)).toEqual([true, true, false, false, false]);
  const answers = [];
  for (const repo of repos) {
    const before = gitStarts.length;
    const response = await router.invoke({ method: "GET", url: `/api/repos/${repo.id}/protection` });
    answers.push([response.body, gitStarts.length - before > 0]);
  }
  expect(answers).toEqual([
    [{ branches: { main: "protected" } }, true],
    [{ branches: { main: "protected" } }, true],
    ...repos.slice(2).map(() => [{ branches: {} }, false]),
  ]);
});
