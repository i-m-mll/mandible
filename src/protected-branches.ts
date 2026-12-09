import type { Db } from "./db.js";
import type { BranchAnchor, BranchCoverage } from "./protection-anchors.js";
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

/** The branch names the project's rules protect. Which repositories a rule covers is `branchCoverage`. */
export function protectedBranchNames(db: Reader, projectId: string): Set<string> {
  const rows = db.prepare("SELECT DISTINCT branch FROM project_protected_branches WHERE project_id = ? ORDER BY branch").all(projectId) as Array<{ branch: string }>;
  return new Set(rows.map((row) => row.branch));
}

/**
 * The registered checkout roots whose project lists a protected branch. A
 * repository elsewhere shows no protection, so the projects view reads it
 * without Git (issue 60e5e03).
 */
export function rootsWithRules(db: Reader): Set<string> {
  return new Set((db.prepare(`SELECT DISTINCT root FROM ledger_project_checkouts c
    WHERE EXISTS (SELECT 1 FROM project_protected_branches r WHERE r.project_id = c.project_id)`).all() as Array<{ root: string }>).map((row) => row.root));
}

/** What the signatures of the rules covering a branch accepted, or null when no rule covers it. */
export function coverageProtection(coverage: BranchCoverage): BranchProtection | null {
  if (coverage.kind !== "protected") return null;
  return {
    tips: [...new Set(coverage.rules.flatMap((rule) => rule.tip ? [rule.tip] : []))].sort(),
    protected_at: Math.min(...coverage.rules.map((rule) => rule.created_at)),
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

/** The project's rules are no longer those a signed change was made against. */
export class ProtectionChanged extends Error {}

/**
 * The project's rules as a signed change sees them when its sheet opens: each
 * row's branch, anchor and repository, or null when the project does not
 * exist. Equal values mean nothing a change could act on has moved.
 */
export function protectionState(db: Reader, projectId: string): string | null {
  if (!db.prepare("SELECT 1 FROM ledger_projects WHERE id = ?").all(projectId).length) return null;
  return JSON.stringify(db.prepare(`SELECT branch, anchor_sha, repository FROM project_protected_branches WHERE project_id = ?
    ORDER BY branch, ifnull(repository, ''), ifnull(anchor_sha, '')`).all(projectId));
}

/**
 * Replace the project's protected set. The caller authorizes the change, and
 * `added` holds the anchor and tip its signature covers for each branch it
 * protects, whether newly listed or listed but not in effect in the repository
 * they were read from; `repository` is that repository's identity
 * (`repositoryIdentity`), which each added row carries. Protecting a listed
 * branch keeps its other rows and drops those without an anchor that carry
 * this repository or none, which the new row makes redundant. `seen` is the
 * project's `protectionState` when the sheet opened; when the project or its
 * rows differ from it now, the change is refused in the same transaction
 * (issue 60e5e03).
 */
export function replaceProtectedBranches(db: Db, projectId: string, seen: string | null, branches: readonly string[],
  added: Readonly<Record<string, BranchAnchor>>, repository: string | null, now = Date.now()): string[] {
  const next = [...new Set(branches)].sort();
  db.transaction(() => {
    const state = protectionState(db, projectId);
    if (seen === null || state !== seen) {
      throw new ProtectionChanged(state === null
        ? "The project was removed or merged while this change was signed; review it again."
        : "The project's protection rules changed while this change was signed; review it again.");
    }
    const current = protectedBranchNames(db, projectId);
    const remove = db.prepare("DELETE FROM project_protected_branches WHERE project_id = ? AND branch = ?");
    for (const branch of current) if (!next.includes(branch)) remove.run(projectId, branch);
    const dropUnanchored = db.prepare(`DELETE FROM project_protected_branches
      WHERE project_id = ? AND branch = ? AND anchor_sha IS NULL AND (repository IS NULL OR repository = ?)`);
    const add = db.prepare(`INSERT INTO project_protected_branches (project_id, branch, anchor_sha, protected_tip_sha, repository, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`);
    for (const branch of next) {
      const rule = added[branch];
      if (!rule) {
        if (!current.has(branch)) throw new Error(`Protecting ${branch} needs its anchor and tip`);
        continue;
      }
      if (!repository) throw new Error(`Protecting ${branch} needs the repository its anchor was read from`);
      dropUnanchored.run(projectId, branch, repository);
      add.run(projectId, branch, rule.anchor, rule.tip, repository, now);
    }
    db.afterCommit(() => notifyProtectionInputsChanged("project:protected_branches"));
  })();
  return next;
}
