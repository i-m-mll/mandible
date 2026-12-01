// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Db } from "../src/db.js";
import { main as launch } from "../scripts/iab-preview.mjs";
import { previewBaseDir, previewPaths } from "../scripts/preview-custody.mjs";
import { discardPreview, inspectPreview, stopPreviewProcess } from "../scripts/preview-discard.mjs";
import { previewStorage } from "../scripts/preview-retention.mjs";
import { runStorageSlice } from "../scripts/storage-pass.mjs";
import { createMigratedDb } from "./helpers/ledger-fixtures.js";
import { launchPreview } from "./helpers/preview-fixture.js";
import { expectPrivatePaths } from "./helpers/private-paths.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";
import { waitUntil } from "./helpers/wait-until.js";

let base: string;
let home: string;
let db: Db;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(testRuntimeRoot, "process-start-")));
  home = path.join(base, "home");
  fs.mkdirSync(home);
  vi.stubEnv("MANDIBLE_HOME", home);
  vi.stubEnv("MANDIBLE_DB", path.join(base, "ledger.db"));
  vi.stubEnv("MANDIBLE_PREVIEW_BASE_DIR", path.join(base, "cache", "previews"));
  fs.mkdirSync(previewBaseDir(), { recursive: true });
  expectPrivatePaths(path.join(base, "ledger.db"), base, testRuntimeRoot);
  db = createMigratedDb({ path: path.join(base, "ledger.db") });
});
afterEach(() => {
  vi.unstubAllEnvs();
  db.close();
  fs.rmSync(base, { recursive: true, force: true });
});

const pass = async () => (await runStorageSlice([previewStorage(previewBaseDir(), { home, db, apply: true })])).rows;

/** What an earlier launch with this locale and time zone recorded for the process. */
const earlierRecord = (pid: number, env: Record<string, string>) =>
  execFileSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "lstart=", "-o", "command="], { encoding: "utf8", env }).trim().slice(0, 24);

function repository() {
  const repo = path.join(base, "repo");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=f", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "pipe" });
  fs.mkdirSync(repo);
  git("init", "-b", "main");
  git("commit", "--allow-empty", "-m", "x");
  git("checkout", "-b", "feature/x");
  return repo;
}

it("recognizes a process that an earlier launch recorded in English, in any time zone", async () => {
  const preview = await launchPreview({ root: path.join(previewBaseDir(), "preview"), branch: "feature/x", worktree: repository() });
  for (const env of [{ LANG: "en_CA.UTF-8" }, { LC_ALL: "C" }, { LC_ALL: "C", TZ: "Pacific/Kiritimati" }]) {
    preview.record({ startedAt: earlierRecord(preview.pid, env) });
    expect([env, inspectPreview(preview.root).state]).toEqual([env, "running"]);
  }
});

it.each(["ready", "registering"])("changes nothing at a preview whose recorded start cannot be read: %s", async phase => {
  const repo = repository();
  const preview = await launchPreview({ root: previewPaths("feature/x").root, branch: "feature/x", worktree: repo, idleMs: 3 * 60 * 60_000 });
  preview.record({ phase, startedAt: earlierRecord(preview.pid, { LANG: "de_DE.UTF-8" }) });
  const metadata = path.join(preview.root, "metadata.json");
  const state = () => [preview.running(), fs.readdirSync(preview.root, { recursive: true }).map(String).sort(), fs.readFileSync(metadata, "utf8")];
  const before = state();

  expect(inspectPreview(preview.root).state).toBe("unknown");
  expect(await pass()).toEqual([expect.objectContaining({ key: "feature-x", action: "cleanup-pending" })]);
  const refused = /^(Error: )?Cannot tell whether/;
  await expect(discardPreview({ root: preview.root, runId: preview.runId, effects: {} })).rejects.toThrow(refused);
  for (const forceNew of [false, true]) await expect(launch({ cwd: repo, forceNew, branch: "feature/x" })).rejects.toThrow(refused);
  await expect(stopPreviewProcess(JSON.parse(fs.readFileSync(metadata, "utf8")))).rejects.toThrow(refused);
  expect(state()).toEqual(before);
});

it.each(["UTC", "earlier"])("takes a process with a reused PID for another, and does not signal it: %s record", async format => {
  const root = path.join(previewBaseDir(), "preview");
  const worktree = repository();
  const first = await launchPreview({ root, branch: "feature/x", worktree });
  const text = earlierRecord(first.pid, { LC_ALL: "C", TZ: "UTC" });
  const started = Date.parse(`${text} UTC`);
  await waitUntil(() => Date.now() >= started + 3_000, "a later start time");
  const second = await launchPreview({ root, branch: "feature/x", worktree });
  second.record({ startedAt: format === "UTC" ? new Date(started).toISOString() : text });

  expect(inspectPreview(root).state).toBe("stopped");
  expect(await pass()).toEqual([expect.objectContaining({ key: "preview", action: "discard", rule: 1 })]);
  expect([fs.existsSync(root), first.running(), second.running()]).toEqual([false, true, true]);
});

it("stops a daemon known by a non-ASCII path when the discard has no locale", async () => {
  const root = path.join(previewBaseDir(), "preview");
  const worktree = repository();
  const preview = await launchPreview({ root, branch: "feature/x", worktree });
  const runScript = path.join(base, "José", "run.mjs");
  fs.mkdirSync(path.dirname(runScript));
  fs.writeFileSync(runScript, "console.log('ready'); setInterval(() => {}, 1000);");
  const daemon = spawn(process.execPath, [runScript], { cwd: worktree, stdio: ["ignore", "pipe", "ignore"] });
  try {
    await once(daemon.stdout, "data");
    const exited = once(daemon, "exit");
    preview.record({ pid: daemon.pid!, startedAt: earlierRecord(daemon.pid!, {}), runScript, worktree });
    const script = pathToFileURL(path.resolve("scripts/preview-discard.mjs")).href;
    const result = await promisify(execFile)(process.execPath, ["--eval", `const { discardPreview } = await import(${JSON.stringify(script)});
      console.log((await discardPreview(${JSON.stringify({ root, runId: preview.runId })})).status);`], { timeout: 20_000,
      env: Object.fromEntries(["PATH", "HOME", "MANDIBLE_HOME", "MANDIBLE_PREVIEW_BASE_DIR"].map(name => [name, process.env[name]])) });
    expect([result.stdout.trim(), result.stderr]).toEqual(["discarded", ""]);
    expect([(await exited)[1], fs.existsSync(root)]).toEqual(["SIGTERM", false]);
  } finally { daemon.kill("SIGKILL"); }
});
