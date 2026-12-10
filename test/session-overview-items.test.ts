// Overview items: authored by a session's agents, keyed on the provider
// session, with answer fields only in an `ask`; and the overview payload's
// derived rows for the session and its descendants.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";

import type { AmbientProviderIdentity } from "../src/ambient-provider-identity.js";
import { setDb, type Db } from "../src/db.js";
import { createManagedReminder } from "../src/managed-reminders.js";
import { resolveProjectForCheckout } from "../src/ledger/projects.js";
import { withRequestOrigin } from "../src/request-origin.js";
import { SessionRegistry } from "../src/registry.js";
import { registerOverviewRoutes } from "../src/routes/overview.js";
import { registerSessionRoutes } from "../src/routes/sessions.js";
import { OverviewTurns } from "../src/session-overview/turn-check.js";
import { NoticeLog } from "../src/notices/log.js";
import { DEFAULT_WAKE_ENVIRONMENT } from "../src/notices/wake/environment.js";
import { WakeReconciler } from "../src/notices/wake/reconciler.js";
import { WakeRouteStore } from "../src/notices/wake/routes.js";
import { registerNoticeRoutes } from "../src/routes/notices.js";
import { Router } from "../src/server.js";
import { SseManager, setSseManager } from "../src/sse.js";
import { createUser } from "../src/users/store.js";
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
  registerSessionRoutes(router, new SessionRegistry(db), ORIGIN);
  const turns = new OverviewTurns();
  registerOverviewRoutes(router, db, inlineLedgerReader(() => db), ORIGIN, turns, async () => undefined);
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
  call("POST", "/api/overview/items", agent, { kind, title, body });

describe("overview items", () => {
  it("numbers items per provider session, and a subagent writes to its main thread's overview as itself", async () => {
    expect((await add(main, "note", "Host restarts at noon")).body.item.ordinal).toBe(1);
    const fromSubagent = await add(subagent, "wait", "Waiting on the nightly run");
    expect(fromSubagent.status).toBe(201);
    expect(fromSubagent.body.item).toMatchObject({ ordinal: 2, author_agent_ref: ref(subagent) });
    expect((await add(other, "note", "Unrelated")).body.item.ordinal).toBe(1);

    const overview = await call("GET", `/api/sessions/${SESSION}/overview`, null);
    expect(overview.body).toMatchObject({ status: "resolved" });
    expect(overview.body.items.map((item: any) => [item.ordinal, item.title]))
      .toEqual([[1, "Host restarts at noon"], [2, "Waiting on the nightly run"]]);
    expect(overview.body.url).toBe(`${ORIGIN}/overview?session=${SESSION.slice(0, 8)}`);
    expect((await call("GET", "/api/overview", subagent)).body.items).toHaveLength(2);
    expect((await call("GET", "/api/overview/items/1", other)).body.item.title).toBe("Unrelated");
  });

  it("refuses a write from a caller that is not one exact agent", async () => {
    expect((await call("POST", "/api/overview/items", null, { kind: "note", title: "x", body: "" })).body.code).toBe("agent_identity_required");
    expect((await call("GET", "/api/overview", { provider: "claude", agent_id: null, session_id: SESSION })).status).toBe(409);
  });

  it("keeps answer fields to well-formed directives in an ask", async () => {
    expect((await add(main, "ask", "Stop the host?", ANSWER)).status).toBe(201);
    expect((await add(main, "note", "Stop the host?", ANSWER)).body.code).toBe("invalid_directives");
    expect((await add(main, "ask", "Broken", ':::spec-item{key="go" type="essay" required="true"}\nWhy?\n:::\n')).body.code)
      .toBe("invalid_directives");
    expect((await call("PATCH", "/api/overview/items/1", main, { kind: "wait" })).body.code).toBe("invalid_directives");
    expect((await call("GET", "/api/overview/items/1", main)).body.item).toMatchObject({ kind: "ask", body: ANSWER });
    expect((await add(main, "note", "A time, 10:30, and a ref [issue:abc1234]")).status).toBe(201);
  });

  it("gives each version of an item its own review round", async () => {
    const added = (await add(main, "ask", "Stop the host?", ANSWER)).body.item;
    const retitled = (await call("PATCH", "/api/overview/items/1", main, { title: "Stop the idle host?" })).body.item;
    const reverted = (await call("PATCH", "/api/overview/items/1", main, { title: "Stop the host?" })).body.item;
    expect(retitled.round_id).not.toBe(added.round_id);
    expect(reverted.round_id).toBe(added.round_id);
    expect((await add(main, "ask", "Stop the host?", ANSWER)).body.item.round_id).not.toBe(added.round_id);
  });

  it("closes with an outcome and its closer, and reopens", async () => {
    await add(main, "ask", "Stop the host?");
    expect((await call("POST", "/api/overview/items/1/close", main, {})).status).toBe(400);
    const closed = await call("POST", "/api/overview/items/1/close", subagent, { outcome: "Stopped; see [issue:abc1234]" });
    expect(closed.body.item.state).toMatchObject({ status: "closed", outcome: "Stopped; see [issue:abc1234]",
      closed_by: { kind: "agent", agent_ref: ref(subagent) } });
    expect((await call("POST", "/api/overview/items/1/close", main, { outcome: "again" })).status).toBe(409);
    expect((await call("POST", "/api/overview/items/1/reopen", main)).body.item.state).toEqual({ status: "open" });
    expect((await call("POST", "/api/overview/items/1/reopen", main)).status).toBe(409);
    expect((await call("POST", "/api/overview/items/9/close", main, { outcome: "x" })).status).toBe(404);
  });
});

describe("overview move", () => {
  it("carries open items to the successor after its own, closes them here, and leaves their rounds behind", async () => {
    await add(main, "ask", "Stop the host?", ANSWER);
    await add(subagent, "wait", "Waiting on the nightly run");
    await add(main, "note", "Already settled");
    await call("POST", "/api/overview/items/3/close", main, { outcome: "done" });
    await add(main, "note", "Host restarts at noon");
    await add(other, "note", "The successor's own");
    const before = (await call("GET", "/api/overview/items/1", main)).body.item;

    const sse = new SseManager();
    setSseManager(sse);
    const emitted = vi.spyOn(sse, "broadcast");
    const moved = await call("POST", "/api/overview/move", subagent, { to: ref(other) });
    setSseManager(null);
    const changes = emitted.mock.calls.map(([event]: any) => [event.data.provider_session_id, event.data.ordinal]);
    expect(changes.toSorted()).toEqual([[SESSION, 1], [SESSION, 2], [SESSION, 4], [OTHER_SESSION, 2], [OTHER_SESSION, 3], [OTHER_SESSION, 4]]);
    expect(moved.status).toBe(200);
    expect(moved.body.to).toBe(ref(other));
    expect(moved.body.moved.map((entry: any) => [entry.from_ordinal, entry.item.ordinal, entry.item.title]))
      .toEqual([[1, 2, "Stop the host?"], [2, 3, "Waiting on the nightly run"], [4, 4, "Host restarts at noon"]]);
    expect(moved.body.moved[1].item).toMatchObject({ kind: "wait", author_agent_ref: ref(subagent), state: { status: "open" } });
    expect(moved.body.moved[0].item).toMatchObject({ body: ANSWER, created_at: before.created_at });
    expect(moved.body.moved[0].item.id).not.toBe(before.id);
    expect(moved.body.moved[0].item.round_id).not.toBe(before.round_id);

    const source = (await call("GET", "/api/overview", main)).body.items;
    expect(source.every((item: any) => item.state.status === "closed")).toBe(true);
    expect(source.find((item: any) => item.ordinal === 1)).toMatchObject({ id: before.id, round_id: before.round_id,
      state: { outcome: `handed to ${ref(other)}`, closed_by: { kind: "agent", agent_ref: ref(subagent) } } });
    expect(source.find((item: any) => item.ordinal === 3).state.outcome).toBe("done");

    expect((await call("POST", "/api/overview/move", main, { to: ref(other) })).body.moved).toEqual([]);
  });

  it("refuses a target that is not an exact agent ref of another session", async () => {
    await add(main, "note", "Stays here");
    for (const to of ["not-a-ref", ref(subagent), ref(main)]) {
      expect((await call("POST", "/api/overview/move", main, { to })).body.code).toBe("invalid_target");
    }
    expect((await call("GET", "/api/overview/items/1", main)).body.item.state).toEqual({ status: "open" });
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

    const overview = (await call("GET", "/api/overview", main)).body;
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

describe("overview turn-end check", () => {
  const hook = async (event: string, agentId?: string) => (await call("POST", "/api/notices/collect", null,
    { provider: "claude", session_id: SESSION, event, ...(agentId ? { agent_id: agentId } : {}) })).body.notices as Array<{ text: string }>;
  const review = (agent: AmbientProviderIdentity) => call("POST", "/api/overview/review", agent);

  it("refuses the main agent's turn end once per unreviewed turn with open items, and never a subagent's", async () => {
    await add(main, "wait", "Child agent building the tab");
    await add(main, "note", "Preview on port 4100");
    await add(main, "note", "Settled already");
    await call("POST", "/api/overview/items/3/close", main, { outcome: "done" });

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
    await call("POST", "/api/overview/items/1/close", main, { outcome: "merged" });
    await call("POST", "/api/overview/items/2/close", main, { outcome: "stopped" });
    expect(await hook("turn_end")).toEqual([]);
  });

  it("prints the open items after a compaction, and nothing at a step", async () => {
    expect(await hook("compacted")).toEqual([]);
    await add(main, "ask", "Stop the idle host?");
    expect((await hook("compacted")).map((notice) => notice.text.split("\n")[1])).toEqual([expect.stringMatching(/^ {2}1\task\tStop the idle host\?\t/)]);
    expect(await hook("step")).toEqual([]);
  });
});
