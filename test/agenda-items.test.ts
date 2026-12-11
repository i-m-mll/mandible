// Agenda items: authored by a session's agents in the session's agenda, with
// answer fields only in an `ask`; taking and handing agendas and items; and the
// overview payload's derived rows for the session and its descendants.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";

import type { AmbientProviderIdentity } from "../src/ambient-provider-identity.js";
import { setDb, type Db } from "../src/db.js";
import { createManagedReminder } from "../src/managed-reminders.js";
import { resolveProjectForCheckout } from "../src/ledger/projects.js";
import { withRequestOrigin } from "../src/request-origin.js";
import { SessionRegistry } from "../src/registry.js";
import { agendaHolder } from "../src/agenda/agendas.js";
import { AgendaTurns } from "../src/agenda/turn-check.js";
import { registerAgendaRoutes } from "../src/routes/agenda.js";
import { registerSessionRoutes } from "../src/routes/sessions.js";
import { registerSpacesRoutes } from "../src/routes/spaces.js";
import { NoticeLog } from "../src/notices/log.js";
import { DEFAULT_WAKE_ENVIRONMENT } from "../src/notices/wake/environment.js";
import { WakeReconciler } from "../src/notices/wake/reconciler.js";
import { WakeRouteStore } from "../src/notices/wake/routes.js";
import { registerNoticeRoutes } from "../src/routes/notices.js";
import { Router } from "../src/server.js";
import { SseManager, setSseManager } from "../src/sse.js";
import { createUser, setupOperator } from "../src/users/store.js";
import { authenticatedTestRouter } from "./helpers/authenticated-router.js";
import { insertRawLedgerIssue, insertRawLedgerProject, migratedMemoryDb } from "./helpers/ledger-fixtures.js";

const ORIGIN = "https://preview-test.mandible.localhost:19421";
const SESSION = "4be0c2a1-6b44-4a43-9d2e-0d6f1c9a7e21";
const OTHER_SESSION = "7c1d2e3f-0000-4a43-9d2e-0d6f1c9a7e21";
const SUBAGENT = "a1b2c3d4e5f6a7b8c";
const main: AmbientProviderIdentity = { provider: "claude", agent_id: SESSION, session_id: SESSION };
const subagent: AmbientProviderIdentity = { provider: "claude", agent_id: SUBAGENT, session_id: SESSION };
const other: AmbientProviderIdentity = { provider: "claude", agent_id: OTHER_SESSION, session_id: OTHER_SESSION };
const ref = (agent: AmbientProviderIdentity) => `agent:claude:${agent.session_id}:${agent.agent_id}`;

const ANSWER = ':::spec-item{key="go" type="verdict" required="true"}\nStop the idle host?\n:::\n';

let db: Db;
let router: Router;

beforeEach(() => {
  db = migratedMemoryDb();
  setDb(db);
  router = new Router();
  registerSessionRoutes(router, new SessionRegistry(db));
  registerSpacesRoutes(router);
  const turns = new AgendaTurns();
  registerAgendaRoutes(router, db, inlineLedgerReader(() => db), ORIGIN, turns, async () => undefined, null);
  const noRoute = async () => ({ ok: false as const, error: { code: "no_route" as const } });
  registerNoticeRoutes(router, new NoticeLog(db, () => null, () => null), db, { reconciler: new WakeReconciler({ db,
    routes: new WakeRouteStore(), executors: { claude: noRoute, codex: noRoute, antigravity: noRoute },
    environment: DEFAULT_WAKE_ENVIRONMENT, kinds: ["message"], logger: () => undefined }) }, turns);
  for (const [id, session, agent, parent] of [
    ["main-row", SESSION, null, null], ["sub-row", SESSION, SUBAGENT, "main-row"], ["other-row", OTHER_SESSION, null, null],
  ] as const) {
    db.prepare(`INSERT INTO conversations (id, source, source_hash, source_mtime, title, started_at, session_id,
        parent_conversation_id, parent_source, parent_session_id, is_sidechain, agent_id)
      VALUES (?, 'claude_code', 'hash', 0, ?, '2026-10-01T10:00:00Z', ?, ?, ?, ?, ?, ?)`)
      .run(id, id, session, parent, parent ? "claude_code" : null, parent ? session : null, agent ? 1 : 0, agent);
  }
});

afterEach(() => db.close());

async function call(method: string, url: string, agent: AmbientProviderIdentity | null, body?: unknown) {
  const response = await router.invoke({ method, url, ...(body === undefined ? {} : { body }), ...(agent ? { ambient_identity: agent } : {}) });
  return { status: response.status, body: response.body as any };
}

const add = (agent: AmbientProviderIdentity, kind: string, title: string, body = "") =>
  call("POST", "/api/agenda/items", agent, { kind, title, body });

describe("agenda items", () => {
  it("numbers items per agenda, and a subagent writes to its main thread's agenda as itself", async () => {
    expect((await add(main, "note", "Host restarts at noon")).body.item.ordinal).toBe(1);
    const fromSubagent = await add(subagent, "wait", "Waiting on the nightly run");
    expect(fromSubagent.status).toBe(201);
    expect(fromSubagent.body.item).toMatchObject({ ordinal: 2, author: { kind: "agent", agent_ref: ref(subagent) } });
    expect((await add(other, "note", "Unrelated")).body.item.ordinal).toBe(1);

    const overview = await call("GET", `/api/sessions/${SESSION}/overview`, null);
    expect(overview.body).toMatchObject({ status: "resolved" });
    expect(overview.body.items.map((item: any) => [item.ordinal, item.title]))
      .toEqual([[1, "Host restarts at noon"], [2, "Waiting on the nightly run"]]);
    expect(overview.body.url).toBe(`${ORIGIN}/overview?session=${SESSION.slice(0, 8)}`);
    expect((await call("GET", "/api/agenda", subagent)).body.items).toHaveLength(2);
    expect((await call("GET", "/api/agenda/items/1", other)).body.item.title).toBe("Unrelated");
  });

  it("refuses a write from a caller that is not one exact agent", async () => {
    expect((await call("POST", "/api/agenda/items", null, { kind: "note", title: "x", body: "" })).body.code).toBe("agent_identity_required");
    expect((await call("GET", "/api/agenda", { provider: "claude", agent_id: null, session_id: SESSION })).status).toBe(409);
  });

  it("keeps answer fields to well-formed directives in an ask", async () => {
    expect((await add(main, "ask", "Stop the host?", ANSWER)).status).toBe(201);
    expect((await add(main, "note", "Stop the host?", ANSWER)).body.code).toBe("invalid_directives");
    expect((await add(main, "ask", "Broken", ':::spec-item{key="go" type="essay" required="true"}\nWhy?\n:::\n')).body.code)
      .toBe("invalid_directives");
    expect((await call("PATCH", "/api/agenda/items/1", main, { kind: "wait" })).body.code).toBe("invalid_directives");
    expect((await call("GET", "/api/agenda/items/1", main)).body.item).toMatchObject({ kind: "ask", body: ANSWER });
    expect((await add(main, "note", "A time, 10:30, and a ref [issue:abc1234]")).status).toBe(201);
  });

  it("gives each version of an item its own review round", async () => {
    const added = (await add(main, "ask", "Stop the host?", ANSWER)).body.item;
    const retitled = (await call("PATCH", "/api/agenda/items/1", main, { title: "Stop the idle host?" })).body.item;
    const reverted = (await call("PATCH", "/api/agenda/items/1", main, { title: "Stop the host?" })).body.item;
    expect(retitled.round_id).not.toBe(added.round_id);
    expect(reverted.round_id).toBe(added.round_id);
    expect((await add(main, "ask", "Stop the host?", ANSWER)).body.item.round_id).not.toBe(added.round_id);
  });

  it("closes with an outcome and its closer, and reopens", async () => {
    await add(main, "ask", "Stop the host?");
    expect((await call("POST", "/api/agenda/items/1/close", main, {})).status).toBe(400);
    const closed = await call("POST", "/api/agenda/items/1/close", subagent, { outcome: "Stopped; see [issue:abc1234]" });
    expect(closed.body.item.state).toMatchObject({ status: "closed", outcome: "Stopped; see [issue:abc1234]",
      closed_by: { kind: "agent", agent_ref: ref(subagent) } });
    expect((await call("POST", "/api/agenda/items/1/close", main, { outcome: "again" })).status).toBe(409);
    expect((await call("POST", "/api/agenda/items/1/reopen", main)).body.item.state).toEqual({ status: "open" });
    expect((await call("POST", "/api/agenda/items/1/reopen", main)).status).toBe(409);
    expect((await call("POST", "/api/agenda/items/9/close", main, { outcome: "x" })).status).toBe(404);
  });
});

describe("agenda take and hand", () => {
  const take = (agent: AmbientProviderIdentity, body: unknown) => call("POST", "/api/agenda/take", agent, body);
  const agendaOf = async (agent: AmbientProviderIdentity) => (await call("GET", "/api/agenda", agent)).body;

  /** The user answers item `ordinal` of `agent`'s agenda and sends it, as the agenda view does. */
  async function answerAndSend(agent: AmbientProviderIdentity, ordinal: number) {
    const asUser = authenticatedTestRouter(setupOperator(db, { display_name: "Operator", email: "op@example.test" }));
    registerAgendaRoutes(asUser, db, inlineLedgerReader(() => db), ORIGIN, new AgendaTurns(), async () => undefined, null);
    const user = async (url: string, body: unknown) => (await asUser.invoke({ method: "POST", url, body })) as { status: number; body: any };
    const item = (await agendaOf(agent)).items.find((entry: any) => entry.ordinal === ordinal);
    expect((await user(`/api/agenda/items/agenda-item:${item.id}/answers`, { round_id: item.round_id, key: "go",
      mutation: { operation: "set", expected_response_event_id: null, value: { verdict: "keep" } } })).status).toBe(201);
    const pending = (await agendaOf(agent)).items.flatMap((entry: any) => entry.review.pending);
    expect((await user("/api/agenda/submit", { pending })).status).toBe(201);
  }

  it("gives a successor its predecessor's agenda with the same numbers, item ids and submissions, and brings the successor's own open items", async () => {
    await add(main, "ask", "Stop the host?", ANSWER);
    await add(main, "wait", "Waiting on the nightly run");
    await add(main, "note", "Settled");
    await call("POST", "/api/agenda/items/3/close", main, { outcome: "done" });
    await answerAndSend(main, 1);
    await add(other, "note", "The successor's own");
    await add(other, "note", "The successor's settled note");
    await call("POST", "/api/agenda/items/2/close", other, { outcome: "done" });
    const before = await agendaOf(main);
    const shown = await call("GET", "/api/agenda/items/1", main);

    const taken = await take(other, { targets: [ref(main)] });
    expect(taken.status).toBe(200);
    expect(taken.body.agenda).toMatchObject({ id: before.agenda.id, holder: { provider: "claude", provider_session_id: OTHER_SESSION } });
    expect(taken.body.moved.map((entry: any) => [entry.from.ordinal, entry.item.ordinal, entry.item.title])).toEqual([[1, 4, "The successor's own"]]);

    const after = await agendaOf(other);
    expect(after.agenda.id).toBe(before.agenda.id);
    const keyed = (items: any[]) => items.map((item) => [item.ordinal, item.id, item.title, item.latest_submission?.submission_id ?? null]);
    expect(keyed(after.items).filter(([ordinal]) => ordinal !== 4)).toEqual(keyed(before.items));
    expect((await call("GET", "/api/agenda/items/1", other)).body.submissions).toEqual(shown.body.submissions);
    expect(shown.body.submissions).toHaveLength(1);

    // A session never holds two agendas: the successor's own agenda lost its holder, and the predecessor holds nothing.
    const holders = db.prepare("SELECT id FROM agendas").all() as Array<{ id: string }>;
    const held = holders.map(({ id }) => agendaHolder(db, id)).filter((holder) => holder !== null);
    expect(held).toEqual([{ provider: "claude", provider_session_id: OTHER_SESSION }]);
    // The predecessor still writes to the agenda it handed on.
    expect((await add(main, "note", "Late note")).body.item).toMatchObject({ agenda_id: before.agenda.id, ordinal: 5 });
  });

  it("moves an item to another session's agenda with its id, rounds and submissions, and resolves its old number", async () => {
    await add(main, "note", "Stays");
    await add(main, "ask", "Stop the host?", ANSWER);
    await call("PATCH", "/api/agenda/items/2", main, { title: "Stop the idle host?" });
    await add(other, "note", "Theirs");
    await answerAndSend(main, 2);
    const item = (await agendaOf(main)).items.find((entry: any) => entry.ordinal === 2);
    const rounds = () => db.prepare("SELECT id FROM review_rounds WHERE agenda_item_id = ? ORDER BY id").all(item.id);
    const roundsBefore = rounds();

    const handed = await call("POST", "/api/agenda/hand", main, { to: ref(other), items: ["2"] });
    expect(handed.status).toBe(200);
    expect(handed.body.moved).toEqual([expect.objectContaining({ from: { agenda_id: item.agenda_id, ordinal: 2 } })]);
    const moved = handed.body.moved[0].item;
    expect(moved).toMatchObject({ id: item.id, ordinal: 2, title: "Stop the idle host?", round_id: item.round_id,
      author: { kind: "agent", agent_ref: ref(main) }, latest_submission: item.latest_submission });
    expect(item.latest_submission).not.toBeNull();
    expect(moved.agenda_id).toBe((await agendaOf(other)).agenda.id);
    expect(rounds()).toEqual(roundsBefore);
    expect(moved.review.answers).toMatchObject([{ key: "go", sent: true }]);

    // The old number still reads the item, but only its new agenda writes it.
    const old = await call("GET", "/api/agenda/items/2", main);
    expect(old.body.item.id).toBe(item.id);
    expect(old.body.moves).toMatchObject([{ from: { ordinal: 2 }, to: { ordinal: 2 }, moved_by: { kind: "agent", agent_ref: ref(main) } }]);
    expect((await call("POST", "/api/agenda/items/2/close", main, { outcome: "x" })).body.code).toBe("other_agenda");
    expect((await add(main, "note", "Next")).body.item.ordinal).toBe(3);

    // Taking it back gives it the next number here, with the same id.
    const back = await take(main, { targets: [`agenda-item:${item.id.slice(0, 8)}`] });
    expect(back.body.moved.map((entry: any) => [entry.item.id, entry.item.ordinal])).toEqual([[item.id, 4]]);
  });

  it("gives each run that takes a named agenda the items of the runs before it", async () => {
    expect((await take(main, { targets: ["harness-review"] })).body.code).toBe("invalid_target");
    const first = await take(main, { named: "harness-review" });
    expect(first.body.agenda).toMatchObject({ name: "harness-review" });
    await add(main, "ask", "Apply rule 4?");
    await add(main, "wait", "Waiting on issue abc1234");

    const second = await take(other, { targets: ["harness-review"] });
    expect(second.body.agenda.id).toBe(first.body.agenda.id);
    expect((await agendaOf(other)).items.map((item: any) => [item.ordinal, item.title]))
      .toEqual([[1, "Apply rule 4?"], [2, "Waiting on issue abc1234"]]);
    expect((await take(other, { named: "harness-review" })).body.moved).toEqual([]);
  });

  it("hands the whole agenda to another session, and refuses targets that name nothing or the caller", async () => {
    await add(main, "note", "Host restarts at noon");
    const handed = await call("POST", "/api/agenda/hand", main, { to: ref(other), items: [] });
    expect(handed.body.agenda.holder).toEqual({ provider: "claude", provider_session_id: OTHER_SESSION });
    expect((await agendaOf(other)).items.map((item: any) => item.title)).toEqual(["Host restarts at noon"]);
    for (const to of ["not-a-ref", ref(subagent), ref(main)]) {
      expect((await call("POST", "/api/agenda/hand", main, { to, items: [] })).body.code).toBe("invalid_target");
    }
    expect((await take(main, { targets: ["no-such-agenda"] })).body.code).toBe("invalid_target");
  });

  it("names an item from any session by its agenda-item ref, which reads anywhere and resolves to its holder", async () => {
    await add(main, "note", "Host restarts at noon");
    const item = (await add(main, "ask", "Stop the idle host?")).body.item;
    expect(item.id.startsWith(item.short_id)).toBe(true);
    expect(item.short_id.length).toBeGreaterThanOrEqual(8);

    const read = await call("GET", `/api/agenda/items/agenda-item:${item.short_id}`, other);
    expect(read.body.item).toMatchObject({ id: item.id, ordinal: 2 });
    const refused = await call("POST", `/api/agenda/items/agenda-item:${item.short_id}/close`, other, { outcome: "x" });
    expect(refused.body.code).toBe("other_agenda");
    expect(refused.body.error).toContain(`mandible agenda take agenda-item:${item.short_id}`);
    expect((await call("POST", `/api/agenda/items/agenda-item:${item.short_id}/close`, main, { outcome: "done" })).body.item.id).toBe(item.id);
    for (const form of [item.id, `item:${item.short_id}`, "agenda-item:0000"]) {
      expect((await call("GET", `/api/agenda/items/${form}`, other)).body.code).toBe("item_not_found");
    }

    const resolved = (await call("GET", `/api/refs/resolve?ref=agenda-item:${item.short_id}`, null)).body.resolution;
    expect(resolved).toMatchObject({ status: "resolved", kind: "agenda-item",
      entity: { id: item.id, short_id: item.short_id, title: "Stop the idle host?", holder: { provider: "claude", provider_session_id: SESSION } } });
    const route = (await call("GET", `/api/refs/resolve?kind=agenda-item&ref=${item.short_id}`, null)).body.resolution;
    expect(route).toMatchObject({ status: "resolved", entity: { id: item.id } });
  });
});

describe("agenda rules and pins", () => {
  const quote = (agent: AmbientProviderIdentity, title: string, words: string) =>
    call("POST", "/api/agenda/items", agent, { kind: "rule", title, quote: words });
  const hook = async (event: string) => (await call("POST", "/api/notices/collect", null,
    { provider: "claude", session_id: SESSION, event })).body.notices as Array<{ text: string }>;

  it("adds an agent's rule only as a quote of the user, and refuses the agent's every change to it", async () => {
    expect((await add(main, "rule", "Run the suite first", "Always run the suite first.")).status).toBe(400);
    expect((await quote(main, "Broken", ':::spec-item{key="go" type="verdict" required="true"}\nOk?\n:::\n')).body.code)
      .toBe("invalid_directives");
    const added = await quote(subagent, "Run the suite first", "for this session, always run the suite before you commit");
    expect(added.status).toBe(201);
    expect(added.body.item).toMatchObject({ ordinal: 1, kind: "rule", body: "for this session, always run the suite before you commit",
      author: { kind: "agent", agent_ref: ref(subagent) } });

    for (const [method, url, body] of [
      ["PATCH", "/api/agenda/items/1", { body: "run the suite sometimes" }],
      ["PATCH", "/api/agenda/items/1", { kind: "note" }],
      ["POST", "/api/agenda/items/1/close", { outcome: "no longer needed" }],
    ] as const) expect((await call(method, url, main, body)).body.code).toBe("user_required");
    await add(main, "note", "Preview on port 4100");
    expect((await call("PATCH", "/api/agenda/items/2", main, { kind: "rule" })).body.code).toBe("user_required");
    expect((await call("GET", "/api/agenda/items/1", main)).body.item).toMatchObject({ kind: "rule", state: { status: "open" },
      body: "for this session, always run the suite before you commit" });
  });

  it("leaves rules out of the turn-end check and prints them in full after a compaction and on a take", async () => {
    await quote(main, "Run the suite first", "always run the suite\n\nbefore you commit");
    await hook("turn_start");
    expect(await hook("turn_end")).toEqual([]);

    await add(main, "wait", "Waiting on the nightly run");
    const [compacted] = await hook("compacted");
    expect(compacted.text).toContain(`rule 1: Run the suite first (quoted by ${ref(main)}; not confirmed by the user)\n  always run the suite\n\n  before you commit`);
    expect(compacted.text.indexOf("rule 1:")).toBeLessThan(compacted.text.indexOf("Waiting on the nightly run"));
    expect(compacted.text).not.toMatch(/\t rule\t/);
    const [check] = await hook("turn_end");
    expect(check.text).toMatch(/has 1 open item,/);

    const taken = await call("POST", "/api/agenda/take", other, { targets: [ref(main)] });
    expect(taken.body.rules.map((rule: any) => [rule.ordinal, rule.title])).toEqual([[1, "Run the suite first"]]);
  });

  it("orders pinned items first within open and closed, and pins only the caller's items", async () => {
    for (const title of ["One", "Two", "Three", "Four"]) await add(main, "note", title);
    await call("POST", "/api/agenda/items/4/close", main, { outcome: "done" });
    const order = async () => (await call("GET", "/api/agenda", main)).body.items.map((item: any) => item.ordinal);

    await call("POST", "/api/agenda/items/2/pin", main);
    expect((await call("POST", "/api/agenda/items/3/pin", subagent)).body.item.pinned_at).toEqual(expect.any(Number));
    await call("POST", "/api/agenda/items/4/pin", main);
    expect(await order()).toEqual([2, 3, 1, 4]);
    await call("POST", "/api/agenda/items/2/unpin", main);
    expect(await order()).toEqual([3, 1, 2, 4]);

    const item = (await call("GET", "/api/agenda/items/1", main)).body.item;
    expect((await call("POST", `/api/agenda/items/agenda-item:${item.short_id}/pin`, other)).body.code).toBe("other_agenda");
  });
});

describe("overview derived rows", () => {
  it("lists the session family's requests awaiting approval and armed reminders, and no one else's", async () => {
    const insertRequest = (id: string, approval: number | null, status: string, holder: string) => {
      db.prepare(`INSERT INTO requests (id, command, title, status, created_at, updated_at, expires_at, type, approval_required)
        VALUES (?, 'true', ?, ?, 1, 1, 9999999999999, 'merge', ?)`).run(id, `title ${id}`, status, approval);
      db.prepare("INSERT INTO request_responsibility (request_id, responsibility_session_id) VALUES (?, ?)").run(id, holder);
    };
    insertRequest("req-sub", 1, "pending", ref(subagent));
    insertRequest("req-self-merge", 0, "pending", ref(main));
    insertRequest("req-done", 1, "merged", ref(main));
    insertRequest("req-other", null, "pending", ref(other));

    const userId = createUser(db, { slug: "overview-agent", kind: "agent", display_name: "Overview Agent" }, 1).id;
    const projectId = resolveProjectForCheckout(db, { root: "/tmp/overview-project", name: "overview-project",
      remoteUrl: "https://example.test/overview-project.git", defaultBranch: "main" }, 1).project.id;
    const arm = (agent: AmbientProviderIdentity, message: string) => withRequestOrigin(agent, () => createManagedReminder(db,
      { schema: "mandible-reminder@1", idempotency_key: message, project: "overview-project", message,
        predicate: { kind: "at", at: "2099-01-01T00:00:00Z" } } as never,
      { userId, evidenceMethod: "api_token" }, { now: 1, projectId }));
    arm(subagent, "check the run");
    arm(other, "not ours");

    const overview = (await call("GET", "/api/agenda", main)).body;
    expect(overview.approvals.map((row: any) => [row.request_id, row.responsibility_session_id])).toEqual([["req-sub", ref(subagent)]]);
    expect(overview.reminders.map((reminder: any) => reminder.revision.payload.message)).toEqual(["check the run"]);
  });
});

describe("overview rows held by a subagent not yet indexed", () => {
  it("counts a pending request and an issue held by any subagent of the session, and none of another session's", async () => {
    const unseen = ref({ provider: "claude", agent_id: "a9f8e7d6c5b4a3f2e", session_id: SESSION });
    const stranger = ref({ provider: "claude", agent_id: "a9f8e7d6c5b4a3f2e", session_id: OTHER_SESSION });
    for (const [id, holder] of [["req-unseen", unseen], ["req-stranger", stranger]]) {
      db.prepare(`INSERT INTO requests (id, command, title, status, created_at, updated_at, expires_at, type, approval_required)
        VALUES (?, 'true', ?, 'pending', 1, 1, 9999999999999, 'merge', 1)`).run(id, `title ${id}`);
      db.prepare("INSERT INTO request_responsibility (request_id, responsibility_session_id) VALUES (?, ?)").run(id, holder);
    }
    const project = insertRawLedgerProject(db, { name: "overview-project" });
    for (const [issue, holder] of [["aaaaaaa1", unseen], ["bbbbbbb1", stranger]]) {
      insertRawLedgerIssue(db, { id: issue, projectId: project });
      db.prepare(`INSERT INTO work_units (id, issue_id, ledger_issue_id, repo_id, branch, kind, state, responsibility_session_id, created_at)
        VALUES (?, ?, ?, 'overview-project', ?, 'feature', 'open', ?, 1)`).run(`wu-${issue}`, issue.slice(0, 7), issue, `feature/${issue}`, holder);
    }

    const overview = (await call("GET", `/api/sessions/${SESSION}/overview`, null)).body;
    expect(overview.approvals.map((row: any) => row.request_id)).toEqual(["req-unseen"]);
    expect(overview.issues.items.map((issue: any) => issue.issue_id)).toEqual(["aaaaaaa1"]);
  });
});

describe("agenda turn-end check", () => {
  const hook = async (event: string, agentId?: string) => (await call("POST", "/api/notices/collect", null,
    { provider: "claude", session_id: SESSION, event, ...(agentId ? { agent_id: agentId } : {}) })).body.notices as Array<{ text: string }>;
  const review = (agent: AmbientProviderIdentity) => call("POST", "/api/agenda/review", agent);

  it("refuses the main agent's turn end once per unreviewed turn with open items, and never a subagent's", async () => {
    await add(main, "wait", "Child agent building the tab");
    await add(main, "note", "Preview on port 4100");
    await add(main, "note", "Settled already");
    await call("POST", "/api/agenda/items/3/close", main, { outcome: "done" });

    // A turn whose start the daemon did not see is not refused.
    expect(await hook("turn_end")).toEqual([]);
    await hook("turn_start");
    expect(await hook("turn_end", SUBAGENT)).toEqual([]);
    const [notice, ...rest] = await hook("turn_end");
    expect(rest).toEqual([]);
    expect(notice.text).toMatch(/\b1\twait\tChild agent building the tab\t\d+s\n {2}2\tnote\tPreview on port 4100\t/);
    expect(notice.text).not.toContain("Settled already");

    // A subagent's review does not count for the main agent; the main agent's own does, until its next turn.
    expect((await review(subagent)).status).toBe(200);
    expect(await hook("turn_end")).toHaveLength(1);
    expect((await review(main)).body.items).toHaveLength(3);
    expect(await hook("turn_end")).toEqual([]);
    await hook("turn_start");
    expect(await hook("turn_end")).toHaveLength(1);

    // With every item closed there is nothing to review.
    await call("POST", "/api/agenda/items/1/close", main, { outcome: "merged" });
    await call("POST", "/api/agenda/items/2/close", main, { outcome: "stopped" });
    expect(await hook("turn_end")).toEqual([]);
  });

  it("prints the open items after a compaction, and nothing at a step", async () => {
    expect(await hook("compacted")).toEqual([]);
    await add(main, "ask", "Stop the idle host?");
    expect((await hook("compacted")).map((notice) => notice.text.split("\n")[1])).toEqual([expect.stringMatching(/^ {2}1\task\tStop the idle host\?\t/)]);
    expect(await hook("step")).toEqual([]);
  });
});
