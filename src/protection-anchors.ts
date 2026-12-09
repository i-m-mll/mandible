/**
 * Issue 2ee4a7a — what a protection is anchored to. A protected branch is
 * identified by its name and its anchor: the end of its first-parent chain,
 * the first commit of its history. The signed change also records the tip, the
 * commit the branch held when the owner protected it; history at or below the
 * tip is what the owner protected. Both are read from one repository, the one
 * the owner is acting in, with Git replace objects disabled so a `git replace`
 * cannot stand in for either.
 */
import { execFileSync } from "node:child_process";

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

function gitEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return { ...env, GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0", LANG: "C", LC_ALL: "C" };
}

/** Git's output, or null when it exits non-zero. */
function git(repository: string, args: readonly string[], input?: string): string | null {
  try {
    return execFileSync("git", ["-C", repository, ...args], {
      encoding: "utf8", env: gitEnv(), timeout: 10_000, ...(input === undefined ? { stdio: ["ignore", "pipe", "ignore"] } : { input, stdio: ["pipe", "pipe", "ignore"] }),
    }).trim();
  } catch (error) {
    if (typeof (error as { status?: unknown }).status === "number") return null;
    throw error;
  }
}

/** The anchor and tip of each branch in the repository at `repository`. */
export function readBranchAnchors(repository: string, branches: readonly string[]): AnchorRead {
  const shallow = git(repository, ["rev-parse", "--is-shallow-repository"]);
  if (shallow === null) return { ok: false, error: { code: "not_a_repository", repository } };
  // A shallow clone's first commit is a graft, not the branch's history.
  if (shallow === "true") return { ok: false, error: { code: "shallow_repository", repository } };
  const anchors: Record<string, BranchAnchor> = {};
  for (const branch of branches) {
    const tip = git(repository, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
    if (!tip) return { ok: false, error: { code: "branch_has_no_commits", repository, branch } };
    const anchor = git(repository, ["rev-list", "--first-parent", "--max-parents=0", tip]);
    if (!anchor || anchor.includes("\n")) throw new Error(`git rev-list found no single first-parent root for ${tip} in ${repository}`);
    anchors[branch] = { anchor, tip };
  }
  return { ok: true, value: anchors };
}

export function describeAnchorRefusal(refusal: AnchorRefusal): string {
  switch (refusal.code) {
    case "not_a_repository": return `${refusal.repository} is not a Git repository.`;
    case "shallow_repository": return `${refusal.repository} is a shallow clone, so it does not hold the first commit of a branch's history.`;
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
 * Issue 60e5e03 — whether a branch of one repository is protected. The rules
 * whose anchor is in the history of the branch's current value cover it. A
 * repository that cannot be read, or a shallow one lacking every anchor, is
 * undetermined, which a merge treats as protected. A branch with no commits is
 * unprotected: there is no history to anchor.
 */
export type BranchCoverage =
  | { kind: "protected"; rules: ProtectionRule[] }
  | { kind: "unprotected" }
  | { kind: "undetermined"; reason: "not_a_repository" | "shallow_repository" };

/** Anchor-in-history answers that were true; a commit's history never changes, so they stay true. */
const contained = new Set<string>();

function containsAnchor(repository: string, anchor: string, sha: string): boolean {
  const key = `${anchor} ${sha}`;
  if (contained.has(key)) return true;
  if (git(repository, ["merge-base", "--is-ancestor", anchor, sha]) === null) return false;
  if (contained.size >= 4096) contained.clear();
  contained.add(key);
  return true;
}

export function branchCoverage(db: Reader, repository: string, branch: string): BranchCoverage {
  const rules = (db.prepare(`SELECT project_id, anchor_sha AS anchor, protected_tip_sha AS tip, created_at
    FROM project_protected_branches WHERE branch = ? AND anchor_sha IS NOT NULL ORDER BY project_id, anchor_sha`)
    .all(branch) as ProtectionRule[]);
  if (rules.length === 0) return { kind: "unprotected" };
  const anchors = [...new Set(rules.map((rule) => rule.anchor))];
  // One git start reads which anchors the repository has and the branch's current value.
  const answers = git(repository, ["cat-file", "--batch-check=%(objecttype) %(objectname)"], [...anchors, `refs/heads/${branch}`].join("\n") + "\n");
  if (answers === null) return { kind: "undetermined", reason: "not_a_repository" };
  const lines = answers.split("\n");
  const value = lines.at(-1)!.startsWith("commit ") ? lines.at(-1)!.slice("commit ".length) : null;
  if (!value) return { kind: "unprotected" };
  const present = anchors.filter((_, index) => lines[index]?.startsWith("commit "));
  if (present.length === 0) {
    return git(repository, ["rev-parse", "--is-shallow-repository"]) === "true"
      ? { kind: "undetermined", reason: "shallow_repository" }
      : { kind: "unprotected" };
  }
  const covering = new Set(present.filter((anchor) => containsAnchor(repository, anchor, value)));
  return covering.size ? { kind: "protected", rules: rules.filter((rule) => covering.has(rule.anchor)) } : { kind: "unprotected" };
}

/**
 * Issue 60e5e03 — the listed branches of a project that are not protected in
 * `repository`: the branch has commits there and no rule's anchor is in its
 * history. A rule with no anchor (left by the migration where no checkout held
 * the branch) and one whose anchor a rewritten history lost are the same state.
 */
export function branchesNotInEffect(db: Reader, repository: string, branches: readonly string[]): string[] {
  return branches.filter((branch) =>
    git(repository, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]) !== null &&
    branchCoverage(db, repository, branch).kind === "unprotected");
}
