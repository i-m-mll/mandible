import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireProcessLock, ProcessLockBusyError, ProcessLockLostError } from './process-lock.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { runRuntimeCommand } from './runtime-observation.mjs';

const ownershipScope = new AsyncLocalStorage();
export function assertLifecycleLockHeld() { ownershipScope.getStore()?.assertHeld(); }

export function processIdentity(pid, { until } = {}) {
  assertLifecycleLockHeld();
  return readProcessIdentity(pid, until);
}
function readProcessIdentity(pid, until) {
  if (!Number.isInteger(pid) || pid <= 1) throw new Error('Invalid owned process PID');
  const result = runRuntimeCommand('/bin/ps', ['-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'command='], { until });
  if (result.status === 1 && !result.stdout.trim()) return null;
  if (result.status !== 0) throw new Error(`Cannot inspect owned process: ${result.stderr}`);
  return result.stdout.trim();
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** An English `lstart`, with the day before or after the month, as the ISO time it is in UTC. Null for any other text. */
export function parseProcessStart(text) {
  const match = /^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) +(?:([A-Z][a-z]{2}) +(\d{1,2})|(\d{1,2}) +([A-Z][a-z]{2})) +(\d{2}:\d{2}:\d{2}) +(\d{4})$/.exec(text);
  if (!match) return null;
  const month = MONTHS.indexOf(match[1] ?? match[4]) + 1;
  const iso = `${match[6]}-${String(month).padStart(2, '0')}-${(match[2] ?? match[3]).padStart(2, '0')}T${match[5]}.000Z`;
  const time = Date.parse(iso);
  return Number.isFinite(time) && new Date(time).toISOString() === iso ? iso : null;
}

/**
 * When a process started, in UTC, and its command, or null when it has ended.
 * Unlike `processIdentity`, it reads the same under every locale and time zone.
 * LC_ALL would override the others, and a C LC_CTYPE escapes non-ASCII paths.
 */
export function observeProcess(pid, { until } = {}) {
  assertLifecycleLockHeld();
  if (!Number.isInteger(pid) || pid <= 1) throw new Error('Invalid owned process PID');
  const { LC_ALL, LANG, ...inherited } = process.env;
  const result = runRuntimeCommand('/bin/ps', ['-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'command='],
    { until, env: { ...inherited, LC_TIME: 'C', LC_CTYPE: 'UTF-8', TZ: 'UTC' } });
  if (result.status === 1 && !result.stdout.trim()) return null;
  if (result.status !== 0) throw new Error(`Cannot inspect owned process: ${result.stderr}`);
  const observed = result.stdout.trim();
  const startedAt = parseProcessStart(observed.slice(0, 24));
  if (!startedAt) throw new Error(`Cannot read when process ${pid} started: ${observed.slice(0, 24)}`);
  return { startedAt, command: observed.slice(24).trim() };
}

const lockPath = root => path.join(path.dirname(path.resolve(root)), `.${path.basename(root)}.lock`);
const busy = (lock, observation) => Object.assign(new ProcessLockBusyError(`Preview lifecycle is locked: ${lock}; owner is live or uncertain`),
  { ownerUnreadable: observation?.ownerUnreadable === true });

function inspectOwnership(lock) {
  let stat;
  try { stat = fs.lstatSync(lock); }
  catch (error) { if (error.code === 'ENOENT') return { state: 'free' }; throw error; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Lifecycle lock is not an owned directory');
  let owner; let bytes;
  try { bytes = fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'); owner = JSON.parse(bytes); }
  catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return { state: 'uncertain', ownerUnreadable: true, stat };
    throw error;
  }
  if (!owner.identity || !Number.isInteger(owner.pid) || owner.pid <= 1) return { state: 'uncertain', ownerUnreadable: true, stat };
  let current;
  try { current = processIdentity(owner.pid); }
  catch { return { state: 'uncertain', stat }; }
  return { state: current === owner.identity ? 'held' : 'stale', owner, bytes, stat };
}

function removeOwnership(lock, observation) {
  const current = fs.lstatSync(lock);
  if (current.dev !== observation.stat.dev || current.ino !== observation.stat.ino
      || fs.readFileSync(path.join(lock, 'owner.json'), 'utf8') !== observation.bytes) throw busy(lock);
  fs.unlinkSync(path.join(lock, 'owner.json'));
  fs.rmdirSync(lock);
}

async function acquireOwnershipGuard(lock, { waitMs = 0, deadOwnerGraceMs, existingOnly } = {}) {
  return acquireProcessLock(`${lock}.process`, { label: 'Lifecycle ownership lock', waitMs, deadOwnerGraceMs, existingOnly });
}

export async function inspectLifecycleLock(root) {
  const lock = lockPath(root);
  let guard;
  try { guard = await acquireOwnershipGuard(lock); }
  catch (error) { if (error.code === 'PROCESS_LOCK_BUSY') return { state: 'held' }; throw error; }
  try { guard.assertHeld(); return inspectOwnership(lock); }
  finally { await guard.release(); }
}

export async function withLifecycleLock(root, operation, { recoverStale = false, deadOwnerGraceMs, lock = lockPath(root), reacquireLost = true, waitMs = 0 } = {}) {
  const ancestor = ownershipScope.getStore();
  const guard = await acquireOwnershipGuard(lock, { deadOwnerGraceMs, waitMs });
  let published;
  let temporary;
  try {
    guard.assertHeld();
    const prior = inspectOwnership(lock);
    if (prior.state === 'stale' && recoverStale) removeOwnership(lock, prior);
    else if (prior.state !== 'free') throw busy(lock, prior);
    const owner = { pid: process.pid, identity: processIdentity(process.pid), token: randomUUID(),
      guardPid: guard.holderPid, guardIdentity: processIdentity(guard.holderPid) };
    if (!owner.identity || !owner.guardIdentity) throw busy(lock);
    temporary = fs.mkdtempSync(`${lock}.publish-`);
    fs.writeFileSync(path.join(temporary, 'owner.json'), JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
    guard.assertHeld();
    fs.renameSync(temporary, lock);
    temporary = null;
    published = { stat: fs.lstatSync(lock), bytes: JSON.stringify(owner) };
    const assertHeld = () => { ancestor?.assertHeld(); guard.assertHeld(); };
    return await ownershipScope.run({ assertHeld }, () => operation(owner.token, assertHeld));
  } finally {
    let lost;
    try {
      try { guard.assertHeld(); } catch (error) { lost = error; }
      if (lost && published && reacquireLost) {
        const cleanup = await acquireOwnershipGuard(lock, { waitMs: 5000 });
        try { cleanup.assertHeld(); removeOwnership(lock, published); }
        finally { await cleanup.release(); }
      } else if (!lost && published) removeOwnership(lock, published);
      if (temporary) fs.rmSync(temporary, { recursive: true });
      if (lost) throw lost;
    } finally { try { await guard.release(); } catch (error) { if (!lost) throw error; } }
  }
}

export async function recoverLifecycleLock(root) {
  const lock = lockPath(root);
  const guard = await acquireOwnershipGuard(lock);
  try {
    guard.assertHeld();
    const prior = inspectOwnership(lock);
    if (prior.state === 'free') return false;
    if (prior.state !== 'stale') throw busy(lock);
    removeOwnership(lock, prior);
    return true;
  } finally { await guard.release(); }
}

function exactLockFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error(`Unexpected lifecycle lock file: ${file}`);
  return stat;
}

/** The caller serializes admission to this lock and confirms that future opens are refused. */
export async function retireLifecycleLock(lock, assertTerminal) {
  const kernel = `${lock}.process`;
  const owner = `${kernel}.owner`;
  const kernelBefore = exactLockFile(kernel);
  const ownerBefore = exactLockFile(owner);
  if (!kernelBefore) {
    if (ownerBefore) throw new Error(`Lifecycle lock owner has no kernel inode: ${owner}`);
    return false;
  }
  const guard = await acquireOwnershipGuard(lock, { existingOnly: true, deadOwnerGraceMs: 0 });
  try {
    guard.assertHeld();
    assertTerminal();
    for (const [file, before] of [[kernel, kernelBefore], [owner, ownerBefore]]) {
      const after = exactLockFile(file);
      if (before?.dev !== after?.dev || before?.ino !== after?.ino) throw busy(lock);
    }
    const prior = inspectOwnership(lock);
    if (prior.state === 'stale') removeOwnership(lock, prior);
    else if (prior.state !== 'free') throw busy(lock, prior);
    const fd = fs.openSync(path.dirname(lock), 'r');
    try {
      if (ownerBefore) fs.unlinkSync(owner);
      fs.fsyncSync(fd);
      fs.unlinkSync(kernel);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    return true;
  } finally { await guard.release(); }
}

/** `waitMs` waits that long for another holder instead of refusing at once. */
export async function withInstallationGatewayLock(home, operation, { waitMs = 0 } = {}) {
  const root = path.join(home, 'config', 'local-sessions', 'gateway');
  const token = process.env.MANDIBLE_GATEWAY_LOCK_TOKEN;
  if (token) {
    const lock = path.join(path.dirname(root), '.gateway.lock', 'owner.json');
    const owner = JSON.parse(fs.readFileSync(lock, 'utf8'));
    let ancestor = process.pid;
    for (let depth = 0; ancestor !== owner.pid && ancestor > 1 && depth < 16; depth++) {
      const parent = runRuntimeCommand('/bin/ps', ['-p', String(ancestor), '-o', 'ppid=']);
      if (parent.status !== 0) throw new Error('Gateway lock delegation ancestry cannot be inspected');
      ancestor = Number(parent.stdout.trim());
    }
    if (owner.token !== token || ancestor !== owner.pid || processIdentity(owner.pid) !== owner.identity) throw new Error('Gateway lock delegation does not match its live owner');
    const assertHeld = () => {
      const current = JSON.parse(fs.readFileSync(lock, 'utf8'));
      if (current.token !== token || !owner.guardPid || !owner.guardIdentity
          || readProcessIdentity(owner.guardPid) !== owner.guardIdentity || readProcessIdentity(owner.pid) !== owner.identity) {
        throw new ProcessLockLostError('Delegated gateway ownership was lost; stopping effects.');
      }
    };
    assertHeld();
    const result = await ownershipScope.run({ assertHeld }, () => operation(token, assertHeld));
    assertHeld();
    return result;
  }
  return withLifecycleLock(root, operation, { recoverStale: true, waitMs });
}
