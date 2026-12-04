import type { Db } from "../db.js";
import { createLedgerId } from "./ids.js";

/**
 * Repair of the issues that carry kind `maintenance` into the rule that each
 * project has exactly one, open for the project's lifetime (issue 2115ad5).
 * Migration v281 applies it; `scripts/maintenance-issue-plan.ts` prints the
 * same plan for any ledger file without writing.
 *
 * A project's log is the oldest of its maintenance issues titled as a log; it
 * is reopened if closed. Its later logs become closed trackers, duplicates of
 * it. Every other maintenance issue is a deliverable and becomes a feature.
 */

const LOG_TITLES = ["repo maintenance", "maintenance"];

export type MaintenanceIssueChange =
  | { change: "reopen_log" }
  | { change: "duplicate_log"; of: string }
  | { change: "feature" };

export type MaintenanceIssueRepairRow = MaintenanceIssueChange & {
  project: string;
  issue: string;
  issue_id: string;
  title: string;
  status: string;
};

export interface MaintenanceIssueRepairPlan {
  /** Every issue the repair changes, grouped by project key, oldest first. */
  rows: MaintenanceIssueRepairRow[];
  /** Per project, the issue kept as its log; projects without one get it on first use. */
  logs: Array<{ project: string; issue: string; issue_id: string }>;
}

interface Candidate {
  id: string;
  short_id: string;
  title: string;
  status: string;
  project_id: string;
  project: string;
}

export function planMaintenanceIssueRepair(db: Db): MaintenanceIssueRepairPlan {
  const candidates = db.prepare(
    `SELECT i.id, i.short_id, i.title, i.status, i.project_id, p.project_key AS project
       FROM ledger_issues i JOIN ledger_projects p ON p.id = i.project_id
      WHERE i.kind = 'maintenance' AND i.deleted_at IS NULL
      ORDER BY p.project_key, i.created_at, i.id`,
  ).all() as Candidate[];
  const rows: MaintenanceIssueRepairRow[] = [];
  const logs: MaintenanceIssueRepairPlan["logs"] = [];
  const kept = new Map<string, Candidate>();
  for (const issue of candidates) {
    const row = { project: issue.project, issue: issue.short_id, issue_id: issue.id, title: issue.title, status: issue.status };
    if (!LOG_TITLES.includes(issue.title.trim().toLowerCase())) {
      rows.push({ ...row, change: "feature" });
      continue;
    }
    const log = kept.get(issue.project_id);
    if (log) {
      rows.push({ ...row, change: "duplicate_log", of: log.short_id });
      continue;
    }
    kept.set(issue.project_id, issue);
    logs.push({ project: issue.project, issue: issue.short_id, issue_id: issue.id });
    if (issue.status !== "open") rows.push({ ...row, change: "reopen_log" });
  }
  return { rows, logs };
}

export function applyMaintenanceIssueRepair(db: Db, plan: MaintenanceIssueRepairPlan, now: number = Date.now()): void {
  const logOf = new Map(plan.logs.map((log) => [log.issue, log.issue_id]));
  const project = db.prepare("SELECT project_id FROM ledger_issues WHERE id = ?");
  const projectOf = (id: string) => (project.get(id) as { project_id: string }).project_id;
  const reopen = db.prepare(
    "UPDATE ledger_issues SET status = 'open', resolution = NULL, closed_at = NULL, updated_at = ? WHERE id = ?",
  );
  const duplicate = db.prepare(
    `UPDATE ledger_issues SET kind = 'tracker', status = 'closed', resolution = 'duplicate',
       closed_at = coalesce(closed_at, ?), remainder = NULL, remainder_set_at = NULL, updated_at = ? WHERE id = ?`,
  );
  const link = db.prepare(
    `INSERT INTO ledger_relationship_edges (
       id, source_entity_type, source_entity_id, source_project_id, source_issue_id,
       target_entity_type, target_entity_id, target_project_id, target_issue_id,
       link_type, provenance, note, action_id, actor_type, source, created_at, updated_at
     ) VALUES (?, 'issue', ?, ?, ?, 'issue', ?, ?, ?, 'duplicate_of', 'system', NULL, ?, 'system', 'system', ?, ?)
     ON CONFLICT(source_entity_type, source_entity_id, target_entity_type, target_entity_id, link_type)
     DO UPDATE SET deleted_at = NULL, updated_at = excluded.updated_at`,
  );
  const feature = db.prepare("UPDATE ledger_issues SET kind = 'feature' WHERE id = ?");
  for (const row of plan.rows) {
    switch (row.change) {
      case "reopen_log":
        reopen.run(now, row.issue_id);
        break;
      case "duplicate_log": {
        const target = logOf.get(row.of)!;
        duplicate.run(now, now, row.issue_id);
        const id = createLedgerId("edge", { now });
        link.run(id, row.issue_id, projectOf(row.issue_id), row.issue_id, target, projectOf(target), target, id, now, now);
        break;
      }
      case "feature":
        feature.run(row.issue_id);
        break;
    }
  }
}

const CHANGE_LABELS: Record<MaintenanceIssueChange["change"], string> = {
  reopen_log: "reopen as the log",
  duplicate_log: "close as a duplicate tracker of",
  feature: "kind feature",
};

export function formatMaintenanceIssueRepairPlan(plan: MaintenanceIssueRepairPlan): string {
  const lines: string[] = [];
  const projects = [...new Set([...plan.logs.map((log) => log.project), ...plan.rows.map((row) => row.project)])].sort();
  for (const project of projects) {
    const log = plan.logs.find((entry) => entry.project === project);
    const rows = plan.rows.filter((row) => row.project === project);
    lines.push(`${project}: log ${log ? log.issue : "none (created on first use)"}; ${rows.length} change${rows.length === 1 ? "" : "s"}`);
    for (const row of rows) {
      const change = row.change === "duplicate_log" ? `${CHANGE_LABELS[row.change]} ${row.of}` : CHANGE_LABELS[row.change];
      lines.push(`  ${row.issue}\t${row.status}\t${change}\t${row.title}`);
    }
  }
  const counts = Object.keys(CHANGE_LABELS).map((change) =>
    `${change}=${plan.rows.filter((row) => row.change === change).length}`);
  lines.push(`total: ${plan.rows.length} issues in ${projects.length} projects (${counts.join(", ")}); ${plan.logs.length} logs kept`);
  return lines.join("\n");
}
