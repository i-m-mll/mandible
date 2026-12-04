import fs from 'node:fs';
import path from 'node:path';
import { acquireProcessLock } from './process-lock.mjs';
import { retireLifecycleLock } from './lifecycle-lock.mjs';
import { withOwnedRunLock } from './owned-run.mjs';

const exists = file => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;

/** A busy lock's error says only that one is held, so whoever takes the lock names it. */
export function nameBusyLock(error, name) {
  if (error?.code === 'PROCESS_LOCK_BUSY') error.message = `${name}: ${error.message}`;
  return error;
}

/** Serializes opening a root's lock file against unlinking it, so two holders never lock different inodes of one path. */
const acquireNamespace = (directory, waitMs = 10_000) => acquireProcessLock(path.join(directory, '.lock-namespace'), { label: 'Preview lock namespace', waitMs })
  .catch(error => { throw nameBusyLock(error, `Lock namespace guard of ${directory}`); });

/**
 * Run `operation` holding the lock-namespace guard of `directory`, which every
 * preview operation takes before its own lock: no lock file appears or goes
 * meanwhile. A held guard rejects with code `PROCESS_LOCK_BUSY` after `waitMs`.
 */
export async function withLockNamespace(directory, operation, { waitMs = 0 } = {}) {
  const namespace = await acquireNamespace(directory, waitMs);
  try { return await operation(namespace.assertHeld); }
  finally { await namespace.release(); }
}

/**
 * Run `operation` under the lifecycle lock of a preview or native preview root.
 * A live holder is never waited for: the call rejects with code
 * `PROCESS_LOCK_BUSY`. The lock ends with its process; `deadOwnerGraceMs` bounds
 * the wait for the kernel to release the lock of a process that has just died.
 * The lock files are removed on release when the root does not exist.
 */
export async function withPreviewLock(root, operation, { deadOwnerGraceMs } = {}) {
  const target = path.resolve(root);
  const directory = path.dirname(target);
  const lock = path.join(directory, `.${path.basename(target)}.lock`);
  const namespace = await acquireNamespace(directory);
  let ownsNamespace = true;
  const releaseNamespace = async () => {
    if (!ownsNamespace) return;
    ownsNamespace = false;
    await namespace.release();
  };
  let entered = false;
  try {
    return await withOwnedRunLock(target, async (_token, assertHeld) => {
      entered = true;
      await releaseNamespace();
      assertHeld();
      return operation();
    }, { recoverStale: true, deadOwnerGraceMs, lock, reacquireLost: false });
  } catch (error) {
    throw entered ? error : nameBusyLock(error, `Lock of ${target}`);
  } finally {
    await releaseNamespace();
    await retireAbsent(target, lock);
  }
}

/** Remove the lock files of a root that does not exist. A held guard or lock leaves them to the next operation on the name, which retires them when it ends. */
async function retireAbsent(root, lock) {
  if (exists(root) || !exists(`${lock}.process`)) return;
  let namespace = null;
  try {
    namespace = await acquireNamespace(path.dirname(root), 0);
    await retireLifecycleLock(lock, () => {
      namespace.assertHeld();
      if (exists(root)) throw new Error(`Preview root appeared during lock retirement: ${root}`);
    });
  } catch (error) {
    if (error.code !== 'PROCESS_LOCK_BUSY') throw error;
  } finally { await namespace?.release(); }
}
