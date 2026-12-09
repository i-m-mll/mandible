import type { Db } from "./db.js";
import type { BranchAnchor } from "./protection-anchors.js";
import { notifyProtectionInputsChanged } from "./protection-inputs.js";

interface Reader {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

/**
 * What the owner's signatures accepted for one protected branch (issue
 * 2ee4a7a): the tips its rules recorded, and when the earliest was signed. A
 * commit at or below any tip is history the owner protected. A rule signed
 * before tips were recorded has none.
 */
export interface BranchProtection {
  tips: string[];
  protected_at: number;
}

/** The project's protected branch names. */
export function protectedBranchNames(db: Reader, projectId: string): Set<string> {
  const rows = db.prepare("SELECT DISTINCT branch FROM project_protected_branches WHERE project_id = ? ORDER BY branch").all(projectId) as Array<{ branch: string }>;
  return new Set(rows.map((row) => row.branch));
}

/** The project's protection of `branch`, or null when the branch is not protected. */
export function branchProtection(db: Reader, projectId: string, branch: string): BranchProtection | null {
  const rows = db.prepare("SELECT protected_tip_sha, created_at FROM project_protected_branches WHERE project_id = ? AND branch = ?")
    .all(projectId, branch) as Array<{ protected_tip_sha: string | null; created_at: number }>;
  if (rows.length === 0) return null;
  return {
    tips: [...new Set(rows.flatMap((row) => row.protected_tip_sha ? [row.protected_tip_sha] : []))].sort(),
    protected_at: Math.min(...rows.map((row) => row.created_at)),
  };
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
 * `added` holds the anchor and tip its signature covers for each newly
 * protected branch. A branch that stays protected keeps its rules.
 */
export function replaceProtectedBranches(db: Db, projectId: string, branches: readonly string[], added: Readonly<Record<string, BranchAnchor>>, now = Date.now()): string[] {
  const next = [...new Set(branches)].sort();
  db.transaction(() => {
    const current = protectedBranchNames(db, projectId);
    const remove = db.prepare("DELETE FROM project_protected_branches WHERE project_id = ? AND branch = ?");
    for (const branch of current) if (!next.includes(branch)) remove.run(projectId, branch);
    const add = db.prepare(`INSERT INTO project_protected_branches (project_id, branch, anchor_sha, protected_tip_sha, created_at)
      VALUES (?, ?, ?, ?, ?)`);
    for (const branch of next) {
      if (current.has(branch)) continue;
      const rule = added[branch];
      if (!rule) throw new Error(`Protecting ${branch} needs its anchor and tip`);
      add.run(projectId, branch, rule.anchor, rule.tip, now);
    }
    db.afterCommit(() => notifyProtectionInputsChanged("project:protected_branches"));
  })();
  return next;
}
