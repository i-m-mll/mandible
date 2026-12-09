import { getDaemonLogger } from "./daemon-log.js";
import type { Db } from "./db.js";
import type { Migration } from "./db-migrations.js";
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { readBranchAnchors, runGit } from "./protection-anchors.js";

const SHA = (column: string) => `(length(${column}) IN (40, 64) AND ${column} NOT GLOB '*[^0-9a-f]*')`;

export const PROTECTED_BRANCHES_TABLE = (name: string) => `CREATE TABLE ${name} (
        project_id        TEXT NOT NULL REFERENCES ledger_projects(id) ON DELETE RESTRICT,
        branch            TEXT NOT NULL CHECK(length(branch) > 0),
        anchor_sha        TEXT CHECK(anchor_sha IS NULL OR ${SHA("anchor_sha")}),
        protected_tip_sha TEXT CHECK(protected_tip_sha IS NULL OR (anchor_sha IS NOT NULL AND ${SHA("protected_tip_sha")})),
        repository        TEXT CHECK(repository IS NULL OR substr(repository, 1, 1) = '/'),
        created_at        INTEGER NOT NULL
      )`;

/** One row per project, branch, repository and anchor; a missing repository or anchor is one value. */
export const PROTECTED_BRANCHES_RULE_INDEX = `CREATE UNIQUE INDEX idx_project_protected_branches_rule
  ON project_protected_branches(project_id, branch, ifnull(repository, ''), ifnull(anchor_sha, ''))`;

function realpathOrNull(file: string): string | null {
  try {
    return realpathSync.native(file);
  } catch {
    return null;
  }
}

/**
 * The row a registered checkout gives a rule for `branch`, or null.
 *
 * - Git names it and the root is its toplevel, or the root is a bare
 *   repository's Git directory: the repository's common directory, and the
 *   branch's first-parent root there or no anchor.
 * - Git names a repository whose toplevel is elsewhere (a root registered
 *   below its toplevel, or a stale root inside another repository): that
 *   repository with no anchor, so the branch there stays gated and no
 *   unsigned anchor reaches the hook.
 * - Git cannot name it but the root holds a `.git` directory (a
 *   `safe.directory` refusal, a timeout): that directory, with no anchor.
 * - Git cannot name it and `.git` is not a directory (a linked worktree or a
 *   submodule), or the root does not exist: no row, since its repository
 *   cannot be known without Git.
 */
function checkoutRow(root: string, branch: string): { repository: string; anchor: string | null } | null {
  if (!existsSync(root)) return null;
  const named = runGit(root, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir", "--is-bare-repository"]);
  if (named.kind === "exit" && named.code === 0) {
    const [common, gitDir, bare] = named.stdout.split("\n");
    const repository = common ? realpathOrNull(common) : null;
    if (repository === null) return null;
    const here = realpathOrNull(root);
    const own = bare === "true"
      ? realpathOrNull(gitDir ?? "") === here
      : ((toplevel) => toplevel.kind === "exit" && toplevel.code === 0 && realpathOrNull(toplevel.stdout.trim()) === here)(runGit(root, ["rev-parse", "--show-toplevel"]));
    if (!own) return { repository, anchor: null };
    const read = readBranchAnchors(root, [branch]);
    return { repository, anchor: read.ok ? read.value[branch]!.anchor : null };
  }
  const dotGit = path.join(root, ".git");
  const repository = statSync(dotGit, { throwIfNoEntry: false })?.isDirectory() ? realpathOrNull(dotGit) : null;
  return repository === null ? null : { repository, anchor: null };
}

/**
 * Issues 2ee4a7a, 60e5e03 — a protection rule becomes (project, branch,
 * repository, anchor). Each existing rule gets one row per registered checkout
 * of its project as they are now, which is what it covers today
 * (`checkoutRow`). A rule with no row keeps one with neither. Tips are never
 * backfilled: only a signed change records what history the owner accepted.
 */
function anchorExistingRules(db: Db): void {
  db.exec(PROTECTED_BRANCHES_TABLE("project_protected_branches__v290"));
  const rules = db.prepare("SELECT project_id, branch, created_at FROM project_protected_branches ORDER BY project_id, branch")
    .all() as Array<{ project_id: string; branch: string; created_at: number }>;
  const roots = db.prepare("SELECT root FROM ledger_project_checkouts WHERE project_id = ? ORDER BY root");
  const insert = db.prepare(`INSERT INTO project_protected_branches__v290 (project_id, branch, anchor_sha, repository, created_at)
    VALUES (?, ?, ?, ?, ?)`);
  const outcome: Array<{ project_id: string; branch: string; rows: Array<{ root: string; repository: string | null; anchor: string | null }> }> = [];
  for (const rule of rules) {
    const rows: Array<{ root: string; repository: string | null; anchor: string | null }> = [];
    const written = new Set<string>();
    for (const { root } of roots.all(rule.project_id) as Array<{ root: string }>) {
      const row = checkoutRow(root, rule.branch);
      rows.push({ root, repository: row?.repository ?? null, anchor: row?.anchor ?? null });
      if (row === null || written.has(`${row.repository}\n${row.anchor}`)) continue;
      written.add(`${row.repository}\n${row.anchor}`);
      insert.run(rule.project_id, rule.branch, row.anchor, row.repository, rule.created_at);
    }
    if (written.size === 0) insert.run(rule.project_id, rule.branch, null, null, rule.created_at);
    outcome.push({ project_id: rule.project_id, branch: rule.branch, rows });
  }
  db.exec("DROP TABLE project_protected_branches");
  db.exec("ALTER TABLE project_protected_branches__v290 RENAME TO project_protected_branches");
  db.exec(PROTECTED_BRANCHES_RULE_INDEX);
  if (outcome.length) getDaemonLogger()("info", "protected_branch_anchors_backfilled", { subsystem: "protection", rules: outcome });
}

export const PROTECTION_ANCHOR_MIGRATIONS: readonly Migration[] = [
  {
    version: 290,
    name: "protected_branch_anchors",
    backup: "protected-branch-anchors",
    statements: [],
    apply: anchorExistingRules,
  },
];
