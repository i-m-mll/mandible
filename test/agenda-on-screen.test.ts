// Whether a session's agenda needs showing: from its user's-move items, where
// connected pages stand, and which item texts it has presented; printed by
// `mandible agenda` and refused once at the main agent's turn end.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AmbientProviderIdentity } from "../src/ambient-provider-identity.js";
import type { AgendaState } from "../src/agenda/turn-check.js";
import { DOMAIN_EVENTS } from "../src/contracts.js";
import { setDb, type Db } from "../src/db.js";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { NoticeLog } from "../src/notices/log.js";
import { DEFAULT_WAKE_ENVIRONMENT } from "../src/notices/wake/environment.js";
import { WakeReconciler } from "../src/notices/wake/reconciler.js";
import { WakeRouteStore } from "../src/notices/wake/routes.js";
import { registerAgendaRoutes } from "../src/routes/agenda.js";
import { registerNoticeRoutes } from "../src/routes/notices.js";
import { Router } from "../src/server.js";
import { SseManager, setSseManager } from "../src/sse.js";
import { agendaState } from "./helpers/agenda-state.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";

const ORIGIN = "https://preview-test.mandible.localhost:19421";
const SESSION = "4be0c2a1-6b44-4a43-9d2e-0d6f1c9a7e21";
const OTHER = "7c1d2e3f-0000-4a43-9d2e-0d6f1c9a7e21";
const SUBAGENT = "a1b2c3d4e5f6a7b8c";
const main: AmbientProviderIdentity = { provider: "claude", agent_id: SESSION, session_id: SESSION };
const subagent: AmbientProviderIdentity = { provider: "claude", agent_id: SUBAGENT, session_id: SESSION };
const session = { provider: "claude" as const, provider_session_id: SESSION };
const other = { provider: "claude" as const, provider_session_id: OTHER };

let db: Db;
let router: Router;
let agenda: AgendaState;

beforeEach(() => {
  db = migratedMemoryDb();
  setDb(db);
  const sse = new SseManager();
  setSseManager(sse);
  router = new Router();
  agenda = agendaState(db, ORIGIN);
  sse.observe((type) => { if (type === DOMAIN_EVENTS.AGENDA_CHANGED) agenda.presence.agendaChanged(); });
  registerAgendaRoutes(router, db, inlineLedgerReader(() => db), agenda, async () => undefined, null);
  const noRoute = async () => ({ ok: false as const, error: { code: "no_route" as const } });
  registerNoticeRoutes(router, new NoticeLog(db, () => null, () => null), db, { reconciler: new WakeReconciler({ db,
    routes: new WakeRouteStore(), executors: { claude: noRoute, codex: noRoute, antigravity: noRoute },
    environment: DEFAULT_WAKE_ENVIRONMENT, kinds: ["message"], logger: () => undefined }) }, agenda);
  for (const [id, sessionId, agentId, parent] of [
    ["main-row", SESSION, null, null], ["sub-row", SESSION, SUBAGENT, "main-row"], ["other-row", OTHER, null, null],
  ] as const) {
    db.prepare(`INSERT INTO conversations (id, source, source_hash, source_mtime, title, started_at, session_id,
        parent_conversation_id, parent_source, parent_session_id, is_sidechain, agent_id)
      VALUES (?, 'claude_code', 'hash', 0, ?, '2026-10-01T10:00:00Z', ?, ?, ?, ?, ?, ?)`)
      .run(id, id, sessionId, parent, parent ? "claude_code" : null, parent ? sessionId : null, agentId ? 1 : 0, agentId);
  }
});

afterEach(() => { setSseManager(null); db.close(); });

async function call(method: string, url: string, agent: AmbientProviderIdentity | null, body?: unknown) {
  const response = await router.invoke({ method, url, ...(body === undefined ? {} : { body }), ...(agent ? { ambient_identity: agent } : {}) });
  return { status: response.status, body: response.body as any };
}

const add = (kind: string, title: string) => call("POST", "/api/agenda/items", main, { kind, title, body: "" });
const needsShowing = async (agent = main) => (await call("POST", "/api/agenda/review", agent)).body.needs_showing;
const hook = async (event: string, agentId?: string) => (await call("POST", "/api/notices/collect", null,
  { provider: "claude", session_id: SESSION, event, ...(agentId ? { agent_id: agentId } : {}) })).body.notices as Array<{ text: string }>;

describe("agenda on screen", () => {
  it("needs showing for unpresented user's-move items while no visible page shows the agenda", async () => {
    await add("ask", "Merge the branch?");
    await add("note", "Preview on port 4100");
    await add("wait", "Waiting on the nightly run");
    await call("POST", "/api/agenda/items", main, { kind: "rule", title: "Suite first", quote: "always run the suite first" });
    await add("ask", "Stop the idle host?");

    expect(await needsShowing()).toEqual({
      items: [1, 5], url: `${ORIGIN}/agenda?session=4be0c2a1`, screen: "absent",
      line: `Mandible: this session's agenda is not on screen (no page has it open); items 1, 5 are the user's move. Show ${ORIGIN}/agenda?session=4be0c2a1`,
    });
    expect(await needsShowing(subagent)).toBeNull();

    // A page showing another session's agenda, or this one hidden, leaves it off screen.
    const page = {};
    agenda.presence.report(page, [other], true);
    expect((await needsShowing()).screen).toBe("absent");
    agenda.presence.report(page, [session], false);
    expect(await needsShowing()).toMatchObject({ items: [1, 5], screen: "hidden" });

    // A visible page presents what it shows, which stays presented once it is hidden or gone.
    agenda.presence.report(page, [session], true);
    expect(await needsShowing()).toBeNull();
    agenda.presence.report(page, [session], false);
    expect(await needsShowing()).toBeNull();
    agenda.presence.closed(page);
    expect(await needsShowing()).toBeNull();

    // An item added while a page shows the agenda is presented; one added after it closed is not.
    agenda.presence.report(page, [session], true);
    await add("ask", "Rotate the key?");
    agenda.presence.closed(page);
    await add("ask", "Delete the old bucket?");
    expect(await needsShowing()).toMatchObject({ items: [7], screen: "absent" });

    // An edit that makes an item the user's move again makes it unpresented.
    await call("PATCH", "/api/agenda/items/1", main, { title: "Merge the branch into main?" });
    expect((await needsShowing()).items).toEqual([1, 7]);
  });

  it("refuses the main agent's turn end once per item text, and never a subagent's", async () => {
    await add("ask", "Merge the branch?");
    await hook("turn_start");
    await call("POST", "/api/agenda/review", main);
    expect(await hook("turn_end", SUBAGENT)).toEqual([]);
    const [refusal, ...rest] = await hook("turn_end");
    expect(rest).toEqual([]);
    expect(refusal.text).toBe(`Mandible: this session's agenda is not on screen (no page has it open); item 1 is the user's move. Show ${ORIGIN}/agenda?session=4be0c2a1`);

    // The refusal presented the item: neither the next turn end nor `mandible agenda` asks for it again.
    await hook("turn_start");
    await call("POST", "/api/agenda/review", main);
    expect(await hook("turn_end")).toEqual([]);
    expect(await needsShowing()).toBeNull();

    // A new item text is asked for once more, beside the review the turn owes.
    await add("ask", "Stop the idle host?");
    await hook("turn_start");
    const [both] = await hook("turn_end");
    expect(both.text).toMatch(/you have not run `mandible agenda` this turn[\s\S]*\n\nMandible: this session's agenda is not on screen \(no page has it open\); item 2 is the user's move\./);
  });

  it("asks for nothing when the agenda holds nothing that is the user's move", async () => {
    await add("wait", "Waiting on the nightly run");
    await add("note", "Preview on port 4100");
    await call("POST", "/api/agenda/items", main, { kind: "rule", title: "Suite first", quote: "always run the suite first" });
    expect(await needsShowing()).toBeNull();
    await hook("turn_start");
    await call("POST", "/api/agenda/review", main);
    expect(await hook("turn_end")).toEqual([]);
  });
});
