// @vitest-environment node
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db.js";
import { FileRpcTransport } from "../src/file-rpc-transport.js";
import { resolveInstanceInfo } from "../src/instance-policy.js";
import { readLastInteraction, recordInteraction } from "../src/preview-interaction.js";
import { PREVIEW_INTERACTION_ROUTE } from "../src/preview-interaction-route.js";
import { createLocalSocketServer, createServer, Router, type ServerOptions } from "../src/server.js";
import { SseManager } from "../src/sse.js";
import { waitUntil } from "./helpers/wait-until.js";

const HOUR_AGO = Math.floor(Date.now() / 1000) * 1000 - 3_600_000;
const instance = resolveInstanceInfo({ env: {} });
const tab = { Host: new URL(instance.public_origin).host, Origin: instance.public_origin, "Sec-Fetch-Site": "same-origin" };

let base: string;
let root: string;
let cleanups: Array<() => Promise<void> | void>;

beforeEach(() => {
  // A Unix socket path must be short.
  base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "mpi-"));
  root = path.join(base, "root");
  fs.mkdirSync(root);
  cleanups = [];
  expect(recordInteraction(root)).toEqual({ ok: true });
  setLast(HOUR_AGO);
});

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  fs.rmSync(base, { recursive: true, force: true });
});

function setLast(at: number): void {
  for (const name of fs.readdirSync(root)) fs.utimesSync(path.join(root, name), at / 1000, at / 1000);
}

function last(): number {
  const read = readLastInteraction(root);
  if (!read.ok) throw new Error(read.detail);
  return read.at;
}

async function daemon(preview: boolean) {
  const router = new Router();
  router.get("/api/read", (_req, res) => { res.json({ ok: true }); },
    { operation: { id: "fixture:read", effects: [], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });
  const options: ServerOptions = {
    db: {} as Db, sse: new SseManager(), logger: () => undefined, version: "test", router, instance,
    getStartupInfo: () => null, ...(preview ? { recordInteraction: () => recordInteraction(root) } : {}),
  };
  const socketPath = path.join(base, "s");
  const servers = [createServer(options), createLocalSocketServer(options)] as const;
  await new Promise<void>((resolve) => servers[0].listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => servers[1].listen(socketPath, resolve));
  for (const server of servers) {
    cleanups.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  }
  const address = servers[0].address();
  if (!address || typeof address === "string") throw new Error("no port");
  const send = (target: http.RequestOptions) => (method: string, url: string, headers: Record<string, string> = {}) =>
    new Promise<number>((resolve, reject) => {
      const request = http.request({ ...target, method, path: url, headers }, (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode ?? 0));
      });
      request.on("error", reject);
      request.end();
    });
  return { router, tcp: send({ hostname: "127.0.0.1", port: address.port }), socket: send({ socketPath }) };
}

describe("what a preview daemon records as an interaction", () => {
  it("records a tab's input report, a CLI request on the socket and a bearer client", async () => {
    const { tcp, socket } = await daemon(true);
    const interactions: Array<[string, () => Promise<number>]> = [
      ["tab report", () => tcp("POST", PREVIEW_INTERACTION_ROUTE, tab)],
      ["socket", () => socket("GET", "/api/read")],
      ["bearer", () => tcp("GET", "/api/read", { Authorization: "Bearer fixture" })],
    ];
    for (const [name, interact] of interactions) {
      setLast(HOUR_AGO);
      expect(await interact(), name).toBe(200);
      expect(last(), name).toBeGreaterThan(HOUR_AGO);
    }
  });

  it("records a file-RPC request", async () => {
    const { router } = await daemon(true);
    const dir = path.join(base, "rpc");
    const transport = new FileRpcTransport({ router, dir, pollIntervalMs: 5, recordInteraction: () => recordInteraction(root) });
    transport.start();
    cleanups.push(() => transport.stop());
    fs.writeFileSync(path.join(dir, "a.partial"), JSON.stringify({ id: "a", method: "GET", path: "/api/read" }), { mode: 0o600 });
    fs.renameSync(path.join(dir, "a.partial"), path.join(dir, "a.request.json"));
    await waitUntil(() => fs.existsSync(path.join(dir, "a.response.json")));
    expect(last()).toBeGreaterThan(HOUR_AGO);
  });

  it("does not record a tab's own requests, probes, health checks or subscriptions", async () => {
    const { tcp, socket } = await daemon(true);
    await tcp("GET", "/api/read", tab);
    await tcp("GET", "/api/read", { "X-Mandible-Session-Context": "signed-by-the-gateway" });
    await tcp("GET", "/");
    await tcp("GET", "/api/health", tab);
    await tcp("GET", "/api/health");
    await tcp("GET", "/api/health", { Authorization: "Bearer fixture" });
    await socket("GET", "/api/health");
    await tcp("POST", "/api/events/subscribe", tab);
    await socket("POST", "/api/events/subscribe");
    expect(last()).toBe(HOUR_AGO);
  });

  it("tells the tab when its report could not be recorded, and still serves other requests", async () => {
    const { tcp, socket } = await daemon(true);
    fs.rmSync(root, { recursive: true });
    expect(await tcp("POST", PREVIEW_INTERACTION_ROUTE, tab)).toBe(500);
    expect(await socket("GET", "/api/read")).toBe(200);
    expect(fs.existsSync(root)).toBe(false);
  });

  it("records nothing and has no report route outside a preview", async () => {
    const { tcp, socket } = await daemon(false);
    expect(await tcp("POST", PREVIEW_INTERACTION_ROUTE, tab)).toBe(404);
    expect(await socket("GET", "/api/read")).toBe(200);
    expect(last()).toBe(HOUR_AGO);
  });
});

describe("the recorded time", () => {
  it("never moves back", () => {
    const ahead = HOUR_AGO + 7_200_000;
    setLast(ahead);
    expect(recordInteraction(root)).toEqual({ ok: true });
    expect(last()).toBe(ahead);
  });

  it("is missing or unreadable, never a time, when there is no valid record", () => {
    const [file] = fs.readdirSync(root).map((name) => path.join(root, name));
    fs.rmSync(file!);
    expect(readLastInteraction(root)).toMatchObject({ ok: false, error: "missing" });
    const outside = path.join(base, "outside");
    fs.writeFileSync(outside, "kept");
    fs.symlinkSync(outside, file!);
    expect(readLastInteraction(root)).toMatchObject({ ok: false, error: "unreadable" });
    expect(recordInteraction(root).ok).toBe(false);
    expect(fs.readFileSync(outside, "utf8")).toBe("kept");
  });
});
