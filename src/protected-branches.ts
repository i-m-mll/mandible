import { childOutput } from "./child-observation.js";
import type { Db } from "./db.js";
import { resolveGitCommonDir } from "./protected-branch-guard.js";
import { notifyProtectionInputsChanged } from "./protection-inputs.js";

interface Reader {
  prepare(sql: string): { all(...params: unknown[]): unknown[]; get(...params: unknown[]): unknown };
}

/** For each branch being protected, the commits it pointed at when the owner signed. */
export type ProtectionTips = Record<string, string[]>;

/**
 * What the owner's signature accepted for one protected branch: the commits
 * at the branch when it was protected (issue 2ee4a7a), and when that was. A
 * commit at or below any tip is history the owner protected. A protection
 * signed before tips were recorded has none.
 */
export interface BranchProtection {
  tips: string[];
  protected_at: number;
}

/** The project's protected branch names. */
export function protectedBranchNames(db: Reader, projectId: string): Set<string> {
  const rows = db.prepare("SELECT branch FROM project_protected_branches WHERE project_id = ? ORDER BY branch").all(projectId) as Array<{ branch: string }>;
  return new Set(rows.map((row) => row.branch));
}

/** The project's protection of `branch`, or null when the branch is not protected. */
export function branchProtection(db: Reader, projectId: string, branch: string): BranchProtection | null {
  const row = db.prepare("SELECT tips_json, created_at FROM project_protected_branches WHERE project_id = ? AND branch = ?")
    .get(projectId, branch) as { tips_json: string; created_at: number } | undefined;
  return row ? { tips: JSON.parse(row.tips_json) as string[], protected_at: row.created_at } : null;
}

/**
 * The commit at `refs/heads/<branch>` for each branch, in each distinct Git
 * common directory among the project's registered checkouts: zero, one or
 * several per branch. A checkout that is not a repository on this machine
 * contributes nothing; a repository Git cannot read fails the read.
 */
export async function readProtectionTips(db: Reader, projectId: string, branches: readonly string[]): Promise<ProtectionTips> {
  const roots = db.prepare("SELECT root FROM ledger_project_checkouts WHERE project_id = ? ORDER BY root").all(projectId) as Array<{ root: string }>;
  const commonDirs = [...new Set(roots.map(({ root }) => resolveGitCommonDir(root)).filter((dir): dir is string => dir !== null))].sort();
  const tips: ProtectionTips = Object.fromEntries(branches.map((branch) => [branch, []]));
  if (branches.length === 0) return tips;
  for (const commonDir of commonDirs) {
    const listed = await childOutput("git", ["--git-dir", commonDir, "for-each-ref", "--format=%(refname)%00%(objectname)",
      ...branches.map((branch) => `refs/heads/${branch}`)], { encoding: "utf8", timeout: 10_000, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
    for (const line of listed.split("\n")) {
      const [ref, sha] = line.split("\0");
      const branch = ref?.slice("refs/heads/".length);
      if (!sha || !branch || !ref!.startsWith("refs/heads/") || !(branch in tips)) continue;
      if (!tips[branch]!.includes(sha)) tips[branch]!.push(sha);
    }
  }
  for (const list of Object.values(tips)) list.sort();
  return tips;
}

/**
 * A name Git accepts for a branch (git-check-ref-format, applied to
 * `refs/heads/<name>`), and that the guard projection's tab- and
 * space-separated lines can carry.
 */
export function isProtectableBranchName(name: string): boolean {
  if (!name || name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".") || name === "@") return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name) || name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  return name.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));
}

/**
 * Replace the project's protected set. The caller authorizes the change, and
 * `tips` are the ones its signature covers. A branch that stays protected
 * keeps its tips; a newly protected branch gets its entry in `tips`.
 */
export function replaceProtectedBranches(db: Db, projectId: string, branches: readonly string[], tips: ProtectionTips = {}, now = Date.now()): string[] {
  const next = [...new Set(branches)].sort();
  db.transaction(() => {
    const keep = db.prepare("SELECT branch FROM project_protected_branches WHERE project_id = ?").all(projectId) as Array<{ branch: string }>;
    const remove = db.prepare("DELETE FROM project_protected_branches WHERE project_id = ? AND branch = ?");
    for (const { branch } of keep) if (!next.includes(branch)) remove.run(projectId, branch);
    const add = db.prepare("INSERT OR IGNORE INTO project_protected_branches (project_id, branch, tips_json, created_at) VALUES (?, ?, ?, ?)");
    for (const branch of next) add.run(projectId, branch, JSON.stringify(tips[branch] ?? []), now);
    db.afterCommit(() => notifyProtectionInputsChanged("project:protected_branches"));
  })();
  return next;
}
