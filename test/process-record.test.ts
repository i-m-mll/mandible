// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import { testRuntimeRoot } from "./helpers/runtime-isolation.js";
import { waitUntil } from "./helpers/wait-until.js";

/** The last revision whose process records hold only `lstart` text; it plays the older version. */
const OLD_REVISION = "efcb399ecf000b7deb5d02541c7a9a8aa085ad58";
const WRITER = { LANG: "en_CA.UTF-8", TZ: "America/Toronto" };
const READER = { LC_ALL: "C", TZ: "UTC" };
const GERMAN = { LANG: "de_DE.UTF-8", TZ: "Europe/Berlin" };
type Env = Record<string, string>;
type Version = "new" | "old";

const scripts: Record<Version, string> = { new: path.resolve("scripts"), old: "" };
let base: string;
let home: string;
let started: ChildProcess[];

beforeAll(() => {
  scripts.old = fs.mkdtempSync(path.join(testRuntimeRoot, "old-scripts-"));
  for (const name of ["lifecycle-lock.mjs", "process-lock.mjs", "runtime-observation.mjs"]) {
    fs.writeFileSync(path.join(scripts.old, name), execFileSync("git", ["show", `${OLD_REVISION}:scripts/${name}`]));
  }
});
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(testRuntimeRoot, "process-record-")));
  home = path.join(base, "mandible-home");
  fs.mkdirSync(home);
  started = [];
});
afterEach(async () => {
  for (const child of started) {
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await once(child, "exit"); }
  }
  fs.rmSync(base, { recursive: true, force: true });
});

const module = (version: Version, name: string) => JSON.stringify(pathToFileURL(path.join(scripts[version], name)).href);
const environment = (env: Env) => ({ PATH: process.env.PATH!, HOME: process.env.HOME!, MANDIBLE_HOME: home, ...env });

/** Run `code` in a new process with only `env` for its locale and time zone; its last stdout line, parsed. */
async function inProcess(env: Env, code: string) {
  const { stdout } = await promisify(execFile)(process.execPath, ["--eval", code], { env: environment(env), timeout: 20_000 });
  return JSON.parse(stdout.trim().split("\n").at(-1)!);
}

async function start(command: string, args: string[], options: Parameters<typeof spawn>[2] = { stdio: "ignore" }) {
  const child = spawn(command, args, options);
  started.push(child);
  await once(child, "spawn");
  return child;
}
const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

/** A record of `pid` as a writer of `version` makes it under `env`. */
const record = (version: Version, env: Env, pid: number) => inProcess(env, version === "new"
  ? `const { recordProcess } = await import(${module("new", "lifecycle-lock.mjs")}); console.log(JSON.stringify(recordProcess(${pid})));`
  : `const { processIdentity } = await import(${module("old", "lifecycle-lock.mjs")}); console.log(JSON.stringify({ pid: ${pid}, identity: processIdentity(${pid}) }));`);

/** When `pid` started, in UTC, as `ps` reports it without the code under test. */
function startInstant(pid: number) {
  const text = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", env: { LC_ALL: "C", TZ: "UTC" } }).trim();
  return Date.parse(`${text} UTC`);
}

const writers: [string, Version, Env][] = [["new", "new", WRITER], ["old English", "old", WRITER], ["old German", "old", GERMAN]];

it.each(writers)("a live lock owner recorded by a %s writer stays held under another locale, and a dead one is recovered", async (_, version, env) => {
  const root = path.join(base, "locked");
  const owner = await start(process.execPath, ["--eval", `const { withLifecycleLock } = await import(${module(version, "lifecycle-lock.mjs")});
    await withLifecycleLock(${JSON.stringify(root)}, async () => { console.log("held"); await new Promise(() => {}); });`], { stdio: ["ignore", "pipe", "inherit"], env: environment(env) });
  await once(owner.stdout!, "data");
  const { guardPid } = JSON.parse(fs.readFileSync(path.join(base, ".locked.lock", "owner.json"), "utf8"));
  // The kernel lock's holder is the owner's own child, in its own group; ending it leaves only the owner record.
  process.kill(-guardPid, "SIGKILL");
  await waitUntil(() => { try { process.kill(guardPid, 0); return false; } catch { return true; } }, "the kernel lock holder to end");
  const take = `const { withLifecycleLock } = await import(${module("new", "lifecycle-lock.mjs")});
    console.log(JSON.stringify(await withLifecycleLock(${JSON.stringify(root)}, () => "acquired", { recoverStale: true }).catch(error => error.code)));`;

  expect(await inProcess(READER, take)).toBe("PROCESS_LOCK_BUSY");
  owner.kill("SIGKILL");
  await once(owner, "exit");
  expect(await inProcess(READER, take)).toBe("acquired");
});

it.each([["new", "new"], ["new", "old"], ["old", "new"], ["old", "old"]] as [Version, Version][])(
  "a %s launcher delegates the gateway lock to a %s child", async (parent, child) => {
    const childEnv = child === "new" ? READER : WRITER;
    const reload = `const { withInstallationGatewayLock } = await import(${module(child, "lifecycle-lock.mjs")});
      console.log(JSON.stringify(await withInstallationGatewayLock(process.env.MANDIBLE_HOME, async () => "reloaded")));`;
    const launch = `const { withInstallationGatewayLock } = await import(${module(parent, "lifecycle-lock.mjs")});
      const { spawnSync } = await import("node:child_process");
      await withInstallationGatewayLock(process.env.MANDIBLE_HOME, async token => {
        const child = spawnSync(process.execPath, ["--eval", ${JSON.stringify(reload)}], { encoding: "utf8", timeout: 15000,
          env: { ...${JSON.stringify(environment(childEnv))}, MANDIBLE_GATEWAY_LOCK_TOKEN: token } });
        console.log(JSON.stringify([child.stdout.trim(), child.stderr.trim()]));
      });`;

    expect(await inProcess(WRITER, launch)).toEqual([JSON.stringify("reloaded"), ""]);
  });

it.each(writers)("a scratch producer recorded by a %s writer is busy under another locale until it ends", async (_, version, env) => {
  const producer = await start("/bin/sleep", ["120"]);
  const processes = [{ ...await record(version, env, producer.pid!), group: false }];
  const idle = () => inProcess(READER, `const { generatedChildrenIdle } = await import(${module("new", "generated-scratch.mjs")});
    console.log(JSON.stringify(generatedChildrenIdle({ outputs: [], processes: ${JSON.stringify(processes)} })));`);

  expect(await idle()).toBe(false);
  producer.kill("SIGKILL");
  await once(producer, "exit");
  expect(await idle()).toBe(true);
});

it("a scratch record whose PID now names a later process is idle", async () => {
  const later = await start("/bin/sleep", ["120"]);
  const processes = [{ pid: later.pid, startedAt: new Date(startInstant(later.pid!) - 60_000).toISOString(), group: false }];
  expect(await inProcess(READER, `const { generatedChildrenIdle } = await import(${module("new", "generated-scratch.mjs")});
    console.log(JSON.stringify(generatedChildrenIdle({ outputs: [], processes: ${JSON.stringify(processes)} })));`)).toBe(true);
  expect(running(later)).toBe(true);
});

/** A native preview receipt for `app` made under `env`, with `processRecord` in place of the writer's own record when given. */
async function nativeReceipt(app: ChildProcess, executable: string, version: Version, env: Env, processRecord?: { startedAt?: string; identity?: string }) {
  const root = path.dirname(executable);
  const file = path.join(root, "metadata.json");
  const recorded = processRecord ?? await record(version, env, app.pid!);
  const fields = { pid: app.pid, startedAt: recorded.startedAt, processIdentity: recorded.identity };
  await inProcess(env, `const { createOwnedRun, saveOwnedMetadata } = await import(${module("new", "owned-run.mjs")});
    const root = ${JSON.stringify(root)};
    const ownership = createOwnedRun({ root, instanceId: "fixture", project: "fixture", workUnit: "fixture",
      outputs: [{ path: "profile", kind: "interactive" }, { path: "native-shell", kind: "generated" }] });
    saveOwnedMetadata(${JSON.stringify(file)}, { schema: "mandible-native-preview@1", ownership, executable: ${JSON.stringify(executable)},
      profile: root + "/profile", status: "visible", ...${JSON.stringify(fields)} });
    console.log("true");`);
  return file;
}

async function nativeApp() {
  const root = path.join(base, "native");
  fs.mkdirSync(path.join(root, "profile"), { recursive: true });
  const executable = path.join(root, "native-shell");
  // A copy of a system binary is killed on launch, so the app is a script.
  fs.writeFileSync(executable, "#!/bin/sh\nwhile :; do sleep 1; done\n", { mode: 0o755 });
  return { executable, app: await start(executable, []) };
}

const stopThenClean = (file: string) => inProcess(READER, `const native = await import(${module("new", "native-preview.mjs")});
  const outcome = [];
  for (const step of [native.cleanupNativePreview, native.stopNativePreview, native.cleanupNativePreview]) {
    outcome.push(await step(${JSON.stringify(file)}).then(() => "done", error => error.message));
  }
  console.log(JSON.stringify(outcome));`);

it.each(writers.slice(0, 2))("a native app recorded by a %s writer is stopped under another locale, and its directory kept while it runs", async (_, version, env) => {
  const { executable, app } = await nativeApp();
  const file = await nativeReceipt(app, executable, version, env);
  const exited = once(app, "exit");

  expect(await stopThenClean(file)).toEqual([expect.stringMatching(/^Stop the native preview/), "done", "done"]);
  expect((await exited)[1]).toBe("SIGTERM");
  expect(fs.existsSync(path.dirname(file))).toBe(false);
});

it.each([
  ["an unreadable record", async (app: ChildProcess, executable: string) => nativeReceipt(app, executable, "old", GERMAN)],
  ["a reused PID", async (app: ChildProcess, executable: string) => nativeReceipt(app, executable, "new", WRITER,
    { pid: app.pid, startedAt: new Date(startInstant(app.pid!) - 60_000).toISOString() })],
])("a native app known by %s is neither signalled nor cleaned up", async (_, receipt) => {
  const { executable, app } = await nativeApp();
  const file = await receipt(app, executable);
  const before = fs.readFileSync(file, "utf8");

  expect(await stopThenClean(file)).toEqual([expect.stringMatching(/^Stop the native preview/), expect.stringMatching(/identity changed/), expect.stringMatching(/^Stop the native preview/)]);
  expect([running(app), fs.readFileSync(file, "utf8")]).toEqual([true, before]);
});
