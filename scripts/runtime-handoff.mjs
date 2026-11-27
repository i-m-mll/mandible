#!/usr/bin/env bun
// A finite convergence worker, owned by one already-applied auth publication.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { runSupervisedCommand } from './process-group-supervisor.mjs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { runtimeEnvironment } from './runtime-environment.mjs';
import { ownedDesktopRoute } from './desktop-route.mjs';
import { readRuntimeHandoffLock, runtimeHandoffLockFile, runtimeHandoffLockRefusal, runtimeHandoffBindingDigest, readRuntimeHandoffRetirement } from './runtime-handoff-lock.mjs';
import { RuntimeObservationError, observationPending, runtimeObservationAcceptance, runRuntimeCommand, runtimeNow, runtimeObservationTimeout, withRuntimeBudget } from './runtime-observation.mjs';
import { authHookTimeoutMs } from '../src/auth-hook-timeout.ts';
import { withLifecycleLock, withInstallationGatewayLock, inspectLifecycleLock, assertLifecycleLockHeld, processIdentity as lockProcessIdentity } from './lifecycle-lock.mjs';
import { prepareAcceptedApplication, installAcceptedApplication } from './accepted-app-install.mjs';
import { activationDatabase, installStagedApplication, preparedApplicationContext, stagedInstallPaths, validatePreparedDaemon } from './staged-app-install.mjs';
import { serviceInstallationContext, inspectServiceDefinitionsSync, matchingServiceDefinitions, parseLoadedService } from './service-definitions.mjs';
import { admitBundleOwner, readBundleOwner } from './bundle-services.mjs';
import { applicationRootIdentity, assertInstalledApplicationVerification, installedResourceRoot, installedRuntimeEnvironment, installedFileIdentity, readInstalledRelease, releaseFile } from './installed-release.mjs';
import { assertApprovedRuntimePackage, readAcceptedReleaseReceipt, readAcceptedInstalledRelease, readImmutableAcceptedRelease, disposeAcceptedRelease } from './accepted-release.mjs';
import { inspectRunConsumersAsync } from './owned-run.mjs';
import SqliteDatabase from '../src/sqlite.ts';
import { verifyRuntimeHandoffAuthority } from '../src/runtime-handoff-proof.ts';
import { assertCacheTransitionFileIdentities, cacheFileIdentity, cacheTransitionReceiptPath, incompatibleConversationCachePaths, OBSOLETE_CACHE_SUFFIXES, publishCacheInvalidationReceipt, validateCacheInvalidationReceipt } from '../src/conversations/cache-transition-receipt.ts';
import { conversationStructureCachePath } from '../src/conversations/structure-cache-path.ts';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
/** The longest an attempt may take before its drain; the hook that waits for admission may set less. */
const ADMISSION_WINDOW_MS = 30 * 60 * 1000;
/** How long the first helper run observes a committed attempt; each consecutive pending run doubles it, up to the cap. */
export const COMMITTED_OBSERVATION_WINDOW_MS = 60_000;
export const COMMITTED_OBSERVATION_CAP_MS = 16 * COMMITTED_OBSERVATION_WINDOW_MS;
/**
 * The old version serves until its daemon has drained. Once it has, the attempt
 * is committed: only a failed observation ends it, and waiting never does.
 */
export const attemptCommitted = attempt => Boolean(attempt?.effects.drain?.exitedAt || attempt?.effects.drain?.completedAt || attempt?.effects.replace?.issuedAt);
/**
 * An attempt that failed after its drain was issued, before its daemon's exit was
 * recorded, is settled only by looking again: the daemon may have exited on the
 * permission it read just before the failure.
 */
const commitmentUnsettled = attempt => attempt?.state === 'failed' && Boolean(attempt.effects.drain?.issuedAt)
  && !attemptCommitted(attempt) && !attempt.effects.drain.servingAt;
/** Whether the helper exits 75 for launchd to run it again. */
export const workerRunsAgain = journal => Boolean(journal.attempt && !journal.attempt.fence
  && (journal.attempt.state === 'running' || commitmentUnsettled(journal.attempt)));
const committedWindow = (attempt, base) => Math.min(base * 2 ** (attempt.committedPendingRuns ?? 0), Math.max(base, COMMITTED_OBSERVATION_CAP_MS));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fileHash = file => hash(fs.readFileSync(file));
const activationOperations = new AsyncLocalStorage();
const installationOperations = new AsyncLocalStorage();
const observationOperations = new AsyncLocalStorage();
export function verifyUpdaterClosure(reference) {
  const receipt = readAcceptedReleaseReceipt(reference);
  const app = path.join(receipt.package.handle.root, receipt.package.path);
  const resources = path.join(app, 'Contents/Resources');
  const release = readAcceptedInstalledRelease(receipt, resources);
  for (const relative of new Set(['handoff/helper.mjs', release.native.bun, release.native.sqlite])) {
    const expected = release.files[relative];
    if (!expected) throw new Error(`Updater closure input is not approved: ${relative}`);
    const actual = installedFileIdentity(releaseFile(resources, relative, release.layout));
    if (actual.sha256 !== expected.sha256 || actual.size !== expected.size) throw new Error(`Approved updater closure changed: ${relative}`);
  }
  return { receipt, app, resources, release };
}
function withActivationScope(journal, operation) {
  if (activationOperations.getStore()?.bindingDigest === journal.bindingDigest) return operation();
  return activationOperations.run({ bindingDigest: journal.bindingDigest }, operation);
}
function preparedLease(journal) {
  const observation = observationOperations.getStore();
  const installation = installationOperations.getStore();
  const attemptId = journal.attempt?.id;
  if (!observation || !installation || !attemptId) throw new Error('Prepared application requires live attempt ownership.');
  return () => {
    if (observationOperations.getStore() !== observation || installationOperations.getStore() !== installation
        || journal.attempt?.id !== attemptId) throw new Error('Prepared application lease expired.');
    assertObservationLease(journal);
    exactActiveOwner(journal);
  };
}
function installedApplication(journal) {
  const scope = activationOperations.getStore();
  if (!scope || scope.bindingDigest !== journal.bindingDigest) throw new Error('Application verification requires its owned operation.');
  const application = preparedApplicationContext(scope.prepared, journal.binding);
  if (!application.installed) throw new Error('Operation requires the installed prepared application.');
  return application;
}
export const bindingDigest = runtimeHandoffBindingDigest;
/** Processes still using a superseded copy, each with the parent that started it: that parent is what to quit. */
function describeConsumers(pids) {
  const row = pid => {
    const result = runRuntimeCommand('/bin/ps', ['-ww', '-p', String(pid), '-o', 'ppid=,command=']);
    const match = result.status === 0 ? /^\s*(\d+)\s+(.*)$/s.exec(result.stdout.trim()) : null;
    return match ? { ppid: Number(match[1]), command: match[2].slice(0, 300) } : null;
  };
  return pids.map(pid => {
    const own = row(pid);
    const parent = own && own.ppid > 1 ? row(own.ppid) : null;
    return { pid, startedAt: startedAt(pid), command: own?.command ?? null, owner: parent ? { pid: own.ppid, command: parent.command } : null };
  }).filter(process => process.startedAt);
}
function inUse(subject, pids) {
  const processes = describeConsumers(pids);
  const short = command => (command.length > 120 ? `${command.slice(0, 117)}...` : command);
  const quit = [...new Map(processes.map(process => process.owner
    ? [`o${process.owner.pid}`, `${short(process.owner.command)} (pid ${process.owner.pid}), which runs ${short(process.command)} (pid ${process.pid})`]
    : [`p${process.pid}`, `${short(process.command ?? 'an exited process')} (pid ${process.pid})`])).values()];
  const message = quit.length
    ? `${subject} is still in use. Quit or restart: ${quit.join('; ')}. Cleanup resumes by itself once they exit.`
    : `${subject} was in use by processes that have since exited.`;
  return Object.assign(new Error(message), { processes });
}
function sameApplicationRoot(a, b) {
  return Number.isSafeInteger(a?.dev) && Number.isSafeInteger(a?.ino) && a.dev === b?.dev && a.ino === b?.ino;
}
async function inspectObsoleteBundle(journal, kind, target, identity) {
  const b = journal.binding;
  if (!sameApplicationRoot(applicationRootIdentity(target), identity)) throw new Error(`The ${kind} app root differs from its recorded custody.`);
  const captured = kind === 'previous' ? [b.oldProcess, ...Object.values(journal.attempt?.effects.drain?.processes ?? {})] : [];
  const owned = captured
    .filter(identity => identity && startedAt(identity.pid) === identity.startedAt).map(identity => identity.pid);
  const consumers = owned.length ? { idle: false, pids: owned } : await inspectRunConsumersAsync(target);
  if (!consumers.idle) {
    const desktop = journal.attempt?.receipt?.desktop;
    const subject = kind === 'previous' ? 'The superseded app copy' : 'The staged app copy';
    const blocked = consumers.pids?.length ? inUse(`${subject} ${target}`, consumers.pids) : new Error(consumers.reason);
    if (kind === 'previous' && desktop?.kind === "retained" && blocked.processes?.length === 1
        && sameDesktop(desktop.identity, blocked.processes[0])) {
      blocked.message = "The previous app copy will be removed after the retained Mandible window closes.";
      blocked.expected = true;
    }
    throw blocked;
  }
}
async function removeObsoleteBundle(journal, kind, target, identity, recheck) {
  if (!fs.lstatSync(target, { throwIfNoEntry: false })) return;
  await inspectObsoleteBundle(journal, kind, target, identity);
  recheck();
  assertObservationLease(journal);
  if (!sameApplicationRoot(applicationRootIdentity(target), identity)) throw new Error(`The ${kind} app root changed during cleanup.`);
  await fs.promises.rm(target, { recursive: true });
}
async function disposeSupersededRelease(journal) {
  const b = journal.binding;
  const superseded = b.bundleOwner?.acceptedRelease;
  if (!superseded || superseded === b.acceptedRelease.reference) return;
  const old = readImmutableAcceptedRelease(superseded);
  let result;
  try {
    result = await disposeAcceptedRelease(superseded, old.candidate, `Superseded by ${b.acceptedRelease.reference}`,
      { home: b.home, database: journal.database, assertHeld: () => assertObservationLease(journal) });
  } catch (error) {
    if (error.consumers?.length) throw inUse(`The superseded release ${old.package.handle.root}`, error.consumers);
    throw error;
  }
  if (result.action !== 'delete-owned' || result.remaining?.length) throw new Error(`Superseded package cleanup is incomplete: ${result.reason ?? result.action}`);
}
function removeLegacyBridge(journal) {
  const runner = journal.binding.priorBackend.argv[1];
  if (!fs.existsSync(runner)) return;
  const stat = fs.lstatSync(runner);
  if (!stat.isFile() || stat.isSymbolicLink() || fileHash(runner) !== journal.binding.legacyBridgeSha256) throw new Error('Legacy bridge custody changed.');
  assertObservationLease(journal);
  fs.unlinkSync(runner);
}

function atomic(file, value) {
  assertObservationLease();
  const scope = observationOperations.getStore();
  if (!file.startsWith(`${path.dirname(scope.file)}${path.sep}`) && file !== runtimeHandoffLockFile(scope.home)) throw new Error('Handoff write belongs to another journal.');
  const temporary = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, `${JSON.stringify(value)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
  const directory = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
}
function launchctl(args) {
  const result = runRuntimeCommand('/bin/launchctl', args);
  if (result.status !== 0) throw new Error(`launchctl ${args[0]} failed: ${result.stderr || result.status}`);
  return result.stdout.trim();
}
const startedAt = pid => {
  const result = runRuntimeCommand('/bin/ps', ['-p', String(pid), '-o', 'lstart=']);
  return result.status === 0 ? result.stdout.trim() || null : null;
};
/** Whether the bound old daemon has exited; null when ps did not answer. */
const oldProcessGone = binding => {
  try { return startedAt(binding.oldProcess.pid) !== binding.oldProcess.startedAt; }
  catch (error) { if (observationPending(error)) return null; throw error; }
};
function desktopIdentities(app, replacementArgument) {
  const relative = 'Contents/MacOS/mandible-app';
  const executable = path.join(app, relative);
  const installed = fs.existsSync(executable) ? fs.statSync(executable) : null;
  const pids = runRuntimeCommand('/usr/bin/pgrep', ['-x', 'mandible-app']).stdout.trim().split('\n').filter(Boolean);
  return pids.flatMap(pid => {
    const command = runRuntimeCommand('/bin/ps', ['-ww', '-p', pid, '-o', 'command=']).stdout.trim();
    if ((command !== executable && !command.startsWith(`${executable} `))
        || replacementArgument && !command.endsWith(` --mandible-update-paint ${replacementArgument}`)) return [];
    const mapped = runRuntimeCommand('/usr/sbin/lsof', ['-a', '-p', pid, '-d', 'txt', '-Fni']);
    let inode;
    let imageRoot = null;
    let imageInode = null;
    for (const line of mapped.stdout.split('\n')) {
      if (line.startsWith('i')) inode = Number(line.slice(1));
      if (!line.startsWith('n') || !line.endsWith(`/${relative}`)) continue;
      const file = line.slice(1);
      const root = path.resolve(file, '../../..');
      if (root !== app && (path.dirname(root) !== path.dirname(app) || !previousDesktopScope(root))) continue;
      if (fs.statSync(file, { throwIfNoEntry: false })?.ino !== inode) continue;
      imageRoot = root;
      imageInode = inode;
      break;
    }
    const birth = startedAt(Number(pid));
    const installedImage = imageRoot === app && imageInode === installed?.ino;
    return birth ? [{ pid: Number(pid), startedAt: birth, installedImage, imageRoot, imageInode }] : [];
  });
}
const sameDesktop = (left, right) => left.pid === right.pid && left.startedAt === right.startedAt;
const desktopExecutionDigest = release => /^[a-f0-9]{64}$/.test(release.desktopExecutionSha256) ? release.desktopExecutionSha256 : null;
const previousDesktopScope = root => /^\.Mandible-([a-zA-Z0-9_-]{17,257})\.previous\.app$/.exec(path.basename(root))?.[1];
const sameDesktopImage = (left, right) => sameDesktop(left, right) && left.imageInode && left.imageInode === right.imageInode;

function retainedDesktopDigest(binding, process) {
  const scope = process.imageRoot && previousDesktopScope(process.imageRoot);
  if (!scope) return null;
  const file = path.join(homeDirectory(binding.home), 'handoff', scope, 'journal.json');
  if (!fs.existsSync(file)) return null;
  const prior = validateJournal(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (!prior.attempt?.receipt || prior.binding.nativeApp !== binding.nativeApp
      || stagedInstallPaths(prior.binding).previous !== process.imageRoot) return null;
  const desktop = currentReceipt(prior).desktop;
  return desktop?.kind === 'retained' && sameDesktopImage(desktop.identity, process) && /^[a-f0-9]{64}$/.test(desktop.executionSha256)
    ? desktop.executionSha256 : null;
}
function requireDesktopForObservation(journal) {
  assertObservationLease(journal);
  const b = journal.binding;
  if (!b.desktopWasRunning) return;
  const stage = journal.attempt?.effects.desktop ?? journal.stages?.desktopRelaunch;
  const identities = desktopIdentities(b.nativeApp);
  if (stage?.kind === "closed") return;
  if (stage?.identity) {
    if (!identities.some(identity => sameDesktopImage(identity, stage.identity)
        && (stage.kind === "retained" || identity.installedImage))) {
      throw observationFailure('desktop_exited', 'Installed desktop did not remain running after relaunch.');
    }
    return;
  }
  const issuedAt = stage?.issuedAt ?? journal.desktopInstallation?.issuedAt ?? journal.launch?.enteredAt;
  const prior = stage?.prior ?? journal.desktopInstallation?.prior ?? journal.launch?.desktopPrior;
  const exact = issuedAt && prior ? identities.filter(identity => identity.startedAt && identity.installedImage
    && Date.parse(identity.startedAt) >= Math.floor(issuedAt / 1000) * 1000
    && !prior.some(old => sameDesktop(old, identity))) : [];
  if (exact.length !== 1) throw new RuntimeObservationError('desktop_unconfirmed',
    'Backend is at the expected build; the updated desktop has not been observed. Quit and reopen the installed Mandible app; verification will resume.', { issuedAt, identities, prior }, 'pending');
  if (journal.attempt) { saveEffect(journal, 'desktop', { identity: exact[0], confirmedAt: Date.now() }); return; }
  unchangedJournal(journal);
  save(journal, { ...(journal.phase === 'failed' && !journal.failure ? { failure: retainedFailure(journal) } : {}),
    stages: { ...journal.stages, desktopRelaunch: { ...stage,
    identity: exact[0], confirmedAt: Date.now(), ...(!stage?.issuedAt ? { suppliedExternally: true } : {}) } } });
}

function replacementPaint(journal, effect, process, startupEpoch) {
  const file = path.join(path.dirname(journalFile(journal.binding)), `desktop-paint-${effect.token}.json`);
  let evidence;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.mtimeMs < effect.issuedAt || stat.size > 1024) {
      throw new Error("Desktop frame evidence is not an owned regular file.");
    }
    evidence = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (typeof startupEpoch !== 'string' || !startupEpoch
      || evidence.schema !== "mandible-desktop-paint@1" || evidence.token !== effect.token
      || evidence.pid !== process.pid || evidence.startup_epoch !== startupEpoch) {
    throw observationFailure("desktop_evidence_mismatch", "The painted desktop belongs to another process, update, or daemon startup.");
  }
  return true;
}

function predecessorDesktopRoute(journal, prior) {
  const file = path.join(homeDirectory(journal.binding.home), 'desktop-route.json');
  const metadata = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!metadata?.isFile() || metadata.size > 8192) return null;
  const observed = prior.filter(process => journal.binding.priorDesktop?.identities
    .some(captured => sameDesktopImage(process, captured)));
  return ownedDesktopRoute(JSON.parse(fs.readFileSync(file, 'utf8')), observed);
}

function runningPredecessorDesktops(journal, effect) {
  return desktopIdentities(journal.binding.nativeApp)
    .filter(process => !process.installedImage && effect.prior.some(prior => sameDesktopImage(prior, process)));
}

function retirePredecessorDesktop(journal, effect, guard = () => {}) {
  const retiring = runningPredecessorDesktops(journal, effect);
  for (const process of retiring) {
    assertObservationLease(journal);
    if (startedAt(process.pid) !== process.startedAt) continue;
    guard();
    const result = runRuntimeCommand("/bin/kill", ["-TERM", String(process.pid)]);
    if (result.status !== 0 && startedAt(process.pid) === process.startedAt) {
      throw observationFailure("desktop_retirement_failed", result.stderr || "Could not retire the superseded desktop.");
    }
  }
  return retiring;
}

async function restoreDesktop(journal, startupEpoch) {
  const binding = journal.binding;
  if (!binding.desktopWasRunning) return;
  if (!journal.attempt) throw new Error("Desktop effects require a current approved update attempt.");
  let effect = journal.attempt.effects.desktop;
  if (effect?.completedAt) {
    requireDesktopForObservation(journal);
    return;
  }
  if (effect?.identity) {
    requireDesktopForObservation(journal);
    if (effect.kind === "replaced") retirePredecessorDesktop(journal, effect);
    saveEffect(journal, "desktop", { completedAt: Date.now() });
    return;
  }
  const directory = path.dirname(journalFile(binding));
  const application = installedApplication(journal);
  const executionSha256 = desktopExecutionDigest(application.release);
  if (!executionSha256) throw new Error("Installed app has no desktop execution identity.");
  if (!effect?.token) {
    const prior = desktopIdentities(binding.nativeApp).filter(process => !process.installedImage);
    const retained = prior.find(process => binding.priorDesktop?.identities.some(identity =>
      sameDesktopImage(identity, process) && identity.executionSha256 === executionSha256));
    if (retained) {
      saveEffect(journal, "desktop", { kind: "retained", executionSha256, identity: retained, completedAt: Date.now() });
      return;
    }
    if (!prior.length && binding.priorDesktop?.identities.length) {
      saveEffect(journal, "desktop", { kind: "closed", completedAt: Date.now() });
      return;
    }
    const route = predecessorDesktopRoute(journal, prior);
    saveEffect(journal, "desktop", { kind: "replaced", executionSha256, issuedAt: Date.now(), prior,
      token: randomBytes(16).toString("hex"), ...(route ? { route } : {}) });
    effect = journal.attempt.effects.desktop;
  }
  const launchArgument = `${path.basename(directory)}:${effect.token}`;
  let candidates = desktopIdentities(binding.nativeApp, launchArgument).filter(process => process.installedImage);
  if (!candidates.length && !effect.launchedAt) {
    assertObservationLease(journal);
    if (effect.route) atomic(path.join(directory, `desktop-route-${effect.token}.json`), {
      schema: 'mandible-desktop-handover-route@1', token: effect.token, href: effect.route.href,
    });
    const open = runRuntimeCommand("/usr/bin/open", ["-n", "-g", "--env", `MANDIBLE_HOME=${binding.home}`,
      "--stderr", path.join(directory, "desktop-successor.log"), binding.nativeApp, "--args", "--mandible-update-paint", launchArgument]);
    if (open.status !== 0) throw observationFailure("desktop_launch_failed", open.stderr || "Could not launch the installed desktop.");
    saveEffect(journal, "desktop", { launchedAt: Date.now() });
    effect = journal.attempt.effects.desktop;
  }
  for (;;) {
    assertObservationLease(journal);
    candidates = desktopIdentities(binding.nativeApp, launchArgument).filter(process => process.installedImage);
    if (candidates.length > 1) throw observationFailure("desktop_ambiguous", "More than one successor desktop is running.");
    if (candidates.length === 1 && replacementPaint(journal, effect, candidates[0], startupEpoch)) {
      saveEffect(journal, "desktop", { identity: candidates[0], confirmedAt: Date.now() });
      retirePredecessorDesktop(journal, effect);
      saveEffect(journal, "desktop", { completedAt: Date.now() });
      return;
    }
    if (candidates.length && !effect.observed) {
      saveEffect(journal, "desktop", { observed: candidates[0] });
      effect = journal.attempt.effects.desktop;
    } else if (effect.observed && !candidates.some(candidate => sameDesktopImage(effect.observed, candidate))) {
      throw observationFailure("desktop_exited", "The installed desktop exited before painting the dashboard.");
    }
    await sleep(Math.min(50, runtimeObservationTimeout()));
  }
}

const homeDirectory = home => path.join(home, 'config', 'local-sessions');
export function handoffDirectory(home, requestId, executionId) {
  for (const id of [requestId, executionId]) if (!/^[a-zA-Z0-9_-]{8,128}$/.test(id)) throw new Error('Invalid runtime handoff owner.');
  return path.join(homeDirectory(home), 'handoff', `${requestId}-${executionId}`);
}
function journalFile(binding) { return path.join(handoffDirectory(binding.home, binding.requestId, binding.executionId), 'journal.json'); }
function validateJournal(journal) {
  if (journal?.schema !== 'mandible-runtime-handoff@1' || bindingDigest(journal.binding) !== journal.bindingDigest) throw new Error('Runtime handoff binding is malformed or changed.');
  return journal;
}
function readJournalFile(home, requestId, executionId) {
  const file = path.join(handoffDirectory(home, requestId, executionId), 'journal.json');
  if (!fs.existsSync(file)) return null;
  const bytes = fs.readFileSync(file);
  const journal = JSON.parse(bytes);
  const retired = readRuntimeHandoffRetirement(file, bytes, journal);
  if (retired) return { ...journal, phase: 'retired', retirement: retired.retirement };
  return journal;
}
export function readRuntimeHandoff(home, requestId, executionId) {
  const journal = readJournalFile(home, requestId, executionId);
  return journal && validateJournal(journal);
}
/**
 * The recorded phase without validation, which re-hashes the pinned runtime.
 * It only decides that a handoff needs no action; acting requires readRuntimeHandoff.
 */
export function readRuntimeHandoffPhase(home, requestId, executionId) {
  return readJournalFile(home, requestId, executionId)?.phase;
}
function save(journal, changes) {
  assertObservationLease(journal);
  const scope = observationOperations.getStore();
  const current = fs.existsSync(scope.file) ? journalState(JSON.parse(fs.readFileSync(scope.file, 'utf8'))) : null;
  if (current !== scope.baseline || current !== null && journalState(journal) !== current) throw observationFailure('observation_changed', 'Journal changed within its observation ownership.');
  Object.assign(journal, changes, { updatedAt: Date.now() });
  atomic(journalFile(journal.binding), journal);
  scope.baseline = journalState(journal);
}
function observationFailure(code, message, evidence) {
  return new RuntimeObservationError(code, message, evidence);
}
async function ownedNativeContext(journal) {
  const api = await import('./local-runtime.mjs');
  const scope = activationOperations.getStore();
  const b = journal.binding;
  scope.context ??= api.createHandoffContext({ home: b.home, accountHome: b.accountHome,
    domain: b.domain, bundleRoot: b.nativeApp, bundleIdentifier: scope.prepared?.bundleIdentifier });
  return scope.context;
}
async function controller(journal, command, currentVerifier = false, { until = (journal.attempt?.deadline ?? journal.deadline), awaitReady = false, signal } = {}) {
  assertObservationLease(journal);
  const api = await import('./local-runtime.mjs');
  const scope = activationOperations.getStore();
  const b = journal.binding;
  const context = await ownedNativeContext(journal);
  const options = { context, journal, assertHeld: preparedLease(journal), prepared: scope.prepared,
    until, awaitReady, signal, processes: { ...journal.attempt?.effects.services?.processes },
    expectedProcesses: journal.attempt?.effects.services?.processes ?? {},
    expectedServing: !!journal.attempt?.effects.services?.readyAt, startupEpoch: scope.startupEpoch };
  let result;
  if (command === 'handoff-remove') result = await api.removeHandoffDefinitions(b, options);
  else if (command === 'handoff-start') {
    // Identities qualified before an unanswered step are bound, so a later run never adopts a successor as the first.
    try { result = await api.startHandoffDefinitions(b, options); }
    catch (error) {
      if (observationPending(error) && !error.evidence?.processes) error.evidence = { ...error.evidence, processes: options.processes };
      throw error;
    }
  }
  else if (command === 'handoff-evidence') result = await api.inspectHandoffEvidence(b, options.processes, options);
  else if (command === 'handoff-verify') result = await api.verifyHandoffDefinitions(b, options);
  else if (command === 'handoff-probe') result = await api.probeHandoffRuntime(b, { ...options,
    generation: preparedApplicationContext(scope.prepared, b).release.provenance.commit });
  else throw new Error(`Unsupported direct handoff operation: ${command}`);
  assertObservationLease(journal);
  return JSON.stringify(result);
}

async function validatePreparedGateway(binding, prepared, options) {
  return (await import('./local-runtime.mjs')).validatePreparedGateway(binding, prepared, options);
}

async function observeActivatedRuntime(journal, { control = controller, until } = {}) {
  const scope = activationOperations.getStore();
  const application = installedApplication(journal);
  const evidence = await readControllerEvidence(journal, 'handoff-evidence', false, {
    until, prepared: scope.prepared, assertHeld: preparedLease(journal), context: scope.context,
  }, control);
  if (!scope.startupEpoch) throw new Error('Serving startup epoch was not captured.');
  const serving = await readControllerEvidence(journal, 'handoff-probe', false, { until }, control);
  requireDesktopForObservation(journal);
  return { packageSha256: application.digest,
    installed: { root: application.app, identity: application.identity },
    services: evidence.processes,
    startup: { epoch: serving.process.startupEpoch, generation: serving.health.instance.backend_generation,
      database: path.resolve(serving.health.instance.db_path) },
    desktop: journal.attempt.effects.desktop ?? { required: false },
    diagnostics: { daemonLog: evidence.daemonLog } };
}

async function publication(journal) {
  const db = new SqliteDatabase(journal.database, { readonly: true, fileMustExist: true });
  try { return await verifyRuntimeHandoffAuthority(db, journal.binding); } finally { db.close(); }
}
function plist(journal, helper) {
  const esc = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const binding = journal.binding;
  const dir = path.dirname(journalFile(binding));
  const environment = ['HOME', 'MANDIBLE_HOME', 'MANDIBLE_RELEASE_ROOT', 'MANDIBLE_SQLITE_LIBRARY', 'MANDIBLE_SQLITE_LIBRARY_ARCHIVE'].filter(key => journal.environment[key]).map(key => `<key>${esc(key)}</key><string>${esc(journal.environment[key])}</string>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>${esc(journal.helperLabel)}</string><key>ProgramArguments</key><array>${[binding.runtime.path, helper, 'worker', journalFile(binding)].map(v => `<string>${esc(v)}</string>`).join('')}</array><key>EnvironmentVariables</key><dict>${environment}</dict><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>10</integer><key>WorkingDirectory</key><string>${esc(dir)}</string><key>StandardOutPath</key><string>${esc(path.join(dir, 'helper.log'))}</string><key>StandardErrorPath</key><string>${esc(path.join(dir, 'helper.log'))}</string></dict></plist>`;
}
export async function armRuntimeHandoff(root) {
  const home = path.resolve(process.env.MANDIBLE_HOME || path.join(os.userInfo().homedir, '.mandible'));
  const identity = { binding: { home, requestId: process.env.MANDIBLE_AUTH_REQUEST_ID, executionId: process.env.MANDIBLE_HOOK_EXECUTION_ID } };
  let journal;
  while (!journal) {
    try { journal = await withRuntimeObservation(identity, () => armRuntimeHandoffOwned(root)); }
    catch (error) {
      const deadline = readJournalFile(home, identity.binding.requestId, identity.binding.executionId)?.deadline;
      if (!observationPending(error) || !(Date.now() < deadline)) throw error;
      await sleep(Math.min(25, deadline - Date.now()));
    }
  }
  return waitForAdmission(journal);
}
async function armRuntimeHandoffOwned(root) {
  if (process.platform !== 'darwin') throw new Error('Production runtime handoff requires macOS launchd.');
  const home = path.resolve(process.env.MANDIBLE_HOME || path.join(os.userInfo().homedir, '.mandible'));
  const requestId = process.env.MANDIBLE_AUTH_REQUEST_ID;
  const executionId = process.env.MANDIBLE_HOOK_EXECUTION_ID;
  const existing = readRuntimeHandoff(home, requestId, executionId);
  if (existing) {
    if (existing.binding.commandDigest !== process.env.MANDIBLE_HOOK_COMMAND_DIGEST || existing.binding.root !== root) throw new Error('Repeated hook differs from the armed handoff.');
    return withActivationScope(existing, () => prepareHandoffAdmission(existing));
  }
  const lock = readRuntimeHandoffLock(home);
  if (lock) throw new Error(`Another handoff owns this installation; preserving it. ${runtimeHandoffLockRefusal(lock)}`);
  const native = await import('./local-runtime.mjs');
  const context = native.createHandoffContext({ home, root, accountHome: os.userInfo().homedir });
  const captured = await native.captureRuntimeHandoff(root, { context });
  const database = activationDatabase(captured);
  if (process.env.MANDIBLE_DB && path.resolve(process.env.MANDIBLE_DB) !== database) throw new Error('The hook and native service target different ledger databases.');
  const preliminary = { delivery: 'accepted-release', root, requestId, executionId,
    hookId: process.env.MANDIBLE_HOOK_ID, commandDigest: process.env.MANDIBLE_HOOK_COMMAND_DIGEST };
  const { freezeRuntimeHandoffPublication } = await import(pathToFileURL(path.join(root, 'src/runtime-handoff-proof.ts')).href);
  const { default: Database } = await import(pathToFileURL(path.join(root, 'src/sqlite.ts')).href);
  const authority = new Database(database, { fileMustExist: true });
  let approved; let hookStartedAt;
  try {
    approved = await freezeRuntimeHandoffPublication(authority, preliminary);
    hookStartedAt = authority.prepare('SELECT started_at FROM auth_hook_executions WHERE id = ? AND auth_request_id = ?').get(executionId, requestId)?.started_at;
  } finally { authority.close(); }
  if (!Number.isFinite(hookStartedAt)) throw new Error('The admitting hook execution has no recorded start.');
  const accepted = verifyUpdaterClosure(approved.acceptedRelease.reference);
  const runtime = releaseFile(accepted.resources, accepted.release.native.bun, accepted.release.layout);
  const dir = handoffDirectory(home, requestId, executionId);
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  const runtimeHash = accepted.release.files[accepted.release.native.bun].sha256;
  const preparation = { requestId, executionId, root, runtime, runtimeHash };
  const preparationFile = path.join(dir, 'preparation.json');
  if (fs.existsSync(preparationFile)) {
    if (JSON.stringify(JSON.parse(fs.readFileSync(preparationFile, 'utf8'))) !== JSON.stringify(preparation)) throw new Error('Preparation belongs to different handoff bytes.');
  } else atomic(preparationFile, preparation);
  const environment = installedRuntimeEnvironment(accepted.resources, runtimeEnvironment({ runtime, root }));
  for (const key of Object.keys(environment)) if (/TOKEN|SECRET|KEYCHAIN|API_KEY/.test(key)) delete environment[key];
  const binding = { ...captured, accountHome: context.accountHome, handoffProtocol: 2,
    delivery: 'accepted-release', requestId, executionId, hookId: process.env.MANDIBLE_HOOK_ID, commandDigest: process.env.MANDIBLE_HOOK_COMMAND_DIGEST,
    mergeBase: process.env.MANDIBLE_AUTH_MERGE_BASE_SHA || undefined, mergeHead: process.env.MANDIBLE_AUTH_MERGE_HEAD_SHA || undefined,
    mergeCommit: process.env.MANDIBLE_AUTH_MERGE_COMMIT_SHA || undefined,
    nativeApp: path.resolve(process.env.MANDIBLE_DESKTOP_INSTALL_PATH || "/Applications/Mandible.app"),
    runtime: { path: runtime, version: accepted.release.provenance.bun_revision, sha256: runtimeHash } };
  assertNativePredecessor(binding);
  if (binding.bundleOwner) {
    if (!process.env.MANDIBLE_DESKTOP_INSTALL_PATH) binding.nativeApp = binding.bundleOwner.bundleRoot;
    if (binding.nativeApp !== binding.bundleOwner.bundleRoot) throw new Error('Accepted-package replacement must preserve the owning app location. Relocate it explicitly before publication.');
  }
  binding.priorAppIdentity = fs.existsSync(binding.nativeApp) ? applicationRootIdentity(binding.nativeApp) : null;
  const previousResources = path.join(binding.nativeApp, "Contents/Resources");
  const previous = readInstalledRelease(previousResources);
  const identities = desktopIdentities(binding.nativeApp);
  const priorReference = binding.bundleOwner.acceptedRelease;
  const executionSha256 = identities.length && priorReference && desktopExecutionDigest(previous)
    ? desktopExecutionDigest(readAcceptedInstalledRelease(readAcceptedReleaseReceipt(priorReference), previousResources))
    : null;
  binding.desktopWasRunning = identities.length > 0;
  binding.priorDesktop = { identities: identities.map(process => ({
    ...process, executionSha256: process.installedImage ? executionSha256 : retainedDesktopDigest(binding, process),
  })) };
  binding.predecessorHandoffProtocol = previous.handoff_protocol ?? 1;
  if (![1, 2].includes(binding.predecessorHandoffProtocol)) throw new Error('Unsupported predecessor handoff protocol.');
  const journal = { schema: 'mandible-runtime-handoff@1', binding, bindingDigest: '', phase: 'preparing', attempts: 0,
    deadline: Math.min(Date.now() + ADMISSION_WINDOW_MS, hookStartedAt + authHookTimeoutMs(preliminary.hookId)), stages: {}, environment,
    database,
    helperLabel: `bio.mll.mandible.runtime-handoff.${hash(`${home}:${requestId}:${executionId}`).slice(0, 16)}` };
  Object.assign(binding, approved);
  binding.updater = { resources: accepted.resources, helper: path.join(accepted.resources, 'handoff/helper.mjs') };
  binding.stagedFiles = {};
  journal.bindingDigest = bindingDigest(binding);
  const helper = binding.updater.helper;
  const service = path.join(homeDirectory(home), 'launch-agents', `${journal.helperLabel}.plist`);
  journal.helperPlist = service;
  return withActivationScope(journal, () => prepareHandoffAdmission(journal));
}
function assertNativePredecessor(binding) {
  if (!binding.bundleOwner || binding.priorBackend?.definition?.BundleProgram !== 'Contents/MacOS/mandible-service') {
    throw new Error('New update admission requires the currently owned native application.');
  }
}
function pendingAdmission(journal) {
  return !journal.attempt?.fence && !journal.mutationFence && !['retired', 'acknowledged', 'complete', 'failed'].includes(journal.phase)
    && (journal.attempt ? journal.attempt.state === 'running' : journal.phase === 'preparing');
}
function publishActiveOwner(journal) {
  assertObservationLease(journal);
  const active = readRuntimeHandoffLock(journal.binding.home);
  if (active) { exactActiveOwner(journal); return; }
  if (journal.admission?.publication !== 'publishing' || journal.admission.attemptId !== journal.attempt.id
    || journal.acknowledgedAt || journal.attempt.effects.drain || journal.admission.bootstrapIssuedAt) throw new Error('Missing active ownership is not an unfinished initial publication.');
  atomic(runtimeHandoffLockFile(journal.binding.home), { journal: journalFile(journal.binding), bindingDigest: journal.bindingDigest });
}
async function bootstrapHandoffHelper(journal) {
  assertObservationLease(journal);
  exactActiveOwner(journal);
  if (!pendingAdmission(journal)) throw new Error('Terminal admission cannot launch a helper.');
  const bytes = plist(journal, helperPath(journal));
  if (fs.readFileSync(journal.helperPlist, 'utf8') !== bytes) throw new Error('Helper registration changed during admission.');
  const target = journal.binding.domain + '/' + journal.helperLabel;
  const loaded = runRuntimeCommand('/bin/launchctl', ['print', target]);
  if (loaded.status === 0) {
    const job = parseLoadedService(loaded.stdout);
    if (JSON.stringify(job.argv) !== JSON.stringify([journal.binding.runtime.path, helperPath(journal), 'worker', journalFile(journal.binding)])) throw new Error('The loaded helper has different arguments.');
    if (!job.pid) { assertObservationLease(journal); launchctl(['kickstart', target]); }
  } else {
    if (!/Could not find service|service not found/i.test(loaded.stderr)) throw new Error('Cannot establish helper registration.');
    assertObservationLease(journal);
    launchctl(['bootstrap', journal.binding.domain, journal.helperPlist]);
  }
}
async function prepareHandoffAdmission(journal, { verifyPublication = publication,
  bootstrap = bootstrapHandoffHelper, now = Date.now } = {}) {
  assertObservationLease(journal);
  assertNativePredecessor(journal.binding);
  if (!pendingAdmission(journal)) {
    const owner = readRuntimeHandoffLock(journal.binding.home);
    if (journal.phase === 'armed' && owner?.bindingDigest === journal.bindingDigest && owner.journalPath === journalFile(journal.binding)) {
      save(journal, { phase: journal.attempt?.state === 'complete' ? 'complete' : 'failed', acknowledgedAt: null, drainReady: null });
    }
    return journal;
  }
  const active = readRuntimeHandoffLock(journal.binding.home);
  if (active && (active.bindingDigest !== journal.bindingDigest || active.journalPath !== journalFile(journal.binding))) throw new Error('Another handoff owns this installation.');
  try { return await withRuntimeBudget(() => journal.deadline, async () => {
    if (journal.acknowledgedAt || journal.drainReady) save(journal, { phase: 'preparing', acknowledgedAt: null, drainReady: null });
    await verifyPublication(journal);
    if (!journal.admission) {
      save(journal, { phase: 'preparing', acknowledgedAt: null, drainReady: null,
        attempt: journal.attempt ?? { id: randomBytes(12).toString('hex'), actor: { requestId: journal.binding.requestId, executionId: journal.binding.executionId },
          enteredAt: now(), deadline: journal.deadline, state: 'running', effects: { prepare: { issuedAt: now() } } }, cleanup: { state: 'pending' } });
      fs.mkdirSync(path.dirname(journal.helperPlist), { recursive: true, mode: 0o700 });
      const bytes = plist(journal, helperPath(journal));
      if (fs.existsSync(journal.helperPlist) && fs.readFileSync(journal.helperPlist, 'utf8') !== bytes) throw new Error('Helper registration changed during preparation.');
      fs.writeFileSync(journal.helperPlist, bytes, { mode: 0o600 });
      save(journal, { phase: 'armed', bridgeInstalled: true, admission: { attemptId: journal.attempt.id, publication: 'publishing', publishedAt: now() },
        attempt: { ...journal.attempt, deadline: journal.deadline, effects: journal.attempt.effects } });
    }
    publishActiveOwner(journal);
    if (journal.admission.publication === 'publishing') save(journal, { admission: { ...journal.admission, publication: 'published' } });
    if (!journal.admission.bootstrapIssuedAt) save(journal, { admission: { ...journal.admission, bootstrapIssuedAt: now() } });
    await bootstrap(journal);
    return journal;
  }); } catch (error) {
    if (observationPending(error) && now() < journal.deadline) throw error;
    assertObservationLease(journal);
    save(journal, { phase: 'failed', acknowledgedAt: null, drainReady: null,
      attempt: journal.attempt && { ...journal.attempt, state: 'failed', failedAt: now(), lastObservation: pendingMetadata(error) } });
    throw error;
  }
}
/** Resume the initial producer under the same exact ownership as the consumer. */
export async function admitRuntimeHandoff(journal, options = {}) {
  const admitted = await withRuntimeObservation(journal, async () => {
    const current = readRuntimeHandoff(journal.binding.home, journal.binding.requestId, journal.binding.executionId);
    if (current && current.bindingDigest !== journal.bindingDigest) throw new Error('Admission binding changed.');
    return prepareHandoffAdmission(current ?? validateJournal(journal), options);
  });
  return waitForAdmission(admitted, options);
}
async function waitForAdmission(journal, { now = Date.now, wait = sleep } = {}) {
  const b = journal.binding;
  for (;;) {
    const current = readRuntimeHandoff(b.home, b.requestId, b.executionId);
    if (!current || current.bindingDigest !== journal.bindingDigest) throw new Error('Admission changed while waiting.');
    if (current.attempt?.state === 'complete') return current;
    if (!pendingAdmission(current)) throw new RuntimeObservationError('admission_failed', 'The update admission is terminal or fenced.', current.attempt?.lastObservation);
    if (liveDrainOwner(current)) return current;
    if (now() >= current.attempt.deadline) throw new RuntimeObservationError('admission_pending', 'The prepared helper has not acquired update ownership.', null, 'pending');
    await wait(Math.min(25, current.attempt.deadline - now()));
  }
}

export function runtimeHandoffDrainIdentity(journal) {
  validateJournal(journal);
  const active = runtimeHandoffLockFile(journal.binding.home);
  if (!liveDrainOwner(journal) || !fs.existsSync(active)) return null;
  const owner = JSON.parse(fs.readFileSync(active, 'utf8'));
  const old = journal.binding.oldProcess;
  if (owner.journal !== journalFile(journal.binding) || owner.bindingDigest !== journal.bindingDigest
      || old.pid !== process.pid || old.startedAt !== startedAt(process.pid)) return null;
  return `${journal.binding.executionId}:${journal.attempt.id}:${journal.drainReady.owner.token}:${old.pid}:${old.startedAt}`;
}

function leaseRecord(journal, kind) {
  const root = kind === 'gateway' ? path.join(homeDirectory(journal.binding.home), 'gateway') : observationLockRoot(journal);
  return JSON.parse(fs.readFileSync(path.join(path.dirname(root), `.${path.basename(root)}.lock/owner.json`), 'utf8'));
}
function liveDrainOwner(journal) {
  const a = journal.attempt, ready = journal.drainReady;
  if (journal.phase !== 'armed' || !journal.bridgeInstalled || !journal.acknowledgedAt || !a || a.state !== 'running'
    || a.fence || journal.mutationFence || !a.effects.prepare?.completedAt || !a.effects.drain?.issuedAt
    || ready?.attemptId !== a.id || journal.admission?.attemptId !== a.id || journal.admission.publication !== 'published') return false;
  try {
    const active = readRuntimeHandoffLock(journal.binding.home);
    if (active?.bindingDigest !== journal.bindingDigest || active.journalPath !== journalFile(journal.binding)) return false;
    for (const kind of ['gateway', 'owner']) {
      const expected = ready[kind], current = leaseRecord(journal,
        kind === 'gateway' || journal.binding.predecessorHandoffProtocol === 2 ? 'gateway' : 'observation');
      if (!expected || ['pid', 'identity', 'guardPid', 'guardIdentity', ...(kind === 'owner' ? ['token'] : [])].some(key => current[key] !== expected[key])
        || lockProcessIdentity(current.pid) !== current.identity || lockProcessIdentity(current.guardPid) !== current.guardIdentity) return false;
    }
    return true;
  } catch { return false; }
}
function drainOwnership(journal) {
  assertObservationLease(journal);
  const { pid, identity, guardPid, guardIdentity } = leaseRecord(journal, 'gateway');
  return { attemptId: journal.attempt.id,
    owner: leaseRecord(journal, journal.binding.predecessorHandoffProtocol === 2 ? 'gateway' : 'observation'),
    gateway: { pid, identity, guardPid, guardIdentity } };
}

function exactActiveOwner(journal) {
  assertObservationLease(journal);
  assertActiveOwnerRecord(journal);
}

function assertActiveOwnerRecord(journal) {
  const active = JSON.parse(fs.readFileSync(runtimeHandoffLockFile(journal.binding.home), 'utf8'));
  if (active.journal !== journalFile(journal.binding) || active.bindingDigest !== journal.bindingDigest) throw new Error('Active runtime handoff owner changed.');
}

export function assertRuntimeHandoffOwner(journal) {
  assertObservationLease(journal);
  if (journal.attempt?.fence) {
    const active = readRuntimeHandoffLock(journal.binding.home);
    if (!active) return;
    if (active.bindingDigest !== journal.bindingDigest) throw new Error('Another active handoff owns this installation.');
  }
  if (journal.phase === 'acknowledged') return;
  if (journal.phase === 'complete' && journal.cleanupStartedAt && !fs.existsSync(runtimeHandoffLockFile(journal.binding.home))) return;
  exactActiveOwner(journal);
}

function observationLockRoot(journal) { return path.join(path.dirname(journalFile(journal.binding)), 'verification'); }
function assertObservationLease(journal) {
  const gateway = installationOperations.getStore();
  const observer = observationOperations.getStore();
  if (!gateway || !observer || gateway.home !== observer.home || journal && journalFile(journal.binding) !== observer.file) {
    throw new RuntimeObservationError('observer_lost', 'Exact installation and journal observation ownership is required.', null, 'pending');
  }
  try { gateway.assertHeld(); observer.assertHeld(); observer.legacy?.assertHeld(); assertLifecycleLockHeld(); }
  catch (error) {
    if (error.code === 'PROCESS_LOCK_LOST') throw new RuntimeObservationError('observer_lost', 'Runtime verification ownership was lost; observation remains unconfirmed.', null, 'pending');
    throw error;
  }
}
async function observationLockHeld(journal) {
  return ['held', 'uncertain'].includes((await inspectLifecycleLock(observationLockRoot(journal))).state);
}
export async function withRuntimeObservation(journal, operation, token) {
  const current = observationOperations.getStore();
  if (current && current.file !== journalFile(journal.binding)) throw new RuntimeObservationError('observer_lost', 'Another journal owns this observation scope.', null, 'pending');
  if (current && !token) throw new RuntimeObservationError('observer_busy', 'Nested observation requires its current ownership token.', null, 'pending');
  if (installationOperations.getStore()?.home !== journal.binding.home) {
    try { return await withInstallationGatewayLock(journal.binding.home, (gatewayToken, assertHeld) =>
      installationOperations.run({ home: journal.binding.home, token: gatewayToken, assertHeld }, () => withRuntimeObservation(journal, operation, token))); }
    catch (error) {
      if (error.code === 'PROCESS_LOCK_BUSY') throw new RuntimeObservationError('observer_busy', 'Runtime mutation ownership is busy.', null, 'pending');
      if (error.code === 'PROCESS_LOCK_LOST') throw new RuntimeObservationError('observer_lost', 'Installation ownership was lost.', null, 'pending');
      throw error;
    }
  }
  if (token) {
    assertObservationLease(journal);
    if (current?.token !== token) throw new Error('Runtime observation lease changed.');
    return withActivationScope(journal, () => operation(token));
  }
  const installation = installationOperations.getStore();
  installation.assertHeld();
  fs.mkdirSync(path.dirname(observationLockRoot(journal)), { recursive: true, mode: 0o700 });
  return observationOperations.run({ home: journal.binding.home, file: journalFile(journal.binding), token: installation.token, assertHeld: installation.assertHeld,
      baseline: fs.existsSync(journalFile(journal.binding)) ? journalState(JSON.parse(fs.readFileSync(journalFile(journal.binding), 'utf8'))) : null },
      () => withActivationScope(journal, () => operation(installation.token)));
}

async function withPredecessorAdmission(journal, operation) {
  if (journal.binding.predecessorHandoffProtocol === 2
      || startedAt(journal.binding.oldProcess.pid) !== journal.binding.oldProcess.startedAt) return operation();
  if (journal.binding.predecessorHandoffProtocol !== undefined && journal.binding.predecessorHandoffProtocol !== 1) throw new Error('Unsupported predecessor handoff protocol.');
  const scope = observationOperations.getStore();
  return withLifecycleLock(observationLockRoot(journal), async (token, assertHeld) => {
    scope.legacy = { token, assertHeld };
    try { return await operation(); } finally { delete scope.legacy; }
  }, { recoverStale: true });
}

const journalState = journal => hash(JSON.stringify(journal));
function unchangedJournal(journal) {
  exactActiveOwner(journal);
  const current = readRuntimeHandoff(journal.binding.home, journal.binding.requestId, journal.binding.executionId);
  if (!current || journalState(current) !== journalState(journal)) throw observationFailure('observation_changed', 'Runtime verification owner or journal changed.');
  return current;
}
function pendingMetadata(error) {
  const encoded = JSON.stringify(error.evidence ?? null);
  return { outcome: 'pending', code: error.code, reason: error.message.slice(0, 2000), observedAt: Date.now(),
    evidence: encoded.length <= 16_384 ? JSON.parse(encoded) : { summary: encoded.slice(0, 16_384), truncated: true } };
}
function bindLaunchedProcesses(journal, evidence) {
  if (journal.attempt) {
    if (!evidence.processes) return;
    const fixed = journal.attempt.effects.services?.processes;
    for (const [name, identity] of Object.entries(evidence.processes)) {
      if (fixed?.[name] && JSON.stringify(fixed[name]) !== JSON.stringify(identity)) throw observationFailure('process_changed', 'Attempt service process identity changed.', { expected: fixed, current: evidence.processes });
    }
    if (JSON.stringify(fixed) !== JSON.stringify(evidence.processes)) saveEffect(journal, 'services', { processes: { ...fixed, ...evidence.processes } });
    return;
  }
  if (!journal.launch || journal.phase === 'failed' && !(journal.recoveryStart?.qualifiedAt && journal.recoveryStart.id === journal.launch.id)) return;
  if (!evidence.processes) return;
  for (const [name, identity] of Object.entries(evidence.processes)) {
    if (journal.launch.processes?.[name] && JSON.stringify(journal.launch.processes[name]) !== JSON.stringify(identity)) {
      throw observationFailure('process_changed', 'Launched service process identity changed.', { expected: journal.launch.processes, current: evidence.processes });
    }
  }
  const processes = { ...journal.launch.processes, ...evidence.processes };
  if (JSON.stringify(processes) !== JSON.stringify(journal.launch.processes)) {
    unchangedJournal(journal);
    save(journal, { launch: { ...journal.launch, processes } });
  }
}

async function consumeRuntimeEvidence(journal, read) {
  try {
    const evidence = await read();
    bindLaunchedProcesses(journal, evidence);
    return evidence;
  } catch (error) {
    if (observationPending(error) && error.evidence) bindLaunchedProcesses(journal, error.evidence);
    throw error;
  }
}

const readControllerEvidence = (journal, command, currentVerifier = false, options = {}, control = controller) =>
  consumeRuntimeEvidence(journal, async () => JSON.parse(await control(journal, command, currentVerifier, options)));

export async function startFailedRuntimeHandoff(file, { bindingDigest: expected, actor }, options = {}) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (raw.bindingDigest !== expected || !actor || typeof actor !== 'object' || !Object.keys(actor).length) throw new Error('Recovery requires the exact binding and attributed intent.');
  return runRuntimeHandoffWorker(file, { ...options, actor });
}

export const restoreFailedRuntimeHandoffDesktop = startFailedRuntimeHandoff;

function retainedFailure(journal) {
  return journal?.recovery?.failure ?? journal?.failure ?? { phase: journal?.phase, error: journal?.error, attempts: journal?.attempts, updatedAt: journal?.updatedAt };
}

export function readRuntimeRecoveryAttempts(home, requestId, executionId) {
  const directory = path.join(handoffDirectory(home, requestId, executionId), 'recovery-attempts');
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => name.endsWith('.json')).sort().map(name => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')));
}

async function readRuntimeObservationAcceptance(journal) {
  const db = new SqliteDatabase(journal.database, { readonly: true, fileMustExist: true });
  try {
    const run = db.prepare('SELECT id, auth_request_id, hook_id, state, output, command_digest FROM auth_hook_executions WHERE id = ? AND auth_request_id = ?').get(journal.binding.executionId, journal.binding.requestId);
    const state = runtimeObservationAcceptance(run, journal);
    if (state === 'inconsistent') throw new Error('Runtime observation acceptance is unresolved or inconsistent; preserving its evidence and owner.');
    return state;
  } finally { db.close(); }
}

/**
 * What lets a fenced terminal delivery clean up: its own accepted receipt, or a
 * go-live supersession the ledger recorded once a later install contained it.
 * Both are read from the journal's own ledger, never taken from a caller.
 */
async function cleanupAuthority(journal) {
  if (await readRuntimeObservationAcceptance(journal) === 'accepted') return 'accepted';
  const db = new SqliteDatabase(journal.database, { readonly: true, fileMustExist: true });
  try {
    return db.prepare('SELECT 1 FROM auth_go_live_supersessions WHERE auth_request_id = ?').get(journal.binding.requestId) ? 'superseded' : null;
  } finally { db.close(); }
}

const verifiedReceipts = new WeakMap();
function observationOwnership(journal) {
  assertObservationLease(journal);
  return observationOperations.getStore().token;
}
export function readRuntimeHandoffReceipt(journal) {
  const receipt = journal.attempt?.receipt ?? journal.receipt;
  if (!receipt || receipt.bindingDigest !== journal.bindingDigest) throw new Error('Runtime handoff has no exact successful receipt.');
  if (journal.attempt && (journal.attempt.state !== 'complete' || !['mandible-runtime-receipt@1', 'mandible-runtime-receipt@2'].includes(receipt.schema)
    || receipt.attemptId !== journal.attempt.id || hash(JSON.stringify(receipt)) !== journal.attempt.receiptDigest)) throw new Error('Runtime completion receipt differs from its attempt.');
  return receipt;
}
const currentReceipt = readRuntimeHandoffReceipt;
export async function verifyRuntimeHandoffReceipt(journal, { probe = true } = {}) {
  validateJournal(journal);
  const receipt = currentReceipt(journal);
  await publication(journal);
  if (receipt.schema === 'mandible-runtime-receipt@2') {
    const assertCurrent = () => {
      const current = readRuntimeHandoff(journal.binding.home, journal.binding.requestId, journal.binding.executionId);
      if (!current || current.bindingDigest !== journal.bindingDigest || !current.attempt?.fence
          || current.attempt.receiptDigest !== journal.attempt.receiptDigest) throw new Error('Terminal receipt changed during adoption.');
      currentReceipt(current);
    };
    assertCurrent();
    if (!journal.attempt.fence || receipt.approved.reference !== journal.binding.acceptedRelease.reference
        || JSON.stringify(receipt.approved.publicationEvidence) !== JSON.stringify(journal.binding.publicationEvidence)
        || receipt.installed.root !== journal.binding.nativeApp || receipt.startup.database !== path.resolve(journal.database)) throw new Error('Terminal runtime receipt binding changed.');
    assertApprovedRuntimePackage(readAcceptedReleaseReceipt(receipt.approved.reference), receipt.approved.packageSha256, receipt.startup.generation);
    const identity = applicationRootIdentity(receipt.installed.root);
    if (identity.dev !== receipt.installed.identity.dev || identity.ino !== receipt.installed.identity.ino) throw new Error('Terminal installed root changed.');
    if (probe) {
      const api = await import('./local-runtime.mjs');
      const context = api.createHandoffContext({ home: journal.binding.home, root: journal.binding.root,
        accountHome: journal.binding.accountHome, domain: journal.binding.domain, bundleRoot: journal.binding.nativeApp });
      const options = { context, assertHeld: assertCurrent, until: Date.now() + 5000, processes: receipt.services };
      await api.inspectHandoffProcesses(journal.binding, options);
      await api.probeHandoffRuntime(journal.binding, { ...options, generation: receipt.startup.generation, startupEpoch: receipt.startup.epoch });
    }
    assertCurrent();
    const verified = Object.freeze({ bindingDigest: journal.bindingDigest, attemptId: journal.attempt.id, receiptDigest: journal.attempt.receiptDigest, receipt });
    verifiedReceipts.set(verified, verified);
    return verified;
  }
  assertRuntimeHandoffOwner(journal);
  if (journal.binding.acceptedRelease) {
    const scope = activationOperations.getStore();
    scope.prepared ??= prepareAcceptedApplication(journal.binding, { until: (journal.attempt?.deadline ?? journal.deadline),
      attemptId: journal.attempt.id, assertHeld: preparedLease(journal), phase: 'installed',
      stageIdentity: journal.attempt.effects.prepare?.stageIdentity ?? journal.attempt.receipt?.installed?.identity });
    installedApplication(journal);
  }
  for (const [file, expected] of Object.entries(receipt.files)) if (fileHash(file) !== expected) throw new Error('Converged installation file changed: ' + file);
  const evidence = probe ? await readControllerEvidence(journal, 'handoff-verify') : receipt.evidence;
  if (receipt.evidence?.process && JSON.stringify(evidence.process) !== JSON.stringify(receipt.evidence.process)) throw new Error('Converged daemon process changed after observation.');
  requireDesktopForObservation(journal);
  const verified = Object.freeze({ bindingDigest: journal.bindingDigest, attemptId: journal.attempt?.id, receiptDigest: hash(JSON.stringify(receipt)) });
  verifiedReceipts.set(verified, { ...verified, token: observationOwnership(journal) });
  return verified;
}
function helperPath(journal) {
  return journal.binding.updater?.helper ?? path.join(path.dirname(journalFile(journal.binding)), 'helper.mjs');
}
async function fenceHelper(journal) {
  assertObservationLease(journal);
  if (!/^gui\/\d+$/.test(journal.binding.domain ?? '') || !/^[a-zA-Z0-9.-]+$/.test(journal.helperLabel ?? '')
    || !path.isAbsolute(journal.binding.runtime?.path ?? '')) throw new Error('Helper ownership identity is incomplete.');
  if (journal.helperPlist && journal.helperPlist !== path.join(homeDirectory(journal.binding.home), 'launch-agents', `${journal.helperLabel}.plist`)) throw new Error('Helper registration path is outside its owner.');
  const target = journal.binding.domain + '/' + journal.helperLabel;
  const loaded = runRuntimeCommand('/bin/launchctl', ['print', target]);
  if (loaded.status === 0) {
    const job = parseLoadedService(loaded.stdout);
    const expected = [journal.binding.runtime.path, helperPath(journal), 'worker', journalFile(journal.binding)];
    if (JSON.stringify(job.argv) !== JSON.stringify(expected)) throw new Error('Helper service definition changed; preserving it.');
    const process = job.pid ? { pid: job.pid, startedAt: startedAt(job.pid) } : null;
    if (process && !process.startedAt) throw new Error('Cannot qualify helper process birth.');
    save(journal, { fencing: { issuedAt: Date.now(), process } });
    launchctl(['bootout', target]);
    const after = runRuntimeCommand('/bin/launchctl', ['print', target]);
    if (after.status === 0 || !/Could not find service|service not found/i.test(after.stderr)) throw new Error('Helper unregister is not confirmed.');
  } else if (!/Could not find service|service not found/i.test(loaded.stderr)) throw new Error('Cannot establish helper ownership.');
  const process = journal.fencing?.process;
  const until = Date.now() + 5000;
  while (process && startedAt(process.pid) === process.startedAt) {
    assertObservationLease(journal);
    if (Date.now() >= until) throw new Error('Exact helper process has not drained.');
    await sleep(25);
  }
  if (journal.helperPlist && fs.existsSync(journal.helperPlist)) {
    const bytes = fs.readFileSync(journal.helperPlist, 'utf8');
    if (!bytes.includes(helperPath(journal))) throw new Error('Helper registration file changed.');
    assertObservationLease(journal);
    fs.unlinkSync(journal.helperPlist);
  }
}
/** Remove the lock file when it still names this journal; a successor's file is left alone. */
function clearOwnPointer(journal) {
  assertObservationLease(journal);
  const active = runtimeHandoffLockFile(journal.binding.home);
  if (!fs.existsSync(active)) return;
  const owner = JSON.parse(fs.readFileSync(active, 'utf8'));
  if (owner.journal !== journalFile(journal.binding) || owner.bindingDigest !== journal.bindingDigest) return;
  assertObservationLease(journal);
  fs.unlinkSync(active);
}
function conversationCacheTransitionPaths(journal) {
  return journal.database ? incompatibleConversationCachePaths(conversationStructureCachePath(journal.database)) : [];
}
function conversationCacheTransitionWake(journal) {
  const paths = conversationCacheTransitionPaths(journal);
  const waitingOnProcesses = journal.cleanup?.blockers?.some(blocker => blocker.obligation === 'conversation-cache' && blocker.processes?.length);
  return paths.map(({ obsolete, current, sourceFormat }) => {
    let receipt = null;
    try { receipt = fs.readFileSync(cacheTransitionReceiptPath(current, sourceFormat), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const currentIdentity = cacheFileIdentity(current);
    return { receipt, files: waitingOnProcesses ? null : OBSOLETE_CACHE_SUFFIXES.map(suffix => cacheFileIdentity(`${obsolete}${suffix}`)),
      current: currentIdentity ? { dev: currentIdentity.dev, ino: currentIdentity.ino } : null };
  });
}
async function retireConversationCache(journal) {
  assertObservationLease(journal);
  const paths = conversationCacheTransitionPaths(journal).filter(({ obsolete }) => OBSOLETE_CACHE_SUFFIXES.some(suffix => fs.existsSync(`${obsolete}${suffix}`)));
  if (!paths.length) return;
  let drain = journal.attempt?.effects?.drain;
  if (!drain?.completedAt || !drain.processes) {
    const directory = path.join(path.dirname(journalFile(journal.binding)), 'attempts');
    for (const name of fs.existsSync(directory) ? fs.readdirSync(directory).filter(name => /^[a-zA-Z0-9_-]{8,128}\.json$/.test(name)).sort().reverse() : []) {
      const record = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
      if (record.schema !== 'mandible-runtime-attempt-history@1' || record.bindingDigest !== journal.bindingDigest
          || `${record.attempt?.id}.json` !== name) throw new Error('Runtime drain attempt binding changed.');
      const previous = record.attempt?.effects?.drain;
      if (previous?.completedAt && previous.processes) { drain = previous; break; }
    }
  }
  if (!drain?.completedAt || !drain.processes) throw new Error('Conversation cache retirement awaits completed runtime drain evidence.');
  const identities = [journal.binding.oldProcess, ...Object.values(drain.processes)].filter(Boolean);
  const live = identities.filter(identity => startedAt(identity.pid) === identity.startedAt);
  if (live.length) {
    const error = new Error('Conversation cache retirement awaits the previous runtime processes.');
    error.processes = live;
    throw error;
  }
  let assertCurrentRuntime;
  try {
    const verified = await verifyRuntimeHandoffReceipt(journal, { probe: false });
    const api = await import('./local-runtime.mjs');
    const context = await ownedNativeContext(journal);
    const options = { context, assertHeld: () => assertObservationLease(journal), until: Date.now() + 5000 };
    const observed = api.inspectHandoffProcesses(journal.binding, options);
    if (observed.pending) throw new RuntimeObservationError('not_ready', observed.pending, observed, 'pending');
    await api.probeHandoffRuntime(journal.binding, { ...options, processes: observed.processes,
      generation: verified.receipt.startup.generation });
    assertCurrentRuntime = () => {
      const next = api.inspectHandoffProcesses(journal.binding, { ...options, until: Date.now() + 5000, processes: observed.processes });
      if (next.pending) throw new RuntimeObservationError('not_ready', next.pending, next, 'pending');
    };
  } catch (error) {
    throw cacheRuntimeBlocker(error);
  }
  const blocked = [];
  for (const item of paths) {
    try { await retireInvalidatedCache(journal, item, assertCurrentRuntime); }
    catch (error) {
      if (error instanceof RuntimeObservationError && ['observer_lost', 'observer_busy'].includes(error.code)) throw error;
      blocked.push(cacheRuntimeBlocker(error));
    }
  }
  if (blocked.length) {
    const error = new Error(blocked.map(item => item.message).join(' '));
    const processes = blocked.flatMap(item => item.processes ?? []);
    if (processes.length) error.processes = processes;
    const retries = blocked.flatMap(item => item.retryAfter ? [item.retryAfter] : []);
    if (retries.length) error.retryAfter = Math.min(...retries);
    throw error;
  }
}

function cacheRuntimeBlocker(error) {
  if (!(error instanceof RuntimeObservationError)) return error;
  if (['observer_lost', 'observer_busy'].includes(error.code)) return error;
  const blocker = new Error(`Conversation cache retirement awaits runtime qualification: ${error.message}`, { cause: error });
  const processes = error.evidence?.processes;
  if (processes) blocker.processes = Array.isArray(processes) ? processes : Object.values(processes).filter(Boolean);
  if (error.outcome === 'pending' || error.code === 'process_changed') blocker.retryAfter = Date.now() + 1000;
  return blocker;
}

export function assertNoCacheConsumers(obsolete) {
  const files = OBSOLETE_CACHE_SUFFIXES.map(suffix => `${obsolete}${suffix}`).filter(file => fs.existsSync(file));
  if (files.length) {
    const consumers = runRuntimeCommand('/usr/sbin/lsof', ['-t', ...files]);
    if (consumers.status !== 1 || consumers.stdout.trim() || consumers.stderr.trim()) {
      const error = new Error('Obsolete conversation cache still has consumers or cannot be qualified.');
      const pids = consumers.stdout.trim().split('\n').map(Number).filter(Number.isSafeInteger);
      if (pids.length) error.processes = describeConsumers(pids);
      throw error;
    }
  }
}

async function retireInvalidatedCache(journal, { obsolete, current, sourceFormat }, assertCurrentRuntime) {
  const receiptFile = cacheTransitionReceiptPath(current, sourceFormat);
  const retirement = journal.conversationCacheRetirements?.[obsolete];
  assertNoCacheConsumers(obsolete);
  if (!fs.existsSync(receiptFile)) {
    if (retirement?.state === 'removing') throw new Error('Cache invalidation receipt disappeared during retirement.');
    publishCacheInvalidationReceipt(journal.database, obsolete, current, sourceFormat);
  }
  let bytes = fs.readFileSync(receiptFile, 'utf8');
  let receipt = JSON.parse(bytes);
  if (receipt.schema !== 'mandible-conversation-cache-transition@2' || receipt.mode !== 'invalidated'
      || receipt.state !== 'invalidated' || receipt.targetFormat !== 20 || receipt.sourceFormat !== sourceFormat
      || receipt.ledger !== path.resolve(journal.database) || receipt.obsolete !== obsolete || receipt.current !== current
      || !Array.isArray(receipt.files) || receipt.files.length !== OBSOLETE_CACHE_SUFFIXES.length
      || receipt.files.some((file, index) => file.suffix !== OBSOLETE_CACHE_SUFFIXES[index])) {
    throw new Error('Conversation cache invalidation receipt does not match this runtime ledger.');
  }
  const resuming = retirement?.state === 'removing' && retirement.bindingDigest === journal.bindingDigest
    && retirement.receiptDigest === hash(bytes) && JSON.stringify(retirement.receipt) === JSON.stringify(receipt);
  if (retirement?.state === 'removing' && !resuming) throw new Error('Cache invalidation decision changed during retirement.');
  try {
    if (!resuming) validateCacheInvalidationReceipt(receipt);
    assertCacheTransitionFileIdentities(receipt);
  } catch (error) {
    if (retirement) throw error;
    assertCurrentRuntime();
    assertObservationLease(journal);
    receipt = publishCacheInvalidationReceipt(journal.database, obsolete, current, sourceFormat);
    bytes = fs.readFileSync(receiptFile, 'utf8');
    if (JSON.stringify(JSON.parse(bytes)) !== JSON.stringify(receipt)) throw new Error('Cache invalidation decision changed during requalification.');
  }
  assertNoCacheConsumers(obsolete);
  assertCurrentRuntime();
  assertObservationLease(journal);
  if (fs.readFileSync(receiptFile, 'utf8') !== bytes) throw new Error('Conversation cache invalidation receipt changed during retirement.');
  if (!resuming) save(journal, { conversationCacheRetirements: { ...journal.conversationCacheRetirements,
    [obsolete]: { state: 'removing', bindingDigest: journal.bindingDigest, receiptDigest: hash(bytes), receipt, qualifiedAt: Date.now() } } });
  for (const file of receipt.files) {
    const actual = cacheFileIdentity(`${obsolete}${file.suffix}`);
    if (!actual) continue;
    if (JSON.stringify(actual) !== JSON.stringify(file.identity)) throw new Error('Obsolete conversation cache identity changed during retirement.');
    fs.unlinkSync(`${obsolete}${file.suffix}`);
  }
}
/**
 * A terminal delivery's cleanup is a set of independent obligations. Each one is
 * attempted every time and records its own blocker, so one that waits on a
 * running process never holds back another.
 */
async function cleanupHandoff(journal) {
  assertObservationLease(journal);
  const b = journal.binding;
  const obligations = [
    ['conversation-cache', () => retireConversationCache(journal)],
    ...(!journal.helperFencedAt ? [['helper', async () => { await fenceHelper(journal); save(journal, { helperFencedAt: Date.now() }); }]] : []),
    ...(b.acceptedRelease ? [
      ['previous-app', () => removeTerminalRuntimeBundle(journal, 'previous')],
      ['staging-app', () => removeTerminalRuntimeBundle(journal, 'staging')],
      ['superseded-release', () => disposeSupersededRelease(journal)],
    ] : []),
    ...(b.legacyBridgeSha256 ? [['legacy-bridge', () => removeLegacyBridge(journal)]] : []),
  ];
  const blockers = [];
  for (const [obligation, settle] of obligations) {
    try { await settle(); }
    catch (error) {
      if (error instanceof RuntimeObservationError && ['observer_lost', 'observer_busy'].includes(error.code)) throw error;
      const retryAfter = error.retryAfter ?? (observationPending(error) ? Date.now() + 1000 : null);
      blockers.push({ obligation, reason: error.message, ...(error.processes ? { processes: error.processes } : {}), ...(retryAfter ? { retryAfter } : {}),
        ...(error.expected ? { expected: true } : {}) });
    }
  }
  if (!blockers.length) {
    save(journal, { cleanup: { state: 'complete', completedAt: Date.now() } });
    return { cleanup: 'complete' };
  }
  save(journal, { cleanup: { state: 'pending', attemptedAt: Date.now(), reason: blockers.map(blocker => blocker.reason).join(' '), blockers } });
  return { cleanup: 'pending' };
}

function readVerifiedCleanupInstallation(home) {
  const owner = readBundleOwner({ runtimeDir: homeDirectory(home) });
  const app = owner?.bundleRoot;
  if (owner?.schema !== 'mandible-bundle-owner@1' || !path.isAbsolute(app ?? '')
      || path.normalize(app) !== app || path.extname(app) !== '.app') throw new Error('The current native installation is not owned.');
  const authority = fs.readFileSync(path.join(home, 'config/client-auth/authority-id'), 'utf8').trim();
  if (!authority || owner.installationId !== authority) throw new Error('The current native installation authority differs.');
  const resources = path.join(app, 'Contents/Resources');
  const release = readInstalledRelease(resources);
  if (owner.generation !== release.provenance.commit || owner.sourceDigest !== release.provenance.source_digest) {
    throw new Error('The installed manifest differs from the current native owner.');
  }
  assertInstalledApplicationVerification(resources, owner.verification);
  return owner;
}

function readBundleCleanupJournal(home, file) {
  if (fs.realpathSync(file) !== file || !fs.lstatSync(file).isFile()) throw new Error('Handoff journal is not a canonical file.');
  const raw = validateJournal(JSON.parse(fs.readFileSync(file, 'utf8')));
  const b = raw.binding;
  if (b.home !== home || journalFile(b) !== file) throw new Error('Handoff journal is outside its recorded installation.');
  return readRuntimeHandoff(home, b.requestId, b.executionId);
}

function bundleCleanupIdentity(journal, target, kind, installation) {
  const b = journal.binding;
  if (b.nativeApp !== installation.bundleRoot || b.installationId !== installation.installationId
      || stagedInstallPaths(b)[kind] !== target) throw new Error('Bundle path or authority differs from its handoff.');
  const { prepare, replace } = journal.attempt?.effects ?? {};
  const retired = journal.phase === 'retired' && journal.retirement;
  if (!retired || kind === 'previous') {
    if (journal.phase !== 'complete' || journal.attempt?.state !== 'complete' || !journal.attempt.fence) {
      throw new Error(kind === 'previous' ? 'The handoff has no fenced successful replacement.' : 'The stage has no terminal handoff or verified retirement.');
    }
    const receipt = currentReceipt(journal);
    if (receipt.schema !== 'mandible-runtime-receipt@2' || receipt.installed?.root !== b.nativeApp
        || !sameApplicationRoot(receipt.installed.identity, prepare?.stageIdentity)
        || receipt.approved?.reference !== b.acceptedRelease?.reference
        || !/^[a-f0-9]{64}$/.test(receipt.approved?.packageSha256 ?? '')
        || receipt.approved.packageSha256 !== replace?.packageSha256
        || !replace.completedAt || replace.previous !== stagedInstallPaths(b).previous) {
      throw new Error('The terminal receipt does not prove this bundle exchange.');
    }
  } else {
    const archived = JSON.parse(fs.readFileSync(path.join(path.dirname(journalFile(b)), 'retired-active.json'), 'utf8'));
    if (archived.journal !== journalFile(b) || archived.bindingDigest !== journal.bindingDigest) {
      throw new Error('The retired stage has no matching archived activation owner.');
    }
  }
  if (kind === 'staging' && prepare?.stagePath !== target) throw new Error('The staging app has no exact recorded path.');
  const identity = kind === 'previous' ? b.priorAppIdentity : prepare.stageIdentity;
  if (sameApplicationRoot(identity, installation.verification.identity)) throw new Error('The obsolete path names the current installed app.');
  return identity;
}

function assertSameCleanupInstallation(home, installation) {
  const current = readVerifiedCleanupInstallation(home);
  if (JSON.stringify(current) !== JSON.stringify(installation)) throw new Error('The current native installation changed during disposal.');
  return current;
}

async function removeTerminalRuntimeBundle(journal, kind, readInstall = () => readVerifiedCleanupInstallation(journal.binding.home)) {
  const target = stagedInstallPaths(journal.binding)[kind];
  if (!fs.lstatSync(target, { throwIfNoEntry: false })) return false;
  const installation = readInstall();
  const identity = bundleCleanupIdentity(journal, target, kind, installation);
  await removeObsoleteBundle(journal, kind, target, identity, () => {
    if (JSON.stringify(readInstall()) !== JSON.stringify(installation)) throw new Error('The current native installation changed during disposal.');
  });
  return true;
}

/** Bundle-only disposal leaves archival journals, receipts and hook adoption untouched. */
export async function reconcileTerminalRuntimeBundles(home, { apply = false } = {}) {
  home = path.resolve(home);
  const installation = readVerifiedCleanupInstallation(home);
  const { bundleRoot } = installation;
  const directory = path.dirname(bundleRoot);
  const readInstall = () => {
    if (!apply) return installation;
    const current = assertSameCleanupInstallation(home, installation);
    const lock = readRuntimeHandoffLock(home);
    if (lock) throw new Error(`A runtime handoff still owns installation mutation (${lock.requestId?.slice(0, 8) ?? 'unknown'}).`);
    return current;
  };
  const results = [];
  for (const name of fs.readdirSync(directory).sort()) {
    const match = /^\.Mandible-([A-Za-z0-9_-]+)\.(previous|staging)\.app$/.exec(name);
    if (!match) continue;
    const [, scope, kind] = match;
    const target = path.join(directory, name);
    const file = path.join(homeDirectory(home), 'handoff', scope, 'journal.json');
    const subject = { kind, path: target, journal: file };
    try {
      const journal = readBundleCleanupJournal(home, file);
      const identity = bundleCleanupIdentity(journal, target, kind, installation);
      if (!apply) {
        await inspectObsoleteBundle(journal, kind, target, identity);
        results.push({ ...subject, status: 'eligible' });
        continue;
      }
      const removed = await withRuntimeObservation(journal, async () => {
        const current = readBundleCleanupJournal(home, file);
        if (journalState(current) !== journalState(journal)) throw new Error('Bundle custody changed before cleanup.');
        return removeTerminalRuntimeBundle(current, kind, readInstall);
      });
      results.push({ ...subject, status: removed ? 'removed' : 'gone' });
    } catch (error) {
      results.push({ ...subject, status: 'blocked',
        reason: error.code === 'ENOENT' ? 'Bundle or matching journal disappeared, or the journal is absent.' : error.message,
        ...(error.processes?.length ? { processes: error.processes } : {}) });
    }
  }
  const active = readRuntimeHandoffLock(home);
  return { apply, installation: bundleRoot, active: active ? { requestId: active.requestId, phase: active.phase } : null, results };
}
/**
 * What a pending cleanup waits for: its blockers, with only the blocking
 * processes still alive. A retry can only succeed after this changes.
 */
export function runtimeHandoffCleanupWake(journal) {
  const blockers = journal.cleanup?.state === 'pending' ? journal.cleanup.blockers ?? [] : [];
  if (blockers.some(blocker => blocker.retryAfter && Date.now() >= blocker.retryAfter)) return `due:${randomBytes(8).toString('hex')}`;
  const pids = blockers.flatMap(blocker => blocker.processes ?? []).map(process => process.pid);
  const starts = new Map();
  if (pids.length) {
    const listed = runRuntimeCommand('/bin/ps', ['-p', [...new Set(pids)].join(','), '-o', 'pid=,lstart=']);
    for (const line of listed.stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (match) starts.set(Number(match[1]), match[2].trim());
    }
  }
  const waits = blockers.map(blocker => (blocker.processes
    ? { obligation: blocker.obligation, live: blocker.processes.filter(process => starts.get(process.pid) === process.startedAt).map(process => process.pid) }
    : { obligation: blocker.obligation, reason: blocker.reason }));
  // Every process a blocker waited on has exited, so that blocker has already changed.
  if (waits.some(wait => wait.live?.length === 0)) return `due:${randomBytes(8).toString('hex')}`;
  return hash(JSON.stringify({ helperFenced: Boolean(journal.helperFencedAt), state: journal.cleanup?.state ?? null, conversationCache: conversationCacheTransitionWake(journal), waits }));
}
export async function cleanupRuntimeHandoff(file) {
  const raw = validateJournal(JSON.parse(fs.readFileSync(file, 'utf8')));
  const until = Date.now() + 10_000;
  for (;;) {
    try { return await withRuntimeObservation(raw, async () => {
    const journal = readRuntimeHandoff(raw.binding.home, raw.binding.requestId, raw.binding.executionId);
    const receipt = currentReceipt(journal);
    if (receipt.schema !== 'mandible-runtime-receipt@2' || !journal.attempt.fence
        || !await cleanupAuthority(journal)) throw new Error('Cleanup requires an accepted or superseded terminal delivery.');
    if (journal.cleanup?.state === 'complete') return { cleanup: 'complete' };
    clearOwnPointer(journal);
    return cleanupHandoff(journal);
    }); } catch (error) {
      if (error.code !== 'observer_busy' || Date.now() >= until) throw error;
      await sleep(Math.min(25, until - Date.now()));
    }
  }
}
export async function scheduleRuntimeHandoffCleanup(journal) {
  if (currentReceipt(journal).schema !== 'mandible-runtime-receipt@2' || !journal.attempt.fence
      || !await cleanupAuthority(journal)) throw new Error('Only accepted or superseded terminal delivery cleanup can be scheduled.');
  const resources = installedResourceRoot();
  if (!resources) throw new Error('Cleanup requires the current trusted installed runtime.');
  const release = readInstalledRelease(resources);
  const runtime = releaseFile(resources, release.native.bun, release.layout);
  const helper = releaseFile(resources, 'handoff/helper.mjs', release.layout);
  const log = fs.openSync(path.join(path.dirname(journalFile(journal.binding)), 'cleanup.log'), 'a', 0o600);
  try {
    await runSupervisedCommand(runtime, [helper, 'cleanup', journalFile(journal.binding)], {
      cwd: path.dirname(journalFile(journal.binding)),
      env: installedRuntimeEnvironment(resources, { ...process.env, MANDIBLE_HOME: journal.binding.home }),
      log, timeout: 30_000, graceMs: 250,
    });
    const current = readRuntimeHandoff(journal.binding.home, journal.binding.requestId, journal.binding.executionId);
    if (!current || current.bindingDigest !== journal.bindingDigest || current.attempt?.receiptDigest !== journal.attempt.receiptDigest) throw new Error('Cleanup result no longer belongs to its terminal receipt.');
    currentReceipt(current);
    return current.cleanup?.state === 'complete' ? { cleanup: 'complete' }
      : { cleanup: 'pending', reason: current.cleanup?.reason ?? 'Runtime delivery cleanup remains pending.', wake: runtimeHandoffCleanupWake(current),
          ...(current.cleanup?.blockers?.length && current.cleanup.blockers.every(blocker => blocker.expected) ? { expected: true } : {}) };
  } finally { fs.closeSync(log); }
}
export function runtimeHandoffNeedsAcknowledgment(journal) {
  const active = readRuntimeHandoffLock(journal.binding.home);
  if (!active) return false;
  if (!active.bindingDigest || !active.journalPath) throw new Error('Active delivery ownership is unresolved.');
  if ((active.bindingDigest === journal.bindingDigest) !== (active.journalPath === journalFile(journal.binding))) throw new Error('Active delivery locator changed.');
  return active.bindingDigest === journal.bindingDigest && active.journalPath === journalFile(journal.binding);
}
export async function acknowledgeRuntimeHandoff(binding, options = {}) {
  if (installationOperations.getStore()?.home !== binding.home) throw new Error('Acknowledgment requires its ordered installation and observation ownership.');
  return acknowledgeReceipt(binding, options);
}
async function acknowledgeReceipt(binding, { verifiedReceipt, acceptedReceiptDigest } = {}) {
  const journal = readRuntimeHandoff(binding.home, binding.requestId, binding.executionId);
  assertObservationLease(journal);
  if (!journal || journal.bindingDigest !== bindingDigest(binding)) throw new Error('Acknowledgment binding differs.');
  const receipt = currentReceipt(journal);
  if (receipt.schema !== 'mandible-runtime-receipt@2') assertRuntimeHandoffOwner(journal);
  const digest = hash(JSON.stringify(receipt));
  const verified = verifiedReceipt && verifiedReceipts.get(verifiedReceipt);
  if (await readRuntimeObservationAcceptance(journal) !== 'accepted') throw new Error('Receipt acceptance has not committed.');
  if (verified) {
    if (receipt.schema !== 'mandible-runtime-receipt@2' && verified.token !== observationOwnership(journal) || verified.bindingDigest !== journal.bindingDigest
      || verified.attemptId !== journal.attempt?.id || verified.receiptDigest !== digest) throw new Error('Receipt verification belongs to a different observation.');
    verifiedReceipts.delete(verifiedReceipt);
  } else {
    if (acceptedReceiptDigest !== digest) throw new Error('Receipt acceptance has not committed.');
  }
  if (!journal.attempt?.fence) {
    save(journal, { phase: 'complete', acknowledgedAt: null, drainReady: null });
    await fenceHelper(journal);
    if (journal.attempt) save(journal, { helperFencedAt: Date.now(), attempt: { ...journal.attempt, fence: { fencedAt: Date.now(), reason: 'receipt-accepted' } } });
    else save(journal, { phase: 'acknowledged', acceptedAt: Date.now() });
    clearOwnPointer(journal);
  }
  if (journal.cleanup?.state === 'complete') return { cleanup: 'complete' };
  return cleanupHandoff(journal);
}

/** Close mutation authority while retaining the attempt’s historical outcome. */
export async function closeQuiescentRuntimeHandoff(home, { actor } = {}, { fence: fenceMutator = fenceHelper } = {}) {
  const owner = readRuntimeHandoffLock(home);
  if (!owner) return { outcome: 'none' };
  try {
    {
      const current = readRuntimeHandoffLock(home);
      if (!current) return { outcome: 'none' };
      if (current.bindingDigest !== owner.bindingDigest || current.journalPath !== owner.journalPath) throw new Error('Active owner changed.');
      if (path.dirname(path.dirname(current.journalPath)) !== path.join(homeDirectory(home), 'handoff')) throw new Error('Owner journal is outside this installation.');
      const raw = JSON.parse(fs.readFileSync(current.journalPath, 'utf8'));
      if (raw.bindingDigest !== bindingDigest(raw.binding) || raw.bindingDigest !== current.bindingDigest) throw new Error('Owner binding differs.');
      return await withRuntimeObservation(raw, async () => {
        const journal = readRuntimeHandoff(raw.binding.home, raw.binding.requestId, raw.binding.executionId);
        if (!journal || journal.bindingDigest !== raw.bindingDigest) throw new Error('Owner changed before closure.');
        exactActiveOwner(journal);
        save(journal, { phase: journal.attempt?.state === 'complete' ? 'complete' : 'failed', acknowledgedAt: null, drainReady: null });
        await fenceMutator(journal);
        const fence = { fencedAt: Date.now(), actor, reason: 'successor-publication' };
        save(journal, { phase: journal.attempt?.state === 'complete' ? 'complete' : 'failed', acknowledgedAt: null, drainReady: null, helperFencedAt: Date.now(),
          ...(journal.attempt ? { attempt: { ...journal.attempt, fence } } : { mutationFence: fence }) });
        clearOwnPointer(journal);
        return { outcome: 'released', requestId: journal.binding.requestId, executionId: journal.binding.executionId };
      });
    }
  } catch (error) { return { outcome: 'blocked', reason: `${runtimeHandoffLockRefusal(owner)} ${error.message}` }; }
}

/**
 * Operator retirement of a failed handoff lock. Only the exact failed owner is
 * released. Its journal and logs stay as evidence and the lock itself moves
 * beside them with a retirement record. Owned unused staging is disposable.
 */
export async function retireFailedRuntimeHandoff(home, { bindingDigest: expected, actor, reason }) {
  if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) throw new Error('Retirement requires the exact lock binding digest.');
  if (typeof reason !== 'string' || !reason.trim()) throw new Error('Retirement requires a reason.');
  home = path.resolve(home);
  const file = runtimeHandoffLockFile(home);
  const lock = readRuntimeHandoffLock(home);
  if (!lock) throw new Error('No runtime handoff lock is held.');
  if (lock.bindingDigest !== expected) throw new Error('The held lock has a different binding digest; preserving it.');
  const handoffs = path.join(homeDirectory(home), 'handoff');
  const journalPath = lock.journalPath ? path.resolve(lock.journalPath) : null;
  if (!journalPath || path.dirname(path.dirname(journalPath)) !== handoffs || path.basename(journalPath) !== 'journal.json') throw new Error('The lock does not name a journal of this installation; preserving it.');
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  if (journal?.schema !== 'mandible-runtime-handoff@1' || bindingDigest(journal.binding) !== journal.bindingDigest || journal.bindingDigest !== expected
      || path.resolve(journalFile(journal.binding)) !== journalPath) throw new Error('The owning journal is malformed or differs from the lock; preserving it.');
  if (!['failed', 'verification-pending'].includes(journal.phase)) throw new Error(`Only a failed or idle verification-pending handoff can be retired; this handoff is in phase ${journal.phase}.`);
  if (await observationLockHeld(journal)) throw new Error('Runtime handoff verification is still running; preserving the lock.');
  return withRuntimeObservation(journal, async () => {
    exactActiveOwner(journal);
    if (journalState(JSON.parse(fs.readFileSync(journalPath, 'utf8'))) !== journalState(journal)) throw new Error('Owning journal changed before retirement; preserving it.');
    if (journal.phase === 'verification-pending' || journal.recovery) {
      if (await readRuntimeObservationAcceptance(journal) === 'accepted') throw new Error('Runtime observation acceptance already committed; finish acknowledgment instead of retiring it.');
      exactActiveOwner(journal);
      if (journalState(JSON.parse(fs.readFileSync(journalPath, 'utf8'))) !== journalState(journal)) throw new Error('Owning journal changed during retirement inspection; preserving it.');
    }
    const dir = path.dirname(journalPath);
    const retirementFile = path.join(dir, 'retirement.json');
    const archivedLock = path.join(dir, 'retired-active.json');
    if (fs.existsSync(archivedLock)) throw new Error('Retirement lock archive already exists; preserving it.');
    const finishRetirement = async retirement => {
      assertObservationLease(journal);
      fs.renameSync(file, archivedLock);
      for (const directory of [path.dirname(file), dir]) {
        const fd = fs.openSync(directory, 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      }
      if (!path.isAbsolute(journal.binding.nativeApp ?? '')) return retirement;
      try {
        const retired = readBundleCleanupJournal(home, journalPath);
        return await removeTerminalRuntimeBundle(retired, 'staging')
          ? { ...retirement, stageCleanup: { state: 'complete' } }
          : retirement;
      } catch (error) {
        return { ...retirement, stageCleanup: { state: 'pending', reason: error.message,
          ...(error.processes?.length ? { processes: error.processes } : {}) } };
      }
    };
    const prior = readRuntimeHandoffRetirement(journalPath);
    if (prior) return finishRetirement(prior.retirement);
    // The helper is an exact independently owned job; never bootout a domain.
    const target = `${journal.binding.domain}/${journal.helperLabel}`;
    const loaded = journal.binding.domain && journal.helperLabel ? runRuntimeCommand('/bin/launchctl', ['print', target]) : { status: 1 };
    if (loaded.status === 0) {
      if (JSON.stringify(parseLoadedService(loaded.stdout).argv) !== JSON.stringify([journal.binding.runtime.path, helperPath(journal), 'worker', journalPath])) throw new Error('Helper service definition changed; preserving it.');
      if (/\bpid = \d+/.test(loaded.stdout)) throw new Error('The handoff helper is still running; preserving the lock.');
    }
    await fenceHelper(journal);
    const retirement = { schema: 'mandible-runtime-handoff-retirement@1', bindingDigest: expected,
      requestId: journal.binding.requestId, executionId: journal.binding.executionId,
      failure: journal.failure ?? { phase: journal.phase, error: journal.error ?? null, attempts: journal.attempts, updatedAt: journal.updatedAt },
      journalSha256: fileHash(journalPath), helperBootedOut: loaded.status === 0, actor, reason: reason.trim(), retiredAt: Date.now() };
    assertObservationLease(journal);
    atomic(retirementFile, retirement);
    return finishRetirement(retirement);
  });
}

function saveEffect(journal, name, changes) {
  unchangedJournal(journal);
  const attempt = journal.attempt;
  save(journal, { attempt: { ...attempt, effects: { ...attempt.effects, [name]: { ...attempt.effects[name], ...changes } } } });
}
function archiveAttempt(journal) {
  assertObservationLease(journal);
  const attempt = journal.attempt;
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(attempt.id)) throw new Error('Invalid attempt history identity.');
  const directory = path.join(path.dirname(journalFile(journal.binding)), 'attempts');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${attempt.id}.json`);
  const record = { schema: 'mandible-runtime-attempt-history@1', bindingDigest: journal.bindingDigest, attempt };
  if (fs.existsSync(file)) {
    if (JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8'))) !== JSON.stringify(record)) throw new Error('Attempt history changed.');
  } else atomic(file, record);
}

function stagedActivationBudget(journal, now, waitMs) {
  let committed = attemptCommitted(journal.attempt);
  let until = committed ? now() + committedWindow(journal.attempt, waitMs) : journal.attempt.deadline;
  return { get committed() { return committed; }, get until() { return until; }, commit() {
    if (!committed) { committed = true; until = now() + committedWindow(journal.attempt, waitMs); }
  } };
}

/** Reconcile one already admitted native stage under the current journal and installation leases. */
export async function activateStagedRuntime(journal, { prepare, install = installStagedApplication,
  control = controller, desktop = restoreDesktop, observe = observeActivatedRuntime,
  validateGateway = validatePreparedGateway, validateDaemon = validatePreparedDaemon, context,
  now = runtimeNow, wait = sleep, waitMs = COMMITTED_OBSERVATION_WINDOW_MS, budget = stagedActivationBudget(journal, now, waitMs),
} = {}) {
  exactActiveOwner(journal);
  const { binding: b, attempt, admission } = journal;
  if (!b.nativeApp || attempt?.state !== 'running' || attempt.fence || !journal.bridgeInstalled
      || admission?.attemptId !== attempt.id || admission.publication !== 'published') {
    throw new Error('A staged activation requires an admitted native attempt.');
  }
  const scope = activationOperations.getStore();
  scope.context = context;
  const invokeControl = (journal, operation, currentVerifier, options) => control(journal, operation, currentVerifier, {
    ...options, prepared: scope.prepared, assertHeld: preparedLease(journal), context: scope.context,
  });
  save(journal, { phase: 'preparing', acknowledgedAt: null, drainReady: null });
  return withRuntimeBudget(() => budget.until, async () => {
    let prepared;
    let drained;
    await withPredecessorAdmission(journal, async () => {
      saveEffect(journal, 'prepare', { issuedAt: journal.attempt.effects.prepare?.issuedAt ?? now() });
      const paths = stagedInstallPaths(b);
      const phase = journal.attempt.effects.replace?.completedAt || journal.attempt.effects.replace?.issuedAt
        && !fs.existsSync(paths.staging) && fs.existsSync(paths.previous) ? 'installed' : 'staged';
      prepared = await prepare(b, { until: budget.until, attemptId: journal.attempt.id, assertHeld: preparedLease(journal), phase,
        stageIdentity: journal.attempt.effects.prepare?.stageIdentity,
        onStageCreated: stage => saveEffect(journal, 'prepare', { stageIdentity: stage.identity, stagePath: stage.path }) });
      scope.prepared = prepared;
      if (!prepared.installed && !budget.committed) {
        const gatewayConfig = await validateGateway(b, prepared, { until: budget.until });
        const daemonStartedAt = now();
        const daemon = await validateDaemon(b, prepared, activationDatabase(b), { until: budget.until });
        saveEffect(journal, 'prepare', { gatewayConfig, daemon, daemonStartedAt, daemonValidatedAt: now() });
      }
      saveEffect(journal, 'prepare', { completedAt: now(), packageSha256: prepared.packageSha256 });
      const priorDrain = journal.attempt.effects.drain;
      drained = priorDrain?.completedAt && priorDrain.processes
        && Object.values(priorDrain.processes).every(identity => !identity || startedAt(identity.pid) !== identity.startedAt);
      if (!budget.committed && now() >= budget.until) throw new RuntimeObservationError('admission_expired', 'The update did not reach its drain within its admission; the old version keeps serving.', null, 'pending');
      saveEffect(journal, 'drain', { issuedAt: journal.attempt.effects.drain?.issuedAt ?? now() });
      save(journal, { phase: 'armed', acknowledgedAt: now(),
        drainReady: startedAt(b.oldProcess.pid) === b.oldProcess.startedAt ? drainOwnership(journal) : null });
      if (!prepared.installed && !drained) {
        while (startedAt(b.oldProcess.pid) === b.oldProcess.startedAt) {
          assertObservationLease(journal);
          if (now() >= budget.until) throw new RuntimeObservationError('drain_pending', 'Old daemon has not completed its bounded drain.', null, 'pending');
          await wait(Math.min(25, budget.until - now()));
          unchangedJournal(journal);
        }
      }
      if (!journal.attempt.effects.drain.exitedAt) saveEffect(journal, 'drain', { exitedAt: now() });
      budget.commit();
    });
    if (!prepared.installed && !drained) {
      const stopped = JSON.parse(await invokeControl(journal, 'handoff-remove', false, { until: budget.until }));
      saveEffect(journal, 'drain', { completedAt: now(), ...stopped });
    }
    saveEffect(journal, 'replace', { issuedAt: journal.attempt.effects.replace?.issuedAt ?? now() });
    const installContext = await ownedNativeContext(journal);
    const replaced = await install(b, installContext, { until: budget.until, prepared });
    saveEffect(journal, 'replace', { completedAt: now(), ...replaced });
    saveEffect(journal, 'services', { issuedAt: journal.attempt.effects.services?.issuedAt ?? now() });
    const started = await readControllerEvidence(journal, 'handoff-start', false, { until: budget.until }, invokeControl);
    saveEffect(journal, 'services', { completedAt: now(), processes: started.processes });
    const ready = await readControllerEvidence(journal, 'handoff-verify', false, { until: budget.until, awaitReady: true }, invokeControl);
    scope.startupEpoch ??= ready.process?.startupEpoch;
    saveEffect(journal, 'services', { readyAt: journal.attempt.effects.services.readyAt ?? now() });
    await desktop(journal, scope.startupEpoch);
    return observe(journal, { until: budget.until, control: invokeControl, prepared,
      context: scope.context, assertHeld: preparedLease(journal) });
  });
}

function completeRuntimeReceipt(journal, { packageSha256, ...observation }, desktop, now, recovery) {
  unchangedJournal(journal);
  const completedAt = now();
  const receipt = { ...observation, schema: 'mandible-runtime-receipt@2',
    approved: { reference: journal.binding.acceptedRelease.reference, packageSha256,
      publicationEvidence: journal.binding.publicationEvidence }, bindingDigest: journal.bindingDigest,
    attemptId: journal.attempt.id, desktop, completedAt };
  save(journal, { phase: 'complete', drainReady: null, ...(recovery ? { paintedRecovery: recovery } : {}),
    attempt: { ...journal.attempt, ...(recovery ? { effects: { ...journal.attempt.effects, desktop } } : {}), state: 'complete', completedAt, receipt,
      receiptDigest: hash(JSON.stringify(receipt)), fence: { fencedAt: completedAt, reason: 'terminal-completion' } } });
}

/** Inspect a failed attempt that installed and started its exact services before the desktop receipt was written. */
export async function previewPaintedRuntimeHandoff(journal, {
  guard = () => {}, until = Date.now() + 15_000,
  verifyPublication = publication, prepare = prepareAcceptedApplication,
  inspect = async (binding, options) => (await import('./local-runtime.mjs')).verifyHandoffDefinitions(binding, options),
} = {}) {
  validateJournal(journal);
  const { binding, attempt } = journal;
  const { prepare: staging, drain, replace, services, desktop } = attempt?.effects ?? {};
  if (!binding.acceptedRelease || !binding.desktopWasRunning || attempt?.state !== 'failed'
      || attempt.fence || journal.mutationFence || journal.phase !== 'failed'
      || !drain?.exitedAt || !replace?.completedAt || !services?.readyAt
      || !['backend', 'gateway'].every(role => services.processes?.[role]?.pid && services.processes[role].startedAt)
      || desktop?.kind !== 'replaced' || !Number.isSafeInteger(desktop.issuedAt) || !Number.isSafeInteger(desktop.launchedAt)
      || desktop.launchedAt < desktop.issuedAt || !/^[a-f0-9]{32}$/.test(desktop.token ?? '')
      || !Array.isArray(desktop.prior) || typeof journal.database !== 'string' || activationDatabase(binding) !== path.resolve(journal.database)) {
    throw new Error('Recovery requires a failed installed attempt with captured services and a launched successor desktop.');
  }
  const state = journalState(journal);
  const assertCurrent = () => {
    guard();
    runtimeObservationTimeout(until);
    assertActiveOwnerRecord(journal);
    if (journalState(readJournalFile(binding.home, binding.requestId, binding.executionId)) !== state) {
      throw observationFailure('observation_changed', 'Runtime recovery journal changed.');
    }
  };
  assertCurrent();
  await verifyPublication(journal);
  const prepared = prepare(binding, { until, attemptId: attempt.id, assertHeld: assertCurrent,
    phase: 'installed', stageIdentity: staging?.stageIdentity });
  const application = preparedApplicationContext(prepared, binding);
  const api = await import('./local-runtime.mjs');
  const context = api.createHandoffContext({ home: binding.home, accountHome: binding.accountHome,
    domain: binding.domain, bundleRoot: binding.nativeApp, bundleIdentifier: application.bundleIdentifier });
  const owner = readBundleOwner(context);
  if (!application.installed || desktop.executionSha256 !== desktopExecutionDigest(application.release)
      || owner?.bundleRoot !== application.app || owner.installationId !== binding.installationId
      || owner.acceptedRelease !== binding.acceptedRelease.reference || owner.generation !== application.release.provenance.commit
      || owner.sourceDigest !== application.release.provenance.source_digest
      || owner.verification?.packageSha256 !== application.digest) throw new Error('Installed bundle ownership differs from the approved update.');
  assertInstalledApplicationVerification(application.resources, owner.verification);
  const evidence = await inspect(binding, { context, prepared, assertHeld: assertCurrent, until,
    expectedProcesses: services.processes, expectedServing: true });
  const candidates = desktopIdentities(binding.nativeApp, `${path.basename(path.dirname(journalFile(binding)))}:${desktop.token}`)
    .filter(process => process.installedImage);
  const [successor] = candidates;
  const epoch = evidence.process.startupEpoch;
  const launched = Date.parse(successor?.startedAt);
  if (candidates.length !== 1 || !Number.isFinite(launched) || launched < Math.floor(desktop.issuedAt / 1000) * 1000
      || launched > Date.now() || [desktop.identity, desktop.observed].some(recorded => recorded && !sameDesktopImage(recorded, successor))
      || !replacementPaint(journal, desktop, successor, epoch)) {
    throw new Error('The exact successor desktop has not reported readiness.');
  }
  assertCurrent();
  const observation = { packageSha256: application.digest, installed: { root: application.app, identity: application.identity },
    services: evidence.processes, startup: { epoch, generation: evidence.health.instance.backend_generation,
      database: path.resolve(evidence.health.instance.db_path) }, diagnostics: { daemonLog: evidence.daemonLog } };
  const { size: _size, ...daemonLog } = evidence.daemonLog;
  const liveDigest = hash(JSON.stringify([{ ...observation, diagnostics: { daemonLog } }, successor]));
  const proof = hash(JSON.stringify([state, liveDigest]));
  const predecessors = runningPredecessorDesktops(journal, desktop).map(process => process.pid);
  if (desktop.prior.some(process => startedAt(process.pid) === process.startedAt && !predecessors.includes(process.pid))) {
    throw new Error('A living predecessor desktop could not be qualified for retirement.');
  }
  assertCurrent();
  return { proof, liveDigest, attemptId: attempt.id, observation, successor, predecessors };
}

/** Complete the original painted attempt under its exact installation and observation leases. */
export async function completePaintedRuntimeHandoff(journal, { proof, actor, guard = () => {} }, options = {}) {
  if (!/^[a-f0-9]{64}$/.test(proof ?? '') || !actor?.user_id) throw new Error('Recovery requires a dry-run proof and attributed actor.');
  return withRuntimeObservation(journal, async () => {
    unchangedJournal(journal);
    const until = Date.now() + 15_000;
    return withRuntimeBudget(() => until, async () => {
      const check = () => { guard(); assertObservationLease(journal); exactActiveOwner(journal); };
      const preview = await previewPaintedRuntimeHandoff(journal, { ...options, guard: check, until });
      if (preview.proof !== proof) throw new Error('The installed recovery observations changed after the dry run.');
      check();
      if (!journal.attempt.effects.desktop.identity) {
        saveEffect(journal, 'desktop', { identity: preview.successor, confirmedAt: Date.now() });
      }
      const desktop = journal.attempt.effects.desktop;
      retirePredecessorDesktop(journal, desktop, check);
      while (desktop.prior.some(process => startedAt(process.pid) === process.startedAt)) {
        check();
        await sleep(Math.min(25, runtimeObservationTimeout(until)));
      }
      const observed = await previewPaintedRuntimeHandoff(journal, { ...options, guard: check, until });
      if (observed.liveDigest !== preview.liveDigest || observed.predecessors.length) throw new Error('The running desktop processes changed during recovery.');
      const at = Date.now();
      check();
      completeRuntimeReceipt(journal, observed.observation, { ...desktop, identity: observed.successor, confirmedAt: at, completedAt: at },
        () => at, { actor, at, proof, failedAt: journal.attempt.failedAt, observation: journal.attempt.lastObservation });
      return journal;
    });
  });
}

/**
 * Initial delivery and interrupted delivery reconcile the same observed effects.
 * Before the old daemon has drained, the budget is the attempt deadline and its
 * expiry aborts with the old version serving. After it has drained, the attempt
 * is committed: a pending observation keeps it running for launchd to run this
 * helper again, and each run observes for `waitMs`.
 */
export async function runRuntimeHandoffWorker(file, {
  now = runtimeNow, wait = sleep, control = controller, verifyPublication = publication,
  prepare = prepareAcceptedApplication, install = installAcceptedApplication,
  observe = observeActivatedRuntime, desktop = restoreDesktop, validateGateway = validatePreparedGateway, validateDaemon = validatePreparedDaemon,
  waitMs = COMMITTED_OBSERVATION_WINDOW_MS, actor, context,
} = {}) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  let journal = readJournalFile(raw.binding.home, raw.binding.requestId, raw.binding.executionId);
  if (journal?.attempt?.fence || journal?.mutationFence || journal?.phase === 'retired') return journal;
  journal = validateJournal(journal);
  const execute = () => withRuntimeObservation(journal, async () => {
    const fresh = readRuntimeHandoff(raw.binding.home, raw.binding.requestId, raw.binding.executionId);
    if (!fresh || fresh.bindingDigest !== raw.bindingDigest) throw new Error('Worker binding changed before acquisition.');
    journal = fresh;
    if (journal.attempt?.fence || journal.mutationFence || journal.phase === 'retired') return journal;
    exactActiveOwner(journal);
    if (journal.attempt?.state === 'complete') return journal;
    if (!journal.binding.acceptedRelease) throw new Error('Historical source-build handoffs are evidence only; delivery requires an accepted release.');
    if (commitmentUnsettled(journal.attempt)) {
      const gone = oldProcessGone(journal.binding);
      if (gone) save(journal, { phase: 'verification-pending', attempt: { ...journal.attempt, state: 'running', failedAt: undefined,
        effects: { ...journal.attempt.effects, drain: { ...journal.attempt.effects.drain, exitedAt: now() } } } });
      else if (gone === false) saveEffect(journal, 'drain', { servingAt: now() });
      if (gone !== true) return journal;
    }
    if (!journal.attempt || journal.attempt.state === 'failed') {
      if (!actor) { if (journal.phase === 'armed') save(journal, { phase: 'failed', acknowledgedAt: null, drainReady: null }); return journal; }
      const priorStage = journal.attempt?.effects.prepare;
      const priorReplace = journal.attempt?.effects.replace;
      if (journal.attempt) archiveAttempt(journal);
      const attempt = { id: randomBytes(12).toString('hex'), actor, enteredAt: now(), deadline: now() + ADMISSION_WINDOW_MS, state: 'running',
        effects: { ...(priorStage?.stageIdentity ? { prepare: { stageIdentity: priorStage.stageIdentity, stagePath: priorStage.stagePath } } : {}),
          ...(priorReplace?.issuedAt ? { replace: priorReplace } : {}) } };
      save(journal, { attempt, admission: { attemptId: attempt.id, publication: 'published', recoveryAt: now() }, cleanup: { state: 'pending' } });
    }
    if (journal.admission?.attemptId !== journal.attempt.id || journal.admission.publication !== 'published') {
      save(journal, { phase: 'failed', acknowledgedAt: null, drainReady: null, attempt: { ...journal.attempt, state: 'failed',
        lastObservation: { code: 'admission_missing', reason: 'This attempt has no completed native admission.' } } });
      return journal;
    }
    const budget = stagedActivationBudget(journal, now, waitMs);
    try { await withRuntimeBudget(() => budget.until, async () => {
      if (journal.binding.delivery === 'accepted-release' && (typeof journal.database !== 'string'
        || path.resolve(journal.database) !== activationDatabase(journal.binding))) {
        throw new Error('The signed publication and native service target different ledger databases.');
      }
      await verifyPublication(journal);
      const observation = await activateStagedRuntime(journal, {
        prepare, install, control, desktop, observe, validateGateway, validateDaemon,
        context: context ?? (install === installAcceptedApplication ? undefined : {}), now, wait, budget,
      });
      completeRuntimeReceipt(journal, observation, journal.attempt.effects.desktop ?? { required: false }, now);
    }); } catch (error) {
      assertObservationLease(journal);
      unchangedJournal(journal);
      if (!budget.committed && journal.attempt.effects.drain?.issuedAt && oldProcessGone(journal.binding)) {
        saveEffect(journal, 'drain', { exitedAt: now() });
        budget.commit();
      }
      const pending = observationPending(error) && (budget.committed || now() < budget.until);
      save(journal, { phase: pending ? 'verification-pending' : 'failed', acknowledgedAt: null, drainReady: null, attempt: { ...journal.attempt, state: pending ? 'running' : 'failed',
        lastObservation: pendingMetadata(error), ...(!pending ? { failedAt: now() } : {}),
        ...(pending && budget.committed ? { committedPendingRuns: (journal.attempt.committedPendingRuns ?? 0) + 1 } : {}) } });
    }
    return journal;
  });
  for (;;) {
    try { return await execute(); }
    catch (error) {
      const deadline = attemptCommitted(journal.attempt) ? Infinity : journal.attempt?.deadline ?? journal.deadline;
      if (error.code !== 'observer_busy' || now() >= deadline) throw error;
      await wait(Math.min(25, deadline - now()));
    }
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, file, expected, actor] = process.argv.slice(2);
  (command === 'cleanup-bundles' ? (async () => {
    if (!path.isAbsolute(file ?? '') || expected !== undefined && expected !== '--apply' || actor) {
      throw new Error('Usage: runtime-handoff.mjs cleanup-bundles <absolute-installation-home> [--apply]');
    }
    const result = await reconcileTerminalRuntimeBundles(file, { apply: expected === '--apply' });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  })() : command === 'cleanup' ? cleanupRuntimeHandoff(file).catch(error => { if (error.code !== 'observer_busy') throw error; process.stderr.write(`${error.message}\n`); process.exitCode = 75; }) : ['recovery-start', 'recovery-desktop'].includes(command) ? (command === 'recovery-start' ? startFailedRuntimeHandoff : restoreFailedRuntimeHandoffDesktop)(file, { bindingDigest: expected, actor: JSON.parse(actor) }).then(j => {
    process.stdout.write(`${JSON.stringify({ phase: j.phase, recoveryStart: j.recoveryStart })}\n`);
  }) : command === 'worker' ? runRuntimeHandoffWorker(file).then(j => { if (workerRunsAgain(j)) process.exitCode = 75; }) : command === 'arm' ? armRuntimeHandoff(path.resolve(file || process.cwd())).then(j => {
    if (j) { process.stderr.write(`MANDIBLE_RUNTIME_HANDOFF_PENDING:${j.bindingDigest}\n`); process.exitCode = 75; }
  }) : Promise.reject(new Error('Usage: runtime-handoff.mjs arm <root>|worker <journal>|recovery-start|recovery-desktop <journal> <binding-digest> <actor-json>'))).catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
