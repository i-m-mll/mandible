import { parseExactAgentRef } from "../ambient-provider-identity.js";
import { responsibilityActor } from "../responsibility.js";
import { getDb } from "../db.js";
import { resolveId, resolveSessionRef } from "../entity-refs.js";
import { navigateToSession } from "../navigate.js";
import {
  readPidStarts,
  SessionRegistry,
  type ChildSessionInput,
  type SessionInput,
  type SessionListOptions,
  type SessionUpdate,
} from "../registry.js";
import type { ResponseLike, RouteRegistrar } from "../server.js";
import type { SessionStatus } from "../types.js";
import { checkSessionIdentity } from "../identity/session-mismatch.js";
import type { Db } from "../db.js";
import {
  resolveSessionAlias,
  type SessionAliasResolution,
} from "../session-liveness.js";
import {
  SESSION_DESCENDANT_COUNT_LIMIT,
  SESSION_DESCENDANT_DEPTH_LIMIT,
  sessionDescendants,
  sessionFamilyAliasIds,
  sessionForks,
  summarizeResolvedSession,
} from "../session-summary.js";
import { readBody, sendJson } from "./http.js";
import { issueProgressByIssue } from "../ledger/issue-work-state.js";
import type { SessionOverview, SessionOverviewIssue } from "../contracts.js";
import { WORK_UNIT_HOLDERS_SQL } from "../work-unit-holders.js";

function parseStatus(value: string | undefined): SessionStatus | undefined {
  if (value === "active" || value === "ended" || value === "dead") {
    return value;
  }
  return undefined;
}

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

function sessionOverview(db: Db, resolution: SessionAliasResolution): SessionOverview {
  const session = summarizeResolvedSession(db, resolution);
  const children = sessionDescendants(db, session.id);
  const issues = sessionOverviewIssues(db, sessionFamilyAliasIds(resolution, children.items));

  return {
    as_of: Date.now(),
    status: "resolved",
    session,
    children: {
      items: children.items,
      truncated: children.truncated,
      depth_limit: SESSION_DESCENDANT_DEPTH_LIMIT,
      count_limit: SESSION_DESCENDANT_COUNT_LIMIT,
    },
    issues: { items: issues },
    forks: { items: sessionForks(db, session) },
  };
}

// Bug: caa157e — resolve session ID prefix, returning resolved ID or sending error response
function resolveSessionId(id: string, res: ResponseLike): string | null {
  if (parseExactAgentRef(id)) {
    const resolution = resolveSessionAlias(getDb(), id);
    if (resolution?.mandible_session_id) return resolution.mandible_session_id;
    sendJson(res, 404, { error: "Session process not found" });
    return null;
  }
  const resolved = resolveId(getDb(), "session_row", id);
  if (resolved.ok) {
    return resolved.id;
  }
  if (resolved.error === "ambiguous") {
    sendJson(res, 409, {
      error: `Ambiguous prefix '${id}' names more than one session (${resolved.matches.join(", ")}); pass a longer prefix.`
    });
  } else {
    sendJson(res, 404, { error: "Session not found" });
  }
  return null;
}

export function registerSessionRoutes(
  server: RouteRegistrar,
  registry: SessionRegistry = new SessionRegistry(getDb()),
): void {
  server.post("/api/sessions/register", async (req, res) => {
    const payload = readBody<SessionInput>(req);
    if (!payload.id || !payload.app) {
      sendJson(res, 400, { error: "Missing id or app" });
      return;
    }
    // The daemon reads the pid's start itself, off the event loop, so the
    // registered process identity can tell a reused pid from the original. A
    // client's `pid_start` is `lstart` text in the client's locale and time
    // zone, so older clients' values are ignored. When ps cannot be read, a
    // re-registration of the same pid keeps the start already recorded.
    let pidStart: string | null | undefined;
    if (payload.pid) {
      const observation = await readPidStarts([payload.pid]);
      if (observation.ok) pidStart = observation.starts.get(payload.pid) ?? null;
      else {
        const existing = registry.getSession(payload.id);
        pidStart = existing?.pid === payload.pid ? existing.pid_start : null;
      }
    } else if (payload.pid !== undefined) pidStart = null;
    const session = registry.registerSession({ ...payload, pid_start: pidStart });
    // Issue 499c148 — the row now exists, so its bindings can be compared with
    // the authenticated client. The warning rides the registration response so
    // the connecting agent learns about a misconfigured token immediately
    // instead of at end-of-day request submission.
    const identityWarning = checkSessionIdentity(getDb(), session.id, req.client_identity);
    sendJson(res, 200, { ...session, identity_warning: identityWarning });
  }, { operation: { id: "post:/api/sessions/register", effects: ["process:external"], requestSchema: null, reportingCategory: "sessions" }, fileRpc: "allow" });

  server.patch("/api/sessions/:id", (req, res) => {
    const rawId = req.params.id;
    if (!rawId) {
      sendJson(res, 400, { error: "Missing session id" });
      return;
    }
    const payload = readBody<SessionUpdate>(req);
    if (Object.hasOwn(payload, "status") && refuseChildProcessScope(req, res)) return;
    const id = resolveSessionId(rawId, res);
    if (!id) return;
    const updated = registry.updateSession(id, payload);
    if (!updated) {
      sendJson(res, 404, { error: "Session not found" });
      return;
    }
    sendJson(res, 200, updated);
  }, { operation: { id: "patch:/api/sessions/:id", effects: ["process:external"], requestSchema: null, reportingCategory: "sessions" }, fileRpc: "allow" });

  server.patch("/api/sessions/:id/end", (req, res) => {
    if (refuseChildProcessScope(req, res)) return;
    const rawId = req.params.id;
    if (!rawId) {
      sendJson(res, 400, { error: "Missing session id" });
      return;
    }
    const id = resolveSessionId(rawId, res);
    if (!id) return;
    const payload = readBody<{ status?: SessionStatus }>(req);
    const status = payload.status ?? "ended";
    const ended = registry.endSession(id, status);
    if (!ended) {
      sendJson(res, 404, { error: "Session not found" });
      return;
    }
    sendJson(res, 200, ended);
  }, { operation: { id: "patch:/api/sessions/:id/end", effects: ["process:external"], requestSchema: null, reportingCategory: "sessions" }, fileRpc: "allow" });

  server.post("/api/sessions/:id/children", (req, res) => {
    const parentId = req.params.id;
    if (!parentId) {
      sendJson(res, 400, { error: "Missing parent id" });
      return;
    }
    const payload = readBody<ChildSessionInput>(req);
    const child = registry.registerChildSession(parentId, payload);
    if (!child) {
      sendJson(res, 404, { error: "Parent not found" });
      return;
    }
    sendJson(res, 200, child);
  }, { operation: { id: "post:/api/sessions/:id/children", effects: ["process:external"], requestSchema: null, reportingCategory: "sessions" }, fileRpc: "deny" });

  server.patch("/api/sessions/:id/children/:childId", (req, res) => {
    const parentId = req.params.id;
    const childId = req.params.childId;
    if (!parentId || !childId) {
      sendJson(res, 400, { error: "Missing parent or child id" });
      return;
    }
    const payload = readBody<{ status?: SessionStatus }>(req);
    const status = payload.status ?? "ended";
    const updated = registry.updateChildStatus(parentId, childId, status);
    if (!updated) {
      sendJson(res, 404, { error: "Child not found" });
      return;
    }
    sendJson(res, 200, updated);
  }, { operation: { id: "patch:/api/sessions/:id/children/:childId", effects: ["process:external"], requestSchema: null, reportingCategory: "sessions" }, fileRpc: "deny" });

  server.get("/api/sessions", (req, res) => {
    const query = req.query ?? {};
    const options: SessionListOptions = {
      status: parseStatus(query.status),
      app: query.app,
    };
    if (query.parent_id === "null") {
      options.parent_id = null;
    } else if (query.parent_id) {
      options.parent_id = query.parent_id;
    }
    // Bounded default with explicit history escape hatch (issue 21502ff).
    if (query.scope === "all" || query.all === "1" || query.all === "true") {
      options.scope = "all";
    }
    if (query.cursor) {
      options.cursor = query.cursor;
    }
    if (query.limit !== undefined) {
      const parsedLimit = Number(query.limit);
      if (Number.isFinite(parsedLimit) && parsedLimit > 0) {
        options.limit = Math.floor(parsedLimit);
      }
    }

    // Bounded/paginated listing (issue 21502ff). listSessionsPage → mapWithLiveness
    // → toSession already populates each session's user-attribution `owner`
    // (main), so no separate owner remap is needed here.
    const page = registry.listSessionsPage(options);
    const sessions = page.sessions;
    const meta = {
      total: page.total,
      returned: page.returned,
      nextCursor: page.nextCursor,
      scope: page.scope,
      limit: page.limit,
    };

    sendJson(res, 200, { sessions, ...meta });
  }, { operation: { id: "get:/api/sessions", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  server.get("/api/sessions/by-pid/:pid", (req, res) => {
    const pidStr = req.params.pid;
    const pid = Number(pidStr);
    if (!pidStr || !Number.isInteger(pid) || pid <= 0) {
      sendJson(res, 400, { error: "Invalid PID" });
      return;
    }
    const session = registry.getSessionByPid(pid);
    if (!session) {
      sendJson(res, 404, { error: "No active session for PID" });
      return;
    }
    sendJson(res, 200, session);
  }, { operation: { id: "get:/api/sessions/by-pid/:pid", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  server.get("/api/sessions/:id", (req, res) => {
    const rawId = req.params.id;
    if (!rawId) {
      sendJson(res, 400, { error: "Missing session id" });
      return;
    }
    const id = resolveSessionId(rawId, res);
    if (!id) return;
    const session = registry.getSession(id);
    if (!session) {
      sendJson(res, 404, { error: "Session not found" });
      return;
    }
    sendJson(res, 200, session);
  }, { operation: { id: "get:/api/sessions/:id", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  server.get("/api/sessions/:id/tree", (req, res) => {
    const rawId = req.params.id;
    if (!rawId) {
      sendJson(res, 400, { error: "Missing session id" });
      return;
    }
    const id = resolveSessionId(rawId, res);
    if (!id) return;
    const tree = registry.getSessionTree(id);
    if (!tree) {
      sendJson(res, 404, { error: "Session not found" });
      return;
    }
    sendJson(res, 200, tree);
  }, { operation: { id: "get:/api/sessions/:id/tree", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  // The Session Overview for any session alias or alias prefix: the session,
  // its descendants, the issues it and they touch and recent conversations. A
  // prefix naming several sessions answers with the candidates.
  server.get("/api/sessions/:id/overview", (req, res) => {
    const rawId = req.params.id;
    if (!rawId) {
      sendJson(res, 400, { error: "Missing session id" });
      return;
    }
    const db = getDb();
    const resolved = resolveSessionRef(db, rawId);
    if (resolved.status === "not_found") {
      sendJson(res, 404, { error: "Session not found", code: "session_not_found" });
    } else if (resolved.status === "ambiguous") {
      sendJson(res, 200, {
        as_of: Date.now(),
        status: "ambiguous",
        truncated: resolved.truncated,
        candidates: resolved.candidates.map((resolution) => summarizeResolvedSession(db, resolution)),
      });
    } else {
      sendJson(res, 200, sessionOverview(db, resolved.resolution));
    }
  }, { operation: { id: "get:/api/sessions/:id/overview", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  server.post("/api/sessions/:id/navigate", (req, res) => {
    const rawId = req.params.id;
    if (!rawId) {
      sendJson(res, 400, { error: "Missing session id" });
      return;
    }
    const id = resolveSessionId(rawId, res);
    if (!id) return;
    const session = registry.getSession(id);
    if (!session) {
      sendJson(res, 404, { error: "Session not found" });
      return;
    }
    const result = navigateToSession(session);
    sendJson(res, result.ok ? 200 : 500, result);
  }, { operation: { id: "post:/api/sessions/:id/navigate", effects: ["process:external"], requestSchema: null, reportingCategory: "sessions" }, fileRpc: "deny" });

  // Bug: 14e1e63 — write Reaper Notice before killing so it appears before pane-loop restarts
  server.post("/api/sessions/:id/kill", (req, res) => {
    if (refuseChildProcessScope(req, res)) return;
    const rawId = req.params.id;
    if (!rawId) {
      sendJson(res, 400, { error: "Missing session id" });
      return;
    }
    const id = resolveSessionId(rawId, res);
    if (!id) return;
    const session = registry.getSession(id);
    if (!session || !session.pid) {
      sendJson(res, 404, { error: "Session not found or missing pid" });
      return;
    }

    // Write Reaper Notice before killing so it appears before pane-loop restarts
    const pid = session.pid;
    const app = session.app || "claude";
    try {
      const { execFileSync, spawnSync } = require("child_process") as typeof import("child_process");
      const tty = execFileSync("ps", ["-p", String(pid), "-o", "tty="], {
        encoding: "utf8",
        timeout: 1000,
      }).trim();
      if (tty && tty !== "?") {
        const reapNotice = process.env.HOME
          ? `${process.env.HOME}/.dotfiles/bin/reap-notice`
          : "reap-notice";
        spawnSync(reapNotice, [
          "--app", app,
          "--pid", String(pid),
          "--tty", tty,
          "--source", "mandible",
        ], { timeout: 2000 });
      }
    } catch {
      // Non-fatal: notice failure should not block the kill
    }

    const ok = registry.killSession(id);
    if (!ok) {
      sendJson(res, 404, { error: "Session not found or missing pid" });
      return;
    }
    sendJson(res, 200, { ok: true });
  }, { operation: { id: "post:/api/sessions/:id/kill", effects: ["process:external"], requestSchema: null, reportingCategory: "sessions" }, fileRpc: "deny" });

}

function refuseChildProcessScope(req: import("../server.js").RequestLike, res: ResponseLike): boolean {
  const identity = req.ambient_identity;
  responsibilityActor(req);
  const target = req.params.id ? parseExactAgentRef(req.params.id) : null;
  if ((identity?.provider === "claude" && identity.agent_id && identity.agent_id !== identity.session_id)
    || (target?.provider === "claude" && target.agent_id !== target.session_id)) {
    sendJson(res, 409, { code: "unsupported-scope", error: "Claude native children do not own the enclosing process." });
    return true;
  }
  return false;
}
