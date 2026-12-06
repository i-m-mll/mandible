import { exactAgentRef } from "../ambient-provider-identity.js";
import {
  DOMAIN_EVENTS, OVERVIEW_ITEM_ADD_REQUEST, OVERVIEW_ITEM_CLOSE_REQUEST, OVERVIEW_ITEM_EDIT_REQUEST, OVERVIEW_MOVE_REQUEST,
  type OverviewItem, type OverviewItemError, type OverviewMoveResponse,
} from "../contracts.js";
import type { Db } from "../db.js";
import { resolveSessionRef } from "../entity-refs.js";
import { currentRequestOrigin } from "../request-origin.js";
import type { RequestLike, ResponseLike, RouteRegistrar } from "../server.js";
import {
  addOverviewItem, closeOverviewItem, editOverviewItem, moveOverviewItems, overviewItem, overviewSessionOf, overviewSessionRef,
  reopenOverviewItem, type OverviewSession,
} from "../session-overview/items.js";
import { sessionOverview } from "../session-overview/overview.js";
import type { OverviewTurns } from "../session-overview/turn-check.js";
import { broadcast } from "../sse.js";
import type { Result } from "../tags/tag.js";
import { readBody, sendJson } from "./http.js";

const ERROR_STATUS: Record<OverviewItemError["code"], number> = {
  agent_identity_required: 409, invalid_target: 400, item_not_found: 404, invalid_directives: 400, item_state_conflict: 409,
};

type Caller = { agent_ref: string; session: OverviewSession };

/** The calling agent and the overview it writes to; refused when the caller is not one exact agent. */
function caller(): Result<Caller, OverviewItemError> {
  const origin = currentRequestOrigin();
  const agentRef = exactAgentRef(origin);
  const session = origin && overviewSessionOf(origin);
  if (!agentRef || !session) {
    return { ok: false, error: { code: "agent_identity_required", error: "An overview belongs to a session; run this from an agent session." } };
  }
  return { ok: true, value: { agent_ref: agentRef, session } };
}

function ordinalParam(req: RequestLike): number | null {
  const ordinal = Number(req.params.ordinal);
  return Number.isSafeInteger(ordinal) && ordinal > 0 ? ordinal : null;
}

function sendItem(res: ResponseLike, result: Result<OverviewItem, OverviewItemError>, status = 200): void {
  if (!result.ok) { sendJson(res, ERROR_STATUS[result.error.code], result.error); return; }
  sendJson(res, status, { item: result.value });
}

function changed(session: OverviewSession, result: Result<OverviewItem, OverviewItemError>): void {
  if (result.ok) itemChanged(session, result.value);
}

function itemChanged(session: OverviewSession, item: OverviewItem): void {
  broadcast(DOMAIN_EVENTS.SESSION_OVERVIEW_CHANGED, { ...session, item_id: item.id, ordinal: item.ordinal });
}

type ItemWrite = (self: Caller, ordinal: number, body: unknown) => Result<OverviewItem, OverviewItemError> | { invalid: string };

const invalid = (error: { issues: Array<{ message: string }> }) => ({ invalid: error.issues.map((issue) => issue.message).join("; ") });

/** The handler of a route that changes the caller's item `:ordinal`. */
function itemWrite(apply: ItemWrite) {
  return (req: RequestLike, res: ResponseLike) => {
    const self = caller();
    if (!self.ok) { sendJson(res, ERROR_STATUS[self.error.code], self.error); return; }
    const ordinal = ordinalParam(req);
    if (ordinal === null) { sendJson(res, 400, { code: "invalid_request", error: "An item number is a positive integer." }); return; }
    const result = apply(self.value, ordinal, readBody(req));
    if ("invalid" in result) { sendJson(res, 400, { code: "invalid_request", error: result.invalid }); return; }
    changed(self.value.session, result);
    sendItem(res, result);
  };
}

/** The caller's own overview and the items its agents author in it. */
export function registerOverviewRoutes(server: RouteRegistrar, db: Db, publicOrigin: string, turns: OverviewTurns): void {
  /** Sends the caller's overview; true when it was sent. */
  const sendOverview = (res: ResponseLike): boolean => {
    const self = caller();
    if (!self.ok) { sendJson(res, ERROR_STATUS[self.error.code], self.error); return false; }
    const resolved = resolveSessionRef(db, overviewSessionRef(self.value.session));
    if (resolved.status !== "resolved") {
      sendJson(res, 404, { code: "session_not_found", error: "Mandible has not recorded this session yet." });
      return false;
    }
    sendJson(res, 200, sessionOverview(db, resolved.resolution, publicOrigin));
    return true;
  };

  server.get("/api/overview", (_req, res) => { sendOverview(res); },
    { operation: { id: "get:/api/overview", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  // `mandible overview`: the overview as `GET` gives it, recorded as the caller's review in its current turn.
  server.post("/api/overview/review", (_req, res) => {
    if (sendOverview(res)) turns.reviewed(currentRequestOrigin()!);
  }, { operation: { id: "post:/api/overview/review", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  server.post("/api/overview/items", (req, res) => {
    const self = caller();
    if (!self.ok) { sendJson(res, ERROR_STATUS[self.error.code], self.error); return; }
    const body = OVERVIEW_ITEM_ADD_REQUEST.safeParse(readBody(req));
    if (!body.success) { sendJson(res, 400, { code: "invalid_request", error: invalid(body.error).invalid }); return; }
    const result = addOverviewItem(db, self.value.session, self.value.agent_ref, body.data, Date.now());
    changed(self.value.session, result);
    sendItem(res, result, 201);
  }, { operation: { id: "post:/api/overview/items", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "allow" });

  server.get("/api/overview/items/:ordinal", (req, res) => {
    const self = caller();
    if (!self.ok) { sendJson(res, ERROR_STATUS[self.error.code], self.error); return; }
    const ordinal = ordinalParam(req);
    if (ordinal === null) { sendJson(res, 400, { code: "invalid_request", error: "An item number is a positive integer." }); return; }
    sendItem(res, overviewItem(db, self.value.session, ordinal));
  }, { operation: { id: "get:/api/overview/items/:ordinal", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  server.patch("/api/overview/items/:ordinal", itemWrite((self, ordinal, raw) => {
    const body = OVERVIEW_ITEM_EDIT_REQUEST.safeParse(raw);
    return body.success ? editOverviewItem(db, self.session, ordinal, body.data, Date.now()) : invalid(body.error);
  }), { operation: { id: "patch:/api/overview/items/:ordinal", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "allow" });

  server.post("/api/overview/items/:ordinal/close", itemWrite((self, ordinal, raw) => {
    const body = OVERVIEW_ITEM_CLOSE_REQUEST.safeParse(raw);
    return body.success
      ? closeOverviewItem(db, self.session, ordinal, { kind: "agent", agent_ref: self.agent_ref }, body.data.outcome, Date.now())
      : invalid(body.error);
  }), { operation: { id: "post:/api/overview/items/:ordinal/close", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "allow" });

  server.post("/api/overview/items/:ordinal/reopen", itemWrite((self, ordinal) => reopenOverviewItem(db, self.session, ordinal, Date.now())),
    { operation: { id: "post:/api/overview/items/:ordinal/reopen", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "allow" });

  server.post("/api/overview/move", (req, res) => {
    const self = caller();
    if (!self.ok) { sendJson(res, ERROR_STATUS[self.error.code], self.error); return; }
    const body = OVERVIEW_MOVE_REQUEST.safeParse(readBody(req));
    if (!body.success) { sendJson(res, 400, { code: "invalid_request", error: invalid(body.error).invalid }); return; }
    const result = moveOverviewItems(db, self.value.session, body.data.to, self.value.agent_ref, Date.now());
    if (!result.ok) { sendJson(res, ERROR_STATUS[result.error.code], result.error); return; }
    for (const { source, target } of result.value.moved) {
      itemChanged(self.value.session, source);
      itemChanged(result.value.target, target);
    }
    const response: OverviewMoveResponse = {
      to: result.value.to, moved: result.value.moved.map(({ source, target: item }) => ({ from_ordinal: source.ordinal, item })),
    };
    sendJson(res, 200, response);
  }, { operation: { id: "post:/api/overview/move", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "allow" });
}
