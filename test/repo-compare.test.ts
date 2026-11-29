import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../src/sse", () => ({ broadcast: vi.fn() }));

import type { Db } from "../src/db";
import { readGitFilePair } from "../src/git-change-review";
import { RepoScanner } from "../src/repo-scanner";
import { createMigratedDb } from "./helpers/ledger-fixtures.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";

const root = path.join(testRuntimeRoot, "compare-repo");
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test User", GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test User", GIT_COMMITTER_EMAIL: "test@example.com",
};
const git = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: root, env }).toString().trim();
const commit = (message: string, files: Record<string, string>) => {
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(root, name), content);
  git("add", "-A");
  git("commit", "-m", message);
  return git("rev-parse", "HEAD");
};

let db: Db;
let scanner: RepoScanner;
let rootCommit: string;
let tip: string;
let both: string;

beforeAll(() => {
  fs.mkdirSync(root, { recursive: true });
  git("init", "-b", "main");
  rootCommit = commit("Initial layout", { "a.txt": "a\n" });
  both = commit("Fix the scanner cache", { "a.txt": "a\nb\n", "b.txt": "b\n" });
  commit("Fix the parser", { "c.txt": "c\n" });
  tip = commit("Scanner refactor", { "a.txt": "a\nb\nc\n" });
  db = createMigratedDb();
  scanner = new RepoScanner({ db, repo_roots: [] });
});

afterAll(async () => {
  await scanner.stop();
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(worktree, { recursive: true, force: true });
});

const worktree = path.join(testRuntimeRoot, "compare-worktree");

describe("repository compare and commit search", () => {
  it("diffs a pair the same way whichever endpoint is newer", async () => {
    const forward = await scanner.compareRefs(root, { mode: "pair", from: rootCommit, to: tip });
    const backward = await scanner.compareRefs(root, { mode: "pair", from: tip, to: rootCommit });
    expect([backward.from, backward.to]).toEqual([rootCommit, tip]);
    expect(backward.files).toEqual(forward.files);
    expect(forward.files.find((file) => file.new_path === "b.txt")?.change_kind).toBe("added");
  });

  it("diffs a root commit against the empty tree", async () => {
    const result = await scanner.compareRefs(root, { mode: "commit", to: rootCommit });
    expect(result.files.map((file) => [file.new_path, file.change_kind])).toEqual([["a.txt", "added"]]);
  });

  it("finds only commits whose message contains every word of the query", async () => {
    const page = await scanner.getCommits(root, "main", { q: "SCANNER fix" });
    expect(page.commits.map((entry) => entry.hash)).toEqual([both]);
    expect(page.total).toBe(1);
  });

  it("diffs a worktree's uncommitted and untracked files against its HEAD without touching its index", async () => {
    git("worktree", "add", "-q", "-b", "feature", worktree);
    fs.writeFileSync(path.join(worktree, "a.txt"), "a\nedited\n");
    fs.writeFileSync(path.join(worktree, "new.txt"), "fresh\n");
    const status = () => execFileSync("git", ["status", "--porcelain"], { cwd: worktree }).toString();
    const before = status();
    const scanning = new RepoScanner({ db, repo_roots: [root] });
    try {
      await scanning.scanAllAsync();
      const result = await scanning.compareRefs(root, { mode: "worktree", to: "feature" });
      expect(result.from).toBe(tip);
      expect(result.files.map((file) => [file.new_path, file.change_kind]).sort()).toEqual([["a.txt", "modified"], ["new.txt", "added"]]);
      const pair = await readGitFilePair(root, result.comparison, { old_path: null, new_path: "new.txt" });
      expect(pair).toEqual({ ok: true, file: { kind: "text", before: { name: "new.txt", contents: "" }, after: { name: "new.txt", contents: "fresh\n" } } });
      expect(status()).toBe(before);
    } finally {
      await scanning.stop();
    }
  });
});
