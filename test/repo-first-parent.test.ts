import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../src/sse", () => ({ broadcast: vi.fn() }));

import type { Db } from "../src/db";
import { RepoScanner } from "../src/repo-scanner";
import { createMigratedDb } from "./helpers/ledger-fixtures.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";

const root = path.join(testRuntimeRoot, "first-parent-repo");
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test User", GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test User", GIT_COMMITTER_EMAIL: "test@example.com",
};
const git = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: root, env }).toString().trim();
let counter = 0;
const commit = (message: string) => {
  fs.writeFileSync(path.join(root, `f${counter++}.txt`), message);
  git("add", "-A");
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
};
const merge = (branch: string) => {
  git("merge", "-q", "--no-ff", "-m", `Merge ${branch}`, branch);
  return git("rev-parse", "HEAD");
};

// main: base ─ m1 ─────────── outer ─ after
//                \           /
// topic:          t1 ─ inner ─ t3
//                  \  /
// nested:           n1
let db: Db;
let scanner: RepoScanner;
const at: Record<string, string> = {};

beforeAll(() => {
  fs.mkdirSync(root, { recursive: true });
  git("init", "-q", "-b", "main");
  at.base = commit("base");
  git("checkout", "-q", "-b", "topic");
  at.t1 = commit("t1");
  git("checkout", "-q", "-b", "nested");
  at.n1 = commit("n1");
  git("checkout", "-q", "topic");
  at.inner = merge("nested");
  at.t3 = commit("t3");
  git("checkout", "-q", "main");
  at.m1 = commit("m1");
  at.outer = merge("topic");
  at.after = commit("after");
  db = createMigratedDb();
  scanner = new RepoScanner({ db, repo_roots: [] });
});

afterAll(async () => {
  await scanner.stop();
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const hashes = (page: { commits: { hash: string }[] }) => page.commits.map((entry) => entry.hash);

describe("branch history along the first-parent chain", () => {
  it("lists only the chain, so the row after a merge is its first parent", async () => {
    const page = await scanner.getCommits(root, "main");
    expect(hashes(page)).toEqual([at.after, at.outer, at.m1, at.base]);
    expect(page.total).toBe(4);
  });

  it("expands a merge to exactly the commits it brought in, nested merges folded", async () => {
    expect(hashes(await scanner.getCommits(root, "main", { merge: at.outer }))).toEqual([at.t3, at.inner, at.t1]);
    expect(hashes(await scanner.getCommits(root, "main", { merge: at.inner }))).toEqual([at.n1]);
  });

  it("searches every reachable commit", async () => {
    expect(hashes(await scanner.getCommits(root, "main", { q: "n1" }))).toEqual([at.n1]);
  });

  it("names the merges that reveal a merged commit, outermost first", async () => {
    expect(await scanner.getCommitMerges(root, "main", at.n1!)).toEqual([at.outer, at.inner]);
    expect(await scanner.getCommitMerges(root, "main", at.t1!)).toEqual([at.outer]);
    expect(await scanner.getCommitMerges(root, "main", at.m1!)).toEqual([]);
    expect(await scanner.getCommitMerges(root, "nested", at.t3!)).toBeNull();
  });
});
