// The user's review of agenda items: rounds stored on first use, one submit
// across items as unsigned checkpoint submissions with one waking notice to the
// holder, drafts that outlive an edit without being drawn on the new text and can be edited on their own round, and
// closing an item, all addressed by item id.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";

import type { AmbientProviderIdentity } from "../src/ambient-provider-identity.js";
import type { AgendaItem } from "../src/contracts.js";
import { setDb, type Db } from "../src/db.js";
import { registerAgendaRoutes } from "../src/routes/agenda.js";
import { registerSessionRoutes } from "../src/routes/sessions.js";
import { AgendaTurns } from "../src/agenda/turn-check.js";
import { SessionRegistry } from "../src/registry.js";
import type { Router } from "../src/server.js";
import { setupOperator } from "../src/users/store.js";
import { authenticatedTestRouter } from "./helpers/authenticated-router.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";

const ORIGIN = "https://preview-test.mandible.localhost:19421";
const SESSION = "4be0c2a1-6b44-4a43-9d2e-0d6f1c9a7e21";
const agent: AmbientProviderIdentity = { provider: "claude", agent_id: SESSION, session_id: SESSION };
const CHOICE = ':::spec-item{key="host" type="single_choice" required="true"}\nWhich host?\n::option[Alpha]{key="a"}\n::option[Beta]{key="b"}\n:::\n';

let db: Db;
let router: Router;
let woken: string[];

beforeEach(() => {
  db = migratedMemoryDb();
  setDb(db);
  const operator = setupOperator(db, { display_name: "Operator", email: "op@example.test" });
  router = authenticatedTestRouter(operator);
  woken = [];
  registerSessionRoutes(router, new SessionRegistry(db));
  registerAgendaRoutes(router, db, inlineLedgerReader(() => db), ORIGIN, new AgendaTurns(), async (session) => { woken.push(session.provider_session_id); }, null);
  db.prepare(`INSERT INTO conversations (id, source, source_hash, source_mtime, title, started_at, session_id, is_sidechain)
    VALUES ('main-row', 'claude_code', 'hash', 0, 'main', '2026-10-01T10:00:00Z', ?, 0)`).run(SESSION);
});

afterEach(() => db.close());

async function call(method: string, url: string, body?: unknown, from: AmbientProviderIdentity | null = null) {
  const response = await router.invoke({ method, url, ...(body === undefined ? {} : { body }), ...(from ? { ambient_identity: from } : {}) });
  return { status: response.status, body: response.body as any };
}

const add = (kind: string, title: string, body = "") => call("POST", "/api/agenda/items", { kind, title, body }, agent);
const items = async (): Promise<AgendaItem[]> => (await call("GET", `/api/sessions/${SESSION}/overview`)).body.items;
const item = async (ordinal: number) => (await items()).find((entry) => entry.ordinal === ordinal)!;
/** The user's write: `/items/<n>/...` names the item by its number in the session's agenda, and is sent to its id. */
async function user(path: string, body: unknown) {
  const numbered = /^\/items\/(\d+)(\/.*)$/.exec(path);
  return call("POST", numbered ? `/api/agenda/items/agenda-item:${(await item(Number(numbered[1]))).id}${numbered[2]}` : `/api/agenda${path}`, body);
}

async function comment(ordinal: number, quote: string, body: string) {
  const current = await item(ordinal);
  const text = `# ${current.title}\n\n${current.body}`;
  const start = text.indexOf(quote);
  return user(`/items/${ordinal}/annotations`, { round_id: current.round_id,
    mutation: { operation: "set", kind: "comment", start_offset: start, end_offset: start + quote.length, quote, body } });
}

const pending = async () => (await items()).flatMap((entry) => entry.review.pending);
const notices = () => db.prepare("SELECT subject_kind, recipient_id, responsible_agent_ref, text FROM notifications ORDER BY rowid").all() as any[];

describe("agenda item review", () => {
  it("stores a round on first use and sends one checkpoint submission per item touched, with one waking notice", async () => {
    await add("ask", "Which host should run the nightly job?", `Both are idle.\n\n${CHOICE}`);
    await add("note", "Host restarts at noon", "Plan around it.");
    await add("wait", "Waiting on the nightly run");
    expect(db.prepare("SELECT COUNT(*) AS n FROM review_rounds").get()).toEqual({ n: 0 });

    const first = await item(1);
    expect((await user("/items/1/answers", { round_id: first.round_id, key: "host",
      mutation: { operation: "set", expected_response_event_id: null, value: { option_key: "b" } } })).status).toBe(201);
    expect((await comment(2, "noon", "It moved to 2pm.")).status).toBe(201);
    expect(db.prepare("SELECT COUNT(*) AS n FROM review_rounds WHERE owner_kind = 'agenda_item'").get()).toEqual({ n: 2 });
    expect((await item(1)).review.answers).toMatchObject([{ key: "host", value: { option_key: "b" }, sent: false }]);

    const sent = await user("/submit", { pending: await pending() });
    expect(sent.status).toBe(201);
    expect(sent.body.submissions.map((submission: any) => submission.item_id)).toEqual([(await item(1)).id, (await item(2)).id]);
    expect(db.prepare(`SELECT DISTINCT attestation_kind FROM briefing_submissions`).all()).toEqual([{ attestation_kind: "checkpoint" }]);
    expect(woken).toEqual([SESSION]);

    const [notice] = notices();
    expect(notice).toMatchObject({ subject_kind: "agenda_submission", recipient_id: SESSION, responsible_agent_ref: `agent:claude:${SESSION}:${SESSION}` });
    expect(notice.text).toContain('Item 1, "Which host should run the nightly job?"');
    expect(notice.text).toContain("answered host: Beta");
    expect(notice.text).toContain('commented on "noon": It moved to 2pm.');
    expect(notice.text).not.toContain("Item 3");

    expect(await pending()).toEqual([]);
    expect((await item(2)).review.annotations).toMatchObject([{ sent: true }]);
    expect((await user("/submit", { pending: [{ round_id: first.round_id, members: [] }] })).status).toBe(409);

    const shown = await call("GET", "/api/agenda/items/1", undefined, agent);
    expect(shown.body.submissions).toMatchObject([{ current_version: true, answers: [{ key: "host", value: { option_key: "b" } }] }]);
  });

  it("keeps a draft made before an edit submittable and quotes the text it was made on", async () => {
    await add("note", "Deploy window", "Deploys pause Friday afternoon.");
    await comment(1, "Friday afternoon", "Thursday too?");
    const original = await item(1);
    await call("PATCH", "/api/agenda/items/1", { body: "Deploys pause Friday afternoon and Thursday evening." }, agent);

    const edited = await item(1);
    expect(edited.round_id).not.toBe(original.round_id);
    expect(edited.review.annotations).toEqual([]);
    expect(edited.review.pending).toMatchObject([{ round_id: original.round_id }]);
    await comment(1, "Thursday evening", "Good.");
    expect((await item(1)).review.annotations).toMatchObject([{ quote: "Thursday evening", sent: false }]);

    const sent = await user("/submit", { pending: await pending() });
    expect(sent.body.submissions.map((submission: any) => submission.round_id).sort())
      .toEqual([original.round_id, edited.round_id].sort());
    const { text } = notices()[0];
    expect(text).toContain('(on an earlier version) commented on "Friday afternoon": Thursday too?');
    expect(text).toContain('commented on "Thursday evening": Good.');
    expect(db.prepare("SELECT json_extract(source_json, '$.text') AS text FROM review_document_bindings WHERE round_id = ?")
      .get(original.round_id)).toEqual({ text: "# Deploy window\n\nDeploys pause Friday afternoon." });
  });

  it("lists an item's reviewed versions with the annotations made on each, and counts those not on the current text", async () => {
    await add("note", "Deploy window", "Deploys pause Friday afternoon.");
    await comment(1, "Friday afternoon", "Thursday too?");
    const original = await item(1);
    await call("PATCH", "/api/agenda/items/1", { body: "Deploys pause Thursday evening." }, agent);
    await comment(1, "Thursday evening", "Good.");
    const edited = await item(1);
    expect(edited.review.earlier).toEqual([{ round_id: original.round_id, annotations: 1 }]);

    const { versions } = (await call("GET", `/api/agenda/items/agenda-item:${edited.id}`)).body;
    expect(versions).toMatchObject([
      { round_id: original.round_id, current: false, text: "# Deploy window\n\nDeploys pause Friday afternoon.",
        annotations: [{ quote: "Friday afternoon", body: "Thursday too?", sent: false }], submitted_at: null },
      { round_id: edited.round_id, current: true, annotations: [{ quote: "Thursday evening" }], submitted_at: null },
    ]);
    await user("/submit", { pending: await pending() });
    const sent = (await call("GET", `/api/agenda/items/agenda-item:${edited.id}`)).body.versions;
    expect(sent.map((version: any) => [version.annotations[0].sent, typeof version.submitted_at])).toEqual([[true, "number"], [true, "number"]]);
  });

  it("edits a draft carried across an agent's edit in place, on the round it was made on", async () => {
    await add("note", "Deploy window", "Deploys pause Friday afternoon.");
    await comment(1, "Friday afternoon", "Thursday too?");
    const original = await item(1);
    const [draft] = original.review.annotations;
    await call("PATCH", "/api/agenda/items/1", { body: "Deploys pause Friday afternoon and Thursday evening." }, agent);

    const edit = (id: string, body: string) => user("/items/1/annotations",
      { round_id: original.round_id, mutation: { operation: "edit", annotation_event_id: id, body } });
    const edited = await edit(draft.annotation_event_id, "And Monday?");
    expect(edited.status).toBe(201);
    expect(await pending()).toEqual([{ round_id: original.round_id, members: [edited.body.event_id] }]);
    expect((await edit(draft.annotation_event_id, "Tuesday?")).status).toBe(409);
  });

  it("refuses a submit of a review that changed since it was shown", async () => {
    await add("note", "Deploy window", "Deploys pause Friday afternoon.");
    await comment(1, "Friday", "Which Friday?");
    const shown = await pending();
    await comment(1, "afternoon", "From when?");
    expect((await user("/submit", { pending: shown })).body.code).toBe("review_conflict");
    expect(notices()).toEqual([]);
  });

  it("refuses the review routes to an agent", async () => {
    await add("note", "Deploy window", "Deploys pause Friday afternoon.");
    const response = await call("POST", `/api/agenda/items/agenda-item:${(await item(1)).id}/annotations`, { round_id: "r", mutation: { operation: "retract", annotation_event_id: "e" } }, agent);
    expect(response.status).toBe(403);
  });

  it("lets the user close an item, and tells the session without a wake", async () => {
    await add("ask", "Stop the idle host?");
    const closed = await user("/items/1/close", {});
    expect(closed.body.item.state).toMatchObject({ status: "closed", closed_by: { kind: "user" } });
    expect(notices()).toMatchObject([{ subject_kind: "agenda_close", text: 'Mandible: the user closed agenda item 1, "Stop the idle host?".' }]);
    expect(woken).toEqual([]);
    expect((await comment(1, "idle", "late")).body.code).toBe("item_state_conflict");
  });

  it("lets the user reopen a closed item, and tells the session without a wake", async () => {
    await add("ask", "Stop the idle host?");
    expect((await user("/items/1/reopen", {})).body.code).toBe("item_state_conflict");
    await user("/items/1/close", {});
    const reopened = await user("/items/1/reopen", {});
    expect(reopened.body.item.state).toMatchObject({ status: "open" });
    expect(notices().map((notice) => notice.subject_kind)).toEqual(["agenda_close", "agenda_reopen"]);
    expect(notices()[1]).toMatchObject({ text: 'Mandible: the user reopened agenda item 1, "Stop the idle host?".' });
    expect(woken).toEqual([]);
    expect((await comment(1, "idle", "now")).status).toBe(201);
  });

  it("lets the user add, confirm, change and withdraw a rule, and tells the session each time with its full text, without a wake", async () => {
    const added = await user("/rules", { session: SESSION, title: "Run the suite first", body: "Always, before a commit." });
    expect(added.status).toBe(201);
    expect(added.body.item).toMatchObject({ ordinal: 1, kind: "rule", author: { kind: "user" } });
    await call("POST", "/api/agenda/items", { kind: "rule", title: "Ask before deploying", quote: "ask me before you deploy" }, agent);
    expect((await item(2)).author).toEqual({ kind: "agent", agent_ref: `agent:claude:${SESSION}:${SESSION}` });

    const confirmed = await call("PATCH", `/api/agenda/items/agenda-item:${(await item(2)).id}`, { body: "ask me before you deploy" });
    expect(confirmed.body.item).toMatchObject({ author: { kind: "user" }, body: "ask me before you deploy" });
    await call("PATCH", `/api/agenda/items/agenda-item:${(await item(1)).id}`, { body: "Always, before a push." });
    await user("/items/1/close", {});
    expect((await call("PATCH", `/api/agenda/items/agenda-item:${(await item(1)).id}`, { body: "Never." })).body.code).toBe("item_state_conflict");

    expect(notices().map((notice) => [notice.subject_kind, notice.text])).toEqual([
      ["agenda_rule", "Mandible: the user added this rule of the session's agenda:\nrule 1: Run the suite first\n  Always, before a commit."],
      ["agenda_rule", "Mandible: the user confirmed this rule of the session's agenda:\nrule 2: Ask before deploying\n  ask me before you deploy"],
      ["agenda_rule", "Mandible: the user changed this rule of the session's agenda:\nrule 1: Run the suite first\n  Always, before a push."],
      ["agenda_rule", "Mandible: the user withdrew this rule of the session's agenda:\nrule 1: Run the suite first\n  Always, before a push."],
    ]);
    expect(woken).toEqual([]);
  });

  it("refuses the user's edit of anything but a rule's text, and a rule's add to an agent", async () => {
    await add("ask", "Stop the idle host?");
    expect((await call("PATCH", `/api/agenda/items/agenda-item:${(await item(1)).id}`, { title: "Stop it?" })).body.code).toBe("user_required");
    expect((await call("POST", "/api/agenda/rules", { session: SESSION, title: "x", body: "" }, agent)).status).toBe(403);
  });
});
