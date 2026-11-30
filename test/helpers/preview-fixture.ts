import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach } from "vitest";

import { createOwnedRun, processIdentity, saveOwnedMetadata } from "../../scripts/owned-run.mjs";
import { previewInstanceId } from "../../scripts/preview-discard.mjs";

const daemons = new Set<ReturnType<typeof spawn>>();
afterEach(() => {
  for (const daemon of daemons) daemon.kill("SIGKILL");
  daemons.clear();
});

/** A ready preview at `root` of `branch` in `worktree`, with a live process in `runIn` as its daemon, last used `idleMs` ago. */
export async function launchPreview({ root, branch, worktree, idleMs = 60_000, runIn = root }: { root: string; branch: string; worktree: string; idleMs?: number; runIn?: string }) {
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.join(runIn, "src"), { recursive: true });
  fs.writeFileSync(path.join(runIn, "src", "index.ts"), "console.log('ready'); setInterval(() => {}, 1000);");
  const log = fs.openSync(path.join(root, "daemon.log"), "a");
  const daemon = spawn(process.execPath, ["src/index.ts"], { cwd: runIn, stdio: ["ignore", "pipe", log] });
  fs.closeSync(log);
  daemons.add(daemon);
  await once(daemon.stdout!, "data");
  const ownership = createOwnedRun({ root, instanceId: previewInstanceId(root), project: "fixture", workUnit: "fixture-unit", outputs: [], disposable: true });
  const identity = processIdentity(daemon.pid!)!;
  Object.assign(ownership, { state: "active", lifecycle: { phase: "ready", launch: { pid: daemon.pid, identity,
    startedAt: identity.slice(0, 24), runtime: process.execPath, runScript: path.join(root, "run.sh"), worktree: runIn } } });
  const save = (patch: Record<string, unknown> = {}) => saveOwnedMetadata(path.join(root, "metadata.json"),
    { previewRoot: root, branch, worktree, startedAt: new Date(Date.now() - idleMs).toISOString(), ownership, ...patch });
  const idle = (ms: number) => {
    const record = path.join(root, "last-interaction");
    const at = new Date(Date.now() - ms);
    fs.writeFileSync(record, "\n");
    fs.utimesSync(record, at, at);
  };
  save();
  idle(idleMs);
  return { root, runId: ownership.runId as string, pid: daemon.pid!, save, idle, running: () => processIdentity(daemon.pid!) !== null };
}
