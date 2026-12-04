import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { localApiSocketPath } from '../src/local-api-socket.ts';
import { getMandibleHome as mandibleHome, getUserHome } from '../src/platform-paths.ts';
import { executionOutboxDir } from '../src/session-execution-outbox.ts';
import { observeProcess, parseProcessStart, withInstallationGatewayLock } from './lifecycle-lock.mjs';
import { saveOwnedMetadata, ownedRunIdentityMatches, inspectRunConsumers } from './owned-run.mjs';
import { previewBaseDir } from './preview-custody.mjs';
import { nameBusyLock, withPreviewLock } from './preview-lock.mjs';
import { GATEWAY_WAIT_MS, discardPreviewRegistration } from './preview-registration.mjs';
import { classifyPortConsumer } from './preview-port.mjs';
import { serviceInstallationContext } from './service-definitions.mjs';
import { readBundleOwner, readBundleLaunch, admitBundleOwner } from './bundle-services.mjs';
import { installedRuntimeEnvironment, readInstalledRelease, releaseFile } from './installed-release.mjs';

/**
 * Preview inspection and removal. A preview exists with its daemon running, or
 * it is something to discard. `withPreview` is the only way to reach `discard`,
 * so every removal runs under the root's lifecycle lock. It imports none of the
 * launcher's build or snapshot code. What is kept is decided in
 * `preview-retention.mjs`.
 */

const LOCAL_SESSION_CUTOVER_SCHEMA = "mandible-local-session-cutover@1";
const LOCAL_SESSION_CUTOVER_STATES = new Set(["preparing", "prepared", "activating", "migration", "completing", "normal_pending", "rolling_back", "complete", "rolled_back", "recovery_failed"]);

const rootIdentity = root => {
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  return stat ? `${stat.dev}:${stat.ino}` : null;
};

/** The cache entry `root` names, spelled as the launcher spells it. */
function previewEntry(root, base) {
  const resolved = path.resolve(expandHome(root));
  if (path.basename(resolved).startsWith('.') || canonicalPath(path.dirname(resolved)) !== canonicalPath(base)) {
    throw new Error(`Not a preview root in ${base}: ${resolved}`);
  }
  return path.join(base, path.basename(resolved));
}

/** The instance ID of a daemon run from `root`. `prefix` says what owns the run: `preview` is the previews cache's alone. */
export function runInstanceId(prefix, root) {
  return `${prefix}-${createHash("sha256").update(root).digest("hex").slice(0, 16)}`;
}

export function previewInstanceId(root) {
  return runInstanceId('preview', root);
}

/** Where the preview at `root` keeps state outside its root and the gateway's registry. All of it follows from the root. */
export function previewOutsidePaths({ root, home = mandibleHome() }) {
  const socket = localApiSocketPath({ role: "preview", instance_id: previewInstanceId(root) }, { HOME: process.env.HOME });
  return { authority: path.join(home, "preview-authorities", path.basename(root)), socket, outbox: executionOutboxDir(socket) };
}

/**
 * Why a launch record cannot be the one a launch at `entry` wrote, or null.
 * `run.sh` execs the runtime, so a running daemon is recognised by its runtime
 * and `src/index.ts` as well as by the script.
 */
function launchRecordRefusal(entry, launch) {
  if (launch === undefined) return null;
  if (launch?.runScript !== path.join(entry, 'run.sh')) return 'its launch record does not name its own run script';
  if (![launch.runtime, launch.worktree].every(value => typeof value === 'string' && path.isAbsolute(value))) return 'its launch record does not name an absolute runtime and worktree';
  return null;
}

/**
 * What the cache entry at `root` is. Only `running` is a preview that exists.
 * `stopped` is an owned root whose daemon is not running, or whose launch or
 * refresh was interrupted; `debris` has no metadata that proves what it is.
 * `unknown`, whatever its phase, has a live process at its daemon's PID that
 * cannot be compared with the recorded one: see `assertPreviewKnown`.
 * Conclusive only under the root's lifecycle lock.
 */
export function inspectPreview(root, { base = previewBaseDir() } = {}) {
  const entry = previewEntry(root, base);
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
  if (run.instanceId !== previewInstanceId(entry) || metadata.previewRoot !== entry) return debris('metadata records another instance or root');
  const refusal = launchRecordRefusal(entry, run.lifecycle.launch);
  if (refusal) return debris(refusal);
  const { match } = launchedProcess(run.lifecycle.launch);
  if (match === 'unknown') return { root: entry, state: 'unknown', metadata, reason: `process ${run.lifecycle.launch.pid} may be its daemon: its recorded start cannot be read` };
  if (run.lifecycle.phase !== 'ready') return { root: entry, state: 'stopped', metadata, reason: `interrupted while ${run.lifecycle.phase}` };
  return match === 'same'
    ? { root: entry, state: 'running', metadata }
    : { root: entry, state: 'stopped', metadata, reason: 'its daemon is not running' };
}

/** A preview in state `unknown` may be running, so it is neither judged, replaced nor discarded. */
export function assertPreviewKnown(preview) {
  if (preview.state === 'unknown') throw new Error(`Cannot tell whether the preview at ${preview.root} is running: ${preview.reason}`);
}

/**
 * Run `operation(preview)` under the lifecycle lock of `root`, where `preview`
 * is its inspection plus `discard()`. Never waits for another operation: a held
 * lock rejects with code `PROCESS_LOCK_BUSY`. Pass `deadOwnerGraceMs: 0` to
 * also skip the wait for a holder that has just died.
 *
 * `discard({ retain })` asks `retain(preview)` once more when it holds the
 * gateway lock and resolves to its disposition, which leaves the preview as it
 * was when it is to be kept. `gatewayWaitMs` is how long a discard waits for
 * that lock. An error other than `PreviewDiscardInterruptedError` means that
 * the discard changed nothing.
 */
export async function withPreview(root, operation, { deadOwnerGraceMs, base = previewBaseDir(), ...effects } = {}) {
  const entry = previewEntry(root, base);
  return withPreviewLock(entry, () => operation({ ...inspectPreview(entry, { base }),
    discard: options => discardEntry(entry, { base, ...effects, ...options }),
    discardResidue: () => discardResidue(entry, { base, ...effects }) }), { deadOwnerGraceMs });
}

/**
 * What a root that no longer exists left outside the gateway: its authority,
 * socket and outbox, as paths that exist. Its registration, binding and
 * certificate are the residue storage class's, which removes them all with one
 * gateway reload.
 */
export function previewResidue(entry, home = mandibleHome()) {
  return Object.values(previewOutsidePaths({ root: entry, home })).filter(target => fs.lstatSync(target, { throwIfNoEntry: false }));
}

/** Remove `previewResidue` of an absent root, under its lock. Returns the paths removed. */
function discardResidue(entry, { base, home = mandibleHome() }) {
  assertOrdinaryPreviewLifecycleAllowed(home);
  if (inspectPreview(entry, { base }).state !== 'absent') throw new Error(`Preview root exists; its residue goes with its discard: ${entry}`);
  const residue = previewResidue(entry, home);
  for (const target of residue) fs.rmSync(target, { recursive: true, force: true });
  return residue;
}

/** A discard that stopped at `step` after it began. The entry is not running, whatever is left of it, and is discarded again. */
export class PreviewDiscardInterruptedError extends Error {
  constructor(step, cause) {
    super(`Preview discard interrupted while ${step}: ${describeError(cause)}`, { cause });
    this.code = 'PREVIEW_DISCARD_INTERRUPTED';
  }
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

/**
 * Remove everything a launch at `entry` created, and nothing else. Nothing
 * changes before the gateway lock is held. The intent is recorded first and
 * `metadata.json` goes last, so an interrupted discard is never mistaken for a
 * running preview and can be run again. The route goes before the daemon, so
 * nothing else can receive its traffic by taking its port, and processes stop
 * before any of their files go. Links are removed, never followed.
 */
async function discardEntry(entry, { base, home = mandibleHome(), nativeBase = path.join(path.dirname(base), 'native-previews'),
  reloadGateway = token => reloadLocalFrontDoor(token, home), gatewayWaitMs = GATEWAY_WAIT_MS, retain = () => ({ keep: false }) }) {
  assertOrdinaryPreviewLifecycleAllowed(home);
  let step = null;
  let entered = false;
  try {
    const { preview, identity, outside, disposition } = await withInstallationGatewayLock(home, async token => {
      entered = true;
      const preview = inspectPreview(entry, { base });
      assertPreviewKnown(preview);
      // Nothing may be awaited from here until the intent is saved: a use or request in between would go unseen.
      const disposition = retain(preview);
      if (disposition.keep) return { disposition };
      const identity = rootIdentity(entry);
      const instanceId = previewInstanceId(entry);
      const outside = previewOutsidePaths({ root: entry, home });
      if (preview.state === 'debris' && !fs.lstatSync(entry).isSymbolicLink()) {
        const consumers = inspectRunConsumers(entry);
        if (!consumers.idle) throw new Error(`Refusing to discard an unidentified preview root in use: ${consumers.reason}`);
      }
      if (preview.metadata && preview.metadata.ownership.lifecycle.phase !== 'discarding') {
        preview.metadata.ownership.lifecycle.phase = 'discarding';
        preview.metadata.ownership.revision++;
        saveOwnedMetadata(path.join(entry, 'metadata.json'), preview.metadata);
      }
      step = 'removing its route and certificate';
      await discardPreviewRegistration({ home, instanceId, reload: reloadGateway, token });
      return { preview, identity, outside, disposition };
    }, { waitMs: gatewayWaitMs });
    if (disposition.keep) return disposition;

    step = 'removing its native previews';
    await discardNativeChildren(path.join(canonicalPath(path.dirname(entry)), path.basename(entry)), nativeBase);
    step = 'stopping its daemon';
    if (preview.metadata) await stopPreviewProcess(preview.metadata);
    step = 'removing its files outside its root';
    for (const target of Object.values(outside)) fs.rmSync(target, { recursive: true, force: true });
    step = 'removing its root';
    if (rootIdentity(entry) !== identity) throw new Error(`Preview root changed during its discard: ${entry}`);
    if (preview.metadata) {
      for (const name of fs.readdirSync(entry)) if (name !== 'metadata.json') fs.rmSync(path.join(entry, name), { recursive: true, force: true });
    }
    fs.rmSync(entry, { recursive: true, force: true });
    return disposition;
  } catch (error) {
    if (step) throw new PreviewDiscardInterruptedError(step, error);
    throw entered ? error : nameBusyLock(error, 'Gateway lock');
  }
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

/**
 * Whether a process that started at `observed` is the one recorded as started
 * at `recorded`: `same`, `other` or `unknown`. Earlier launches recorded the
 * `lstart` text of their own locale and time zone. Every zone is a multiple of
 * 15 minutes from UTC, from 12 hours behind it to 14 ahead.
 */
function compareProcessStart(recorded, observed) {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/.test(recorded)) return recorded === observed ? 'same' : 'other';
  const local = parseProcessStart(recorded);
  if (!local) return 'unknown';
  const offset = (Date.parse(local) - Date.parse(observed)) / 60_000;
  return offset % 15 === 0 && offset >= -12 * 60 && offset <= 14 * 60 ? 'same' : 'other';
}

/** Whether the process at the launch's PID is the one it started, as `match`, and that process's command. One that has ended is `other`. */
export function launchedProcess(launch) {
  const observed = launch?.pid ? observeProcess(launch.pid) : null;
  return observed ? { match: compareProcessStart(launch.startedAt, observed.startedAt), command: observed.command } : { match: 'other' };
}

function openPaths(pid, descriptor) {
  return run('lsof', ['-a', '-p', String(pid), ...(descriptor ? ['-d', descriptor] : []), '-Fn']).stdout
    .split('\n').filter(line => line.startsWith('n/')).map(line => line.slice(1));
}

/** Stop the process the run recorded at launch. Never signals another process. */
export async function stopPreviewProcess(metadata, timeoutMs = 10_000) {
  const launch = metadata.ownership?.lifecycle?.launch;
  const pid = launch?.pid;
  const verify = () => {
    const { match, command } = launchedProcess(launch);
    if (match === 'unknown') throw new Error(`Cannot tell whether process ${pid} is the preview's daemon; refusing to signal`);
    if (match === 'other') return false;
    if (!(command.includes(launch.runScript) || command.includes(launch.runtime) && command.includes('src/index.ts'))) throw new Error('Preview process identity changed; refusing to signal');
    const cwd = openPaths(pid, 'cwd')[0];
    // A worktree that was renamed and then deleted leaves its process a directory of another name.
    const inContext = cwd && canonicalPath(cwd) === canonicalPath(launch.worktree)
      || !fs.existsSync(launch.worktree) && metadata.previewRoot && openPaths(pid).some(file => isPathWithin(metadata.previewRoot, file));
    if (!inContext) throw new Error('Preview process launch context changed');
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

export function reloadLocalFrontDoor(token, home = mandibleHome()) {
  const context = serviceInstallationContext({ home });
  const owner = readBundleOwner(context);
  let script = path.join(path.dirname(fileURLToPath(import.meta.url)), "local-runtime.mjs");
  let runtime = process.execPath;
  const args = ['reload-gateway'];
  let environment = { ...process.env, MANDIBLE_HOME: home, ...(token ? { MANDIBLE_GATEWAY_LOCK_TOKEN: token } : {}) };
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

export function assertOrdinaryPreviewLifecycleAllowed(home = mandibleHome()) {
  const journalPath = path.join(localSessionAuthorityDir(home), "cutover.json");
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

export function localSessionAuthorityDir(home = mandibleHome()) {
  return path.join(home, "config", "local-sessions");
}

export { mandibleHome };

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
  if (value === "~") return getUserHome();
  if (value.startsWith("~/")) return path.join(getUserHome(), value.slice(2));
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
