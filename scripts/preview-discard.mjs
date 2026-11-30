import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { localApiSocketPath } from '../src/local-api-socket.ts';
import { executionOutboxDir } from '../src/session-execution-outbox.ts';
import { saveOwnedMetadata, ownedRunIdentityMatches, inspectRunConsumers, processIdentity } from './owned-run.mjs';
import { nativePreviewBaseDir, previewBaseDir, previewPaths } from './preview-custody.mjs';
import { withPreviewLock } from './preview-lock.mjs';
import { discardPreviewRegistration } from './preview-registration.mjs';
import { classifyPortConsumer } from './preview-port.mjs';
import { serviceInstallationContext } from './service-definitions.mjs';
import { readBundleOwner, readBundleLaunch, admitBundleOwner } from './bundle-services.mjs';
import { installedRuntimeEnvironment, readInstalledRelease, releaseFile } from './installed-release.mjs';

/**
 * Preview inspection and removal. A preview exists with its daemon running, or
 * it is something to discard. `withPreview` is the only way to reach `discard`,
 * so every removal runs under the root's lifecycle lock. The daemon runs the
 * branch form in a subprocess through this file's command line, because
 * stopping processes and removing a root block. It imports none of the
 * launcher's build or snapshot code.
 */

const LOCAL_SESSION_CUTOVER_SCHEMA = "mandible-local-session-cutover@1";
const LOCAL_SESSION_CUTOVER_STATES = new Set(["preparing", "prepared", "activating", "migration", "completing", "normal_pending", "rolling_back", "complete", "rolled_back", "recovery_failed"]);

const rootIdentity = root => {
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  return stat ? `${stat.dev}:${stat.ino}` : null;
};

/** The cache entry `root` names, spelled as the launcher spells it. */
function previewEntry(root) {
  const resolved = path.resolve(expandHome(root));
  const base = previewBaseDir();
  if (path.basename(resolved).startsWith('.') || canonicalPath(path.dirname(resolved)) !== canonicalPath(base)) {
    throw new Error(`Not a preview root in ${base}: ${resolved}`);
  }
  return path.join(base, path.basename(resolved));
}

export function previewInstanceId(root) {
  return `preview-${createHash("sha256").update(root).digest("hex").slice(0, 16)}`;
}

/** Where a preview keeps state outside its root and the gateway's registry. */
export function previewOutsidePaths({ root, instanceId = previewInstanceId(root), home = mandibleHome() }) {
  if (!/^preview-[\w-]+$/.test(instanceId)) throw new Error(`Invalid preview instance: ${instanceId}`);
  const socket = localApiSocketPath({ role: "preview", instance_id: instanceId }, { HOME: process.env.HOME });
  return { authority: path.join(home, "preview-authorities", path.basename(root)), socket, outbox: executionOutboxDir(socket) };
}

/**
 * What the cache entry at `root` is. Only `running` is a preview that exists.
 * `stopped` is an owned root whose daemon is not running, or whose launch or
 * refresh was interrupted; `debris` has no metadata that proves what it is.
 * Conclusive only under the root's lifecycle lock.
 */
export function inspectPreview(root) {
  const entry = previewEntry(root);
  const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
  if (!stat) return { root: entry, state: 'absent' };
  const debris = reason => ({ root: entry, state: 'debris', reason });
  if (!stat.isDirectory()) return debris('not a directory');
  const file = path.join(entry, 'metadata.json');
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return debris('no metadata file');
  const bytes = fs.readFileSync(file, 'utf8');
  let metadata;
  try { metadata = JSON.parse(bytes); } catch { return debris('metadata is not JSON'); }
  const run = metadata?.ownership;
  if (!run?.lifecycle || !ownedRunIdentityMatches(entry, run)) return debris('metadata does not identify this root');
  if (run.lifecycle.phase !== 'ready') return { root: entry, state: 'stopped', metadata, reason: `interrupted while ${run.lifecycle.phase}` };
  return launchedProcess(run.lifecycle.launch)
    ? { root: entry, state: 'running', metadata }
    : { root: entry, state: 'stopped', metadata, reason: 'its daemon is not running' };
}

/**
 * Run `operation(preview)` under the lifecycle lock of `root`, where `preview`
 * is its inspection plus `discard()`. Never waits for another operation: a held
 * lock rejects with code `PROCESS_LOCK_BUSY`. Pass `deadOwnerGraceMs: 0` to
 * also skip the wait for a holder that has just died.
 */
export async function withPreview(root, operation, { deadOwnerGraceMs, ...effects } = {}) {
  const entry = previewEntry(root);
  return withPreviewLock(entry, () => operation({ ...inspectPreview(entry), discard: () => discardEntry(entry, effects) }), { deadOwnerGraceMs });
}

/** The preview's metadata, when it is exactly the run (and revision) the caller names. */
export function exactPreviewRun(preview, { runId, revision }) {
  if (!runId) throw new Error('Exact --run-id is required; use the setup run handle');
  if (preview.metadata?.ownership.runId !== runId) throw new Error(`Preview run identity changed: ${preview.reason ?? preview.root}`);
  if (revision !== undefined && preview.metadata.ownership.revision !== Number(revision)) throw new Error('Owned run metadata revision changed');
  return preview.metadata;
}

/** Discard exactly one run. A root that no longer exists is already discarded. */
export function discardPreview({ root, runId, effects }) {
  if (!root || !runId) throw new Error('discard requires --root and --run-id');
  return withPreview(root, async preview => {
    if (preview.state !== 'absent') exactPreviewRun(preview, { runId });
    await preview.discard();
    return { ok: true, status: preview.state === 'absent' ? 'absent' : 'discarded', runId };
  }, effects);
}

/** Discard the preview recorded for `branch`. Branches can share a root name, so another branch's preview is left alone. */
export function discardBranchPreview(branch, effects) {
  return withPreview(previewPaths(branch).root, async preview => {
    if (preview.state === 'debris') throw new Error(`Cannot tell which branch the preview root serves: ${preview.reason}`);
    if (preview.metadata?.branch !== branch) return { ok: true, status: 'absent', branch };
    await preview.discard();
    return { ok: true, status: 'discarded', runId: preview.metadata.ownership.runId };
  }, effects);
}

/**
 * Remove everything a launch at `entry` created, and nothing else. Processes
 * stop before any file goes, and `metadata.json` goes last, so an interrupted
 * discard can be run again. Links are removed, never followed.
 */
async function discardEntry(entry, { home = mandibleHome(), nativeBase = nativePreviewBaseDir(), reloadGateway = reloadLocalFrontDoor } = {}) {
  assertOrdinaryPreviewLifecycleAllowed();
  const preview = inspectPreview(entry);
  const identity = rootIdentity(entry);
  const instanceId = preview.metadata?.ownership.instanceId ?? previewInstanceId(entry);
  const outside = previewOutsidePaths({ root: entry, instanceId, home });

  await discardNativeChildren(path.join(canonicalPath(path.dirname(entry)), path.basename(entry)), nativeBase);
  if (preview.metadata) await stopPreviewProcess(preview.metadata);
  else if (preview.state === 'debris') {
    const consumers = inspectRunConsumers(entry);
    if (!consumers.idle) throw new Error(`Refusing to discard an unidentified preview root in use: ${consumers.reason}`);
  }
  await discardPreviewRegistration({ home, instanceId, reload: reloadGateway });
  for (const target of Object.values(outside)) fs.rmSync(target, { recursive: true, force: true });

  if (rootIdentity(entry) !== identity) throw new Error(`Preview root changed during its discard: ${entry}`);
  if (preview.metadata) {
    for (const name of fs.readdirSync(entry)) if (name !== 'metadata.json') fs.rmSync(path.join(entry, name), { recursive: true, force: true });
  }
  fs.rmSync(entry, { recursive: true, force: true });
}

/** Each native run records the preview root it is attached to. */
async function discardNativeChildren(parentRoot, nativeBase) {
  if (!fs.existsSync(nativeBase)) return;
  const files = fs.readdirSync(nativeBase).filter(name => name.startsWith('native-'))
    .map(name => path.join(nativeBase, name, 'metadata.json'))
    .filter(file => readJsonFile(file)?.parent?.root === parentRoot);
  if (!files.length) return;
  const native = await import('./native-preview.mjs');
  for (const file of files) {
    await native.stopNativePreview(file, { parentLockHeld: true });
    const result = await native.cleanupNativePreview(file, { parentLockHeld: true });
    if (fs.existsSync(path.dirname(file))) throw new Error(`Native preview was not removed: ${result.reason}`);
  }
}

export function persistPreview(metadata) {
  metadata.ownership.revision++;
  saveOwnedMetadata(path.join(metadata.previewRoot, 'metadata.json'), metadata);
}

/** The identity of the process this launch started, or null when that process has ended, whoever has its PID now. */
function launchedProcess(launch) {
  const identity = launch?.pid ? processIdentity(launch.pid) : null;
  return identity?.slice(0, 24) === launch?.startedAt ? identity : null;
}

/** Stop the process the run recorded at launch. Never signals another process. */
export async function stopPreviewProcess(metadata, timeoutMs = 10_000) {
  const launch = metadata.ownership?.lifecycle?.launch;
  const pid = launch?.pid;
  const verify = () => {
    const identity = launchedProcess(launch);
    if (!identity) return false;
    if (!(identity.includes(launch.runScript) || identity.includes(launch.runtime) && identity.includes('src/index.ts'))) throw new Error('Preview process identity changed; refusing to signal');
    const cwd = run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']).stdout.split('\n').find(line => line.startsWith('n'))?.slice(1);
    if (!cwd || canonicalPath(cwd) !== canonicalPath(launch.worktree)) throw new Error('Preview process launch context changed');
    return true;
  };
  if (!verify()) {
    if (await classifyPortConsumer(metadata) === 'own') throw new Error('Stopped preview backend port is still served by this run');
    return { pid: pid ?? null, outcome: 'already-stopped' };
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
    return { pid, outcome: "already-stopped" };
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return { pid, outcome: "terminated" };
    await delay(100);
  }

  try {
    if (!verify()) return { pid, outcome: 'terminated' };
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
    return { pid, outcome: "terminated" };
  }
  const killDeadline = Date.now() + 5_000;
  while (Date.now() < killDeadline) {
    if (!isProcessAlive(pid)) return { pid, outcome: "killed" };
    await delay(100);
  }
  throw new Error(`Preview daemon ${pid} did not exit after SIGTERM and SIGKILL.`);
}

export function reloadLocalFrontDoor(token) {
  const context = serviceInstallationContext({ home: mandibleHome() });
  const owner = readBundleOwner(context);
  let script = path.join(path.dirname(fileURLToPath(import.meta.url)), "local-runtime.mjs");
  let runtime = process.execPath;
  const args = ['reload-gateway'];
  let environment = { ...process.env, ...(token ? { MANDIBLE_GATEWAY_LOCK_TOKEN: token } : {}) };
  if (owner) {
    const resources = path.join(context.bundleRoot, 'Contents/Resources');
    const release = readInstalledRelease(resources);
    const admission = admitBundleOwner(context, release);
    if (!admission.ok) throw new Error(admission.message);
    environment = installedRuntimeEnvironment(resources, environment);
    runtime = environment.MANDIBLE_RUNTIME;
    script = releaseFile(resources, release.entrypoints.controller);
    args.push(`--launch-mode=${readBundleLaunch(context).launchMode}`);
  }
  const result = spawnSync(runtime, [script, ...args], {
    encoding: "utf8", timeout: 20_000,
    env: environment,
  });
  if (result.error || result.status !== 0) throw new Error(`Gateway reconciliation failed: ${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout.trim();
}

export function assertOrdinaryPreviewLifecycleAllowed() {
  const journalPath = path.join(localSessionAuthorityDir(), "cutover.json");
  if (!fs.existsSync(journalPath)) return;
  let journal;
  try {
    journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  } catch {
    throw new Error(`Local-session cutover journal is unreadable: ${journalPath}`);
  }
  if (journal.schema !== LOCAL_SESSION_CUTOVER_SCHEMA || !LOCAL_SESSION_CUTOVER_STATES.has(journal.state)) {
    throw new Error(`Local-session cutover journal has an invalid schema or state: ${journalPath}`);
  }
  if (journal.state === "complete") {
    if (journal.runtime?.gateway_mode === "normal" && journal.runtime?.intents?.["preview.promote"]?.status === "done") return;
    throw new Error(`Completed local-session cutover journal lacks its normal gateway or preview-promotion receipt: ${journalPath}`);
  }
  if (journal.state === "rolled_back") {
    if (journal.runtime?.intents?.["files.restore"]?.status === "done" && journal.runtime?.intents?.["registrations.restore"]?.status === "done") return;
    throw new Error(`Rolled-back local-session cutover journal lacks restoration receipts: ${journalPath}`);
  }
  throw new Error(
    `Local-session cutover is ${journal.state}; ordinary preview lifecycle is disabled until that historical state is explicitly reconciled.`,
  );
}

export function localSessionAuthorityDir() {
  return path.join(mandibleHome(), "config", "local-sessions");
}

export function mandibleHome() {
  return process.env.MANDIBLE_HOME?.trim()
    ? path.resolve(expandHome(process.env.MANDIBLE_HOME.trim()))
    : path.join(os.homedir(), ".mandible");
}

export function readPidFile(filePath) {
  try {
    const value = Number.parseInt(fs.readFileSync(filePath, "utf8").trim(), 10);
    return Number.isInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function canonicalPath(candidatePath) {
  try {
    return fs.realpathSync.native(candidatePath);
  } catch {
    return path.resolve(candidatePath);
  }
}

export function isPathWithin(parentPath, candidatePath) {
  const relative = path.relative(canonicalPath(parentPath), canonicalPath(candidatePath));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function expandHome(value) {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

export function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: "utf8",
    timeout: options.timeout ?? 60_000,
    stdio: options.inherit ? "inherit" : "pipe",
  });

  if (result.error && !options.allowFailure) {
    throw result.error;
  }

  if (result.status !== 0 && !options.allowFailure) {
    const stderr = result.stderr?.trim();
    const stdout = result.stdout?.trim();
    throw new Error([
      `${command} ${commandArgs.join(" ")} failed with exit ${result.status}`,
      stderr,
      stdout,
    ].filter(Boolean).join("\n"));
  }

  return result;
}

export function git(commandArgs, options = {}) {
  return run("git", ["--no-optional-locks", ...commandArgs], options);
}

export function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function describeError(failure) {
  return failure instanceof AggregateError
    ? `${failure.message}: ${failure.errors.map(describeError).join('; ')}`
    : failure instanceof Error ? failure.message : String(failure);
}

if (process.argv[1] && canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url))) {
  const { values } = parseArgs({ options: { branch: { type: 'string' } } });
  if (!values.branch?.trim()) {
    console.error('Usage: bun scripts/preview-discard.mjs --branch <branch>\nDiscards the preview recorded for the branch and prints the result as JSON.');
    process.exit(2);
  }
  let result;
  try { result = await discardBranchPreview(values.branch); }
  catch (error) { result = { ok: false, status: 'failed', error: describeError(error) }; }
  console.log(JSON.stringify(result));
}
