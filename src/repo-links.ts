import type { AuthRequestStatus, AuthRequestType, IssueStateFacts, LivenessState } from "./contracts.js";
import type { Db } from "./db.js";
import { displayIssueId } from "./ledger/issue-graph.js";
import { projectRouteRef } from "./ledger/issue-detail.js";
import { issueProgressByIssue } from "./ledger/issue-work-state.js";
import { summarizeSessionKey } from "./session-summary.js";

export type RepoLinkedIssue = IssueStateFacts & {
  id: string;
  display_id: string;
  /** The `<project>` of a `<project>/<id>` ref to this issue. */
  project_ref: string;
  title: string;
};

export interface RepoLinkedAuthRequest {
  id: string;
  title: string;
  type: AuthRequestType;
  status: AuthRequestStatus;
}

export interface RepoLinkedSession {
  id: string;
  title: string | null;
  liveness: LivenessState;
}

/** What the work units of one scanned branch join it to, each list deduplicated and newest first. */
export interface RepoBranchLinks {
  repo_id: string;
  branch: string;
  issues: RepoLinkedIssue[];
  auth_requests: RepoLinkedAuthRequest[];
  sessions: RepoLinkedSession[];
}

interface WorkUnitRow {
  repo_id: string;
  branch: string;
  ledger_issue_id: string | null;
  auth_request_id: string | null;
  assigned_session_id: string | null;
}

/** The links of every scanned branch that has at least one work unit. */
export function listRepoBranchLinks(db: Db): RepoBranchLinks[] {
  const units = db.prepare(
    `SELECT wu.repo_id, wu.branch, wu.ledger_issue_id, wu.auth_request_id, wu.assigned_session_id
       FROM work_units wu
      WHERE wu.branch IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM work_repos wr JOIN branches b ON b.repo_root = wr.root
           WHERE wr.id = wu.repo_id AND b.branch = wu.branch
        )
      ORDER BY wu.created_at DESC, wu.id DESC`,
  ).all() as WorkUnitRow[];

  const issues = issuesById(db, units.flatMap((unit) => unit.ledger_issue_id ?? []));
  const authRequests = authRequestsById(db, units.flatMap((unit) => unit.auth_request_id ?? []));
  const sessions = new Map<string, RepoLinkedSession>();
  const session = (key: string): RepoLinkedSession => {
    let summary = sessions.get(key);
    if (!summary) {
      const { id, title, liveness } = summarizeSessionKey(db, key);
      summary = { id, title, liveness };
      sessions.set(key, summary);
    }
    return summary;
  };

  const byBranch = new Map<string, RepoBranchLinks>();
  for (const unit of units) {
    const key = `${unit.repo_id}\u0000${unit.branch}`;
    let links = byBranch.get(key);
    if (!links) {
      links = { repo_id: unit.repo_id, branch: unit.branch, issues: [], auth_requests: [], sessions: [] };
      byBranch.set(key, links);
    }
    appendUnique(links.issues, unit.ledger_issue_id && issues.get(unit.ledger_issue_id));
    appendUnique(links.auth_requests, unit.auth_request_id && authRequests.get(unit.auth_request_id));
    appendUnique(links.sessions, unit.assigned_session_id && session(unit.assigned_session_id));
  }
  return [...byBranch.values()];
}

function appendUnique<T extends { id: string }>(list: T[], item: T | null | undefined | ""): void {
  if (item && !list.some((existing) => existing.id === item.id)) list.push(item);
}

function issuesById(db: Db, ids: readonly string[]): Map<string, RepoLinkedIssue> {
  const unique = [...new Set(ids)];
  const rows = db.prepare(
    `SELECT id, short_id, project_id, title, status, resolution
       FROM ledger_issues
      WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL`,
  ).all(JSON.stringify(unique)) as Array<{
    id: string; short_id: string | null; project_id: string; title: string;
    status: RepoLinkedIssue["status"]; resolution: RepoLinkedIssue["resolution"];
  }>;
  const progress = issueProgressByIssue(db, rows.map((row) => row.id));
  const projectRefs = new Map<string, string>();
  const projectRef = (projectId: string): string => {
    let ref = projectRefs.get(projectId);
    if (ref === undefined) {
      ref = projectRouteRef(db, projectId);
      projectRefs.set(projectId, ref);
    }
    return ref;
  };
  return new Map(rows.map((row) => [row.id, {
    id: row.id,
    display_id: displayIssueId(row),
    project_ref: projectRef(row.project_id),
    title: row.title,
    status: row.status,
    resolution: row.resolution,
    ...progress.get(row.id)!,
  }]));
}

function authRequestsById(db: Db, ids: readonly string[]): Map<string, RepoLinkedAuthRequest> {
  const rows = db.prepare(
    `SELECT id, title, type, status FROM auth_requests WHERE id IN (SELECT value FROM json_each(?))`,
  ).all(JSON.stringify([...new Set(ids)])) as RepoLinkedAuthRequest[];
  return new Map(rows.map((row) => [row.id, row]));
}
