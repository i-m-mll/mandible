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
function git(repository: string, args: readonly string[]): string | null {
  try {
    return execFileSync("git", ["-C", repository, ...args], { encoding: "utf8", env: gitEnv(), timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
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
