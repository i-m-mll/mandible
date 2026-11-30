import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withOwnedRunLock, ownedRunIdentityMatches, finalizeOwnedRun, cleanupOwnedRun, inspectRunConsumers, processIdentity, saveOwnedMetadata, recoverOwnedRunDisposition } from './owned-run.mjs';
import { lockBusy, runStorageSlice } from './storage-pass.mjs';

export function recordScratchProcess(metadataFile, child, group = false, pendingReleaseMetadata) {
  if (!child.pid) return;
  const record = { pid: child.pid, identity: processIdentity(child.pid), group };
  if (pendingReleaseMetadata) {
    const release = JSON.parse(fs.readFileSync(pendingReleaseMetadata, 'utf8'));
    if (release.pendingAcceptance) {
      release.pendingAcceptance.processes.push(record);
      saveOwnedMetadata(pendingReleaseMetadata, release);
    }
  }
  const metadata = JSON.parse(fs.readFileSync(metadataFile, 'utf8'));
  metadata.ownership.processes ??= [];
  metadata.ownership.processes.push(record);
  saveOwnedMetadata(metadataFile, metadata);
}

function processesIdle(records) {
  for (const record of records) {
    if (!Number.isSafeInteger(record.pid) || record.pid <= 1) return false;
    const observed = processIdentity(record.pid);
    if (observed !== null && (!record.identity || observed === record.identity)) return false;
    // POSIX never reuses a PID while a group with that ID exists, so a reused leader PID means the recorded group ended.
    if (record.group && observed === null) {
      const result = spawnSync('/bin/ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8', timeout: 1000 });
      if (result.error || result.status !== 0) return false;
      if (result.stdout.split('\n').some(line => { const [pgid, state] = line.trim().split(/\s+/); return Number(pgid) === record.pid && !state?.startsWith('Z'); })) return false;
    }
  }
  return true;
}

export const generatedProcessLog = 'process-groups.jsonl';

export function recordScratchProcessGroup(file, child) {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
  try { fs.writeSync(fd, `${JSON.stringify({ pid: child.pid, identity: processIdentity(child.pid), group: true })}\n`); }
  finally { fs.closeSync(fd); }
}

export function generatedChildrenIdle(run, root = run.root) {
  if (!Array.isArray(run.outputs)) return false;
  const groups = [];
  if (run.outputs.some(output => (typeof output === 'string' ? output : output.path) === generatedProcessLog)) {
    if (!path.isAbsolute(root ?? '')) return false;
    const file = path.join(root, generatedProcessLog);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) return false;
    if (stat) groups.push(...fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)));
  }
  return processesIdle([...(run.processes ?? []), ...groups]);
}

export function generatedOwnerIdle(run, root = run.root) {
  return Boolean(run.processOwner?.identity) && processesIdle([run.processOwner]) && generatedChildrenIdle(run, root);
}
const ownerIdle = generatedOwnerIdle;

/** Reclaim one exact generated run after its producer has exited. */
export async function reconcileGeneratedRun(root, { runId, apply = false, inspect = inspectRunConsumers } = {}) {
  const file = path.join(root, 'metadata.json');
  const reconcile = () => {
    if (!fs.existsSync(root)) return { root, action: 'absent' };
    if (!fs.lstatSync(root).isDirectory() || !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      return { root, action: 'skip', reason: 'unmarked entry' };
    }
    const run = JSON.parse(fs.readFileSync(file, 'utf8')).ownership;
    if ((runId && run?.runId !== runId) || !ownedRunIdentityMatches(root, run) || !run.disposable
        || !run.outputs.every(output => output.kind === 'generated') || run.state === 'investigating') {
      return { root, action: 'skip', reason: 'retained or unknown ownership' };
    }
    if (!ownerIdle(run)) return { root, action: 'skip', reason: 'live or uncertain process lifetime' };
    const consumers = inspect(root);
    if (!consumers.idle) return { root, action: 'skip', reason: consumers.reason };
    if (!apply) return { root, action: 'delete-owned', reason: 'dead disposable process owner' };
    if (run.state !== 'terminal') finalizeOwnedRun(file, { expectedRevision: run.revision, outcome: 'failed', summary: 'Interrupted generated run; owner lifetime ended before finalization.' }, { inspect });
    return { root, ...cleanupOwnedRun(file, { apply: true, inspect }) };
  };
  if (!fs.existsSync(root)) return { root, action: 'absent' };
  if (!fs.existsSync(file)) return { root, action: 'skip', reason: 'unmarked entry' };
  try { return apply ? await withOwnedRunLock(root, reconcile, { recoverStale: true }) : reconcile(); }
  catch (error) { return { root, action: lockBusy(error) ? 'busy' : 'skip', reason: String(error) }; }
}

async function reconcileScratchReceipt(parent, file, { apply, inspect }) {
  try {
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof receipt.root !== 'string' || path.dirname(receipt.root) !== fs.realpathSync(parent)) {
      return [{ file, action: 'skip', reason: 'disposition root is outside generated scratch storage' }];
    }
    const exists = !!fs.lstatSync(receipt.root, { throwIfNoEntry: false });
    if (receipt.cleanup === 'completed' && !exists
        || exists && (!receipt.generatedRecovery || !ownerIdle(receipt.generatedRecovery, receipt.root))) return [];
    const reconcile = () => recoverOwnedRunDisposition(file, { apply, inspect });
    return [apply ? await withOwnedRunLock(receipt.root, reconcile, { recoverStale: true }) : reconcile()];
  } catch (error) {
    // Acceptance settlement removes its own receipts, possibly since this one was listed.
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return [];
    return [{ file, action: lockBusy(error) ? 'busy' : 'cleanup-pending', reason: String(error) }];
  }
}

/** Only explicitly disposable generated runs with a proven dead lifetime can be recovered. */
export function generatedScratchStorage(parent, { apply = false, inspect = inspectRunConsumers } = {}) {
  return { name: `scratch/${path.basename(parent)}`, entries: () => {
    if (!fs.existsSync(parent)) return [];
    const receipts = path.join(parent, '.receipts');
    return [
      ...fs.readdirSync(parent, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
        .map(({ name }) => ({ key: `run/${name}`, reconcile: async () => [await reconcileGeneratedRun(path.join(parent, name), { apply, inspect })] })),
      ...(fs.existsSync(receipts) ? fs.readdirSync(receipts) : []).filter(name => name.endsWith('.json'))
        .map(name => ({ key: `receipt/${name}`, reconcile: () => reconcileScratchReceipt(parent, path.join(receipts, name), { apply, inspect }) })),
    ];
  } };
}

export async function reconcileGeneratedScratch(parent, { until, ...options } = {}) {
  return (await runStorageSlice([generatedScratchStorage(parent, options)], { until })).rows;
}
