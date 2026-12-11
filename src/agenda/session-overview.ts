import { exactAgentRef, parseExactAgentRef } from "../ambient-provider-identity.js";
import type { ManagedReminder, SessionOverview, SessionOverviewApproval, SessionOverviewIssue } from "../contracts.js";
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
import { workUnitsHeldBySql } from "../work-unit-holders.js";
import { AGENDA_PROVIDERS, type AgendaSession } from "../contracts.js";
import { agendaView, sessionAgendaId } from "./agendas.js";
import { agendaItems } from "./items.js";

/**
 * The family's ids and the prefixes of its Claude sessions' exact refs. A Claude subagent's ref extends its session's
 * prefix, so the family holds what any of its subagents holds, including one whose transcript is not yet indexed.
 */
export type Family = { ids: readonly string[]; prefixes: readonly string[] };

function overviewFamily(ids: readonly string[]): Family {
  const prefixes = ids.flatMap((id) => {
    const identity = parseExactAgentRef(id);
    return identity?.provider === "claude" && identity.agent_id === identity.session_id ? [id.slice(0, id.lastIndexOf(":") + 1)] : [];
  });
  return { ids, prefixes };
}

/** SQL true when `column` is a key the family holds under; binds ?1 to the family's ids and ?2 to its prefixes. */
const heldByFamily = (column: string) => `(${column} IN (SELECT value FROM json_each(?1))
  OR EXISTS (SELECT 1 FROM json_each(?2) prefix WHERE substr(${column}, 1, length(prefix.value)) = prefix.value))`;

const familyHolds = (family: Family, key: string) =>
  family.ids.includes(key) || family.prefixes.some((prefix) => key.startsWith(prefix));

const familyParams = (family: Family) => [JSON.stringify(family.ids), JSON.stringify(family.prefixes)];

type OverviewIssueRow = Omit<SessionOverviewIssue, "work_units" | "claimed" | "children"> & {
  work_units: string;
  active: number;
};

/**
 * The issues `family` held work units for, one row each with its work units
 * nested: issues with an open or committed work unit first, then by last
 * activity, newest first.
 */
function sessionOverviewIssues(db: Db, family: Family): SessionOverviewIssue[] {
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
         AND id IN (${workUnitsHeldBySql("?1", "?2")})
       GROUP BY ledger_issue_id
    )
    SELECT i.id AS issue_id, i.short_id, i.title, i.kind, i.status, i.resolution,
           u.created_at, u.work_units, u.active
      FROM units u
      JOIN ledger_issues i ON i.id = u.issue_id AND i.deleted_at IS NULL
     ORDER BY u.active DESC, u.active_at DESC, i.short_id ASC
  `).all(...familyParams(family)) as OverviewIssueRow[];
  const progress = issueProgressByIssue(db, rows.map((row) => row.issue_id));
  return rows.map(({ active: _active, ...row }) => ({
    ...row,
    ...progress.get(row.issue_id)!,
    work_units: JSON.parse(row.work_units) as SessionOverviewIssue["work_units"],
  }));
}

/** Requests awaiting the user's approval whose responsible agent is one of `family`, or anyone's without one, oldest first. */
export function awaitingApprovals(db: Db, family: Family | null): SessionOverviewApproval[] {
  const rows = db.prepare(`
    SELECT * FROM (
      SELECT r.id AS request_id, r.type, r.title, r.created_at,
             CASE WHEN r.custody_work_unit_id IS NOT NULL THEN w.responsibility_session_id
                  ELSE rr.responsibility_session_id END AS holder
        FROM requests r
        LEFT JOIN work_units w ON w.id = r.custody_work_unit_id
        LEFT JOIN request_responsibility rr ON rr.request_id = r.id
       WHERE r.status = 'pending' AND COALESCE(r.approval_required, 1) = 1
    ) WHERE ${family ? heldByFamily("holder") : "1"}
     ORDER BY created_at, request_id
  `).all(...(family ? familyParams(family) : [])) as Array<Omit<SessionOverviewApproval, "short_id" | "responsibility_session_id"> & { holder: string }>;
  const shorts = shortRefs(db, "request", rows.map((row) => ({ id: row.request_id })));
  return rows.map(({ holder, ...row }, index) => ({ ...row, short_id: shorts[index], responsibility_session_id: holder }));
}

/** Armed reminders created by one of `family`, or anyone's without one. */
export function armedReminders(db: Db, family: Family | null): ManagedReminder[] {
  return armedRemindersCreatedBy(db, (origin) => {
    if (!family) return true;
    const ref = exactAgentRef(origin);
    return ref !== null && familyHolds(family, ref);
  });
}

/** The session and its descendants, by every id their rows are held under. */
export function sessionFamily(db: Db, resolution: SessionAliasResolution): Family {
  return overviewFamily(sessionFamilyAliasIds(resolution, sessionDescendants(db, summarizeResolvedSession(db, resolution)).items));
}

/** The agenda session of a resolved session, when it is of a provider agendas are kept for. */
export function agendaSessionOfResolution(resolution: SessionAliasResolution): AgendaSession | null {
  const provider = AGENDA_PROVIDERS.find((known) => known === resolution.provider);
  return provider && resolution.provider_session_id ? { provider, provider_session_id: resolution.provider_session_id } : null;
}

/**
 * The agenda page of a session, `sessionId` naming it and `providerSessionId` its provider session: the id shortened
 * to the 8 characters the app routes use, where those name it alone.
 */
export function sessionOverviewUrl(db: Db, publicOrigin: string, sessionId: string, providerSessionId: string | null): string {
  const short = sessionId.slice(0, 8);
  const resolved = short.length < sessionId.length ? resolveSessionRef(db, short) : null;
  const ref = resolved?.status === "resolved" && resolved.resolution.provider_session_id === providerSessionId
    ? short : sessionId;
  return `${publicOrigin.replace(/\/$/, "")}/agenda?session=${encodeURIComponent(ref)}`;
}

/** The agenda page of an agenda session. */
export const sessionAgendaUrl = (db: Db, publicOrigin: string, session: AgendaSession): string =>
  sessionOverviewUrl(db, publicOrigin, session.provider_session_id, session.provider_session_id);

export function sessionOverview(db: Db, resolution: SessionAliasResolution, publicOrigin: string): SessionOverview {
  const session = summarizeResolvedSession(db, resolution);
  const children = sessionDescendants(db, session);
  const family = overviewFamily(sessionFamilyAliasIds(resolution, children.items));
  const agendaSession = agendaSessionOfResolution(resolution);
  const agendaId = agendaSession && sessionAgendaId(db, agendaSession);

  return {
    as_of: Date.now(),
    status: "resolved",
    session,
    url: sessionOverviewUrl(db, publicOrigin, resolution.provider_session_id ?? session.id, resolution.provider_session_id),
    agenda: agendaId ? agendaView(db, agendaId) : null,
    items: agendaId ? agendaItems(db, agendaId) : [],
    approvals: awaitingApprovals(db, family),
    reminders: armedReminders(db, family),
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
