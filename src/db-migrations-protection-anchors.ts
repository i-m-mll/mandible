import { getDaemonLogger } from "./daemon-log.js";
import type { Db } from "./db.js";
import type { Migration } from "./db-migrations.js";
import { readBranchAnchors, repositoryIdentity } from "./protection-anchors.js";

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

/**
 * Issues 2ee4a7a, 60e5e03 — a protection rule becomes (project, branch,
 * repository, anchor). Each existing rule gets one row per registered checkout
 * of its project as they are now, which is what it covers today: the
 * checkout's Git common directory and the first-parent root of its branch
 * there, or no anchor when the branch cannot be read. A checkout Git cannot
 * name gives no row. A rule with no row keeps one with neither. Tips are never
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
      const repository = repositoryIdentity(root);
      const read = repository === null ? null : readBranchAnchors(root, [rule.branch]);
      const anchor = read?.ok ? read.value[rule.branch]!.anchor : null;
      rows.push({ root, repository, anchor });
      if (repository === null || written.has(`${repository}\n${anchor}`)) continue;
      written.add(`${repository}\n${anchor}`);
      insert.run(rule.project_id, rule.branch, anchor, repository, rule.created_at);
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
