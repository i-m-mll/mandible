/**
 * A message stored for an idle session wakes it once, through the route the
 * session registered, and the sender is told the message's reach.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RequestQueue } from "../src/request-queue.js";
import { migrate, openDb, setDb, type Db } from "../src/db.js";
import type { MessageReach, MessageView } from "../src/notices/messages.js";
import { createOutcomeReporter } from "../src/notices/report.js";
import { latestWakeAttempt, unansweredWakeTask, WakeReconciler, wakeState, WAKE_HOLD_MS } from "../src/notices/wake/reconciler.js";
import { openDaemonIncident } from "../src/operational-incidents.js";
import { WakeRouteStore } from "../src/notices/wake/routes.js";
import type { RegisteredRoute, Result, WakeExecutor, WakeFailure, WakeProvider, WakeTarget } from "../src/notices/wake/types.js";
import { registerNoticeRoutes } from "../src/routes/notices.js";
import { OverviewTurns } from "../src/session-overview/turn-check.js";
import { PRODUCTION_EFFECTS } from "../src/security/effect-policy.js";
import { applyExecutionEnvelope, SessionExecutionStore } from "../src/session-execution.js";
import { Router } from "../src/server.js";
import { getOperator, setupOperator } from "../src/users/store.js";
import { createMigratedDb } from "./helpers/request-queue-fixtures.js";
import { startDaemon } from "../src/index.js";
import { fileRpc, runCli, scratchDir, startStubDaemon } from "./helpers/cli-process.js";

const TOKEN = "tok-5f0c2a9e3d1b4c55";
const CLAUDE_ROUTE: RegisteredRoute = { provider: "claude", socket: "/tmp/cc-socks/41.sock", token: TOKEN };

type Answer = Result<void, WakeFailure> | "pending";

let db: Db, queue: RequestQueue, router: Router, routes: WakeRouteStore, reconciler: WakeReconciler;
let calls: WakeTarget[], answer: Answer, release: () => void, clock: number, logs: string[], root: string;
let stopWatch: () => void, afterWake: (() => Promise<void>) | null;

/** `sendWaitMs` defaults to 0, so a send answers as soon as the fake executor returns. */
function setup(sendWaitMs = 0): void {
  db = createMigratedDb(); setDb(db);
  const user = getOperator(db)!;
  queue = new RequestQueue({ db, outcomeReporter: createOutcomeReporter(db) });
  root = scratchDir("wake-routes");
  routes = new WakeRouteStore();
  const executor: WakeExecutor = (target) => {
    calls.push(target);
    if (afterWake) setTimeout(afterWake, 0);
    if (answer !== "pending") return Promise.resolve(answer);
    return new Promise((resolve) => { release = () => resolve({ ok: true, value: undefined }); });
  };
  const executors: Record<WakeProvider, WakeExecutor> = { claude: executor, codex: executor, antigravity: executor };
  reconciler = new WakeReconciler({ db, routes, executors, kinds: ["message"], now: () => clock,
    environment: { home: root, run: () => { throw new Error("the fake executor runs nothing"); }, alive: () => false },
    logger: (level, message, details) => logs.push(JSON.stringify({ level, message, details })) });
  stopWatch = reconciler.watchExecution();
  router = new Router({
    clientAuth: { authenticate: () => ({ user_id: user.id, slug: user.slug, method: "local_socket", source: "local_socket",
      credential_id: null, effect_ceiling: PRODUCTION_EFFECTS }), mode: () => "strict", recordUnattributedWrite: () => undefined },
    registerWakeRoute: (identity, route) => reconciler.registerFromCommand(identity, route),
  });
  registerNoticeRoutes(router, queue.notices!, db, { reconciler, send_wait_ms: sendWaitMs }, new OverviewTurns());
}

beforeEach(() => { calls = []; answer = { ok: true, value: undefined }; clock = 1_000_000; logs = []; afterWake = null; });
afterEach(async () => {
  await reconciler.settled(); stopWatch(); await queue.dispose(); db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const SESSION = "s1", MAIN = "agent:claude:s1:s1";

/** A hook observation, as the execution outbox applies it. */
async function observe(event: string, provider: "claude" | "codex" = "claude", session = SESSION, agentId?: string): Promise<void> {
  clock += 1;
  const applied = applyExecutionEnvelope(new SessionExecutionStore(db), { provider, session_id: session, hook_event_name: event,
    ...(event === "SessionStart" ? { source: "startup" } : {}), ...(agentId ? { agent_id: agentId } : {}) }, clock);
  expect(applied.ok).toBe(true);
  await reconciler.settled();
}
async function send(to = MAIN, text = "ping"): Promise<MessageView> {
  clock += 1;
  const response = await router.invoke({ method: "POST", url: "/api/messages", body: { to, text } });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return (response.body as { message: MessageView }).message;
}
async function status(id: string): Promise<MessageReach> {
  const response = await router.invoke({ method: "GET", url: `/api/messages/${id}` });
  expect(response.status).toBe(200);
  return (response.body as { message: MessageView }).message.reach;
}
async function collect(provider: string, session: string, route?: RegisteredRoute, agentId?: string): Promise<string[]> {
  clock += 1;
  const response = await router.invoke({ method: "POST", url: "/api/notices/collect",
    body: { provider, session_id: session, event: "step", ...(route ? { route } : {}), ...(agentId ? { agent_id: agentId } : {}) } });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  const ids = (response.body as { notices: Array<{ id: string }> }).notices.map((notice) => notice.id);
  if (ids.length) expect((await router.invoke({ method: "POST", url: "/api/notices/delivered", body: { ids } })).status).toBe(200);
  return ids;
}

describe("the reconciler", () => {
  beforeEach(() => setup());

  it("wakes a stopped session once for three messages, and again once the wake's turn has begun and ended", async () => {
    await observe("UserPromptSubmit"); await observe("Stop");
    await send(); await send(); await send();
    expect(calls.map((call) => [call.provider, call.session_id])).toEqual([["claude", SESSION]]);
    await observe("UserPromptSubmit");
    await collect("claude", SESSION);
    await observe("Stop");
    await send();
    expect(calls).toHaveLength(2);
  });

  it("is neither answered nor released by a hook call that is not the main thread's turn start", async () => {
    await observe("Stop");
    const message = await send();
    await collect("claude", SESSION, undefined, "child");
    await observe("UserPromptSubmit", "claude", SESSION, "child");
    await send();
    expect(calls).toHaveLength(1);
    expect((await status(message.id)).kind).toBe("wake_sent");
  });

  it("raises one incident when a provider's last three wakes started no turn, and resolves it when one does", async () => {
    const open = () => openDaemonIncident(db, unansweredWakeTask("claude"));
    const incidents = () => (db.prepare("SELECT count(*) AS n FROM operational_incidents WHERE task = ?")
      .get(unansweredWakeTask("claude")) as { n: number }).n;
    await observe("Stop");
    for (let wake = 1; wake <= 3; wake += 1) { await send(); clock += WAKE_HOLD_MS; }
    expect(open()).toBeNull();
    await send();
    expect(open()).not.toBeNull();
    clock += WAKE_HOLD_MS;
    await send();
    expect(calls).toHaveLength(5);
    expect(incidents()).toBe(1);
    await observe("UserPromptSubmit");
    expect(open()).toBeNull();
    expect(incidents()).toBe(1);
  });

  it("wakes again once an unanswered wake is older than the hold", async () => {
    await observe("Stop");
    await send();
    clock += WAKE_HOLD_MS;
    await send();
    expect(calls).toHaveLength(2);
  });

  it("does not wake a working session whose Stop hook collects the message", async () => {
    await observe("UserPromptSubmit");
    const message = await send();
    expect(await collect("claude", SESSION)).toEqual([message.id]);
    await observe("Stop");
    expect(calls).toEqual([]);
  });

  it("wakes exactly once when the message lands between an empty Stop collect and the stopped observation", async () => {
    await observe("UserPromptSubmit");
    expect(await collect("claude", SESSION)).toEqual([]);
    await send();
    expect(calls).toEqual([]);
    await observe("Stop");
    expect(calls).toHaveLength(1);
  });

  it("never wakes an ended session, a session with no record, a subagent, or for a non-message row", async () => {
    await send("agent:claude:s2:s2");
    await send("agent:codex:t9");
    await observe("Stop", "claude", "s3"); await observe("SessionEnd", "claude", "s3");
    await send("agent:claude:s3:s3");
    await observe("Stop");
    await send("agent:claude:s1:child");
    db.prepare(`INSERT INTO notifications (id, subject_kind, subject_id, recipient_kind, recipient_provider, recipient_id,
      responsible_agent_ref, raised_at, text) VALUES ('r1', 'reminder', 'r1', 'session', 'claude', ?, ?, ?, 'Reminder')`)
      .run(SESSION, MAIN, clock);
    await observe("UserPromptSubmit"); await observe("Stop");
    expect(calls).toEqual([]);
  });

  it("wakes an Antigravity conversation, which has no execution record, and a stopped Codex thread", async () => {
    await send("agent:antigravity:c1");
    await observe("Stop", "codex", "t1");
    await send("agent:codex:t1");
    expect(calls.map((call) => [call.provider, call.session_id, call.registered])).toEqual([["antigravity", "c1", null], ["codex", "t1", null]]);
  });
});

describe("routes", () => {
  beforeEach(() => setup());

  it("are registered by the collect request and by a command, and replaced by a later one", async () => {
    await collect("claude", SESSION, CLAUDE_ROUTE);
    await observe("Stop");
    await send();
    expect(calls[0].registered).toEqual(CLAUDE_ROUTE);

    const replaced = { ...CLAUDE_ROUTE, socket: "/tmp/cc-socks/42.sock", token: `${TOKEN}-2` };
    const command = await router.invoke({ method: "GET", url: "/api/messages", wake_route: replaced,
      ambient_identity: { provider: "claude", session_id: SESSION, agent_id: SESSION } });
    expect(command.status).toBe(200);
    expect(routes.get("claude", SESSION)).toEqual(replaced);
    const antigravity = { provider: "antigravity", address: "127.0.0.1:5123", token: TOKEN } as const;
    expect((await router.invoke({ method: "GET", url: "/api/messages", wake_route: antigravity,
      ambient_identity: { provider: "antigravity", session_id: "c1", agent_id: "c1" } })).status).toBe(200);
    expect(routes.get("antigravity", "c1")).toEqual(antigravity);
  });

  it("refuses a route of another provider than the caller's, or a malformed one", async () => {
    const codexCaller = { provider: "codex", session_id: null, agent_id: "t1" };
    for (const [route, identity] of [[CLAUDE_ROUTE, codexCaller], [{ provider: "claude", socket: "/s" }, { provider: "claude", session_id: SESSION, agent_id: SESSION }]] as const) {
      expect((await router.invoke({ method: "GET", url: "/api/messages", wake_route: route, ambient_identity: identity })).status).toBe(400);
    }
    expect((await router.invoke({ method: "POST", url: "/api/notices/collect",
      body: { provider: "codex", session_id: "t1", event: "step", route: CLAUDE_ROUTE } })).status).toBe(400);
    expect(routes.get("claude", SESSION)).toBeNull();
  });

  it("are dropped when the route refuses the connection and when the session ends", async () => {
    await collect("claude", SESSION, CLAUDE_ROUTE);
    await observe("Stop");
    answer = { ok: false, error: { code: "route_refused", detail: `connect ECONNREFUSED with ${TOKEN}` } };
    await send();
    expect(routes.get("claude", SESSION)).toBeNull();
    await collect("claude", SESSION, CLAUDE_ROUTE);
    await observe("SessionEnd");
    expect(routes.get("claude", SESSION)).toBeNull();
  });

  it("leave the token out of a wake's stored error and log", async () => {
    await collect("claude", SESSION, CLAUDE_ROUTE);
    await observe("Stop");
    answer = { ok: false, error: { code: "entry_point_failed", detail: `refused token ${TOKEN}` } };
    await send();
    expect(logs.join("\n")).not.toContain(TOKEN);
    expect(db.prepare("SELECT error FROM session_wakes").get()).toEqual({ error: "refused token <token>" });
  });
});

describe("reach", () => {
  it.each<[string, (message: () => Promise<MessageView>) => Promise<MessageReach>, MessageReach["kind"], number | undefined]>([
    ["working", async (sent) => { await observe("UserPromptSubmit"); return (await sent()).reach; }, "working", undefined],
    ["wake sent", async (sent) => { await observe("Stop"); return (await sent()).reach; }, "wake_sent", undefined],
    ["wake in progress", async (sent) => { answer = "pending"; await observe("Stop"); return (await sent()).reach; }, "wake_in_progress", 0],
    ["not woken", async (sent) => { answer = { ok: false, error: { code: "no_route" } }; await observe("Stop"); return (await sent()).reach; }, "not_woken", undefined],
    ["ended", async (sent) => { await observe("SessionEnd"); return (await sent()).reach; }, "ended", undefined],
    ["unknown", async (sent) => (await sent()).reach, "unknown", undefined],
  ])("is %s at send and at status", async (_name, arrange, kind, wait) => {
    setup(wait);
    let id = "";
    const atSend = await arrange(async () => { const message = await send(); id = message.id; return message; });
    expect(atSend.kind).toBe(kind);
    expect((await status(id)).kind).toBe(kind);
    if (answer === "pending") { release(); await reconciler.settled(); expect((await status(id)).kind).toBe("wake_sent"); }
  });

  it("is delivered once the wake's turn begins and its hook hands it over, and the wake reads woken", async () => {
    setup();
    await observe("Stop");
    const message = await send();
    await observe("UserPromptSubmit");
    expect(await status(message.id)).toEqual({ kind: "working", observed_at: clock });
    expect(wakeState(latestWakeAttempt(db, "claude", SESSION, 0)!, clock)).toEqual({ kind: "woken", answered_at: clock });
    await collect("claude", SESSION);
    expect((await status(message.id)).kind).toBe("delivered");
  });

  it("is not woken, unanswered, once the wake's window passes with no turn", async () => {
    setup();
    await observe("Stop");
    const message = await send();
    clock += WAKE_HOLD_MS;
    expect(await status(message.id)).toEqual({ kind: "not_woken", reason: "unanswered", detail: null });
  });

  it("is woken for an Antigravity conversation by its turn-start collect alone", async () => {
    setup();
    const message = await send("agent:antigravity:c1");
    expect(message.reach.kind).toBe("wake_sent");
    clock += 1;
    expect((await router.invoke({ method: "POST", url: "/api/notices/collect",
      body: { provider: "antigravity", session_id: "c1", event: "turn_start" } })).status).toBe(200);
    expect(wakeState(latestWakeAttempt(db, "antigravity", "c1", 0)!, clock).kind).toBe("woken");
  });

  it("is delivered at send when the wake's turn begins and collects within the wait", async () => {
    setup(2_000);
    await observe("Stop");
    afterWake = async () => { await observe("UserPromptSubmit"); await collect("claude", SESSION); };
    expect((await send()).reach.kind).toBe("delivered");
  });

  it("is wake sent at send when no turn begins within the wait", async () => {
    setup(50);
    await observe("Stop");
    expect((await send()).reach.kind).toBe("wake_sent");
  });
});

describe("the CLI", () => {
  beforeEach(() => setup());
  const env = (extra: Record<string, string>) => ({
    MANDIBLE_TOKEN: "fixture", MANDIBLE_NO_KEYCHAIN_TOKEN: "1", MANDIBLE_SESSION_ID: undefined, MANDIBLE_EXECUTION_CONTEXT: undefined,
    CODEX_THREAD_ID: undefined, CODEX_SESSION_ID: undefined, ANTIGRAVITY_CONVERSATION_ID: undefined, CLAUDE_SESSION_ID: undefined,
    CLAUDE_AGENT_ID: undefined, CLAUDE_CODE_SESSION_ID: SESSION, ANTIGRAVITY_LS_ADDRESS: undefined, ANTIGRAVITY_CSRF_TOKEN: undefined,
    CLAUDE_CODE_MESSAGING_SOCKET: CLAUDE_ROUTE.socket, CLAUDE_CODE_MESSAGING_TOKEN: TOKEN, ...extra,
  });
  const reaches: MessageReach[] = [
    { kind: "delivered", at: 1 }, { kind: "working", observed_at: 1 }, { kind: "wake_sent", at: 1 }, { kind: "wake_in_progress", since: 1 },
    { kind: "not_woken", reason: "entry_point_failed", detail: "exited 1" }, { kind: "not_woken", reason: "no_route", detail: null },
    { kind: "not_woken", reason: "unanswered", detail: null },
    { kind: "ended", observed_at: 1 }, { kind: "unknown" },
  ];
  const message = (reach: MessageReach) => ({ id: "0badc0de-0000", short_id: "0badc0de", sender_agent_ref: null, recipient_agent_ref: MAIN,
    text: "t", sent_at: 1, delivered_at: null, recipient_execution: null, reach });

  it("attaches the session's route without the token on any argument list, and prints every reach", async () => {
    const reach = reaches[0];
    const daemon = await startStubDaemon((request) => request.url.startsWith("/api/messages")
      ? { status: request.method === "POST" ? 201 : 200, body: request.method === "POST" || request.url !== "/api/messages"
        ? { message: message(reach) } : { agent_ref: MAIN, messages: reaches.map(message) } } : undefined);
    const bin = scratchDir("argv-log"), argv = path.join(bin, "argv.log");
    for (const tool of ["curl", "jq"]) {
      const real = (await runCli(["-c", `command -v ${tool}`], { command: "/bin/bash" })).stdout.trim();
      fs.writeFileSync(path.join(bin, tool), `#!/bin/bash\nprintf '%s\\n' "$*" >> '${argv}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
    }
    try {
      const run = (args: string[]) => runCli(args, { env: env({ ...daemon.env, PATH: `${bin}:${process.env.PATH}` }) });
      const outputs = [];
      for (const args of [["message", "send", "--to", MAIN, "-m", "hi"], ["message", "status", "0badc0de"], ["message", "list"]]) {
        const result = await run(args);
        expect(result.status, result.stderr).toBe(0);
        outputs.push(result.stdout);
      }
      expect(outputs[0].trim().split("\n")).toEqual(["0badc0de", `to: ${MAIN}`, expect.stringMatching(/^reach: delivered /)]);
      const listed = outputs[2].trim().split("\n").map((line) => line.split("\t")[3]);
      expect(new Set(listed).size).toBe(reaches.length);
      expect(outputs.join("")).not.toMatch(/null|undefined|jq: error/);

      const headers = daemon.requests.map((request) => request.headers["x-mandible-wake-route"]);
      expect(headers.every((header) => header !== undefined)).toBe(true);
      expect((await router.invoke({ method: "GET", url: "/api/messages", wake_route: JSON.parse(String(headers[0])),
        ambient_identity: { provider: "claude", session_id: SESSION, agent_id: SESSION } })).status).toBe(200);
      expect(routes.get("claude", SESSION)).toEqual(CLAUDE_ROUTE);
      const logged = fs.readFileSync(argv, "utf8");
      expect(logged).toContain(`${daemon.env.MANDIBLE_BASE}/api/messages`);
      expect(logged).not.toContain(TOKEN);
    } finally { await daemon.close(); fs.rmSync(bin, { recursive: true, force: true }); }
  });

  it("sends no route in a file-RPC request, whose spool file would hold the token", async () => {
    const seen: string[] = [];
    const rpc = fileRpc((request) => { seen.push(JSON.stringify(request)); return { status: 200, body: { message: message(reaches[0]) } }; });
    try {
      const result = await runCli(["message", "status", "0badc0de"], { env: env({ ...rpc.env, ANTIGRAVITY_CONVERSATION_ID: "c1",
        CLAUDE_CODE_SESSION_ID: undefined, ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5123", ANTIGRAVITY_CSRF_TOKEN: TOKEN }) as Record<string, string> });
      expect(result.status, result.stderr).toBe(0);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.join("\n")).not.toContain(TOKEN);
    } finally { rpc.responder.stop(); }
  });
});

describe("a daemon", () => {
  beforeEach(() => setup());
  it("keeps a token the notices hook registered in memory only: in no file under its state directory, its database or its logs", async () => {
    // A unix socket path must fit in 104 bytes, which the test runtime root does not leave room for.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mw-")), socket = path.join(dir, "api.sock");
    const prior = { socket: process.env.MANDIBLE_SOCKET, sessions: process.env.MANDIBLE_LOCAL_SESSION_AUTHORITY_DIR };
    process.env.MANDIBLE_SOCKET = socket;
    process.env.MANDIBLE_LOCAL_SESSION_AUTHORITY_DIR = path.join(dir, "local-sessions");
    const ledger = openDb(path.join(dir, "mandible.db"));
    migrate(ledger);
    setupOperator(ledger, { display_name: "Operator", email: "operator@example.invalid" });
    ledger.close();
    const daemon = await startDaemon({ port: 0, dbPath: path.join(dir, "mandible.db"), pidFilePath: path.join(dir, "daemon.pid"), handleSignals: false });
    try {
      const routeEnv = { MANDIBLE_SOCKET: socket, MANDIBLE_BASE: undefined, MANDIBLE_TOKEN: undefined, MANDIBLE_SESSION_ID: undefined,
        MANDIBLE_EXECUTION_CONTEXT: undefined, CODEX_THREAD_ID: undefined, CODEX_SESSION_ID: undefined, ANTIGRAVITY_CONVERSATION_ID: undefined,
        CLAUDE_SESSION_ID: undefined, CLAUDE_AGENT_ID: undefined, CLAUDE_CODE_SESSION_ID: SESSION,
        CLAUDE_CODE_MESSAGING_SOCKET: CLAUDE_ROUTE.socket, CLAUDE_CODE_MESSAGING_TOKEN: TOKEN };
      const hook = await runCli([path.resolve("src/cli/hook-notices.ts"), "claude"], { command: "bun", env: routeEnv,
        input: JSON.stringify({ session_id: SESSION, hook_event_name: "Stop" }) });
      expect(hook.status, hook.stderr).toBe(0);
    } finally {
      await daemon.close();
      if (prior.socket === undefined) delete process.env.MANDIBLE_SOCKET; else process.env.MANDIBLE_SOCKET = prior.socket;
      if (prior.sessions === undefined) delete process.env.MANDIBLE_LOCAL_SESSION_AUTHORITY_DIR;
      else process.env.MANDIBLE_LOCAL_SESSION_AUTHORITY_DIR = prior.sessions;
    }
    const files = (fs.readdirSync(dir, { recursive: true }) as string[]).map((name) => path.join(dir, name))
      .filter((file) => fs.lstatSync(file).isFile());
    expect(files.some((file) => file.endsWith("mandible.db"))).toBe(true);
    expect(files.filter((file) => fs.readFileSync(file).includes(TOKEN))).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
