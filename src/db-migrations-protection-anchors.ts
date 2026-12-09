import { getDaemonLogger } from "./daemon-log.js";
import type { Db } from "./db.js";
import type { Migration } from "./db-migrations.js";
import { readBranchAnchors } from "./protection-anchors.js";

const SHA = (column: string) => `(length(${column}) IN (40, 64) AND ${column} NOT GLOB '*[^0-9a-f]*')`;

export const PROTECTED_BRANCHES_TABLE = (name: string) => `CREATE TABLE ${name} (
        project_id        TEXT NOT NULL REFERENCES ledger_projects(id) ON DELETE RESTRICT,
        branch            TEXT NOT NULL CHECK(length(branch) > 0),
        anchor_sha        TEXT CHECK(anchor_sha IS NULL OR ${SHA("anchor_sha")}),
        protected_tip_sha TEXT CHECK(protected_tip_sha IS NULL OR (anchor_sha IS NOT NULL AND ${SHA("protected_tip_sha")})),
        created_at        INTEGER NOT NULL,
        UNIQUE (project_id, branch, anchor_sha)
      )`;

export const PROTECTED_BRANCHES_UNANCHORED_INDEX =
  "CREATE UNIQUE INDEX idx_project_protected_branches_unanchored ON project_protected_branches(project_id, branch) WHERE anchor_sha IS NULL";

/**
 * Issue 2ee4a7a — a protection rule becomes (project, branch, anchor). Each
 * existing rule gets the first-parent root of its branch in each of the
 * project's registered checkouts as they are now, which is what it covers
 * today; distinct roots give distinct rows. A rule whose branch is in no
 * checkout keeps one row without an anchor. Tips are never backfilled: only a
 * signed change records what history the owner accepted.
 */
function anchorExistingRules(db: Db): void {
  db.exec(PROTECTED_BRANCHES_TABLE("project_protected_branches__v290"));
  const rules = db.prepare("SELECT project_id, branch, created_at FROM project_protected_branches ORDER BY project_id, branch")
    .all() as Array<{ project_id: string; branch: string; created_at: number }>;
  const roots = db.prepare("SELECT root FROM ledger_project_checkouts WHERE project_id = ? ORDER BY root");
  const insert = db.prepare("INSERT INTO project_protected_branches__v290 (project_id, branch, anchor_sha, created_at) VALUES (?, ?, ?, ?)");
  const outcome: Array<{ project_id: string; branch: string; anchors: string[] }> = [];
  for (const rule of rules) {
    const anchors = new Set<string>();
    for (const { root } of roots.all(rule.project_id) as Array<{ root: string }>) {
      const read = readBranchAnchors(root, [rule.branch]);
      if (read.ok) anchors.add(read.value[rule.branch]!.anchor);
    }
    for (const anchor of anchors.size ? [...anchors].sort() : [null]) insert.run(rule.project_id, rule.branch, anchor, rule.created_at);
    outcome.push({ project_id: rule.project_id, branch: rule.branch, anchors: [...anchors].sort() });
  }
  db.exec("DROP TABLE project_protected_branches");
  db.exec("ALTER TABLE project_protected_branches__v290 RENAME TO project_protected_branches");
  db.exec(PROTECTED_BRANCHES_UNANCHORED_INDEX);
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
