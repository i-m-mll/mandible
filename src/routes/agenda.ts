import { exactAgentRef } from "../ambient-provider-identity.js";
import { isUserRequest } from "../client-auth/authz.js";
import {
  AGENDA_HAND_REQUEST, AGENDA_ITEM_ADD_REQUEST, AGENDA_ITEM_ANNOTATION_REQUEST, AGENDA_ITEM_ANSWER_REQUEST, AGENDA_ITEM_CLOSE_REQUEST,
  AGENDA_ITEM_EDIT_REQUEST, AGENDA_RULE_ADD_REQUEST, AGENDA_SUBMIT_REQUEST, AGENDA_TAKE_REQUEST, DOMAIN_EVENTS,
  type AgendaItem, type AgendaItemError, type AgendaItemResponse, type AgendaSession, type AgendaTransferResponse,
} from "../contracts.js";
import type { Db } from "../db.js";
import type { LedgerReader, LedgerReadParams } from "../ledger-reads/index.js";
import { readRoutes, type RouteParams } from "../read-routes.js";
import { currentRequestOrigin } from "../request-origin.js";
import type { RequestLike, ResponseLike, RouteRegistrar } from "../server.js";
import { agendaSessionOf, isClaudeSubagent, sessionAgendaId } from "../agenda/agendas.js";
import { agendaItemVersions, attestedAgendaItemSubmissions } from "../agenda/item-review.js";
import {
  addAgendaItem, agendaItemMoves, closeAgendaItem, editAgendaItem, itemRowById, pinAgendaItem, readableItem, reopenAgendaItem, toItem,
  type ItemScope,
} from "../agenda/items.js";
import {
  annotateAgendaItem, answerAgendaItem, submitAgendaReview, userAddRule, userCloseAgendaItem, userEditRule, userReopenAgendaItem,
} from "../agenda/review-actions.js";
import { handAgenda, resolveAgendaSession, takeAgenda, type AgendaTransfer } from "../agenda/transfer.js";
import type { AgendaState } from "../agenda/turn-check.js";
import type { OperatorSigningAuthority } from "../operator-signing/authority.js";
import { sendSigningRefusal } from "../operator-signing/http.js";
import { broadcast } from "../sse.js";
import { getOperatorId } from "../users/store.js";
import type { Result } from "../tags/tag.js";
import { readBody, sendJson } from "./http.js";

const ERROR_STATUS: Record<AgendaItemError["code"], number> = {
  agent_identity_required: 409, invalid_target: 400, agenda_not_found: 404, item_not_found: 404, other_agenda: 409,
  invalid_directives: 400, item_state_conflict: 409, user_required: 403, invalid_answer: 400, review_conflict: 409,
};

/** Wakes a session that holds an owed notice of a waking kind. */
export type AgendaWake = (session: AgendaSession) => Promise<void>;

type Caller = { agent_ref: string; session: AgendaSession };

/** The calling agent and the session it writes as; refused when the caller is not one exact agent. */
function caller(): Result<Caller, AgendaItemError> {
  const origin = currentRequestOrigin();
  const agentRef = exactAgentRef(origin);
  const session = origin && agendaSessionOf(origin);
  if (!agentRef || !session) {
    return { ok: false, error: { code: "agent_identity_required", error: "An agenda belongs to a session; run this from an agent session." } };
  }
  return { ok: true, value: { agent_ref: agentRef, session } };
}

const agentScope = (db: Db, self: Caller): ItemScope => ({ kind: "agent", agenda_id: sessionAgendaId(db, self.session) });

function refuse(res: ResponseLike, error: AgendaItemError): void {
  sendJson(res, ERROR_STATUS[error.code], error);
}

const invalid = (res: ResponseLike, error: { issues: Array<{ message: string }> }) =>
  sendJson(res, 400, { code: "invalid_request", error: error.issues.map((issue) => issue.message).join("; ") });

function changed(agendaId: string, itemId: string | null): void {
  broadcast(DOMAIN_EVENTS.AGENDA_CHANGED, { agenda_id: agendaId, item_id: itemId });
}

function sendItem(res: ResponseLike, result: Result<AgendaItem, AgendaItemError>, status = 200): void {
  if (!result.ok) { refuse(res, result.error); return; }
  changed(result.value.agenda_id, result.value.id);
  sendJson(res, status, { item: result.value });
}

function sendTransfer(res: ResponseLike, result: Result<AgendaTransfer, AgendaItemError>, wake: AgendaWake): void {
  if (!result.ok) { refuse(res, result.error); return; }
  const { changed: events, notified, ...response } = result.value;
  for (const holder of notified) void wake(holder);
  for (const key of new Set(events.map((event) => JSON.stringify([event.agenda_id, event.item_id])))) {
    const [agendaId, itemId] = JSON.parse(key) as [string, string | null];
    changed(agendaId, itemId);
  }
  sendJson(res, 200, response satisfies AgendaTransferResponse);
}

/** An item route's `:item`: a number in the caller's agenda, or an `agenda-item:` ref. */
const itemParam = (req: RequestLike) => decodeURIComponent(req.params.item ?? "");

/** The caller's agenda, the items its agents author there, taking and handing agendas, and the user's review of items. */
export function registerAgendaRoutes(
  server: RouteRegistrar, db: Db, reader: LedgerReader, { turns, presence, publicOrigin }: AgendaState, wake: AgendaWake,
  signing: OperatorSigningAuthority | null,
): void {
  const reads = readRoutes(server, reader);
  const reviewParams = (): RouteParams<LedgerReadParams<"agenda_review">> => {
    const self = caller();
    if (!self.ok) return { ok: false, status: ERROR_STATUS[self.error.code], body: self.error };
    const { session } = self.value;
    return { ok: true, value: { session, presence: isClaudeSubagent(currentRequestOrigin()!) ? null : presence.view(session), publicOrigin } };
  };

  reads.get("/api/agenda", { read: "agenda_review", params: reviewParams },
    { operation: { id: "get:/api/agenda", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  // Any session alias or alias prefix: the session, its agenda, its descendants, the issues
  // it and they touch and recent conversations. A prefix naming several sessions answers with the candidates.
  reads.get("/api/sessions/:id/overview", {
    read: "overview",
    params: (req) => req.params.id
      ? { ok: true, value: { ref: req.params.id, publicOrigin } }
      : { ok: false, status: 400, body: { error: "Missing session id" } },
  }, { operation: { id: "get:/api/sessions/:id/overview", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  // `mandible agenda`: the agenda as `GET` gives it, recorded as the caller's review in its current turn.
  reads.post("/api/agenda/review", {
    read: "agenda_review",
    params: reviewParams,
    settled: (reply) => { if (reply.status === 200) turns.reviewed(currentRequestOrigin()!); },
  }, { operation: { id: "post:/api/agenda/review", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  // Items across agendas with where each stands: open items, or with `closed=1` the closed ones; `session=<ref>` narrows to the agendas it held.
  reads.get("/api/agenda/items", {
    read: "agenda_items",
    params: (req) => {
      const closed = req.query?.closed;
      const session = req.query?.session;
      if (closed !== undefined && closed !== "0" && closed !== "1") {
        return { ok: false, status: 400, body: { code: "invalid_request", error: "closed is 0 or 1" } };
      }
      return { ok: true, value: { closed: closed === "1", session: typeof session === "string" && session.trim() ? session.trim() : null } };
    },
  }, { operation: { id: "get:/api/agenda/items", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  server.post("/api/agenda/items", (req, res) => {
    const self = caller();
    if (!self.ok) { refuse(res, self.error); return; }
    const body = AGENDA_ITEM_ADD_REQUEST.safeParse(readBody(req));
    if (!body.success) { invalid(res, body.error); return; }
    sendItem(res, addAgendaItem(db, self.value.session, self.value.agent_ref, body.data, Date.now()), 201);
  }, { operation: { id: "post:/api/agenda/items", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "allow" });

  server.get("/api/agenda/items/:item", async (req, res) => {
    const self = caller();
    const scope: ItemScope = self.ok ? agentScope(db, self.value) : { kind: "user" };
    const row = readableItem(db, scope, itemParam(req));
    if (!row.ok) { refuse(res, row.error); return; }
    const item = toItem(db, row.value);
    sendJson(res, 200, {
      item, submissions: await attestedAgendaItemSubmissions(db, item), moves: agendaItemMoves(db, item.id),
      versions: agendaItemVersions(db, item, getOperatorId(db)),
    } satisfies AgendaItemResponse);
  }, { operation: { id: "get:/api/agenda/items/:item", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  // An agent edits an item of its agenda other than a rule; the user edits or confirms a rule, and its holder is told.
  server.patch("/api/agenda/items/:item", (req, res) => {
    const body = AGENDA_ITEM_EDIT_REQUEST.safeParse(readBody(req));
    if (!body.success) { invalid(res, body.error); return; }
    if (isUserRequest(db, req)) { sendItem(res, userEditRule(db, itemParam(req), body.data, Date.now())); return; }
    const self = caller();
    if (!self.ok) { refuse(res, self.error); return; }
    sendItem(res, editAgendaItem(db, agentScope(db, self.value), itemParam(req), body.data, Date.now()));
  }, { operation: { id: "patch:/api/agenda/items/:item", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "allow" });

  // An agent closes an item of its agenda with an outcome; the user closes any item, and its holder is told.
  server.post("/api/agenda/items/:item/close", (req, res) => {
    const body = AGENDA_ITEM_CLOSE_REQUEST.safeParse(readBody(req));
    if (!body.success) { invalid(res, body.error); return; }
    if (isUserRequest(db, req)) { sendItem(res, userCloseAgendaItem(db, itemParam(req), Date.now())); return; }
    const self = caller();
    if (!self.ok) { refuse(res, self.error); return; }
    if (body.data.outcome === undefined) { sendJson(res, 400, { code: "invalid_request", error: "An agent's close gives an outcome." }); return; }
    sendItem(res, closeAgendaItem(db, agentScope(db, self.value), itemParam(req), { kind: "agent", agent_ref: self.value.agent_ref },
      body.data.outcome, Date.now()));
  }, { operation: { id: "post:/api/agenda/items/:item/close", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "allow" });

  server.post("/api/agenda/items/:item/reopen", (req, res) => {
    if (isUserRequest(db, req)) { sendItem(res, userReopenAgendaItem(db, itemParam(req), Date.now())); return; }
    const self = caller();
    if (!self.ok) { refuse(res, self.error); return; }
    sendItem(res, reopenAgendaItem(db, agentScope(db, self.value), itemParam(req), Date.now()));
  }, { operation: { id: "post:/api/agenda/items/:item/reopen", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "allow" });

  // Pins order an item first within its group; an agent pins items of its agenda, the user any item.
  const pin = (pinned: boolean) => (req: RequestLike, res: ResponseLike) => {
    if (isUserRequest(db, req)) { sendItem(res, pinAgendaItem(db, { kind: "user" }, itemParam(req), pinned, Date.now())); return; }
    const self = caller();
    if (!self.ok) { refuse(res, self.error); return; }
    sendItem(res, pinAgendaItem(db, agentScope(db, self.value), itemParam(req), pinned, Date.now()));
  };
  server.post("/api/agenda/items/:item/pin", pin(true),
    { operation: { id: "post:/api/agenda/items/:item/pin", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "allow" });
  server.post("/api/agenda/items/:item/unpin", pin(false),
    { operation: { id: "post:/api/agenda/items/:item/unpin", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "allow" });

  server.post("/api/agenda/take", (req, res) => {
    const self = caller();
    if (!self.ok) { refuse(res, self.error); return; }
    const body = AGENDA_TAKE_REQUEST.safeParse(readBody(req));
    if (!body.success) { invalid(res, body.error); return; }
    sendTransfer(res, takeAgenda(db, self.value.session, { kind: "agent", agent_ref: self.value.agent_ref }, body.data, Date.now()), wake);
  }, { operation: { id: "post:/api/agenda/take", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "allow" });

  // An agent hands items of its agenda, or the agenda itself; the user hands items of any agenda to a running session.
  server.post("/api/agenda/hand", (req, res) => {
    const body = AGENDA_HAND_REQUEST.safeParse(readBody(req));
    if (!body.success) { invalid(res, body.error); return; }
    if (isUserRequest(db, req)) { sendTransfer(res, handAgenda(db, { kind: "user" }, body.data, Date.now()), wake); return; }
    const self = caller();
    if (!self.ok) { refuse(res, self.error); return; }
    sendTransfer(res, handAgenda(db, { kind: "agent", session: self.value.session, agent_ref: self.value.agent_ref }, body.data, Date.now()), wake);
  }, { operation: { id: "post:/api/agenda/hand", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "allow" });

  registerAgendaUserRoutes(server, db, signing, wake);
}

const userRequired: AgendaItemError = { code: "user_required", error: "Only the user reviews an agenda item." };

/** The user's review of items: annotations, answers, and the one submit across items. */
function registerAgendaUserRoutes(server: RouteRegistrar, db: Db, signing: OperatorSigningAuthority | null, wake: AgendaWake): void {
  const reviewWrite = (apply: (reviewer: string, ref: string, body: unknown) => Result<string, AgendaItemError> | null) =>
    (req: RequestLike, res: ResponseLike) => {
      if (!isUserRequest(db, req)) { refuse(res, userRequired); return; }
      const ref = itemParam(req);
      const result = apply(req.client_identity!.user_id, ref, readBody(req));
      if (result === null) { sendJson(res, 400, { code: "invalid_request", error: "The request body is malformed." }); return; }
      if (!result.ok) { refuse(res, result.error); return; }
      const row = readableItem(db, { kind: "user" }, ref);
      if (row.ok) changed(row.value.agenda_id, row.value.id);
      sendJson(res, 201, { event_id: result.value });
    };

  server.post("/api/agenda/items/:item/annotations", reviewWrite((reviewer, ref, raw) => {
    const body = AGENDA_ITEM_ANNOTATION_REQUEST.safeParse(raw);
    return body.success ? annotateAgendaItem(db, ref, reviewer, body.data, Date.now()) : null;
  }), { operation: { id: "post:/api/agenda/items/:item/annotations", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "deny" });

  server.post("/api/agenda/items/:item/answers", reviewWrite((reviewer, ref, raw) => {
    const body = AGENDA_ITEM_ANSWER_REQUEST.safeParse(raw);
    return body.success ? answerAgendaItem(db, ref, reviewer, body.data, Date.now()) : null;
  }), { operation: { id: "post:/api/agenda/items/:item/answers", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "deny" });

  server.post("/api/agenda/rules", (req, res) => {
    if (!isUserRequest(db, req)) { refuse(res, { code: "user_required", error: "Only the user adds a rule here; an agent quotes the user with mandible agenda add --kind rule --quote <text>." }); return; }
    const body = AGENDA_RULE_ADD_REQUEST.safeParse(readBody(req));
    if (!body.success) { invalid(res, body.error); return; }
    sendItem(res, userAddRule(db, body.data, (ref) => resolveAgendaSession(db, ref), Date.now()), 201);
  }, { operation: { id: "post:/api/agenda/rules", effects: ["ledger:write"], requestSchema: null, reportingCategory: "api" }, fileRpc: "deny" });

  server.post("/api/agenda/submit", async (req, res) => {
    if (!isUserRequest(db, req)) { refuse(res, userRequired); return; }
    const body = AGENDA_SUBMIT_REQUEST.safeParse(readBody(req));
    if (!body.success) { invalid(res, body.error); return; }
    const result = await submitAgendaReview(db, signing, req.client_identity!.user_id, body.data.pending, req.signal);
    if (!result.ok) {
      if (result.error.kind === "signature") sendSigningRefusal(res, result.error.refusal);
      else refuse(res, result.error.error);
      return;
    }
    for (const itemId of new Set(result.value.response.submissions.map((submission) => submission.item_id))) {
      const row = itemRowById(db, itemId);
      if (row) changed(row.agenda_id, itemId);
    }
    for (const holder of result.value.holders) void wake(holder);
    sendJson(res, 201, result.value.response);
  }, { operation: { id: "post:/api/agenda/submit", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write"] : ["ledger:write", "auth:credentials"], requestSchema: null, reportingCategory: "api" }, fileRpc: "deny" });
}
