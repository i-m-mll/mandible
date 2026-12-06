import { exactAgentRef } from "../ambient-provider-identity.js";
import type { SessionOverview, SessionOverviewApproval, SessionOverviewIssue } from "../contracts.js";
import type { Db } from "../db.js";
import { resolveSessionRef, shortRefs } from "../entity-refs.js";
import { issueProgressByIssue } from "../ledger/issue-work-state.js";
import { armedRemindersCreatedBy } from "../managed-reminders.js";
import type { SessionAliasResolution } from "../session-liveness.js";
import {
  SESSION_DESCENDANT_COUNT_LIMIT,
  SESSION_DESCENDANT_DEPTH_LIMIT,
  sessionDescendants,
  sessionFamilyAliasIds,
  sessionForks,
  summarizeResolvedSession,
} from "../session-summary.js";
import { WORK_UNIT_HOLDERS_SQL } from "../work-unit-holders.js";
import { OVERVIEW_PROVIDERS, overviewItems, type OverviewSession } from "./items.js";

type OverviewIssueRow = Omit<SessionOverviewIssue, "work_units" | "claimed" | "children"> & {
  work_units: string;
  active: number;
};

/**
 * The issues `family` held work units for, one row each with its work units
 * nested: issues with an open or committed work unit first, then by last
 * activity, newest first.
 */
function sessionOverviewIssues(db: Db, family: readonly string[]): SessionOverviewIssue[] {
  const rows = db.prepare(`
    WITH units AS (
      SELECT ledger_issue_id AS issue_id,
             json_group_array(json_object('id', id, 'repo_id', repo_id, 'branch', branch, 'kind', kind,
               'state', state, 'created_at', created_at) ORDER BY created_at DESC, id) AS work_units,
             MAX(state IN ('open', 'committed')) AS active,
             MAX(MAX(created_at, COALESCE(activated_at, 0), COALESCE(last_commit_at, 0), COALESCE(resolved_at, 0))) AS active_at,
             MIN(created_at) AS created_at
        FROM work_units
       WHERE ledger_issue_id IS NOT NULL
         AND id IN (SELECT work_unit_id FROM (${WORK_UNIT_HOLDERS_SQL}) WHERE session_key IN (SELECT value FROM json_each(?1)))
       GROUP BY ledger_issue_id
    )
    SELECT i.id AS issue_id, i.short_id, i.title, i.kind, i.status, i.resolution,
           u.created_at, u.work_units, u.active
      FROM units u
      JOIN ledger_issues i ON i.id = u.issue_id AND i.deleted_at IS NULL
     ORDER BY u.active DESC, u.active_at DESC, i.short_id ASC
  `).all(JSON.stringify(family)) as OverviewIssueRow[];
  const progress = issueProgressByIssue(db, rows.map((row) => row.issue_id));
  return rows.map(({ active: _active, ...row }) => ({
    ...row,
    ...progress.get(row.issue_id)!,
    work_units: JSON.parse(row.work_units) as SessionOverviewIssue["work_units"],
  }));
}

/** Requests awaiting the user's approval whose responsible agent is one of `family`, oldest first. */
function sessionOverviewApprovals(db: Db, family: readonly string[]): SessionOverviewApproval[] {
  const rows = db.prepare(`
    SELECT * FROM (
      SELECT r.id AS request_id, r.type, r.title, r.created_at,
             CASE WHEN r.custody_work_unit_id IS NOT NULL THEN w.responsibility_session_id
                  ELSE rr.responsibility_session_id END AS holder
        FROM requests r
        LEFT JOIN work_units w ON w.id = r.custody_work_unit_id
        LEFT JOIN request_responsibility rr ON rr.request_id = r.id
       WHERE r.status = 'pending' AND COALESCE(r.approval_required, 1) = 1
    ) WHERE holder IN (SELECT value FROM json_each(?))
     ORDER BY created_at, request_id
  `).all(JSON.stringify(family)) as Array<Omit<SessionOverviewApproval, "short_id" | "responsibility_session_id"> & { holder: string }>;
  const shorts = shortRefs(db, "request", rows.map((row) => ({ id: row.request_id })));
  return rows.map(({ holder, ...row }, index) => ({ ...row, short_id: shorts[index], responsibility_session_id: holder }));
}

/** The session whose items an overview shows, when the resolved session is one items can be keyed on. */
export function overviewSessionOfResolution(resolution: SessionAliasResolution): OverviewSession | null {
  const provider = OVERVIEW_PROVIDERS.find((known) => known === resolution.provider);
  return provider && resolution.provider_session_id ? { provider, provider_session_id: resolution.provider_session_id } : null;
}

/** The overview page of a session: its id shortened to the 8 characters the app routes use, where those name it alone. */
export function sessionOverviewUrl(db: Db, publicOrigin: string, resolution: SessionAliasResolution, sessionId: string): string {
  const short = sessionId.slice(0, 8);
  const resolved = short.length < sessionId.length ? resolveSessionRef(db, short) : null;
  const ref = resolved?.status === "resolved" && resolved.resolution.provider_session_id === resolution.provider_session_id
    ? short : sessionId;
  return `${publicOrigin.replace(/\/$/, "")}/overview?session=${encodeURIComponent(ref)}`;
}

export function sessionOverview(db: Db, resolution: SessionAliasResolution, publicOrigin: string): SessionOverview {
  const session = summarizeResolvedSession(db, resolution);
  const children = sessionDescendants(db, session.id);
  const family = sessionFamilyAliasIds(resolution, children.items);
  const familyRefs = new Set(family);
  const itemSession = overviewSessionOfResolution(resolution);

  return {
    as_of: Date.now(),
    status: "resolved",
    session,
    url: sessionOverviewUrl(db, publicOrigin, resolution, resolution.provider_session_id ?? session.id),
    items: itemSession ? overviewItems(db, itemSession) : [],
    approvals: sessionOverviewApprovals(db, family),
    reminders: armedRemindersCreatedBy(db, (origin) => {
      const ref = exactAgentRef(origin);
      return ref !== null && familyRefs.has(ref);
    }),
    children: {
      items: children.items,
      truncated: children.truncated,
      depth_limit: SESSION_DESCENDANT_DEPTH_LIMIT,
      count_limit: SESSION_DESCENDANT_COUNT_LIMIT,
    },
    issues: { items: sessionOverviewIssues(db, family) },
    forks: { items: sessionForks(db, session) },
  };
}
