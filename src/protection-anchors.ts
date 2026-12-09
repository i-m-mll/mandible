/**
 * Issue 2ee4a7a — what a protection is anchored to. A protected branch is
 * identified by its name and its anchor: the end of its first-parent chain,
 * the first commit of its history. The signed change also records the tip, the
 * commit the branch held when the owner protected it; history at or below the
 * tip is what the owner protected. Both are read from one repository, the one
 * the owner is acting in.
 *
 * Issue 60e5e03 — whether a commit is an ancestor of another is a fact about
 * the two commits. Every Git call here, and every walk of a protected branch's
 * history elsewhere, runs with HISTORY_GIT_ENV, which switches off the three
 * files that can make Git state other parents than the commits do (replace
 * objects, grafts, a shallow file) and the fetching of missing objects.
 */
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";

import { resolveGitCommonDir } from "./protected-branch-guard.js";

/** Git environment under which parents are the ones the commits record. */
export const HISTORY_GIT_ENV = {
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: "/dev/null",
  GIT_SHALLOW_FILE: "",
  GIT_NO_LAZY_FETCH: "1",
} as const;

/** `base` with Git's history overrides applied. */
export function historyGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, ...HISTORY_GIT_ENV };
}

/** One Git start: its exit code and output, or why it did not finish. */
export type GitOutcome = { kind: "exit"; code: number; stdout: string } | { kind: "failed"; detail: string };
export type GitRunner = (repository: string, args: readonly string[], input?: string) => GitOutcome;

export const runGit: GitRunner = (repository, args, input) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const result = spawnSync("git", ["-C", repository, ...args], {
    encoding: "utf8", timeout: 10_000, input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
    env: historyGitEnv({ ...env, GIT_OPTIONAL_LOCKS: "0", LANG: "C", LC_ALL: "C" }),
  });
  if (result.error || result.status === null) return { kind: "failed", detail: result.error?.message ?? `git exited on ${result.signal}` };
  return { kind: "exit", code: result.status, stdout: result.stdout.trim() };
};

/** One branch as the owner protects it. */
export interface BranchAnchor {
  anchor: string;
  tip: string;
}

export type AnchorRefusal =
  | { code: "not_a_repository"; repository: string }
  | { code: "shallow_repository"; repository: string }
  | { code: "branch_has_no_commits"; repository: string; branch: string };

export type AnchorRead = { ok: true; value: Record<string, BranchAnchor> } | { ok: false; error: AnchorRefusal };

/** Each branch's value, read from exactly `refs/heads/<branch>`: never a tag or remote ref Git would resolve the name to. */
export function readBranchValues(repository: string, branches: readonly string[], run: GitRunner = runGit): Map<string, { sha: string; type: string }> | null {
  const refs = branches.map((branch) => `refs/heads/${branch}`);
  const listed = run(repository, ["for-each-ref", "--format=%(objectname) %(objecttype) %(refname)", ...refs]);
  if (listed.kind === "failed" || listed.code !== 0) return null;
  const values = new Map<string, { sha: string; type: string }>();
  for (const line of listed.stdout.split("\n")) {
    const [sha, type, ref] = line.split(" ");
    if (sha && type && ref && refs.includes(ref)) values.set(ref.slice("refs/heads/".length), { sha, type });
  }
  return values;
}

/** The anchor and tip of each branch in the repository at `repository`. */
export function readBranchAnchors(repository: string, branches: readonly string[], run: GitRunner = runGit): AnchorRead {
  const values = readBranchValues(repository, branches, run);
  if (!values) return { ok: false, error: { code: "not_a_repository", repository } };
  const anchors: Record<string, BranchAnchor> = {};
  for (const branch of branches) {
    const value = values.get(branch);
    if (value?.type !== "commit") return { ok: false, error: { code: "branch_has_no_commits", repository, branch } };
    // The commit-graph is a fourth place that states parents.
    const root = run(repository, ["-c", "core.commitGraph=false", "rev-list", "--first-parent", "--max-parents=0", value.sha]);
    if (root.kind === "failed") return { ok: false, error: { code: "not_a_repository", repository } };
    // The walk met a commit this repository does not hold.
    if (root.code !== 0) return { ok: false, error: { code: "shallow_repository", repository } };
    if (!root.stdout || root.stdout.includes("\n")) throw new Error(`git rev-list found no single first-parent root for ${value.sha} in ${repository}`);
    anchors[branch] = { anchor: root.stdout, tip: value.sha };
  }
  return { ok: true, value: anchors };
}

export function describeAnchorRefusal(refusal: AnchorRefusal): string {
  switch (refusal.code) {
    case "not_a_repository": return `${refusal.repository} could not be read as a Git repository.`;
    case "shallow_repository": return `${refusal.repository} does not hold the whole history of the branch; fetch it in full and try again.`;
    case "branch_has_no_commits": return `${refusal.branch} has no commits in ${refusal.repository}; a branch is protected from its first commit.`;
  }
}

interface Reader {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

/** One signed rule for a branch name: the branch is protected wherever its history contains the anchor. */
export interface ProtectionRule {
  project_id: string;
  anchor: string;
  tip: string | null;
  created_at: number;
}

/**
 * Issue 60e5e03 — whether a branch of one repository is protected.
 *
 * - protected: a rule's anchor is an ancestor of the branch's value.
 * - not_confirmed, when it is not protected and: the repository cannot be
 *   read (`unreadable`); the walk met a commit the repository lacks, or no
 *   anchor is present and the repository is shallow (`incomplete_history`);
 *   or the repository is a registered checkout of a project that lists the
 *   branch (`listed`). A merge treats it as protected.
 * - unprotected: otherwise.
 */
export type BranchCoverage =
  | { kind: "protected"; rules: ProtectionRule[] }
  | { kind: "not_confirmed"; reason: "unreadable" | "incomplete_history" | "listed" }
  | { kind: "unprotected" };

type Ancestry = "yes" | "no" | "incomplete" | "unreadable";

/** Anchor-in-history answers that were yes; a commit's parents never change, so they stay yes. */
const contained = new Set<string>();

function ancestry(run: GitRunner, repository: string, anchor: string, sha: string): Ancestry {
  const key = `${anchor} ${sha}`;
  if (contained.has(key)) return "yes";
  const ask = (args: readonly string[]): Ancestry => {
    const outcome = run(repository, [...args, "merge-base", "--is-ancestor", anchor, sha]);
    if (outcome.kind === "failed") return "unreadable";
    return outcome.code === 0 ? "yes" : outcome.code === 1 ? "no" : "incomplete";
  };
  let answer = ask([]);
  // A "no" is believed only when the commits themselves say so, without the commit-graph.
  if (answer === "no") answer = ask(["-c", "core.commitGraph=false"]);
  if (answer === "yes") {
    if (contained.size >= 4096) contained.clear();
    contained.add(key);
  }
  return answer;
}

/** Whether `repository` is a registered checkout (or a worktree of one) of a project that lists `branch`. */
function listedHere(db: Reader, repository: string, branch: string): boolean {
  const roots = (db.prepare(`SELECT DISTINCT c.root FROM ledger_project_checkouts c
    JOIN project_protected_branches p ON p.project_id = c.project_id WHERE p.branch = ?`).all(branch) as Array<{ root: string }>)
    .map((row) => row.root);
  if (roots.includes(repository)) return true;
  if (roots.length === 0) return false;
  const common = resolveGitCommonDir(repository);
  return common !== null && roots.some((root) => resolveGitCommonDir(root) === common);
}

export function branchCoverage(db: Reader, repository: string, branch: string, run: GitRunner = runGit): BranchCoverage {
  const rules = (db.prepare(`SELECT project_id, anchor_sha AS anchor, protected_tip_sha AS tip, created_at
    FROM project_protected_branches WHERE branch = ? AND anchor_sha IS NOT NULL ORDER BY project_id, anchor_sha`)
    .all(branch) as ProtectionRule[]);
  const otherwise = (): BranchCoverage => listedHere(db, repository, branch) ? { kind: "not_confirmed", reason: "listed" } : { kind: "unprotected" };
  if (rules.length === 0) return otherwise();
  const unreadable: BranchCoverage = { kind: "not_confirmed", reason: "unreadable" };
  const anchors = [...new Set(rules.map((rule) => rule.anchor))];
  const objects = run(repository, ["cat-file", "--batch-check=%(objecttype)"], anchors.join("\n") + "\n");
  if (objects.kind === "failed" || objects.code !== 0) return unreadable;
  const types = objects.stdout.split("\n");
  const present = anchors.filter((_, index) => types[index] === "commit");
  if (present.length === 0) {
    if (listedHere(db, repository, branch)) return { kind: "not_confirmed", reason: "listed" };
    const common = run(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (common.kind === "failed" || common.code !== 0) return unreadable;
    return isShallow(common.stdout) ? { kind: "not_confirmed", reason: "incomplete_history" } : { kind: "unprotected" };
  }
  const values = readBranchValues(repository, [branch], run);
  if (!values) return unreadable;
  const value = values.get(branch);
  if (!value) return otherwise();
  const answers = new Map(present.map((anchor) => [anchor, ancestry(run, repository, anchor, value.sha)]));
  const covering = present.filter((anchor) => answers.get(anchor) === "yes");
  if (covering.length) return { kind: "protected", rules: rules.filter((rule) => covering.includes(rule.anchor)) };
  const seen = [...answers.values()];
  if (seen.includes("unreadable")) return unreadable;
  if (seen.includes("incomplete")) return { kind: "not_confirmed", reason: "incomplete_history" };
  return otherwise();
}

function isShallow(commonDir: string): boolean {
  return (statSync(path.join(commonDir, "shallow"), { throwIfNoEntry: false })?.size ?? 0) > 0;
}
