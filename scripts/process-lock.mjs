import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { runRuntimeCommand } from './runtime-observation.mjs';

/** How long to look for the owner record of a live holder, which is written just after its lock is taken. */
const IDENTIFY_MS = 500;

/**
 * `hold` is the hold that refused the lock, `{ id, lock, pid }`, or null when
 * no readable owner record identifies it. Its `id` is new each time the lock is
 * taken, so it tells apart two holds by one process.
 */
export class ProcessLockBusyError extends Error {
  constructor(message, hold) { super(message); this.code = 'PROCESS_LOCK_BUSY'; this.hold = hold; }
}
export class ProcessLockLostError extends Error {
  constructor(message) { super(message); this.code = 'PROCESS_LOCK_LOST'; }
}

function readOwner(file) {
  let owner;
  try { owner = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
  return [owner?.pid, owner?.holderPid].every(pid => Number.isInteger(pid) && pid > 1) && typeof owner.hold === 'string' ? owner : null;
}

function ownerDead(owner) {
  if (!owner) return false;
  try { process.kill(owner.pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

/**
 * The kernel lock lasts exactly as long as its `lockf` process, whose command
 * carries the hold's ID. So if `owner` was read before an attempt that found
 * the lock busy, and its holder still runs after it, that hold is the one the
 * attempt met.
 */
function holderRuns(owner) {
  if (!owner) return false;
  try { return runRuntimeCommand('/bin/ps', ['-ww', '-p', String(owner.holderPid), '-o', 'command=']).stdout.trim().endsWith(` ${owner.hold}`); }
  catch { return false; }
}

async function startLockHolder(lockFile, label, existingOnly, hold) {
  const source = "printf 'LOCKED\\n'; while IFS= read -r line; do :; done";
  // Workload group cancellation must leave the lease alive until its owner closes stdin.
  const flags = existingOnly ? ['-n'] : [];
  const holder = spawn('/usr/bin/lockf', ['-t', '0', '-k', ...flags, lockFile, '/bin/sh', '-c', source, hold], { detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let diagnostic = '';
  holder.stderr.on('data', chunk => { diagnostic = `${diagnostic}${chunk}`.slice(-4000); });
  const busy = await new Promise((resolve, reject) => {
    let output = '';
    const timeout = setTimeout(() => reject(new Error(`${label} did not become ready.`)), 5000);
    holder.stdout.on('data', chunk => { output += chunk; if (output.includes('LOCKED\n')) { clearTimeout(timeout); resolve(false); } });
    holder.once('exit', code => {
      clearTimeout(timeout);
      if (code === 75) resolve(true);
      else reject(new Error(`${label} failed: ${diagnostic.trim()}`));
    });
    holder.once('error', error => { clearTimeout(timeout); reject(error); });
  }).catch(error => { holder.stdin.end(); holder.kill('SIGTERM'); throw error; });
  return { holder, busy, diagnostic: () => diagnostic };
}

/** Kernel ownership follows the holder's stdin lifetime; the stable lock inode is never removed. */
export async function acquireProcessLock(lockFile, { ownerFile = `${lockFile}.owner`, label = 'Process-lifetime lock', deadOwnerGraceMs = 2000, waitMs = 0, existingOnly = false } = {}) {
  if (process.platform !== 'darwin') throw new Error(`${label} requires macOS.`);
  if (!existingOnly) fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  try {
    const stat = fs.lstatSync(lockFile);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${label} is not a regular file: ${lockFile}`);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const started = performance.now();
  const hold = randomUUID();
  let owner;
  let attempt;
  for (;;) {
    owner = readOwner(ownerFile);
    attempt = await startLockHolder(lockFile, label, existingOnly, hold);
    if (!attempt.busy) break;
    const elapsed = performance.now() - started;
    if (elapsed >= waitMs && !(elapsed < deadOwnerGraceMs && ownerDead(owner))) {
      const identified = holderRuns(owner);
      if (identified || elapsed >= IDENTIFY_MS) {
        throw new ProcessLockBusyError(`${label} is already in progress ${identified ? `in process ${owner.pid}` : 'or the macOS lock failed; no owner record identifies a holder'}: ${lockFile} ${attempt.diagnostic().trim()}`,
          identified ? { id: owner.hold, lock: lockFile, pid: owner.pid } : null);
      }
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const { holder, diagnostic } = attempt;
  try {
    if (!existingOnly) fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, holderPid: holder.pid, hold }), { mode: 0o600 });
    return {
      hold,
      holderPid: holder.pid,
      assertHeld: () => { if (holder.exitCode !== null || holder.signalCode !== null) throw new ProcessLockLostError(`${label} was lost; stopping effects.`); },
      release: async () => {
        holder.stdin.end();
        let timer;
        try {
          if (holder.exitCode === null && holder.signalCode === null) await Promise.race([new Promise(resolve => holder.once('exit', resolve)), new Promise(resolve => { timer = setTimeout(resolve, 2000); })]);
        } finally { clearTimeout(timer); }
        if (holder.exitCode === null && holder.signalCode === null) { holder.kill('SIGKILL'); throw new Error(`${label} holder did not exit; it was terminated.`); }
        if (holder.exitCode !== 0) throw new ProcessLockLostError(`${label} holder failed: ${diagnostic().trim()}`);
      },
    };
  } catch (error) { holder.stdin.end(); holder.kill('SIGTERM'); throw error; }
}
