import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/sse", () => ({ broadcast: vi.fn() }));

import type { Db } from "../src/db";
import type { RepoBranchLinks } from "../src/repo-links";
import { RepoScanner } from "../src/repo-scanner";
import { registerRepoRoutes } from "../src/routes/repos";
import { Router } from "../src/server";
import { createLedgerIssue, createLedgerProject, createMigratedDb } from "./helpers/ledger-fixtures.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";

let db: Db | null = null;
afterEach(() => { db?.close(); db = null; });

describe("GET /api/repos/links", () => {
  it("joins a scanned branch to its work unit's issue and lists no branch without one", async () => {
    db = createMigratedDb({ setGlobal: true });
    const root = path.join(testRuntimeRoot, "links-repo");
    db.prepare(
      `INSERT INTO work_repos (id, root, name, default_branch, dir_exists, excluded, user_modified, created_at, updated_at)
       VALUES ('repo-1', ?, 'Links repo', 'main', 1, 0, 0, datetime('now'), datetime('now'))`,
    ).run(root);
    const insertBranch = db.prepare("INSERT INTO branches (repo_root, branch) VALUES (?, ?)");
    insertBranch.run(root, "feature/linked");
    insertBranch.run(root, "feature/unlinked");
    const project = createLedgerProject(db, root, { mkdir: true }).project.id;
    const issue = createLedgerIssue(db, { project_id: project, title: "Linked work" });
    db.prepare(
      `INSERT INTO work_units (id, issue_id, repo_id, branch, state, created_at, ledger_issue_id)
       VALUES ('wu-1', ?, 'repo-1', 'feature/linked', 'open', 1, ?)`,
    ).run(issue.id, issue.id);

    const router = new Router();
    registerRepoRoutes(router, new RepoScanner({ db, repo_roots: [] }));
    const response = await router.invoke({ method: "GET", url: "/api/repos/links" });

    expect(response.status).toBe(200);
    const links = response.body as RepoBranchLinks[];
    expect(links.map((link) => [link.repo_id, link.branch])).toEqual([["repo-1", "feature/linked"]]);
    expect(links[0]!.issues).toMatchObject([{ id: issue.id, title: "Linked work", status: "open" }]);
  });
});
