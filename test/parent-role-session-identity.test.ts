import { LedgerStore } from "../src/ledger/store.js";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";
/**
 * Issue 5b2cdbf — `mandible issue parent-role assume` used to accept any
 * non-empty string as a session id, write it down, and report success. Because
 * the holder-liveness check compared `sessions.status` directly, such a holder
 * was immediately judged dead and the next coordinator took the same umbrella
 * with no override: two coordinators owned one umbrella and both were told the
 * lease had worked.
 *
 * These tests pin the boundary that fixes it — the daemon refuses an id it
 * cannot verify, accepts every registered alias form, and records both
 * identities. The liveness rule itself is in session-liveness.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setDb, type Db } from "../src/db.js";
import { addProject } from "../src/ledger/project-registry.js";
import { SessionRegistry } from "../src/registry.js";
import { registerIssueRoutes } from "../src/routes/issues.js";
import { registerSessionRoutes } from "../src/routes/sessions.js";
import { Router } from "../src/server.js";
import { resolveSessionAlias } from "../src/session-liveness.js";
import { createUser, setupOperator } from "../src/users/store.js";
import { authenticatedTestRouter } from "./helpers/authenticated-router.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";
import { seedCurrentPath } from "./helpers/conversation-path.js";

const fakeScanner = {
  getRepos: () => [],
  getRepoById: () => undefined,
  getBranches: () => [],
} as never;

const MANDIBLE_SESSION = "sess-coordinator";
const CONSOLE_SESSION = "console-coordinator";
const PROVIDER_THREAD = "01a04e24-a731-7362-bce3-ff7a63a845e2";
const DESKTOP_TASK = "01a072f2-0e05-7a91-abcd-df4dc6a64e62";
const OUTAGE_TASK = "01a072f2-0e05-7a91-abcd-df4dc6a64e63";

let db: Db;
let router: Router;
let umbrellaId: string;

function seedSession(id: string, status: string, app = "codex", native = id): void {
  db.prepare(
    "INSERT INTO sessions (id, app, status, last_active, conversation_id) VALUES (?, ?, ?, ?, ?)",
  ).run(id, app, status, "2026-08-29T00:00:00Z", native);
}

function seedConsoleSession(options: {
  id: string;
  status: string;
  command?: string;
  mandibleSessionId?: string | null;
  providerSessionId?: string | null;
}): void {
  db.prepare(
    `INSERT INTO console_sessions
       (id, label, command, status, mandible_session_id, provider_session_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 1)`,
  ).run(
    options.id,
    options.id,
    options.command ?? "codex",
    options.status,
    options.mandibleSessionId ?? null,
    options.providerSessionId ?? null,
  );
}

function seedCodexConversation(sessionId = DESKTOP_TASK): void {
  db.prepare(`
    INSERT INTO conversations (
      id, source, source_hash, source_mtime, title,
      started_at, session_id, cwd, branch, updated_at
    ) VALUES (?, 'codex', 'sha', 1, 'Desktop task', ?, ?, '/repo/mandible',
              'feature/d25dc46-codex-task-liveness', ?)
  `).run(
    `conversation-${sessionId}`,
    "2026-09-05T19:00:00Z",
    sessionId,
    "2026-09-05T19:01:00Z",
  );
  seedCurrentPath(db, `conversation-${sessionId}`, `/tmp/.codex/sessions/2026/09/05/rollout-${sessionId}.jsonl`);
}

/** `caller` is the calling agent's own session, as its ambient provider identity. */
async function assume(sessionId: string, _override = false, caller?: string) {
  return router.invoke({
    method: "POST",
    url: `/api/ledger/issues/${umbrellaId}/parent-role`,
    body: { session_id: sessionId, mechanism: "codex", reason: "Coordinate delivery", expected_checkpoint_id: new LedgerStore(db).getLatestIssueCheckpoint(umbrellaId, "parent-role")?.id ?? null },
    ambient_identity: { provider: "codex", provider_session_id: caller ?? sessionId },
  });
}

async function release(caller: string) {
  return router.invoke({
    method: "DELETE",
    body: { reason: "Hand off coordination", expected_checkpoint_id: new LedgerStore(db).getLatestIssueCheckpoint(umbrellaId, "parent-role")?.id ?? null },
    url: `/api/ledger/issues/${umbrellaId}/parent-role`,
    ambient_identity: { provider: "codex", provider_session_id: caller },
  });
}

async function parentRoleStatus() {
  const response = await router.invoke({
    method: "GET",
    url: `/api/ledger/issues/${umbrellaId}/parent-role`,
  });
  return response.body as {
    holder: Record<string, unknown> | null;
    live_holder: Record<string, unknown> | null;
  };
}

function holderPayload(body: unknown): Record<string, unknown> {
  const parentRole = (body as { parent_role: { holder: { payload: Record<string, unknown> } } }).parent_role;
  return parentRole.holder.payload;
}

beforeEach(async () => {
  db = migratedMemoryDb();
  setupOperator(db, { display_name: "Parent role identity operator" });
  const coordinator = createUser(db, {
    slug: "parent-role-test-agent",
    kind: "agent",
    display_name: "Parent role test agent",
  });
  setDb(db);
  addProject(db, { project_key: "mandible", display_name: "Mandible" });
  router = authenticatedTestRouter(coordinator);
  const sessionAliasResolver = (database: Db, id: string) => resolveSessionAlias(database, id, {
    readCodexTaskLiveness: (_sourcePath, taskId) => ({
      status: taskId === DESKTOP_TASK ? "live" : taskId === OUTAGE_TASK ? "unavailable" : "not_live",
    }),
  });
  registerIssueRoutes(router, fakeScanner, { sessionAliasResolver }, inlineLedgerReader());
  registerSessionRoutes(router, new SessionRegistry(db), fakeScanner);

  const created = await router.invoke({
    method: "POST",
    url: "/api/issues/mandible",
    body: { title: "Umbrella", body: "Umbrella body", project: "mandible", kind: "umbrella" },
  });
  expect(created.status).toBe(200);
  umbrellaId = (created.body as { id: string }).id;
});

afterEach(() => {
  db.close();
});

describe("parent-role assume rejects unverifiable session ids", () => {
  it("refuses an id Mandible has never recorded, and names the id", async () => {
    const response = await assume("01a04e24-not-a-registered-thread");

    expect(response.status).toBe(400);
    const body = response.body as { error: string; supplied_session_id: string };
    expect(body.supplied_session_id).toBe("agent:codex:01a04e24-not-a-registered-thread");
    expect(body.error).toContain("01a04e24-not-a-registered-thread");

    // Nothing was recorded: a refused assume must leave the umbrella holderless
    // rather than plant a holder no check can ever verify.
    expect((await parentRoleStatus()).holder).toBeNull();
  });
});

describe("parent-role assume accepts every registered alias form", () => {
  beforeEach(() => {
    seedSession(MANDIBLE_SESSION, "active", "codex", PROVIDER_THREAD);
    seedConsoleSession({
      id: CONSOLE_SESSION,
      status: "running",
      mandibleSessionId: MANDIBLE_SESSION,
      providerSessionId: PROVIDER_THREAD,
    });
  });

  it("accepts a Mandible session id and stores both identities", async () => {
    const response = await assume(MANDIBLE_SESSION, false, PROVIDER_THREAD);

    expect(response.status).toBe(200);
    expect(holderPayload(response.body)).toMatchObject({
      session_id: `agent:codex:${PROVIDER_THREAD}`,
      resolved_session_id: MANDIBLE_SESSION,
      console_session_id: CONSOLE_SESSION,
      provider: "codex",
      provider_session_id: PROVIDER_THREAD,
      mechanism: "codex",
    });
  });

  it("accepts a console session id", async () => {
    const response = await assume(CONSOLE_SESSION, false, PROVIDER_THREAD);

    expect(response.status).toBe(200);
    expect(holderPayload(response.body)).toMatchObject({
      session_id: `agent:codex:${PROVIDER_THREAD}`,
      resolved_session_id: MANDIBLE_SESSION,
      console_session_id: CONSOLE_SESSION,
      provider_session_id: PROVIDER_THREAD,
    });
  });

  it("accepts a provider thread id and reports the holder live", async () => {
    const response = await assume(PROVIDER_THREAD);

    expect(response.status).toBe(200);
    expect(holderPayload(response.body)).toMatchObject({
      session_id: `agent:codex:${PROVIDER_THREAD}`,
      resolved_session_id: MANDIBLE_SESSION,
      console_session_id: CONSOLE_SESSION,
      provider_session_id: PROVIDER_THREAD,
    });

    // The regression itself: before consolidation a provider thread id matched
    // no `sessions.id`, so its holder was reported dead the moment it was
    // recorded and the next coordinator could take the umbrella silently.
    const status = await parentRoleStatus();
    expect(status.live_holder).not.toBeNull();
    expect((status.holder?.liveness as { state: string }).state).toBe("live");
    expect(status.holder?.liveness).toMatchObject({
      resolved_session_id: MANDIBLE_SESSION,
      provider_session_id: PROVIDER_THREAD,
      provider: "codex",
    });
  });
});

describe("Codex Desktop provider tasks", () => {
  it("accepts an ingested live task without copying provider task status", async () => {
    seedCodexConversation();

    const response = await assume(DESKTOP_TASK);
    expect(response.status).toBe(200);
    expect(holderPayload(response.body)).toMatchObject({
      session_id: `agent:codex:${DESKTOP_TASK}`,
      resolved_session_id: null,
      provider: "codex",
      provider_session_id: DESKTOP_TASK,
    });
    const status = await parentRoleStatus();
    expect(status.live_holder).not.toBeNull();
    expect(status.holder?.liveness).toMatchObject({
      state: "live",
      agent_status: "active",
      provider: "codex",
      provider_session_id: DESKTOP_TASK,
    });
    expect(db.prepare("SELECT id FROM sessions WHERE conversation_id = ?").get(DESKTOP_TASK))
      .toBeUndefined();
  });

  it("links an ingested provider task under its thread id without creating a session row", async () => {
    seedCodexConversation();

    const response = await router.invoke({
      method: "POST",
      url: `/api/sessions/${DESKTOP_TASK}/issues`,
      body: { issue_id: umbrellaId, repo_id: "mandible" },
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      session_id: `agent:codex:${DESKTOP_TASK}`,
      ledger_issue_id: umbrellaId,
    });
    expect(db.prepare("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 0 });

    const linked = await router.invoke({ method: "GET", url: `/api/sessions/${DESKTOP_TASK}/issues` });
    expect(linked.status).toBe(200);
    expect(linked.body).toMatchObject([{ session_id: `agent:codex:${DESKTOP_TASK}`, ledger_issue_id: umbrellaId }]);

    const overview = await router.invoke({
      method: "GET",
      url: `/api/sessions/${DESKTOP_TASK}/overview`,
    });
    expect((overview.body as { issues: { items: Array<{ issue_id: string }> } }).issues.items)
      .toMatchObject([{ issue_id: umbrellaId }]);
  });

  it("keys a wrap session's link on its provider session id and reads it back under either id", async () => {
    const claudeSession = "4be0c2a1-6b44-4a43-9d2e-0d6f1c9a7e21";
    db.prepare(
      "INSERT INTO sessions (id, app, status, conversation_id) VALUES ('wrap-1', 'claude', 'active', ?)",
    ).run(claudeSession);

    const response = await router.invoke({
      method: "POST",
      url: "/api/sessions/wrap-1/issues",
      body: { issue_id: umbrellaId, repo_id: "mandible" },
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ session_id: `agent:claude:${claudeSession}:${claudeSession}` });
    for (const id of ["wrap-1", claudeSession]) {
      const linked = await router.invoke({ method: "GET", url: `/api/sessions/${id}/issues` });
      expect(linked.body).toMatchObject([{ session_id: `agent:claude:${claudeSession}:${claudeSession}`, ledger_issue_id: umbrellaId }]);
    }
  });

  it("returns a typed retryable result before provider ingestion arrives", async () => {
    const notIngested = "01a09999-1111-7222-8333-444455556666";
    const response = await router.invoke({
      method: "POST",
      url: `/api/sessions/${notIngested}/issues`,
      body: { issue_id: umbrellaId, repo_id: "mandible" },
    });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      code: "provider_session_not_ingested",
      provider_session_id: notIngested,
      retryable: true,
    });
  });
});

describe("explicit parent-role responsibility", () => {
  it("allows live takeover while refusing stale revision and stale-holder release", async () => {
    seedSession("old", "active"); seedSession("new", "active");
    expect((await assume("old")).status).toBe(200);
    const first = new LedgerStore(db).getLatestIssueCheckpoint(umbrellaId, "parent-role")!.id;
    expect((await assume("new")).status).toBe(200);
    const stale = await router.invoke({ method: "POST", url: `/api/ledger/issues/${umbrellaId}/parent-role`,
      ambient_identity: { provider: "codex", provider_session_id: "old" },
      body: { session_id: "old", reason: "Stale takeover", expected_checkpoint_id: first } });
    expect(stale.status).toBe(409);
    expect((await release("old")).status).toBe(409);
    expect((await release("new")).status).toBe(200);
    expect((await parentRoleStatus()).holder).toBeNull();
  });
});
