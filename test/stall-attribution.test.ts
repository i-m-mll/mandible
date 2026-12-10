// @vitest-environment node
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it } from "vitest";

import { EventLoopLagDiagnostics } from "../src/daemon-event-loop.js";
import type { Db } from "../src/db.js";
import { attribute } from "../src/main-thread-work.js";
import { spawnSync } from "../src/sync-child.js";
import { createServer, Router } from "../src/server.js";
import SqliteDatabase from "../src/sqlite.js";
import { SseManager } from "../src/sse.js";
import type { StallAttribution } from "../src/main-thread-work.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";

const HOLD_MS = 600;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function hold(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) { /* holds the event loop */ }
}

function compute(cpuMs: number): void {
  const until = process.threadCpuUsage().user + process.threadCpuUsage().system + cpuMs * 1000;
  while (process.threadCpuUsage().user + process.threadCpuUsage().system < until) { /* computes on the event loop */ }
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

function walDb() {
  const root = fs.mkdtempSync(path.join(testRuntimeRoot, "stall-lock-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "ledger.db");
  const db = new SqliteDatabase(file);
  cleanups.push(() => { db.close(); });
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE t (id INTEGER)");
  return { file, db };
}

/** Another thread runs `sql` in a transaction it holds open for `holdMs`; resolves once it holds it. */
async function holdInWorker(file: string, sql: string, holdMs: number): Promise<void> {
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(workerData.file);
    db.exec(workerData.sql);
    parentPort.postMessage("held");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, workerData.holdMs);
  `, { eval: true, workerData: { file, sql, holdMs } });
  cleanups.push(() => { void worker.terminate(); });
  await new Promise(resolve => worker.once("message", resolve));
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

it("separates the time a holder waited for the write lock from the time it executed", async () => {
  const { stall, diagnostics } = stallLogger();
  diagnostics.sample();
  const { file, db } = walDb();
  await holdInWorker(file, "BEGIN IMMEDIATE; INSERT INTO t VALUES (1)", HOLD_MS);
  attribute("test_writer:write", () => db.prepare("INSERT INTO t VALUES (2)").run())();

  const record = await stall();
  const writer = expectNamed(record, "test_writer:write");
  expect(writer.lock_wait_ms).toBeGreaterThanOrEqual(0.8 * writer.on_loop_ms);
  expect(writer.sql_ms).toBeLessThan(0.2 * writer.on_loop_ms);
  expect(record.lock_wait_ms).toBeGreaterThanOrEqual(writer.lock_wait_ms);
  expect(db.prepare("SELECT count(*) AS n FROM t").get()).toEqual({ n: 2 });
});

it("waits for the write lock inside a transaction, whether begun by transaction() or a raw BEGIN", async () => {
  const { file, db } = walDb();
  await holdInWorker(file, "BEGIN IMMEDIATE; INSERT INTO t VALUES (1)", 400);
  db.transaction(() => { db.prepare("INSERT INTO t VALUES (2)").run(); }).deferred();
  await holdInWorker(file, "BEGIN IMMEDIATE; INSERT INTO t VALUES (3)", 400);
  db.exec("BEGIN");
  db.prepare("INSERT INTO t VALUES (4)").run();
  db.exec("COMMIT");
  expect(db.prepare("SELECT count(*) AS n FROM t").get()).toEqual({ n: 4 });
});

it("completes a TRUNCATE checkpoint that has to wait for a reader", async () => {
  const { file, db } = walDb();
  db.prepare("INSERT INTO t VALUES (1)").run();
  await holdInWorker(file, "BEGIN; SELECT count(*) FROM t", 300);
  expect(db.pragma("wal_checkpoint(TRUNCATE)")).toEqual([{ busy: 0, log: 0, checkpointed: 0 }]);
});

it("tells a loop that waited from a loop that computed by its CPU time", async () => {
  const { stall, diagnostics } = stallLogger();
  diagnostics.sample();
  await new Promise<void>(resolve => setTimeout(() => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HOLD_MS); resolve(); }, 0));
  const waited = await stall();
  expect(waited.wall_ms).toBeGreaterThanOrEqual(HOLD_MS);
  expect(waited.cpu_ms).toBeLessThan(0.1 * waited.wall_ms);

  await new Promise<void>(resolve => setTimeout(() => { compute(HOLD_MS); resolve(); }, 0));
  const computed = await stall();
  expect(computed.wall_ms).toBeGreaterThanOrEqual(HOLD_MS);
  expect(computed.cpu_ms).toBeGreaterThanOrEqual(0.9 * HOLD_MS);
});

it("names a route that waited on a synchronous child with its child wait", async () => {
  const { logger, diagnostics, stall } = stallLogger();
  diagnostics.sample();
  const router = new Router();
  router.get("/api/test/child", (_req, res) => {
    spawnSync(process.execPath, ["-e", `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${HOLD_MS})`]);
    res.json({ ok: true });
  }, { operation: { id: "test.child", effects: [], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });
  const server = createServer({ db: {} as Db, sse: new SseManager(), logger, version: "test", router, getStartupInfo: () => null });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const port = (server.address() as { port: number }).port;
  const response = await new Promise<http.IncomingMessage>(resolve => http.get(`http://127.0.0.1:${port}/api/test/child`, resolve));
  response.resume();
  await new Promise(resolve => response.once("end", resolve));

  const record = await stall();
  const route = expectNamed(record, "test.child");
  expect(route.child_wait_ms).toBeGreaterThanOrEqual(0.8 * route.on_loop_ms);
  expect(record.child_wait_ms).toBeGreaterThanOrEqual(route.child_wait_ms);
});
