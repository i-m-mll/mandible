import { beforeEach, expect, it } from "vitest";
import { recordCredentialLeak } from "../src/credential-leak-scan.js";
import { setDb, type Db } from "../src/db.js";
import { resolveInstanceInfo } from "../src/instance-policy.js";
import { countUnreadUserNotifications, raiseOpenUserNotifications } from "../src/notices/user-notifications.js";
import { registerNotificationRoutes } from "../src/routes/notifications.js";
import { createUser, setupOperator, type User } from "../src/users/store.js";
import { authenticatedTestRouter } from "./helpers/authenticated-router.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";

const NOW = Date.parse("2026-11-01T12:00:00.000Z");
let db: Db;

const instance = resolveInstanceInfo({ env: { MANDIBLE_OPERATIONAL_MUTATIONS: "allow" } as NodeJS.ProcessEnv });

function routes(user: User) {
  const router = authenticatedTestRouter(user, { instance });
  registerNotificationRoutes(router, db);
  return router;
}

function leak(): void {
  recordCredentialLeak(
    db,
    { credential_id: "cred-1", user_id: "someone", user_slug: "someone", label: "laptop", session_scoped: false },
    { conversation_id: "conv-1", session_id: "sess-1" },
    NOW,
  );
}

function openConvergenceAlert(): void {
  db.prepare(
    `INSERT INTO auth_hook_alerts (id, auth_request_id, hook_id, hook_label, detail, created_at, updated_at)
     VALUES ('alert-1', 'auth-1', 'hook-1', 'Deploy', 'Deploy hook exited 1', ?, ?)`,
  ).run(NOW - 1000, NOW - 1000);
}

function sessionNotice(id: string, raisedAt: number, deliveredAt: number | null): void {
  db.prepare(
    `INSERT INTO notifications (id, subject_kind, subject_id, recipient_kind, recipient_provider, recipient_id,
       responsible_agent_ref, raised_at, delivered_at, text)
     VALUES (?, 'auth_request', 'auth-1', 'session', 'claude', ?, 'claude:agent-1', ?, ?, 'Merged')`,
  ).run(id, `session-${id}`, raisedAt, deliveredAt);
}

beforeEach(() => {
  db = migratedMemoryDb();
  setDb(db);
});

it("raises one notification per open fact, including facts recorded before an operator existed", () => {
  openConvergenceAlert();
  leak();
  expect(db.prepare("SELECT COUNT(*) AS n FROM notifications").get()).toEqual({ n: 0 });

  setupOperator(db, { slug: "operator", display_name: "Operator" }, NOW);
  expect(raiseOpenUserNotifications(db)).toBe(2);
  expect(raiseOpenUserNotifications(db)).toBe(0);
  leak();

  expect(db.prepare("SELECT subject_kind, raised_at FROM notifications ORDER BY raised_at").all()).toEqual([
    { subject_kind: "convergence_failure", raised_at: NOW - 1000 },
    { subject_kind: "credential_leak", raised_at: NOW },
  ]);
  expect(countUnreadUserNotifications(db)).toBe(2);
});

it("lists every notification newest first, and only the user's read mark moves the badge", async () => {
  const operator = setupOperator(db, { slug: "operator", display_name: "Operator" }, NOW);
  openConvergenceAlert();
  leak();
  raiseOpenUserNotifications(db);
  sessionNotice("delivered", NOW + 1000, NOW + 2000);
  sessionNotice("undelivered", NOW + 3000, null);
  const router = routes(operator);

  const list = await router.invoke({ method: "GET", url: "/api/notifications" });
  expect(list.status).toBe(200);
  const rows = (list.body as { notifications: Array<Record<string, any>> }).notifications;
  expect(rows.map((row) => [row.recipient.kind, row.subject.kind, row.delivered_at, row.target])).toEqual([
    ["session", "auth_request", null, { kind: "auth_request", id: "auth-1" }],
    ["session", "auth_request", NOW + 2000, { kind: "auth_request", id: "auth-1" }],
    ["user", "credential_leak", null, { kind: "conversation", id: "conv-1" }],
    ["user", "convergence_failure", null, { kind: "auth_request", id: "auth-1" }],
  ]);
  expect(rows[0]).toMatchObject({ title: "Merged" });
  expect(rows[0]).not.toHaveProperty("text");
  expect(countUnreadUserNotifications(db)).toBe(2);

  const detail = await router.invoke({ method: "GET", url: `/api/notifications/${rows[0].id}` });
  expect(detail.body).toMatchObject({ id: rows[0].id, text: "Merged" });
  expect((await router.invoke({ method: "GET", url: "/api/notifications/missing" })).status).toBe(404);

  const leakRow = rows[2];
  const agent = createUser(db, { slug: "agent", kind: "agent", display_name: "Agent" }, NOW);
  expect((await routes(agent).invoke({ method: "POST", url: `/api/notifications/${leakRow.id}/read`, body: {} })).status).toBe(403);
  expect((await router.invoke({ method: "POST", url: `/api/notifications/${rows[0].id}/read`, body: {} })).status).toBe(409);
  expect((await router.invoke({ method: "POST", url: "/api/notifications/missing/read", body: {} })).status).toBe(404);

  const read = await router.invoke({ method: "POST", url: `/api/notifications/${leakRow.id}/read`, body: {} });
  expect(read.status).toBe(200);
  const readAt = (read.body as { delivered_at: number }).delivered_at;
  expect(readAt).toEqual(expect.any(Number));
  expect(countUnreadUserNotifications(db)).toBe(1);
  const again = await router.invoke({ method: "POST", url: `/api/notifications/${leakRow.id}/read`, body: {} });
  expect((again.body as { delivered_at: number }).delivered_at).toBe(readAt);
});

it("filters and pages each group on the server, reaching rows older than the first page", async () => {
  const operator = setupOperator(db, { slug: "operator", display_name: "Operator" }, NOW);
  openConvergenceAlert();
  leak();
  raiseOpenUserNotifications(db);
  for (let index = 0; index < 6; index += 1) sessionNotice(`s${index}`, NOW + 1000 + index, null);
  db.prepare("UPDATE notifications SET recipient_id = 'session-a' WHERE recipient_kind = 'session'").run();
  sessionNotice("tie", NOW + 1000, NOW + 5000);
  db.prepare("UPDATE notifications SET recipient_id = 'session-a' WHERE id = 'tie'").run();
  const router = routes(operator);
  const get = async (query: string) => (await router.invoke({ method: "GET", url: `/api/notifications?${query}` })).body as {
    notifications: Array<{ id: string; recipient: { key: string }; subject: { kind: string } }>;
    groups: Array<{ key: string; total: number }>;
  };

  const grouped = await get("group_by=recipient&limit=2");
  expect(grouped.groups.sort((a, b) => a.key.localeCompare(b.key))).toEqual([
    { key: "claude:session-a", total: 7 },
    { key: "user", total: 2 },
  ]);
  expect(grouped.notifications.map((row) => row.recipient.key).sort()).toEqual(["claude:session-a", "claude:session-a", "user", "user"]);

  const seen: string[] = [];
  let page = await get("group_by=recipient&group=claude:session-a&limit=3");
  while (page.notifications.length) {
    seen.push(...page.notifications.map((row) => row.id));
    const last = page.notifications.at(-1)!;
    const raisedAt = db.prepare("SELECT raised_at FROM notifications WHERE id = ?").get(last.id) as { raised_at: number };
    page = await get(`group_by=recipient&group=claude:session-a&limit=3&before=${raisedAt.raised_at}:${last.id}`);
  }
  expect(seen).toEqual(["s5", "s4", "s3", "s2", "s1", "tie", "s0"]);

  const unread = await get("unread=true");
  expect(unread.notifications.map((row) => row.subject.kind).sort()).toEqual(["convergence_failure", "credential_leak"]);
  const leaks = await get("subject_kind=credential_leak&limit=1");
  expect(leaks.notifications.map((row) => row.subject.kind)).toEqual(["credential_leak"]);
  expect((await get("q=MERG")).groups).toEqual([{ key: "", total: 7 }]);
});

it("marks all of the user's unread notifications read in one action, for the operator only", async () => {
  const operator = setupOperator(db, { slug: "operator", display_name: "Operator" }, NOW);
  openConvergenceAlert();
  leak();
  raiseOpenUserNotifications(db);
  sessionNotice("undelivered", NOW + 3000, null);
  const agent = createUser(db, { slug: "agent", kind: "agent", display_name: "Agent" }, NOW);
  expect((await routes(agent).invoke({ method: "POST", url: "/api/notifications/read", body: {} })).status).toBe(403);
  expect(countUnreadUserNotifications(db)).toBe(2);

  const read = await routes(operator).invoke({ method: "POST", url: "/api/notifications/read", body: {} });
  expect(read.status).toBe(200);
  expect((read.body as { ids: string[] }).ids).toHaveLength(2);
  expect(countUnreadUserNotifications(db)).toBe(0);
  expect(db.prepare("SELECT delivered_at FROM notifications WHERE recipient_kind = 'session'").get()).toEqual({ delivered_at: null });
  expect((await routes(operator).invoke({ method: "POST", url: "/api/notifications/read", body: {} })).body).toMatchObject({ ids: [] });
});
