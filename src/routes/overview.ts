import { exactAgentRef } from "../ambient-provider-identity.js";
import { isUserRequest } from "../client-auth/authz.js";
import {
  DOMAIN_EVENTS, OVERVIEW_ITEM_ADD_REQUEST, OVERVIEW_ITEM_ANNOTATION_REQUEST, OVERVIEW_ITEM_ANSWER_REQUEST, OVERVIEW_ITEM_CLOSE_REQUEST,
  OVERVIEW_ITEM_EDIT_REQUEST, OVERVIEW_MOVE_REQUEST, OVERVIEW_SUBMIT_REQUEST,
  type OverviewItem, type OverviewItemError, type OverviewMoveResponse,
} from "../contracts.js";
import type { Db } from "../db.js";
import type { LedgerReader, LedgerReadParams } from "../ledger-reads/index.js";
import { readRoutes, type RouteParams } from "../read-routes.js";
import { resolveSessionRef } from "../entity-refs.js";
import { currentRequestOrigin } from "../request-origin.js";
import type { RequestLike, ResponseLike, RouteRegistrar } from "../server.js";
import { overviewItemSubmissions } from "../session-overview/item-review.js";
import {
  addOverviewItem, closeOverviewItem, editOverviewItem, itemRow, moveOverviewItems, overviewItem, overviewSessionOf, overviewSessionRef,
  reopenOverviewItem, type OverviewSession,
} from "../session-overview/items.js";
import { overviewSessionOfResolution } from "../session-overview/overview.js";
import { annotateOverviewItem, answerOverviewItem, submitOverviewReview, userCloseOverviewItem, userReopenOverviewItem } from "../session-overview/review-actions.js";
import type { OverviewTurns } from "../session-overview/turn-check.js";
import { broadcast } from "../sse.js";
import type { Result } from "../tags/tag.js";
import { readBody, sendJson } from "./http.js";

const ERROR_STATUS: Record<OverviewItemError["code"], number> = {
  agent_identity_required: 409, invalid_target: 400, item_not_found: 404, invalid_directives: 400, item_state_conflict: 409,
  user_required: 403, invalid_answer: 400, review_conflict: 409,
};

/** Wakes a session that holds an owed notice of a waking kind. */
export type OverviewWake = (session: OverviewSession) => Promise<void>;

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
export function registerOverviewRoutes(
  server: RouteRegistrar, db: Db, reader: LedgerReader, publicOrigin: string, turns: OverviewTurns, wake: OverviewWake,
): void {
  const reads = readRoutes(server, reader);
  const overviewParams = (): RouteParams<LedgerReadParams<"overview">> => {
    const self = caller();
    return self.ok
      ? { ok: true, value: { ref: overviewSessionRef(self.value.session), publicOrigin } }
      : { ok: false, status: ERROR_STATUS[self.error.code], body: self.error };
  };

  reads.get("/api/overview", { read: "overview", params: overviewParams },
    { operation: { id: "get:/api/overview", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  // Any session alias or alias prefix: the session, its descendants, the issues
  // it and they touch and recent conversations. A prefix naming several
  // sessions answers with the candidates.
  reads.get("/api/sessions/:id/overview", {
    read: "overview",
    params: (req) => req.params.id
      ? { ok: true, value: { ref: req.params.id, publicOrigin } }
      : { ok: false, status: 400, body: { error: "Missing session id" } },
  }, { operation: { id: "get:/api/sessions/:id/overview", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  // `mandible overview`: the overview as `GET` gives it, recorded as the caller's review in its current turn.
  reads.post("/api/overview/review", {
    read: "overview",
    params: overviewParams,
    settled: (reply) => { if (reply.status === 200) turns.reviewed(currentRequestOrigin()!); },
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
    const result = overviewItem(db, self.value.session, ordinal);
    if (!result.ok) { sendItem(res, result); return; }
    sendJson(res, 200, { item: result.value, submissions: overviewItemSubmissions(db, result.value) });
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

  registerOverviewUserRoutes(server, db, wake);
}

type UserCall = { reviewer: string; session: OverviewSession };

/** The user's own call on a session's overview, named by any session ref in `:id`. */
function userCall(db: Db, req: RequestLike): Result<UserCall, OverviewItemError> {
  if (!isUserRequest(db, req)) return { ok: false, error: { code: "user_required", error: "Only the user reviews an overview." } };
  const resolved = resolveSessionRef(db, req.params.id ?? "");
  const session = resolved.status === "resolved" ? overviewSessionOfResolution(resolved.resolution) : null;
  if (!session) return { ok: false, error: { code: "item_not_found", error: "No single session with overview items matches that ref." } };
  return { ok: true, value: { reviewer: req.client_identity!.user_id, session } };
}

/** The user's review of a session's items: annotations, answers, the one submit across items, and closing an item. */
function registerOverviewUserRoutes(server: RouteRegistrar, db: Db, wake: OverviewWake): void {
  const reviewWrite = (apply: (call: UserCall, ordinal: number, body: unknown) => Result<string, OverviewItemError> | { invalid: string }) =>
    (req: RequestLike, res: ResponseLike) => {
      const call = userCall(db, req);
      if (!call.ok) { sendJson(res, ERROR_STATUS[call.error.code], call.error); return; }
      const ordinal = ordinalParam(req);
      if (ordinal === null) { sendJson(res, 400, { code: "invalid_request", error: "An item number is a positive integer." }); return; }
      const result = apply(call.value, ordinal, readBody(req));
      if ("invalid" in result) { sendJson(res, 400, { code: "invalid_request", error: result.invalid }); return; }
      if (!result.ok) { sendJson(res, ERROR_STATUS[result.error.code], result.error); return; }
      const row = itemRow(db, call.value.session, ordinal)!;
      broadcast(DOMAIN_EVENTS.SESSION_OVERVIEW_CHANGED, { ...call.value.session, item_id: row.id, ordinal });
      sendJson(res, 201, { event_id: result.value });
    };

  server.post("/api/sessions/:id/overview/items/:ordinal/annotations", reviewWrite(({ reviewer, session }, ordinal, raw) => {
    const body = OVERVIEW_ITEM_ANNOTATION_REQUEST.safeParse(raw);
    return body.success ? annotateOverviewItem(db, session, ordinal, reviewer, body.data, Date.now()) : invalid(body.error);
  }), { operation: { id: "post:/api/sessions/:id/overview/items/:ordinal/annotations", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "deny" });

  server.post("/api/sessions/:id/overview/items/:ordinal/answers", reviewWrite(({ reviewer, session }, ordinal, raw) => {
    const body = OVERVIEW_ITEM_ANSWER_REQUEST.safeParse(raw);
    return body.success ? answerOverviewItem(db, session, ordinal, reviewer, body.data, Date.now()) : invalid(body.error);
  }), { operation: { id: "post:/api/sessions/:id/overview/items/:ordinal/answers", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "deny" });

  server.post("/api/sessions/:id/overview/submit", (req, res) => {
    const call = userCall(db, req);
    if (!call.ok) { sendJson(res, ERROR_STATUS[call.error.code], call.error); return; }
    const body = OVERVIEW_SUBMIT_REQUEST.safeParse(readBody(req));
    if (!body.success) { sendJson(res, 400, { code: "invalid_request", error: invalid(body.error).invalid }); return; }
    const result = submitOverviewReview(db, call.value.session, call.value.reviewer, body.data.pending, Date.now());
    if (!result.ok) { sendJson(res, ERROR_STATUS[result.error.code], result.error); return; }
    for (const ordinal of new Set(result.value.submissions.map((submission) => submission.item_ordinal))) {
      const row = itemRow(db, call.value.session, ordinal)!;
      broadcast(DOMAIN_EVENTS.SESSION_OVERVIEW_CHANGED, { ...call.value.session, item_id: row.id, ordinal });
    }
    void wake(call.value.session);
    sendJson(res, 201, result.value);
  }, { operation: { id: "post:/api/sessions/:id/overview/submit", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "deny" });

  const userItemWrite = (act: typeof userCloseOverviewItem) => (req: RequestLike, res: ResponseLike) => {
    const call = userCall(db, req);
    if (!call.ok) { sendJson(res, ERROR_STATUS[call.error.code], call.error); return; }
    const ordinal = ordinalParam(req);
    if (ordinal === null) { sendJson(res, 400, { code: "invalid_request", error: "An item number is a positive integer." }); return; }
    const result = act(db, call.value.session, ordinal, Date.now());
    changed(call.value.session, result);
    sendItem(res, result);
  };
  server.post("/api/sessions/:id/overview/items/:ordinal/close", userItemWrite(userCloseOverviewItem),
    { operation: { id: "post:/api/sessions/:id/overview/items/:ordinal/close", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "deny" });
  server.post("/api/sessions/:id/overview/items/:ordinal/reopen", userItemWrite(userReopenOverviewItem),
    { operation: { id: "post:/api/sessions/:id/overview/items/:ordinal/reopen", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "deny" });
}
