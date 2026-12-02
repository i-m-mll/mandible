import type { Db } from "./db.js";
import { notifyProtectionInputsChanged } from "./protection-inputs.js";

/**
 * Issue c98cd80 — a branch is protected exactly when its project lists it.
 * Every checkout of the project inherits the set; a new project has none.
 */
export const PROJECT_PROTECTED_BRANCHES_SCHEMA_SQL: readonly string[] = [
  `CREATE TABLE project_protected_branches (
        project_id TEXT NOT NULL REFERENCES ledger_projects(id) ON DELETE RESTRICT,
        branch     TEXT NOT NULL CHECK(length(branch) > 0),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, branch)
      )`,
];

interface Reader {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

/** The project's protected branch names. */
export function protectedBranchNames(db: Reader, projectId: string): Set<string> {
  const rows = db.prepare("SELECT branch FROM project_protected_branches WHERE project_id = ? ORDER BY branch").all(projectId) as Array<{ branch: string }>;
  return new Set(rows.map((row) => row.branch));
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

/** Replace the project's protected set. The caller authorizes the change. */
export function replaceProtectedBranches(db: Db, projectId: string, branches: readonly string[], now = Date.now()): string[] {
  const next = [...new Set(branches)].sort();
  db.transaction(() => {
    const keep = db.prepare("SELECT branch FROM project_protected_branches WHERE project_id = ?").all(projectId) as Array<{ branch: string }>;
    const remove = db.prepare("DELETE FROM project_protected_branches WHERE project_id = ? AND branch = ?");
    for (const { branch } of keep) if (!next.includes(branch)) remove.run(projectId, branch);
    const add = db.prepare("INSERT OR IGNORE INTO project_protected_branches (project_id, branch, created_at) VALUES (?, ?, ?)");
    for (const branch of next) add.run(projectId, branch, now);
    db.afterCommit(() => notifyProtectionInputsChanged("project:protected_branches"));
  })();
  return next;
}
