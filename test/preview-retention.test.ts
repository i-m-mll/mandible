// @vitest-environment node
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RequestQueue } from "../src/request-queue.js";
import type { Db } from "../src/db.js";
import { GeneratedStorageMaintenance, PREVIEW_WORKTREE_CHECK_MS, generatedStorageSliceRunner, type GeneratedStoragePass, type RunGeneratedStorageSlice } from "../src/generated-storage.js";
import SqliteDatabase from "../src/sqlite.js";
import { LocalSessionAuthority } from "../src/client-auth/session-authority.js";
import { createOwnedRun, saveOwnedMetadata } from "../scripts/owned-run.mjs";
import { generatedStorage } from "../scripts/generated-storage.mjs";
import { main as launch } from "../scripts/iab-preview.mjs";
import { findMissingWorktrees, previewBaseDir, previewLedgerRefusal, previewPaths } from "../scripts/preview-custody.mjs";
import { inspectPreview, previewInstanceId, previewOutsidePaths } from "../scripts/preview-discard.mjs";
import { previewResidueStorage, previewRetention, previewStorage, reconcilePreview, retainPreview } from "../scripts/preview-retention.mjs";
import { withLockNamespace } from "../scripts/preview-lock.mjs";
import { observeProcess } from "../scripts/lifecycle-lock.mjs";
import { processIdentity } from "../scripts/owned-run.mjs";
import { runStorageSlice } from "../scripts/storage-pass.mjs";
import { createNoopHookManager } from "./helpers/noop-hook-manager.js";
import { createMigratedDb } from "./helpers/ledger-fixtures.js";
import { holdLock } from "./helpers/lock-holder.js";
import { launchPreview } from "./helpers/preview-fixture.js";
import { expectPrivatePaths } from "./helpers/private-paths.js";
import { localCaPaths } from "../scripts/local-ca-trust.mjs";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";
import { waitUntil } from "./helpers/wait-until.js";

vi.mock("../src/generated-storage.js", async (actual) => ({
  ...await actual<typeof import("../src/generated-storage.js")>(),
  generatedStorageSliceRunner: vi.fn(),
}));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = 1_800_000_000_000;

let base: string;
let db: Db;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(testRuntimeRoot, "retention-")));
  db = createMigratedDb({ path: path.join(base, "ledger.db") });
  vi.stubEnv("MANDIBLE_DB", path.join(base, "ledger.db"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  db.close();
  fs.rmSync(base, { recursive: true, force: true });
});

/** A private previews cache and Mandible home, and what a pass over them reports. */
function installation(name = "installation") {
  const home = path.join(base, name, "home");
  const cache = path.join(base, name, "cache", "previews");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cache, { recursive: true });
  const gateway = { reloads: 0 };
  const reloadGateway = async () => { gateway.reloads++; };
  const storage = previewStorage(cache, { home, db, apply: true, reloadGateway });
  const residue = previewResidueStorage(cache, { home, apply: true, reloadGateway });
  const pass = async () => (await runStorageSlice([storage])).rows as Array<{ key: string; action: string; reason?: string }>;
  /** A whole pass: the previews, then the state keyed by instance ID. */
  const sweep = async () => (await runStorageSlice([storage, residue])).rows as Array<{ storage: string; key: string; action: string; reason?: string }>;
  return { home, cache, storage, pass, sweep, gateway, root: (key: string) => path.join(cache, key) };
}

function checkout(name: string): string {
  const root = path.join(base, name);
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  return root;
}

function request(id: string, patch: { status: string; head: string; cwd: string | null }) {
  db.prepare(`INSERT INTO requests (id, command, title, status, created_at, updated_at, expires_at, head_branch, cwd)
    VALUES (?, 'merge', 'merge', ?, 1, 1, 1, ?, ?)`).run(id, patch.status, patch.head, patch.cwd);
}

describe("the retention function", () => {
  const used = { running: true, worktreeExists: true, unsettledRequest: null, lastUsedAt: NOW - MINUTE };
  it.each([
    ["a dead daemon on the head of an unsettled request", { ...used, running: false, reason: "its daemon is not running", unsettledRequest: "request" }, false, 1],
    ["a missing worktree, used a minute ago", { ...used, worktreeExists: false }, false, 2],
    ["use just inside 2 hours", { ...used, lastUsedAt: NOW - 2 * HOUR + 1 }, true, 4],
    ["use exactly 2 hours ago", { ...used, lastUsedAt: NOW - 2 * HOUR }, false, 5],
    ["use 3 hours ago with an unsettled request", { ...used, lastUsedAt: NOW - 3 * HOUR, unsettledRequest: "request" }, true, 3],
    ["no evidence of use", { ...used, lastUsedAt: null }, false, 5],
  ])("%s", (_name, facts, keep, rule) => {
    expect(previewRetention(facts, NOW)).toMatchObject({ keep, rule });
  });

  it("keeps the head of an unsettled request of its own repository, and no other", () => {
    const worktree = checkout("repo");
    const other = checkout("other");
    const root = path.join(base, "preview");
    fs.mkdirSync(root);
    const rule = (branch: string) => retainPreview({ root, state: "running",
      metadata: { branch, worktree, startedAt: new Date(Date.now() - 3 * HOUR).toISOString() } }, db).rule;
    for (const status of ["pending", "approved", "executing", "denied", "completed"]) request(status, { status, head: `feature/${status}`, cwd: worktree });
    request("elsewhere", { status: "pending", head: "feature/elsewhere", cwd: other });
    request("unknown", { status: "pending", head: "feature/unknown", cwd: path.join(base, "gone") });
    expect(Object.fromEntries(["pending", "approved", "executing", "denied", "completed", "elsewhere", "unknown"].map(name => [name, rule(`feature/${name}`)])))
      .toEqual({ pending: 3, approved: 3, executing: 3, denied: 5, completed: 5, elsewhere: 5, unknown: 3 });
  });
});

describe("a pass over the previews cache", () => {
  it("uses the launch or refresh time only when no interaction is recorded, and reports one that cannot be read", async () => {
    const { pass, root } = installation();
    const worktree = checkout("repo");
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const launch = async (key: string, metadata: Record<string, unknown>) => {
      const preview = await launchPreview({ root: root(key), branch: key, worktree });
      fs.rmSync(path.join(preview.root, "last-interaction"));
      preview.save(metadata);
      return preview;
    };
    await launch("launched-1h", { startedAt: ago(HOUR) });
    await launch("launched-3h", { startedAt: ago(3 * HOUR) });
    await launch("refreshed-1h", { startedAt: ago(3 * HOUR), refreshedAt: ago(HOUR) });
    const unreadable = await launch("unreadable", { startedAt: ago(3 * HOUR) });
    fs.mkdirSync(path.join(unreadable.root, "last-interaction"));
    expect(Object.fromEntries((await pass()).map(({ key, action }) => [key, action]))).toEqual({
      "launched-1h": "keep", "launched-3h": "discard", "refreshed-1h": "keep", unreadable: "cleanup-pending" });
    expect(unreadable.running()).toBe(true);
  });

  it("removes whole roots that are not running previews, and leaves a locked one until its holder has died", async () => {
    const { cache, pass, root, storage } = installation();
    const dead = await launchPreview({ root: root("dead"), branch: "dead", worktree: checkout("repo") });
    fs.mkdirSync(path.join(dead.root, "backups"));
    fs.writeFileSync(path.join(dead.root, "backups", "undeclared.db"), "undeclared");
    process.kill(dead.pid, "SIGKILL");
    await waitUntil(() => !dead.running(), "the daemon to die");
    fs.mkdirSync(root("empty"));
    fs.writeFileSync(root("file"), "not a directory");
    const outside = path.join(base, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "kept"), "kept");
    fs.symlinkSync(outside, root("link"));
    fs.mkdirSync(root("locked"));
    const holder = await holdLock({ root: root("locked") });

    const rows = await pass();
    expect(Object.fromEntries(rows.map(({ key, action }) => [key, action]))).toEqual({
      dead: "discard", empty: "discard", file: "discard", link: "discard", locked: "busy" });
    expect(fs.readdirSync(cache).filter(name => !name.startsWith("."))).toEqual(["locked"]);
    expect(fs.readFileSync(path.join(outside, "kept"), "utf8")).toBe("kept");

    await holder.kill();
    expect(await pass()).toEqual([expect.objectContaining({ key: "locked", action: "discard" })]);
    expect(fs.readdirSync(cache).filter(name => !name.startsWith(".lock-namespace"))).toEqual([]);

    for (let index = 0; index < 3000; index++) fs.writeFileSync(path.join(cache, `.retired-${index}`), "");
    fs.mkdirSync(root("behind"));
    expect(storage.entries().map(({ key }: { key: string }) => key)).toEqual(["behind"]);
  });
});

describe("a storage slice", () => {
  it("reconciles previews only when asked to", async () => {
    const { home, cache, root } = installation();
    fs.mkdirSync(root("debris"));
    const slice = async (options = {}) => {
      const { rows } = await generatedStorage({ apply: true, home, cache: path.dirname(cache), db, ...options });
      return (rows as Array<{ storage: string; action: string }>).filter(({ storage }) => storage === "previews").map(({ action }) => action);
    };
    expect([await slice(), fs.existsSync(root("debris"))]).toEqual([[], true]);
    expect([await slice({ daemonPass: true }), fs.existsSync(root("debris"))]).toEqual([["discard"], false]);
  });
});

describe("a discard", () => {
  /** An idle preview whose registration is in its installation's authority. */
  async function registered(name: string) {
    const at = installation(name);
    const preview = await launchPreview({ root: at.root("preview"), branch: "feature/x", worktree: checkout(`${name}-repo`), idleMs: 3 * HOUR });
    const authority = path.join(at.home, "config", "local-sessions");
    fs.mkdirSync(authority, { recursive: true });
    const sessions = new SqliteDatabase(path.join(authority, "sessions.db"));
    sessions.exec(`CREATE TABLE instance_registrations (instance_id TEXT PRIMARY KEY, installation_id TEXT, role TEXT, public_origin TEXT,
      backend_origin TEXT, backend_generation TEXT, effect_ceiling_json TEXT, writable_roots_json TEXT, updated_at INTEGER)`);
    sessions.prepare("INSERT INTO instance_registrations (instance_id, role) VALUES (?, 'preview')").run(previewInstanceId(preview.root));
    sessions.close();
    const registrations = () => {
      const reader = new SqliteDatabase(path.join(authority, "sessions.db"), { readonly: true });
      try { return reader.prepare("SELECT instance_id FROM instance_registrations").all().length; }
      finally { reader.close(); }
    };
    return { ...at, preview, registrations, gateway: path.join(authority, "gateway") };
  }

  it("names the lock it could not take and changes nothing", async () => {
    const locks = [
      { name: "preview", reason: "Lock of ", target: (at: Awaited<ReturnType<typeof registered>>) => ({ root: at.preview.root }) },
      { name: "namespace", reason: "Lock namespace guard of ", target: (at: Awaited<ReturnType<typeof registered>>) => ({ file: path.join(at.cache, ".lock-namespace") }) },
      { name: "gateway", reason: "Gateway lock", target: (at: Awaited<ReturnType<typeof registered>>) => ({ root: at.gateway }) },
    ];
    await Promise.all(locks.map(async ({ name, reason, target }) => {
      const at = await registered(name);
      const holder = await holdLock(target(at));
      const rows = await at.pass();
      expect(rows, name).toEqual([expect.objectContaining({ key: "preview", action: "busy", reason: expect.stringContaining(reason) })]);
      expect([at.preview.running(), inspectPreview(at.preview.root, { base: at.cache }).state, at.registrations()], name).toEqual([true, "running", 1]);
      await holder.release();
    }));
  });

  it("reports the step and lock that a native child stopped it at, and is finished once the lock is free", async () => {
    const at = installation();
    const preview = await launchPreview({ root: at.root("preview"), branch: "feature/x", worktree: checkout("repo"), idleMs: 3 * HOUR });
    const child = path.join(path.dirname(at.cache), "native-previews", "native-child");
    fs.mkdirSync(child, { recursive: true });
    saveOwnedMetadata(path.join(child, "metadata.json"), { schema: "mandible-native-preview@1", status: "stopped",
      executable: path.join(child, "app"), profile: path.join(child, "profile"), parent: { root: preview.root, runId: preview.runId },
      ownership: createOwnedRun({ root: child, instanceId: previewInstanceId(preview.root), project: "fixture", workUnit: "fixture-unit", outputs: [], disposable: true }) });
    const holder = await holdLock({ root: child });
    expect(await at.pass()).toEqual([expect.objectContaining({ key: "preview", action: "interrupted",
      reason: expect.stringMatching(/removing its native previews: Lock of .*native-child/) })]);
    await holder.release();
    expect(await at.pass()).toEqual([expect.objectContaining({ key: "preview", action: "discard" })]);
    expect([preview.running(), fs.existsSync(preview.root), fs.existsSync(child)]).toEqual([false, false, false]);
  });

  it("stops a daemon whose worktree was renamed and then deleted", async () => {
    const at = installation();
    const worktree = checkout("repo");
    const preview = await launchPreview({ root: at.root("preview"), branch: "feature/x", worktree, runIn: worktree });
    fs.renameSync(worktree, `${worktree}-staged`);
    fs.rmSync(`${worktree}-staged`, { recursive: true });
    expect(await at.pass()).toEqual([expect.objectContaining({ key: "preview", action: "discard", rule: 2 })]);
    expect([preview.running(), fs.existsSync(preview.root)]).toEqual([false, false]);
  });

  it("keeps a preview that is used while it waits for the gateway lock", async () => {
    const at = await registered("used");
    const holder = await holdLock({ root: at.gateway });
    let asked = 0;
    const row = await reconcilePreview(at.preview.root, (preview: Parameters<typeof retainPreview>[0]) => {
      const disposition = retainPreview(preview, db);
      if (++asked === 1) {
        at.preview.idle(0);
        void holder.release();
      }
      return disposition;
    }, { base: at.cache, home: at.home, gatewayWaitMs: 10_000 });
    expect([asked, row.action, row.rule]).toEqual([2, "keep", 4]);
    expect([at.preview.running(), at.registrations()]).toEqual([true, 1]);
  });

  it("that finds the lock-namespace guard held when it retires its lock files returns its result and leaves them to the next operation", async () => {
    const at = await registered("retire");
    let holder: Awaited<ReturnType<typeof holdLock>> | null = null;
    const reloadGateway = async () => { holder = await holdLock({ file: path.join(at.cache, ".lock-namespace") }); };
    const lock = path.join(at.cache, ".preview.lock.process");
    try {
      const row = await reconcilePreview(at.preview.root, () => ({ keep: false }), { base: at.cache, home: at.home, reloadGateway });
      expect([row.action, fs.existsSync(at.preview.root), fs.existsSync(lock)]).toEqual(["discard", false, true]);
    } finally { await holder?.release(); }
    expect(await at.pass()).toEqual([]);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("killed after its registration is removed, is finished by the next pass though its daemon still runs", async () => {
    const at = await registered("killed");
    const script = pathToFileURL(path.resolve("scripts/preview-retention.mjs")).href;
    const child = spawn(process.execPath, ["--eval", `import fs from "node:fs";
      const { reconcilePreview } = await import(${JSON.stringify(script)});
      const remove = fs.rmSync;
      fs.rmSync = (target, options) => {
        remove(target, options);
        if (String(target).includes("/certificates/local/")) process.kill(process.pid, "SIGKILL");
      };
      await reconcilePreview(${JSON.stringify(at.preview.root)}, () => ({ keep: false }),
        { ...${JSON.stringify({ base: at.cache, home: at.home })}, reloadGateway: async () => {} });`], { stdio: "inherit" });
    expect((await once(child, "exit"))[1]).toBe("SIGKILL");
    expect([at.registrations(), at.preview.running()]).toEqual([0, true]);

    expect(await at.pass()).toEqual([expect.objectContaining({ key: "preview", action: "discard", reason: "interrupted while discarding" })]);
    expect([at.preview.running(), fs.existsSync(at.preview.root)]).toEqual([false, false]);
  });
});

describe("state a preview keeps outside the cache", () => {
  const users: string[] = [];
  const ledgers: Db[] = [];
  afterEach(() => {
    for (const ledger of ledgers.splice(0)) ledger.close();
    for (const user of users.splice(0)) fs.rmSync(user, { recursive: true, force: true });
  });

  /**
   * A private user whose default cache and default Mandible home are an
   * installation whose gateway serves its registrations, and what is kept
   * outside the cache for a name: authority, socket, outbox, binding,
   * certificate directory and registration.
   */
  function outside() {
    // A short home: a socket path may not exceed 104 bytes.
    const user = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "mr-")));
    users.push(user);
    vi.stubEnv("HOME", user);
    vi.stubEnv("MANDIBLE_HOME", undefined);
    const home = path.join(user, ".mandible");
    const cache = previewBaseDir();
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(cache, { recursive: true });
    const ledger = createMigratedDb({ path: path.join(home, "mandible.db") });
    ledgers.push(ledger);
    expectPrivatePaths(ledger.name, user);
    const { authorityDir, storageRoot } = localCaPaths(home);
    fs.mkdirSync(path.join(authorityDir, "preview-bindings"), { recursive: true });
    const sessions = new SqliteDatabase(path.join(authorityDir, "sessions.db"));
    sessions.exec(`CREATE TABLE instance_registrations (instance_id TEXT PRIMARY KEY, installation_id TEXT, role TEXT, public_origin TEXT,
      backend_origin TEXT, backend_generation TEXT, effect_ceiling_json TEXT, writable_roots_json TEXT, updated_at INTEGER)`);
    sessions.prepare("INSERT INTO instance_registrations (instance_id, role) VALUES ('production', 'main')").run();
    sessions.close();
    const registrations = () => {
      const reader = new SqliteDatabase(path.join(authorityDir, "sessions.db"), { readonly: true });
      try { return reader.prepare("SELECT instance_id FROM instance_registrations").all().map(({ instance_id }: { instance_id: string }) => instance_id).sort(); }
      finally { reader.close(); }
    };
    const gateway = { reloads: 0 };
    let served: string[] = [];
    const reloadGateway = async () => { gateway.reloads++; served = registrations(); };
    const storage = previewStorage(cache, { home, db: ledger, apply: true, reloadGateway });
    const residue = previewResidueStorage(cache, { home, apply: true, reloadGateway });
    const sweep = async () => (await runStorageSlice([storage, residue])).rows as Array<{ storage: string; key: string; action: string; reason?: string }>;
    const local = path.join(user, ".cache", "mandible", "local-api");
    fs.mkdirSync(path.join(local, "production.execution-outbox"), { recursive: true });
    fs.writeFileSync(path.join(local, "production.sock"), "");
    for (const host of ["app.mandible.localhost", "../../pki/authorities/local"]) fs.mkdirSync(path.join(storageRoot, "certificates", "local", host), { recursive: true });
    const root = (name: string) => path.join(cache, name);
    /** Everything kept outside the cache for `name`, created. */
    const create = (name: string) => {
      const instance = previewInstanceId(root(name));
      const paths = previewOutsidePaths({ root: root(name), home });
      const files = { ...paths, binding: path.join(authorityDir, "preview-bindings", `${instance}.json`),
        certificate: path.join(storageRoot, "certificates", "local", `${instance}.mandible.localhost`) };
      for (const directory of [paths.authority, paths.outbox, files.certificate]) fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(paths.socket, "");
      fs.writeFileSync(files.binding, JSON.stringify({ runId: name, state: "registered" }));
      const writer = new SqliteDatabase(path.join(authorityDir, "sessions.db"));
      writer.prepare("INSERT INTO instance_registrations (instance_id, role) VALUES (?, 'preview')").run(instance);
      writer.close();
      return { instance, paths, present: () => Object.fromEntries([...Object.entries(files).map(([key, file]) => [key, fs.existsSync(file)]),
        ["registration", registrations().includes(instance)]]) };
    };
    const kept = { authority: true, socket: true, outbox: true, binding: true, certificate: true, registration: true };
    const gone = Object.fromEntries(Object.keys(kept).map(key => [key, false]));
    const untouched = () => [fs.existsSync(path.join(local, "production.sock")), fs.existsSync(path.join(local, "production.execution-outbox")),
      fs.existsSync(path.join(storageRoot, "certificates", "local", "app.mandible.localhost")), fs.existsSync(path.join(storageRoot, "pki", "authorities", "local")),
      registrations().includes("production")];
    return { user, home, cache, root, gateway, sweep, create, kept, gone, untouched, local, registrations, served: () => served, gatewayLock: path.join(authorityDir, "gateway") };
  }

  /** A server listening on `socket` until `close`, which leaves a stale socket file as a crashed daemon does. */
  async function listen(socket: string) {
    const server = net.createServer();
    await new Promise<void>(resolve => server.listen(socket, resolve));
    return { close: async () => { await new Promise(resolve => server.close(resolve)); fs.writeFileSync(socket, ""); } };
  }

  it("of a name with no root is removed in one pass with one gateway reload, and that of a preview that exists and of production stays", async () => {
    const at = outside();
    const worktree = checkout("repo");
    const existing = await launchPreview({ root: at.root("existing"), branch: "feature/existing", worktree, idleMs: MINUTE });
    const own = at.create("existing");
    const orphans = Array.from({ length: 19 }, (_, index) => at.create(`gone-${index}`));
    const started = Date.now();
    const rows = await at.sweep();
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(rows.filter(({ action }) => action !== "remove")).toEqual([expect.objectContaining({ key: "existing", action: "keep" })]);
    expect(orphans.map(orphan => orphan.present())).toEqual(orphans.map(() => at.gone));
    expect([own.present(), at.untouched(), existing.running(), at.gateway.reloads]).toEqual([at.kept, [true, true, true, true, true], true, 1]);
    expect(at.served()).toEqual([own.instance, "production"].sort());
    expect(await at.sweep()).toEqual([expect.objectContaining({ key: "existing", action: "keep" })]);
    expect(at.gateway.reloads).toBe(1);
  });

  it("of a registration that a legacy session table references is pending on its own, and removed once the authority owns its schema", async () => {
    const at = outside();
    const orphans = Array.from({ length: 3 }, (_, index) => at.create(`gone-${index}`));
    const held = orphans[0]!;
    const { authorityDir } = localCaPaths(at.home);
    const sessions = new SqliteDatabase(path.join(authorityDir, "sessions.db"));
    sessions.exec(`CREATE TABLE browser_sessions (id TEXT PRIMARY KEY, audience TEXT NOT NULL REFERENCES instance_registrations(instance_id));
      CREATE TABLE pairing_transactions (id TEXT PRIMARY KEY, target_audience TEXT REFERENCES instance_registrations(instance_id));
      CREATE TABLE preview_transfers (id TEXT PRIMARY KEY, target_audience TEXT REFERENCES instance_registrations(instance_id));
      CREATE TABLE unrelated (id TEXT PRIMARY KEY)`);
    sessions.prepare("INSERT INTO browser_sessions VALUES ('session', ?)").run(held.instance);
    sessions.close();
    const registrations = async () => (await at.sweep()).filter(({ key }) => key === "registrations")
      .map(({ action, instance }: { action: string; instance?: string }) => [action, instance]);
    expect(await registrations()).toEqual([["remove", undefined], ["cleanup-pending", held.instance]]);
    expect(orphans.map(orphan => orphan.present())).toEqual([{ ...at.gone, certificate: true, registration: true }, at.gone, at.gone]);
    expect(at.served()).toEqual([held.instance, "production"].sort());
    for (let open = 0; open < 2; open++) new LocalSessionAuthority(authorityDir, "install-test", { initialize: true }).close();
    const reader = new SqliteDatabase(path.join(authorityDir, "sessions.db"), { readonly: true });
    try { expect(reader.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all().map(({ name }: { name: string }) => name)).toEqual(["authority_meta", "instance_registrations", "unrelated"]); }
    finally { reader.close(); }
    expect(await registrations()).toEqual([["remove", undefined]]);
    expect([held.present(), at.served()]).toEqual([at.gone, ["production"]]);
  });

  it("of a launch that holds its lock and has no root yet stays through a pass", async () => {
    const at = outside();
    const launching = at.create("launching");
    const holder = await holdLock({ root: at.root("launching") });
    try {
      expect(await at.sweep()).toEqual([expect.objectContaining({ key: "launching", action: "busy" })]);
      expect(launching.present()).toEqual(at.kept);
    } finally { await holder.release(); }
    await at.sweep();
    expect(launching.present()).toEqual(at.gone);
  });

  it("is left as it is, as busy, while the lock-namespace guard is held, and only the gateway's while the gateway lock is", async () => {
    for (const lock of ["namespace", "gateway"]) {
      const at = outside();
      const orphan = at.create("gone");
      fs.rmSync(orphan.paths.authority, { recursive: true });
      const holder = await holdLock(lock === "namespace" ? { file: path.join(at.cache, ".lock-namespace") } : { root: at.gatewayLock });
      try {
        const rows = (await at.sweep()).map(({ storage, key, action }) => ({ storage, key, action }));
        expect(rows, lock).toEqual([
          { storage: "preview-residue", key: "local-api", action: lock === "namespace" ? "busy" : "remove" },
          { storage: "preview-residue", key: "registrations", action: "busy" },
        ]);
        expect([orphan.present(), at.gateway.reloads], lock)
          .toEqual([{ ...at.kept, authority: false, ...lock === "gateway" ? { socket: false, outbox: false } : {} }, 0]);
      } finally { await holder.release(); }
    }
  });

  it("does not hold the lock-namespace guard through a gateway reload, and keeps a launch that registers meanwhile", async () => {
    const at = outside();
    at.create("gone");
    let reloading!: () => void;
    const reloadStarted = new Promise<void>(resolve => { reloading = resolve; });
    let finish!: () => void;
    const reloadBlocked = new Promise<void>(resolve => { finish = resolve; });
    const residue = previewResidueStorage(at.cache, { home: at.home, apply: true, reloadGateway: async () => { reloading(); await reloadBlocked; } });
    const pass = runStorageSlice([residue]);
    await reloadStarted;
    // A launch begins during the reload: it takes the guard, holds its lock file, then registers.
    const holder = await holdLock({ root: at.root("launching") });
    try {
      await withLockNamespace(at.cache, async () => {}, { waitMs: 0 });
      const launching = at.create("launching");
      finish();
      await pass;
      expect(launching.present()).toEqual(at.kept);
    } finally { finish(); await holder.release(); }
  });

  it("keeps a socket that something listens on, with its outbox, and removes them once nothing does", async () => {
    const at = outside();
    const orphan = at.create("gone");
    fs.rmSync(orphan.paths.socket);
    const server = await listen(orphan.paths.socket);
    try {
      await at.sweep();
      expect(orphan.present()).toEqual({ ...at.gone, socket: true, outbox: true });
    } finally { await server.close(); }
    await at.sweep();
    expect(orphan.present()).toEqual(at.gone);
  });

  it("of another preview is not removed with a preview whose metadata records that preview's instance", async () => {
    const at = outside();
    const worktree = checkout("repo");
    const e = await launchPreview({ root: at.root("e"), branch: "feature/e", worktree, idleMs: MINUTE });
    const f = await launchPreview({ root: at.root("f"), branch: "feature/f", worktree, idleMs: MINUTE, runIn: checkout("f-run") });
    const kept = at.create("e");
    const own = at.create("f");
    process.kill(f.pid, "SIGKILL");
    await waitUntil(() => !f.running(), "the daemon of f to die");
    const metadata = JSON.parse(fs.readFileSync(path.join(f.root, "metadata.json"), "utf8"));
    metadata.ownership.instanceId = kept.instance;
    saveOwnedMetadata(path.join(f.root, "metadata.json"), metadata);
    expect(inspectPreview(f.root, { base: at.cache })).toMatchObject({ state: "debris", reason: "metadata records another instance or root" });
    expect(Object.fromEntries((await at.sweep()).filter(({ storage }) => storage === "previews").map(({ key, action }) => [key, action]))).toEqual({ e: "keep", f: "discard" });
    expect([fs.existsSync(f.root), own.present(), kept.present(), e.running(), at.served()])
      .toEqual([false, at.gone, at.kept, true, [kept.instance, "production"].sort()]);
  });

  it.each([["empty", () => ""], ["outside its root", (root: string) => path.join(path.dirname(root), "elsewhere", "run.sh")]])(
    "does not signal another process when the launch record names a run script that is %s", async (_name, runScript) => {
      const at = outside();
      const victimDirectory = checkout("victim");
      const victim = spawn("/bin/sleep", ["60"], { cwd: victimDirectory, stdio: "ignore" });
      try {
        await once(victim, "spawn");
        const preview = await launchPreview({ root: at.root("preview"), branch: "feature/x", worktree: checkout("repo"), runIn: checkout("run") });
        process.kill(preview.pid, "SIGKILL");
        await waitUntil(() => !preview.running(), "the fixture daemon to die");
        preview.record({ pid: victim.pid!, startedAt: observeProcess(victim.pid!)!.startedAt, runScript: runScript(preview.root), worktree: victimDirectory });
        expect(inspectPreview(preview.root, { base: at.cache }).state).toBe("debris");
        expect(Object.fromEntries((await at.sweep()).map(({ key, action }) => [key, action]))).toEqual({ preview: "discard" });
        expect([processIdentity(victim.pid!) !== null, fs.existsSync(preview.root)]).toEqual([true, false]);
      } finally { victim.kill("SIGKILL"); }
    });

  describe("one cache per home", () => {
    it("refuses a launch with another cache and the default home before it creates anything", async () => {
      const at = outside();
      const other = path.join(at.user, "other", "previews");
      fs.mkdirSync(other, { recursive: true });
      vi.stubEnv("MANDIBLE_PREVIEW_BASE_DIR", other);
      await expect(launch({ cwd: checkout("repo"), branch: "feature/x", effects: {} })).rejects.toThrow(/may not keep their state in the Mandible home/);
      expect([fs.readdirSync(other), fs.existsSync(path.join(at.home, "preview-authorities")), at.registrations()]).toEqual([[], false, ["production"]]);
    });

    it("refuses a pass for a mixed pair", () => {
      const at = outside();
      const other = path.join(at.user, "other", "previews");
      const elsewhere = path.join(at.user, "elsewhere");
      expect(() => previewStorage(other, { home: at.home, db, apply: true })).toThrow(/may not keep their state in the Mandible home/);
      for (const [base, home] of [[other, at.home], [at.cache, elsewhere]]) {
        expect(() => previewResidueStorage(base, { home, apply: true })).toThrow(/may not keep their state in the Mandible home/);
      }
    });

    it("leaves the user's local-API directory alone in a pass over another cache with its own home", async () => {
      const at = outside();
      const stray = ["preview-0123456789abcdef.sock", "preview-0123456789abcdef.execution-outbox"].map(name => path.join(at.local, name));
      fs.writeFileSync(stray[0], "");
      fs.mkdirSync(stray[1]);
      const elsewhere = installation("elsewhere");
      const residue = previewResidueStorage(elsewhere.cache, { home: elsewhere.home, apply: true, reloadGateway: async () => {} });
      expect(residue.entries().map(({ key }: { key: string }) => key)).toEqual(["registrations"]);
      await runStorageSlice([elsewhere.storage, residue]);
      expect(stray.map(file => fs.existsSync(file))).toEqual([true, true]);
    });
  });
});

describe("a ledger that may not judge the previews in the default cache", () => {
  /** A private user home, whose default cache is the one previews resolve to. */
  function userHome() {
    const user = path.join(base, "user");
    vi.stubEnv("HOME", user);
    const defaults = { base: previewBaseDir(), home: path.join(user, ".mandible"), ledger: path.join(user, ".mandible", "mandible.db") };
    for (const directory of [defaults.base, defaults.home]) fs.mkdirSync(directory, { recursive: true });
    return { user, ...defaults };
  }

  it("is any but the user's own, and may judge a cache elsewhere", () => {
    const { user, ...own } = userHome();
    const other = { home: path.join(base, "other"), ledger: path.join(base, "other", "mandible.db") };
    const alias = path.join(base, "alias");
    fs.symlinkSync(user, alias);
    const may = (binding: Partial<typeof own>) => previewLedgerRefusal({ ...own, ...binding }) === null;
    expect(own.base).toBe(path.join(user, ".cache", "mandible", "previews"));
    expect({
      own: may({}),
      ownThroughLink: may({ home: path.join(alias, ".mandible"), ledger: path.join(alias, ".mandible", "mandible.db") }),
      privateLedger: may({ ledger: other.ledger }),
      privateHome: may({ home: other.home }),
      privateThroughLink: may({ ...other, base: path.join(alias, ".cache", "mandible", "previews") }),
      elsewhere: may({ ...other, base: path.join(base, "cache", "previews") }),
    }).toEqual({ own: true, ownThroughLink: true, privateLedger: false, privateHome: false, privateThroughLink: false, elsewhere: true });
    expect(() => previewStorage(own.base, { home: own.home, db, apply: true })).toThrow("may not judge");
  });

  it.each([
    { installation: "the user's own", home: null, ledger: "user/.mandible/mandible.db", daemonPass: true },
    { installation: "a private ledger", home: null, ledger: "private.db", daemonPass: false },
    { installation: "a private home with its own ledger", home: "other", ledger: "other/mandible.db", daemonPass: false },
  ])("decides whether a daemon's slices include previews and its worktree check runs: $installation", async ({ home, ledger, daemonPass }) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const own = userHome();
    vi.stubEnv("MANDIBLE_DB", undefined);
    if (home) {
      vi.stubEnv("MANDIBLE_HOME", path.join(base, home));
      fs.mkdirSync(path.join(base, home));
    }
    const file = path.join(base, ledger);
    expectPrivatePaths(file, base);
    await launchPreview({ root: path.join(own.base, "gone"), branch: "feature/gone", worktree: path.join(base, "gone") });
    const slice = vi.fn<RunGeneratedStorageSlice>(async (_cursor, report) => report({ event: "slice", cursor: null, defects: [], roots: [], payloads: 0 }));
    vi.mocked(generatedStorageSliceRunner).mockReset().mockReturnValue(slice);
    const opened = createMigratedDb({ path: file });
    const queue = new RequestQueue({ db: opened, hookManager: createNoopHookManager(), broadcast: () => {} });
    try {
      await (queue as unknown as { startupRecovery: Promise<void> }).startupRecovery;
      expect(vi.mocked(generatedStorageSliceRunner).mock.calls).toEqual([[expect.objectContaining({ db: file, daemonPass })]]);
      await waitUntil(() => slice.mock.calls.length === 1, "the startup pass");
      await vi.advanceTimersByTimeAsync(PREVIEW_WORKTREE_CHECK_MS);
      expect(slice).toHaveBeenCalledTimes(daemonPass ? 2 : 1);
    } finally { await queue.dispose(); opened.close(); }
  });

  it.each([{ forceNew: false }, { forceNew: true }])("refuses a launch over a running preview and changes nothing: $forceNew", async ({ forceNew }) => {
    userHome();
    vi.stubEnv("MANDIBLE_HOME", path.join(base, "other"));
    expectPrivatePaths(path.join(base, "other", "mandible.db"), base);
    const repo = path.join(base, "repo");
    fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=f", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "pipe" });
    git("init", "-b", "main");
    git("commit", "--allow-empty", "-m", "x");
    git("checkout", "-b", "feature/x");
    const preview = await launchPreview({ root: previewPaths("feature/x").root, branch: "feature/x", worktree: repo, idleMs: 3 * HOUR });
    const state = () => fs.readdirSync(preview.root, { recursive: true }).map(String).sort()
      .map(name => [name, fs.statSync(path.join(preview.root, name)).mtimeMs]);
    const before = state();
    await expect(launch({ cwd: repo, forceNew, branch: "feature/x" })).rejects.toThrow("may not keep their state in the Mandible home");
    expect([preview.running(), state(), fs.existsSync(path.join(base, "other"))]).toEqual([true, before, false]);
  });
});

describe("the worktree check", () => {
  /** Maintenance whose passes cover a real cache, in this process. `afterRows` runs before a slice ends. */
  async function maintenance(afterRows: () => Promise<void> | void = () => {}) {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const at = installation();
    const worktree = checkout("repo");
    const preview = await launchPreview({ root: at.root("preview"), branch: "feature/x", worktree });
    const passes: GeneratedStoragePass[] = [];
    const daemon = new GeneratedStorageMaintenance(async (_cursor, report) => {
      await runStorageSlice([at.storage], { report });
      await afterRows();
      report({ event: "slice", cursor: null, defects: [], roots: [], payloads: 0 });
    }, pass => { passes.push(pass); }, { find: () => findMissingWorktrees(at.cache), failed: error => { throw error; } });
    const requests = vi.spyOn(daemon, "enqueue");
    const actions = () => passes.map(pass => pass.rows.map(({ action }) => action).join());
    const settled = (count: number) => waitUntil(() => passes.length === count, `${count} passes`);
    daemon.start();
    return { ...at, worktree, preview, daemon, requests, actions, settled };
  }

  it("requests a pass for a worktree that has gone, which discards a preview an earlier pass kept", async () => {
    db.prepare("INSERT INTO work_units (id, issue_id, repo_id, branch, kind, state, created_at) VALUES ('unit', 'issue1', 'repo', 'feature/x', 'solo', 'resolved', 1)").run();
    const at = await maintenance();
    try {
      await at.settled(1);
      fs.rmSync(at.worktree, { recursive: true });
      await vi.advanceTimersByTimeAsync(PREVIEW_WORKTREE_CHECK_MS);
      await at.settled(2);
      expect(at.actions()).toEqual(["keep", "discard"]);
      expect(at.preview.running()).toBe(false);
    } finally { await at.daemon.stop(); }
  });

  it("starts another pass when the running one has already kept the preview", async () => {
    let finish = () => {};
    let kept = () => {};
    const keptOnce = new Promise<void>(resolve => { kept = resolve; });
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const at = await maintenance(() => { kept(); return gate; });
    try {
      await keptOnce;
      fs.rmSync(at.worktree, { recursive: true });
      await vi.advanceTimersByTimeAsync(PREVIEW_WORKTREE_CHECK_MS);
      finish();
      await at.settled(2);
      expect(at.actions()).toEqual(["keep", "discard"]);
    } finally { finish(); await at.daemon.stop(); }
  });

  it("requests one pass while the preview is locked, and another when its worktree returns and goes again", async () => {
    const at = await maintenance();
    try {
      await at.settled(1);
      const holder = await holdLock({ root: at.preview.root });
      fs.rmSync(at.worktree, { recursive: true });
      await vi.advanceTimersByTimeAsync(5 * PREVIEW_WORKTREE_CHECK_MS);
      await at.settled(2);
      expect(at.requests).toHaveBeenCalledTimes(2);
      checkout("repo");
      await vi.advanceTimersByTimeAsync(PREVIEW_WORKTREE_CHECK_MS);
      fs.rmSync(at.worktree, { recursive: true });
      await vi.advanceTimersByTimeAsync(PREVIEW_WORKTREE_CHECK_MS);
      await at.settled(3);
      expect(at.requests).toHaveBeenCalledTimes(3);
      expect(at.actions()).toEqual(["keep", "busy", "busy"]);
      await holder.release();
    } finally { await at.daemon.stop(); }
  });
});
