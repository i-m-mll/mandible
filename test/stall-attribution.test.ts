// @vitest-environment node
import http from "node:http";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it } from "vitest";

import { EventLoopLagDiagnostics } from "../src/daemon-event-loop.js";
import type { Db } from "../src/db.js";
import { attribute } from "../src/main-thread-work.js";
import { createServer, Router } from "../src/server.js";
import SqliteDatabase from "../src/sqlite.js";
import { SseManager } from "../src/sse.js";
import type { StallAttribution } from "../src/main-thread-work.js";

const HOLD_MS = 600;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function hold(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) { /* holds the event loop */ }
}

type Logged = { message: string; details: Record<string, unknown> };

function stallLogger() {
  const logged: Logged[] = [];
  const logger = (_level: string, message: string, details?: Record<string, unknown>) => { logged.push({ message, details: details ?? {} }); };
  const diagnostics = new EventLoopLagDiagnostics(logger, 10);
  cleanups.push(() => diagnostics.close());
  /** Close the window and return the stall it logged. */
  const stall = async () => {
    await diagnostics.currentAfterTurn();
    diagnostics.sample();
    const record = logged.filter(entry => entry.message === "daemon_event_loop_stall").at(-1);
    logged.length = 0;
    expect(record, "a stall record").toBeDefined();
    return record!.details as { max_ms: number } & StallAttribution;
  };
  return { logger, logged, diagnostics, stall };
}

function expectNamed(stall: { max_ms: number } & StallAttribution, label: string) {
  const holder = stall.holders.find(entry => entry.label === label);
  expect(holder, `${label} among ${JSON.stringify(stall.holders)}`).toBeDefined();
  expect(holder!.on_loop_ms).toBeGreaterThanOrEqual(0.9 * stall.max_ms);
  return holder!;
}

it("names the route, the timer and the worker-message handler that held the event loop", async () => {
  const { logger, logged, diagnostics, stall } = stallLogger();
  diagnostics.sample();

  const db = new SqliteDatabase();
  cleanups.push(() => { db.close(); });
  db.function("hold", { deterministic: false }, (ms: number) => { hold(Number(ms)); return 1; });
  const router = new Router();
  router.get("/api/test/held", async (_req, res) => {
    await new Promise(resolve => setImmediate(resolve));
    db.prepare(`SELECT hold(${HOLD_MS}) AS held`).get();
    res.json({ ok: true });
  }, { operation: { id: "test.held", effects: [], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });
  const server = createServer({ db: {} as Db, sse: new SseManager(), logger, version: "test", router, getStartupInfo: () => null });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const port = (server.address() as { port: number }).port;

  const response = await new Promise<http.IncomingMessage>(resolve => http.get(`http://127.0.0.1:${port}/api/test/held`, resolve));
  response.resume();
  await new Promise(resolve => response.once("end", resolve));
  expect(response.statusCode).toBe(200);
  const request = logged.find(entry => entry.message === "http_request")!.details;
  expect(request.on_loop_ms as number).toBeGreaterThanOrEqual(HOLD_MS);
  const route = expectNamed(await stall(), "test.held");
  expect(route.slowest_sql).toContain(`hold(${HOLD_MS})`);

  await new Promise<void>(resolve => setTimeout(attribute("timer:test_held", () => { hold(HOLD_MS); resolve(); }), 0));
  expectNamed(await stall(), "timer:test_held");

  const worker = new Worker(`require("node:worker_threads").parentPort.postMessage("go")`, { eval: true });
  cleanups.push(() => { void worker.terminate(); });
  await new Promise<void>(resolve => worker.once("message", attribute("test_worker:go", () => { hold(HOLD_MS); resolve(); })));
  expectNamed(await stall(), "test_worker:go");
});
