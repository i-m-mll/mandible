// Where an agenda item stands: positions derived from the agenda's holder, the
// received state of submissions, and the current text's submission; unreceived
// answers raised again to a new holder; the cross-session read; and the nav count.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";

import type { AmbientProviderIdentity } from "../src/ambient-provider-identity.js";
import type { AgendaItem, AgendaListedItem } from "../src/contracts.js";
import { readDashboardBadgeCounts } from "../src/dashboard-badges.js";
import { setDb, type Db } from "../src/db.js";
import { AGENDA_SUBMISSION_NOTICES_MIGRATION } from "../src/db-migrations-agenda-delivery.js";
import { resolveProjectForCheckout } from "../src/ledger/projects.js";
import { NoticeLog } from "../src/notices/log.js";
import { DEFAULT_WAKE_ENVIRONMENT } from "../src/notices/wake/environment.js";
import { WakeReconciler } from "../src/notices/wake/reconciler.js";
import { WakeRouteStore } from "../src/notices/wake/routes.js";
import { agendaState } from "./helpers/agenda-state.js";
import { registerAgendaRoutes } from "../src/routes/agenda.js";
import { registerNoticeRoutes } from "../src/routes/notices.js";
import { registerSessionRoutes } from "../src/routes/sessions.js";
import { SessionRegistry } from "../src/registry.js";
import type { Router } from "../src/server.js";
import { setupOperator } from "../src/users/store.js";
import { authenticatedTestRouter } from "./helpers/authenticated-router.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";

const ORIGIN = "https://preview-test.mandible.localhost:19421";
const A = "4be0c2a1-6b44-4a43-9d2e-0d6f1c9a7e21";
const B = "7c1d2e3f-0000-4a43-9d2e-0d6f1c9a7e21";
const C = "9e8d7c6b-1111-4a43-9d2e-0d6f1c9a7e21";
const agent = (session: string): AmbientProviderIdentity => ({ provider: "claude", agent_id: session, session_id: session });
const ASK = ':::spec-item{key="go" type="verdict" required="true"}\nStop the idle host?\n:::\n';

let db: Db;
let router: Router;
let woken: string[];

beforeEach(() => {
  db = migratedMemoryDb();
  setDb(db);
  router = authenticatedTestRouter(setupOperator(db, { display_name: "Operator", email: "op@example.test" }));
  woken = [];
  const agenda = agendaState(db, ORIGIN);
  registerSessionRoutes(router, new SessionRegistry(db));
  registerAgendaRoutes(router, db, inlineLedgerReader(() => db), agenda, async (session) => { woken.push(session.provider_session_id); }, null);
  const noRoute = async () => ({ ok: false as const, error: { code: "no_route" as const } });
  registerNoticeRoutes(router, new NoticeLog(db, () => null, () => null), db, { reconciler: new WakeReconciler({ db,
    routes: new WakeRouteStore(), executors: { claude: noRoute, codex: noRoute, antigravity: noRoute },
    environment: DEFAULT_WAKE_ENVIRONMENT, kinds: ["message"], logger: () => undefined }) }, agenda);
  for (const [id, session, cwd] of [["a-row", A, "/work/alpha"], ["b-row", B, "/work/beta"], ["c-row", C, null]] as const) {
    db.prepare(`INSERT INTO conversations (id, source, source_hash, source_mtime, title, started_at, session_id, cwd, is_sidechain)
      VALUES (?, 'claude_code', 'hash', 0, ?, '2026-10-01T10:00:00Z', ?, ?, 0)`).run(id, id, session, cwd);
  }
});

afterEach(() => db.close());

async function call(method: string, url: string, body?: unknown, from: string | null = null) {
  const response = await router.invoke({ method, url, ...(body === undefined ? {} : { body }), ...(from ? { ambient_identity: agent(from) } : {}) });
  return { status: response.status, body: response.body as any };
}

const add = (session: string, kind: string, title: string, body = "") => call("POST", "/api/agenda/items", { kind, title, body }, session);
const agendaItems = async (session: string): Promise<AgendaItem[]> => (await call("GET", "/api/agenda", undefined, session)).body.items;
const item = async (session: string, ordinal: number) => (await agendaItems(session)).find((entry) => entry.ordinal === ordinal)!;
const positions = async (session: string) => (await agendaItems(session)).map((entry) => [entry.title, entry.position]);
/** The session's hooks run: they collect its owed notices and acknowledge writing them into the session. */
async function deliver(session: string) {
  const { notices } = (await call("POST", "/api/notices/collect", { provider: "claude", session_id: session, event: "turn_start" })).body;
  expect(notices.length).toBeGreaterThan(0);
  expect((await call("POST", "/api/notices/delivered", { ids: notices.map((notice: { id: string }) => notice.id) })).status).toBe(200);
}

/** The user answers the ask and sends everything pending on `session`'s agenda. */
async function answerAndSend(session: string, ordinal: number) {
  const current = await item(session, ordinal);
  expect((await call("POST", `/api/agenda/items/agenda-item:${current.id}/answers`, { round_id: current.round_id, key: "go",
    mutation: { operation: "set", expected_response_event_id: null, value: { verdict: "keep" } } })).status).toBe(201);
  const pending = (await agendaItems(session)).flatMap((entry) => entry.review.pending);
  expect((await call("POST", "/api/agenda/submit", { pending })).status).toBe(201);
}

function setExecution(session: string, kind: "ended" | "stopped") {
  db.prepare(`INSERT INTO provider_session_execution (provider, provider_session_id, source, state_json, native_event, observed_at)
    VALUES ('claude', ?, 'claude_hook', ?, 'test', 1) ON CONFLICT(provider, provider_session_id) DO UPDATE SET state_json = excluded.state_json`)
    .run(session, JSON.stringify(kind === "ended" ? { kind, reason: null } : { kind }));
}

describe("agenda item positions", () => {
  it("moves an ask from your move through not received to waiting, and back to your move when the agent edits it", async () => {
    await add(A, "ask", "Stop the idle host?", ASK);
    await add(A, "wait", "Waiting on the nightly run");
    await add(A, "note", "Host restarts at noon");
    expect(await positions(A)).toEqual([
      ["Stop the idle host?", "your_move"], ["Waiting on the nightly run", "waiting"], ["Host restarts at noon", "notes"]]);

    await answerAndSend(A, 1);
    expect((await item(A, 1)).position).toBe("not_received");
    expect((await call("GET", `/api/agenda/items/1`, undefined, A)).body.submissions).toMatchObject([{ received: false }]);

    await deliver(A);
    expect((await item(A, 1)).position).toBe("waiting");
    expect((await call("GET", `/api/agenda/items/1`, undefined, A)).body.submissions).toMatchObject([{ received: true }]);

    await call("PATCH", "/api/agenda/items/1", { title: "Stop both idle hosts?" }, A);
    expect((await item(A, 1)).position).toBe("your_move");

    await call("POST", "/api/agenda/items/3/close", { outcome: "noted" }, A);
    expect((await item(A, 3)).position).toBe("closed");
  });

  it("shows an unnamed agenda's items as orphaned while its holder has ended or is archived, and a named agenda's never", async () => {
    await add(A, "wait", "Waiting on the nightly run");
    expect((await call("POST", "/api/agenda/rules", { session: `agent:claude:${A}:${A}`, title: "Ask before deleting", body: "Ask me first." })).status).toBe(201);
    const byTitle = async () => new Map(await positions(A) as Array<[string, string]>);
    setExecution(A, "ended");
    expect(await byTitle()).toEqual(new Map([["Waiting on the nightly run", "orphaned"], ["Ask before deleting", "rules"]]));
    setExecution(A, "stopped");
    expect((await byTitle()).get("Waiting on the nightly run")).toBe("waiting");
    db.prepare("INSERT INTO conversation_archive_states (conversation_id, archived_at) VALUES ('a-row', 1)").run();
    expect((await byTitle()).get("Waiting on the nightly run")).toBe("orphaned");

    await call("POST", "/api/agenda/take", { named: "harness-review" }, B);
    await add(B, "wait", "Waiting on issue abc1234");
    setExecution(B, "ended");
    expect(await positions(B)).toEqual([["Waiting on issue abc1234", "waiting"]]);
  });

  it("shows an unnamed agenda's item as orphaned once its holder has taken another agenda", async () => {
    await add(A, "note", "Settled");
    await call("POST", "/api/agenda/items/1/close", { outcome: "done" }, A);
    const settled = await item(A, 1);
    await call("POST", "/api/agenda/take", { named: "harness-review" }, A);
    const reopened = await call("POST", `/api/agenda/items/agenda-item:${settled.id}/reopen`);
    expect(reopened.body.item).toMatchObject({ agenda_id: settled.agenda_id, position: "orphaned" });
  });
});

describe("agenda transfers", () => {
  it("keeps a named agenda's open items when its holder takes another agenda", async () => {
    await call("POST", "/api/agenda/take", { named: "harness-review" }, A);
    await add(A, "ask", "Apply rule 4?");
    await add(B, "note", "B's own");
    const taken = await call("POST", "/api/agenda/take", { targets: [`agent:claude:${B}:${B}`] }, A);
    expect(taken.body.moved).toEqual([]);
    await call("POST", "/api/agenda/take", { named: "harness-review" }, C);
    expect((await agendaItems(C)).map((entry) => entry.title)).toEqual(["Apply rule 4?"]);
  });

  it("raises an answer no session received to the session that takes the agenda, once, and counts it received when that session gets it", async () => {
    await add(A, "ask", "Stop the idle host?", ASK);
    await answerAndSend(A, 1);
    const owed = (session: string) => db.prepare(`SELECT text FROM notifications WHERE subject_kind = 'agenda_submission'
      AND recipient_id = ? AND delivered_at IS NULL`).all(session) as Array<{ text: string }>;
    expect(owed(A)).toHaveLength(1);

    await call("POST", "/api/agenda/take", { targets: [`agent:claude:${A}:${A}`] }, B);
    expect(owed(B)).toEqual([{ text: expect.stringContaining("answered go: keep") }]);
    expect(owed(B)[0].text).toContain("Stop the idle host?");
    expect(woken).toContain(B);
    expect((await item(B, 1)).position).toBe("not_received");

    // Taking it back after another session held it raises nothing new: B already has the notice that carries it.
    const agendaA = `agent:claude:${A}:${A}`;
    await call("POST", "/api/agenda/take", { targets: [agendaA] }, C);
    expect(owed(C)).toHaveLength(1);
    await call("POST", "/api/agenda/take", { targets: [agendaA] }, B);
    expect(owed(B)).toHaveLength(1);

    await deliver(B);
    expect((await item(B, 1)).position).toBe("waiting");
    // Once received, the answer is raised to no later holder.
    const D = "3f2e1d0c-2222-4a43-9d2e-0d6f1c9a7e21";
    await call("POST", "/api/agenda/take", { targets: [agendaA] }, D);
    expect(owed(D)).toEqual([]);
  });

  it("raises a moved item's unreceived answer to the holder of the agenda it moves to", async () => {
    await add(A, "ask", "Stop the idle host?", ASK);
    await add(B, "note", "B's own");
    await answerAndSend(A, 1);
    await call("POST", "/api/agenda/hand", { to: `agent:claude:${B}:${B}`, items: ["1"] }, A);
    const owed = db.prepare(`SELECT subject_kind, text FROM notifications WHERE recipient_id = ? AND delivered_at IS NULL`).all(B) as any[];
    expect(owed).toEqual([{ subject_kind: "agenda_hand", text: expect.stringMatching(
      new RegExp(`^Mandible: agent:claude:${A}:${A} handed agenda item 2[^]*Item 2, "Stop the idle host\\?"[^]*answered go: keep`)) }]);
    expect(woken).toContain(B);
    await deliver(B);
    expect((await item(B, 2)).position).toBe("waiting");
  });

  it("shows an item the user handed to a session as not received until that session takes the notice", async () => {
    await add(A, "wait", "Waiting on the nightly run");
    await add(B, "note", "B's own");
    const handed = await item(A, 1);
    expect((await call("POST", "/api/agenda/hand", { to: `agent:claude:${B}:${B}`, items: [] })).status).toBe(400);
    expect((await call("POST", "/api/agenda/hand", { to: `agent:claude:${B}:${B}`, items: [`agenda-item:${handed.short_id}`] })).status).toBe(200);
    expect(woken).toContain(B);
    expect(await positions(B)).toEqual(expect.arrayContaining([["Waiting on the nightly run", "not_received"], ["B's own", "notes"]]));
    expect(db.prepare(`SELECT subject_id, text FROM notifications WHERE subject_kind = 'agenda_hand' AND recipient_id = ?`).all(B))
      .toEqual([{ subject_id: handed.id, text: expect.stringContaining("Mandible: the user handed agenda item 2") }]);
    await deliver(B);
    expect(await positions(B)).toEqual(expect.arrayContaining([["Waiting on the nightly run", "waiting"]]));
  });
});

describe("cross-session read and nav count", () => {
  it("lists open items across agendas with agenda, holder, project and position, closed items on request, and counts what waits on the user", async () => {
    resolveProjectForCheckout(db, { root: "/work/alpha", name: "alpha", remoteUrl: "https://example.test/alpha.git", defaultBranch: "main" }, 1);
    await add(A, "ask", "Stop the idle host?", ASK);
    await call("POST", "/api/agenda/items", { kind: "rule", title: "No force pushes", quote: "never force push" }, A);
    await add(A, "note", "Done already");
    await call("POST", "/api/agenda/items/3/close", { outcome: "done" }, A);
    await add(B, "wait", "Waiting on the nightly run");
    setExecution(B, "ended");
    await call("POST", "/api/agenda/take", { named: "harness-review" }, C);
    await add(C, "ask", "Apply rule 4?", ASK);
    await answerAndSend(C, 1);

    const open = (await call("GET", "/api/agenda/items")).body;
    const byTitle = new Map<string, AgendaListedItem>(open.items.map((entry: AgendaListedItem) => [entry.title, entry]));
    expect([...byTitle.keys()].sort()).toEqual(["Apply rule 4?", "No force pushes", "Stop the idle host?", "Waiting on the nightly run"]);
    expect(byTitle.get("No force pushes")?.position).toBe("rules");
    expect(byTitle.get("Stop the idle host?")).toMatchObject({ position: "your_move", agenda: { name: null },
      holder: { session: { provider: "claude", provider_session_id: A }, agent_ref: `agent:claude:${A}:${A}`, gone: false },
      project: { project_key: expect.any(String), display_name: "alpha" } });
    expect(byTitle.get("Waiting on the nightly run")).toMatchObject({ position: "orphaned", holder: { gone: true }, project: null });
    expect(byTitle.get("Apply rule 4?")).toMatchObject({ position: "not_received", agenda: { name: "harness-review" } });
    expect(open.closed_count).toBe(1);

    const closed = (await call("GET", "/api/agenda/items?closed=1")).body.items;
    expect(closed.map((entry: AgendaListedItem) => [entry.title, entry.position])).toEqual([["Done already", "closed"]]);
    const ofB = (await call("GET", `/api/agenda/items?session=${B}`)).body;
    expect(ofB.items.map((entry: AgendaListedItem) => entry.title)).toEqual(["Waiting on the nightly run"]);
    expect(ofB.closed_count).toBe(0);
    expect((await call("GET", `/api/agenda/items?session=${A}`)).body.closed_count).toBe(1);

    expect(readDashboardBadgeCounts(db).agenda).toBe(3);
    await deliver(C);
    expect(readDashboardBadgeCounts(db).agenda).toBe(2);
  });

  it("links each stored submission notice to the submissions its send made on its agenda", async () => {
    await add(A, "ask", "Stop the idle host?", ASK);
    await add(A, "ask", "Stop the other host?", ASK);
    await add(B, "ask", "B's question", ASK);
    for (const [session, ordinal] of [[A, 1], [A, 2], [B, 1]] as const) {
      const current = await item(session, ordinal);
      await call("POST", `/api/agenda/items/agenda-item:${current.id}/answers`, { round_id: current.round_id, key: "go",
        mutation: { operation: "set", expected_response_event_id: null, value: { verdict: "keep" } } });
    }
    const pending = [...await agendaItems(A), ...await agendaItems(B)].flatMap((entry) => entry.review.pending);
    expect((await call("POST", "/api/agenda/submit", { pending })).status).toBe(201);
    const links = () => db.prepare("SELECT submission_id, notification_id FROM agenda_submission_notices ORDER BY 1, 2").all();
    const stored = links();
    expect(stored).toHaveLength(3);
    db.exec("DELETE FROM agenda_submission_notices");
    db.exec(AGENDA_SUBMISSION_NOTICES_MIGRATION.statements.at(-1)!);
    expect(links()).toEqual(stored);
  });
});
