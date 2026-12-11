// Handing agenda items to a new session: the dispatch never moves the items,
// its prompt names every item, and only a human may start it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { agendaHolder } from "../src/agenda/agendas.js";
import { addAgendaItem, itemRowById } from "../src/agenda/items.js";
import { setDb, type Db } from "../src/db.js";
import { shortRef } from "../src/entity-refs.js";
import { resolveProjectForCheckout } from "../src/ledger/projects.js";
import type { StartFailure, StartedSession, VisibleSessionStarter } from "../src/notices/wake/start.js";
import type { Result } from "../src/notices/wake/types.js";
import { registerAgentDispatchRoutes } from "../src/routes/agent-dispatch.js";
import { createUser, setupOperator, type User } from "../src/users/store.js";
import { authenticatedTestRouter } from "./helpers/authenticated-router.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";

const A = "4be0c2a1-6b44-4a43-9d2e-0d6f1c9a7e21";
const B = "7c1d2e3f-0000-4a43-9d2e-0d6f1c9a7e21";
const THREAD = "01a20e41-e0ad-7f41-93e7-b60a33cf8bd7";

let db: Db;
let root: string;
let operator: User;
let starts: Array<Parameters<VisibleSessionStarter>[0]>;
let outcome: Result<StartedSession, StartFailure>;
const start: VisibleSessionStarter = async (input) => { starts.push(input); return outcome; };

beforeEach(() => {
  db = migratedMemoryDb();
  setDb(db);
  operator = setupOperator(db, { display_name: "Operator", email: "op@example.test" });
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-agenda-")));
  resolveProjectForCheckout(db, { root, name: "alpha", remoteUrl: "https://example.test/alpha.git", defaultBranch: "main" }, 1);
  for (const [id, session] of [["a-row", A], ["b-row", B]] as const) {
    db.prepare(`INSERT INTO conversations (id, source, source_hash, source_mtime, title, started_at, session_id, cwd, is_sidechain)
      VALUES (?, 'claude_code', 'hash', 0, ?, '2026-10-01T10:00:00Z', ?, ?, 0)`).run(id, id, session, root);
  }
  starts = [];
});

afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function item(session: string, title: string): string {
  const added = addAgendaItem(db, { provider: "claude", provider_session_id: session }, `agent:claude:${session}:${session}`,
    { kind: "note", title, body: "" }, 1);
  if (!added.ok) throw new Error(added.error.error);
  return added.value.id;
}

async function dispatch(as: User, itemIds: string[], provider = "codex") {
  const router = authenticatedTestRouter(as);
  registerAgentDispatchRoutes(router, db, start);
  const response = await router.invoke({ method: "POST", url: "/api/agent-dispatch/dispatch",
    body: { subject: { kind: "agenda_items", item_refs: itemIds.map((id) => `agenda-item:${id}`) }, provider } });
  return { status: response.status, body: response.body as any };
}

const placement = (ids: string[]) => ids.map((id) => {
  const agendaId = itemRowById(db, id)!.agenda_id;
  return { agendaId, holder: agendaHolder(db, agendaId) };
});

describe("agenda items dispatch", () => {
  it("starts a session in the items' project whose prompt names every item, leaving each with its holder", async () => {
    const ids = [item(A, "Deploy the fix"), item(B, "Check the nightly run")];
    const before = placement(ids);
    outcome = { ok: true, value: { kind: "started", session_id: THREAD } };

    const { status, body } = await dispatch(operator, ids);
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, event: { subject_kind: "agenda_items", agenda_item_ids: ids, provider: "codex",
      status: "started", session_id: THREAD, instruction: null } });
    expect(placement(ids)).toEqual(before);

    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ provider: "codex", cwd: root });
    const refs = ids.map((id) => `agenda-item:${shortRef(db, "agenda_item", id)}`);
    for (const ref of refs) expect(starts[0].prompt).toContain(`[${ref}]`);
    expect(starts[0].prompt.split("\n")).toContain(`mandible agenda take ${refs.join(" ")}`);
  });

  it("leaves every item with its holder when the start fails, and records why", async () => {
    const ids = [item(A, "Deploy the fix"), item(A, "Write it up")];
    const before = placement(ids);
    outcome = { ok: false, error: { step: "prompt_too_long", detail: "too long", session_id: null } };

    const { status, body } = await dispatch(operator, ids, "claude");
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: false, event: { status: "failed", error: "prompt_too_long: too long", provider: "claude" } });
    expect(placement(ids)).toEqual(before);
  });

  it("refuses an agent credential before starting anything", async () => {
    const ids = [item(A, "Deploy the fix")];
    const agent = createUser(db, { slug: "agent-worker", kind: "agent", display_name: "Agent" });
    outcome = { ok: true, value: { kind: "composed" } };

    const { status } = await dispatch(agent, ids);
    expect(status).toBe(403);
    expect(starts).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM agent_dispatch_events").get()).toEqual({ n: 0 });
  });
});
