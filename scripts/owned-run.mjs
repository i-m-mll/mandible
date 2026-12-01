import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { withLifecycleLock, processIdentity, assertLifecycleLockHeld } from './lifecycle-lock.mjs';
import { runSupervisedCommand } from './process-group-supervisor.mjs';
export { processIdentity, recoverLifecycleLock } from './lifecycle-lock.mjs';

export const OWNED_RUN_SCHEMA = 'mandible-owned-run@1';
export const ACCEPTED_RELEASE_RUN_SCHEMA = 'mandible-accepted-release-run@2';
const isOwnedRunSchema = schema => schema === OWNED_RUN_SCHEMA || schema === ACCEPTED_RELEASE_RUN_SCHEMA;

export function processLifetimeMatches(record, observed) {
  const recorded = record.birth ?? record.processIdentity ?? record.identity;
  if (typeof recorded !== 'string' || recorded.length < 24) return null;
  return record.birth ? observed.slice(0, 24) === record.birth : observed === recorded;
}

/** A stopped record can outlive its PID; missing lifetime evidence remains busy. */
export function processReleaseBlocked(record, stopped = false) {
  if (!record?.pid) return false;
  const observed = processIdentity(record.pid);
  return observed !== null && !(stopped && processLifetimeMatches(record, observed) === false);
}

export async function withOwnedRunLock(root, operation, options) {
  return withLifecycleLock(root, operation, options);
}

export function createOwnedRun({ root, instanceId, project, workUnit, outputs, disposable = false, runId = randomUUID(), processOwned = false, schema = OWNED_RUN_SCHEMA }) {
  if (!instanceId || (!project || !workUnit) && !(processOwned && disposable && outputs.every(output => output.kind === 'generated'))) throw new Error('Owned run requires canonical delivery identities or disposable process ownership');
  if (!/^[a-zA-Z0-9-]+$/.test(runId)) throw new Error('Invalid owned run ID');
  if (!isOwnedRunSchema(schema)) throw new Error('Invalid owned run schema');
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Owned run root must be a canonical directory');
  for (const output of outputs) contained(root, output.path);
  const paths = outputs.map(output => output.path);
  if (new Set(paths).size !== paths.length || paths.some(a => paths.some(b => a !== b && a.startsWith(`${b}${path.sep}`)))) throw new Error('Owned outputs must not overlap');
  return {
    schema, runId, revision: 1,
    root: fs.realpathSync(root), rootIdentity: { dev: stat.dev, ino: stat.ino },
    instanceId, project, workUnit, state: 'creating', disposable,
    processOwner: { pid: process.pid, identity: processIdentity(process.pid) },
    outputs: outputs.map(output => ({ ...output, disposition: 'pending' })),
    cleanup: { state: 'pending', remaining: [] },
  };
}

export function saveOwnedMetadata(file, metadata) {
  saveOwnedBytes(file, `${JSON.stringify(metadata, null, 2)}\n`);
}

export function saveOwnedBytes(file, bytes) {
  assertLifecycleLockHeld();
  const temp = `${file}.partial-${process.pid}`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temp, file);
  const directoryFd = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
}

function readOwnedMetadata(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Owner metadata must be an exact regular file: ${file}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function receiptDirectory(root) {
  const directory = path.join(path.dirname(root), '.receipts');
  fs.mkdirSync(directory, { recursive: true });
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('Compact receipt directory is a symlink');
  return directory;
}

export function inspectRunConsumers(root) {
  const target = fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory() === false ? [root] : ['+D', root];
  const result = spawnSync('lsof', ['-F', 'n', ...target], { encoding: 'utf8', timeout: 5_000 });
  return consumerInspection(result);
}

function consumerInspection(result) {
  if (result.error || ![0, 1].includes(result.status) || result.stderr.trim()) {
    return { idle: false, reason: `open-file inspection failed: ${result.error?.message ?? result.stderr ?? result.status}` };
  }
  const output = result.stdout.trim();
  if (!output) return { idle: true };
  const pids = [...new Set(output.split('\n').filter(line => /^p\d+$/.test(line)).map(line => Number(line.slice(1))))];
  return { idle: false, pids, reason: `owned files have active consumers: ${output.slice(0, 2000)}` };
}

export async function inspectRunConsumersAsync(root) {
  try {
    const result = await runSupervisedCommand('lsof', ['-F', 'n', '+D', root], { capture: true, timeout: 5000, graceMs: 100 });
    return consumerInspection({ ...result, status: result.code, error: result.stdoutTruncated || result.stderrTruncated ? new Error('Consumer observation truncated') : null });
  } catch (error) {
    return consumerInspection({ stdout: error.stdout ?? '', stderr: error.stderr ?? '', status: error.exitCode,
      error: error.exitCode === 1 && error.processGroupSettled && !error.stdoutTruncated && !error.stderrTruncated ? null : error });
  }
}

function contained(root, relative, allowLeafLink = false) {
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).some(part => part === '..' || part === '.')) throw new Error(`Invalid owned path: ${relative}`);
  const resolved = path.resolve(root, relative);
  if (!resolved.startsWith(`${path.resolve(root)}${path.sep}`)) throw new Error(`Owned path escapes root: ${relative}`);
  let ancestor = root;
  for (const part of relative.split(path.sep)) {
    ancestor = path.join(ancestor, part);
    if (fs.existsSync(ancestor) && fs.lstatSync(ancestor).isSymbolicLink() && !(allowLeafLink && ancestor === resolved)) throw new Error(`Owned path is a symlink: ${ancestor}`);
  }
  return resolved;
}

export function ownedRunIdentityMatches(root, run) {
  if (!run) return false;
  const stat = fs.lstatSync(root);
  return stat.isDirectory() && isOwnedRunSchema(run.schema) && run.root === fs.realpathSync(root)
    && !stat.isSymbolicLink() && fs.realpathSync(root) === run.root
    && stat.dev === run.rootIdentity?.dev && stat.ino === run.rootIdentity?.ino;
}

const identityMatches = ownedRunIdentityMatches;

export function ownedRunHandle(metadata) {
  return { root: metadata.ownership.root, runId: metadata.ownership.runId };
}

export function ownedRunReceipt(handle) {
  if (!handle?.runId || !/^[a-zA-Z0-9-]+$/.test(handle.runId)) throw new Error('Exact owned run handle required');
  const file = path.join(path.dirname(path.resolve(handle.root)), '.receipts', `${handle.runId}.json`);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
  const receipt = readOwnedMetadata(file);
  if (receipt.runId !== handle.runId || receipt.root !== path.resolve(handle.root)) throw new Error('Compact receipt identity changed');
  return { ...receipt, receipt: file };
}

export function ownedRunInventory(root, relative, hashBytes = true) {
  const target = contained(root, relative, true);
  let stat;
  try { stat = fs.lstatSync(target); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  if (stat.isSymbolicLink()) return [{ path: relative, kind: 'symlink', link: fs.readlinkSync(target), dev: stat.dev, ino: stat.ino }];
  if (stat.isDirectory()) return [
    ...fs.readdirSync(target).flatMap(child => ownedRunInventory(root, path.join(relative, child), hashBytes)),
    { path: relative, kind: 'directory', dev: stat.dev, ino: stat.ino },
  ];
  if (!stat.isFile()) throw new Error(`Unclassified owned entry: ${target}`);
  return [{ path: relative, kind: 'file', size: stat.size, dev: stat.dev, ino: stat.ino,
    ...(hashBytes ? { sha256: createHash('sha256').update(fs.readFileSync(target)).digest('hex') } : {}) }];
}

function outputDigest(outputs) {
  return createHash('sha256').update(JSON.stringify(outputs)).digest('hex');
}

export function validateOwnedRunFinalization(root, run) {
  if (!run || !identityMatches(root, run)) return { ok: false, reason: 'missing or invalid ownership; manual inspection required' };
  if (run.state !== 'terminal' || !run.receipt || !fs.existsSync(run.receipt)
      || (run.outcome === 'accepted' && !run.converged)) return { ok: false, reason: 'cleanup blocked: unresolved preview material' };
  if (path.resolve(run.receipt) !== path.join(path.dirname(path.resolve(root)), '.receipts', `${run.runId}.json`)) {
    return { ok: false, reason: 'compact outcome path is outside owner receipts' };
  }
  const receipt = readOwnedMetadata(run.receipt);
  if (!validOwnedRunOutcome(run.receipt, receipt) || !matchesOutcomeOwner(run, receipt)
      || receipt.outcome !== run.outcome || receipt.manifestDigest !== outputDigest(run.outputs)) {
    return { ok: false, reason: 'compact outcome does not match owner' };
  }
  return { ok: true, receipt };
}

function verifyTransfer(root, manifest, destination) {
  if (!destination || fs.realpathSync(destination) === fs.realpathSync(root) || fs.realpathSync(destination).startsWith(`${fs.realpathSync(root)}${path.sep}`)) throw new Error('Transfer destination must be outside the cleanup root');
  for (const file of manifest.filter(file => file.kind !== 'directory')) {
    const target = contained(path.resolve(destination), file.path, file.kind === 'symlink');
    if (file.kind === 'symlink') {
      if (!fs.lstatSync(target).isSymbolicLink() || fs.readlinkSync(target) !== file.link) throw new Error(`Transferred link not verified: ${file.path}`);
    } else if (!fs.existsSync(target) || createHash('sha256').update(fs.readFileSync(target)).digest('hex') !== file.sha256) throw new Error(`Transferred bytes not verified: ${file.path}`);
  }
}

export function finalizeOwnedRun(metadataFile, { expectedRevision, outcome, converged = false, disposition, destination, summary, reviewBy, transferReference }, { inspect = inspectRunConsumers } = {}) {
  const metadata = readOwnedMetadata(metadataFile);
  const run = metadata.ownership;
  const root = path.dirname(metadataFile);
  if (!run || !identityMatches(root, run) || run.revision !== expectedRevision) throw new Error('Owned run identity or revision changed');
  if (outcome === 'investigating') {
    const deadline = Date.parse(reviewBy);
    if (!summary?.trim() || !Number.isFinite(deadline) || deadline <= Date.now() || deadline > Date.now() + 7 * 86400000 || run.state === 'terminal') throw new Error('Investigation requires a named need and review within seven days before acceptance');
    const priorState = run.investigation?.priorState ?? run.state;
    run.state = 'investigating';
    run.investigation = { owner: run.workUnit ?? `process:${run.processOwner?.pid}`, reviewBy: deadline, summary,
      priorState };
    run.revision += 1;
    saveOwnedMetadata(metadataFile, metadata);
    return metadata;
  }
  if (!['accepted', 'assessed', 'failed', 'abandoned'].includes(outcome) || !summary?.trim()) throw new Error('Finalization requires a terminal outcome and compact summary');
  if (outcome === 'accepted' && !converged) throw new Error('Accepted cleanup requires completed convergence');
  if (run.state === 'terminal' && run.outputs.every(output => output.disposition === 'disposable')) throw new Error('Run already finalized; retry cleanup instead');
  const disposableGenerated = run.disposable && run.outputs.every(output => output.kind === 'generated');
  if (!disposableGenerated) {
    const consumers = inspect(root);
    if (!consumers.idle) throw new Error(consumers.reason);
  }
  const outputs = run.outputs.map(output => {
    const manifest = disposableGenerated ? [] : ownedRunInventory(root, output.path, output.kind === 'interactive');
    if (output.kind === 'interactive' && manifest.length) {
      if (disposition === 'transferred') {
        if (!transferReference?.trim()) throw new Error('Transfer requires the established accepted output reference');
        verifyTransfer(root, manifest, destination);
      } else if (disposition !== 'discard' && !run.disposable) {
        throw new Error('cleanup blocked: unresolved preview material; transfer exact bytes or explicitly discard');
      }
    }
    return { ...output, disposition: 'disposable', manifest };
  });
  const receiptDir = receiptDirectory(root);
  const receipt = path.join(receiptDir, `${run.runId}.json`);
  const result = { schema: run.schema, runId: run.runId, instanceId: run.instanceId,
    root: run.root, rootIdentity: run.rootIdentity, branch: metadata.branch, worktree: metadata.worktree,
    lifecycle: run.lifecycle, consumers: run.consumers, acquisition: run.acquisition, source: run.source,
    project: run.project, workUnit: run.workUnit, outcome, converged, disposition: disposition ?? 'disposable-fixture',
    destination: destination ? path.resolve(destination) : null, transferReference: transferReference ?? null, summary, finalizedAt: new Date().toISOString(),
    cleanup: 'pending', manifestDigest: outputDigest(outputs),
    ...(disposableGenerated ? { generatedRecovery: { processOwner: run.processOwner, processes: run.processes, outputs: outputs.map(output => output.path) } } : {}),
    apparentBytes: outputs.flatMap(output => output.manifest).reduce((total, file) => total + (file.size ?? 0), 0) };
  saveOwnedMetadata(receipt, result);
  metadata.ownership = { ...run, revision: run.revision + 1, state: 'terminal', outcome, converged, outputs, receipt,
    cleanup: { state: 'pending', remaining: outputs.flatMap(output => output.manifest.map(file => file.path)) } };
  saveOwnedMetadata(metadataFile, metadata);
  return metadata;
}

function rootStat(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function beginCleanup(file, receipt) {
  if (receipt.cleanup !== 'pending') saveOwnedMetadata(file, { ...receipt, cleanup: 'pending' });
}

function publishCleanup(file, receipt, remaining, details = {}) {
  const { reason: _previousFailure, receipt: _file, ...outcome } = receipt;
  if (!remaining.length) {
    if (rootStat(receipt.root)) throw new Error('Owned run root remains before cleanup completion.');
    const directory = fs.openSync(path.dirname(receipt.root), 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  }
  saveOwnedMetadata(file, { ...outcome, ...details, cleanup: remaining.length ? 'pending' : 'completed', remaining });
}

function removeOwnedRoot(root, metadataFile) {
  if (metadataFile) fs.unlinkSync(metadataFile);
  fs.rmdirSync(root);
}

function validOwnedRunOutcome(file, receipt) {
  return isOwnedRunSchema(receipt.schema) && typeof receipt.root === 'string' && path.resolve(receipt.root) === receipt.root
    && /^[a-zA-Z0-9-]+$/.test(receipt.runId ?? '') && fs.realpathSync(file) === path.join(path.dirname(receipt.root), '.receipts', `${receipt.runId}.json`)
    && ['accepted', 'assessed', 'failed', 'abandoned'].includes(receipt.outcome) && (receipt.outcome !== 'accepted' || receipt.converged === true)
    && ['pending', 'completed'].includes(receipt.cleanup) && /^[a-f0-9]{64}$/.test(receipt.manifestDigest ?? '')
    && Number.isSafeInteger(receipt.rootIdentity?.dev) && Number.isSafeInteger(receipt.rootIdentity?.ino);
}

function matchesOutcomeOwner(run, receipt) {
  return run?.runId === receipt.runId && run.schema === receipt.schema && run.root === receipt.root
    && run.instanceId === receipt.instanceId && run.project === receipt.project && run.workUnit === receipt.workUnit
    && run.rootIdentity?.dev === receipt.rootIdentity.dev && run.rootIdentity?.ino === receipt.rootIdentity.ino;
}

/** Recover a durable disposition after interruption without relying on older metadata. */
export function recoverOwnedRunDisposition(file, { apply = false, inspect = inspectRunConsumers } = {}) {
  const receipt = readOwnedMetadata(file);
  if (!validOwnedRunOutcome(file, receipt)) return { action: 'skip', reason: 'no exact terminal disposition authority' };
  const root = receipt.root;
  if (!rootStat(root)) {
    if (apply && receipt.cleanup !== 'completed') publishCleanup(file, receipt, []);
    return { action: 'disposed', reason: 'root removed; external outcome retained' };
  }
  if (!identityMatches(root, receipt)) return { action: 'skip', reason: 'root identity changed; explicit recovery required' };
  const candidate = path.join(root, 'metadata.json');
  const metadataFile = rootStat(candidate) ? candidate : null;
  const recovery = receipt.generatedRecovery;
  if (metadataFile) {
    const { ownership } = readOwnedMetadata(metadataFile);
    if (!matchesOutcomeOwner(ownership, receipt)) return { action: 'skip', reason: 'metadata disagrees with the terminal outcome' };
    if (ownership.state === 'terminal') return cleanupOwnedRun(metadataFile, { apply, inspect });
    if (ownership.state !== 'creating' || !ownership.disposable || !recovery
        || !ownership.outputs.every(output => output.kind === 'generated')
        || outputDigest(ownership.outputs.map(output => ({ ...output, disposition: 'disposable', manifest: [] }))) !== receipt.manifestDigest
        || JSON.stringify(ownership.outputs.map(output => output.path)) !== JSON.stringify(recovery.outputs)) {
      return { action: 'skip', reason: 'unresolved owner metadata requires explicit recovery' };
    }
  }
  if (recovery && (!Array.isArray(recovery.outputs) || !recovery.outputs.length)) {
    return { action: 'skip', reason: 'invalid generated recovery inventory' };
  }
  const paths = recovery?.outputs.map(relative => contained(root, relative, true)) ?? [];
  if (!recovery && fs.readdirSync(root).length) {
    return { action: 'skip', reason: 'inventoried root still has entries without terminal metadata' };
  }
  const consumers = inspect(root);
  if (!consumers.idle) return { action: 'skip', reason: consumers.reason };
  if (!apply) return { action: 'delete-owned', reason: 'external disposition owns interrupted deletion' };
  beginCleanup(file, receipt);
  for (const owned of paths) fs.rmSync(owned, { recursive: true, force: true });
  const remaining = fs.readdirSync(root).filter(name => !metadataFile || name !== path.basename(metadataFile));
  if (!remaining.length) removeOwnedRoot(root, metadataFile);
  publishCleanup(file, receipt, remaining);
  return { action: remaining.length ? 'cleanup-pending' : 'delete-owned', remaining, receipt: file };
}

export function cleanupOwnedRun(metadataFile, { apply = false, inspect = inspectRunConsumers } = {}) {
  const root = path.dirname(metadataFile);
  let metadata = readOwnedMetadata(metadataFile);
  let run = metadata.ownership;
  const blocked = reason => ({ action: 'skip', reason, bytes: 0, reclaimedBytes: 0 });
  if (!run || !identityMatches(root, run)) return blocked('missing or invalid ownership; manual inspection required');
  if (run.state === 'investigating') {
    return blocked(`investigation owned by ${run.investigation.owner}; explicit release required; review by ${new Date(run.investigation.reviewBy).toISOString()}`);
  }
  const finalization = validateOwnedRunFinalization(root, run);
  if (!finalization.ok) return blocked(finalization.reason);
  const { receipt } = finalization;
  const consumers = inspect(root);
  if (!consumers.idle) return blocked(consumers.reason);
  if (run.disposable && run.outputs.every(output => output.kind === 'generated' && output.disposition === 'disposable')) {
    if (!apply) return { action: 'delete-owned', reason: 'terminal disposable generated run may be removed', bytes: null, reclaimedBytes: null };
    if (!identityMatches(root, run) || readOwnedMetadata(metadataFile).ownership.revision !== run.revision) return blocked('owned root or metadata revision changed');
    try {
      beginCleanup(run.receipt, receipt);
      for (const output of run.outputs) fs.rmSync(contained(root, output.path, true), { recursive: true, force: true });
      const extras = fs.readdirSync(root).filter(name => name !== path.basename(metadataFile));
      if (!extras.length) removeOwnedRoot(root, metadataFile);
      publishCleanup(run.receipt, receipt, extras, { physicalRecovery: 'not measured' });
      return { action: 'delete-owned', reason: extras.length ? 'unknown entries preserved' : 'terminal disposable generated run removed', bytes: null, reclaimedBytes: null, remaining: extras, receipt: run.receipt };
    } catch (error) {
      saveOwnedMetadata(run.receipt, { ...receipt, cleanup: 'pending', reason: String(error) });
      return { action: 'cleanup-pending', reason: String(error), bytes: null, reclaimedBytes: null, receipt: run.receipt };
    }
  }
  if (receipt.disposition === 'transferred') {
    for (const output of run.outputs.filter(output => output.kind === 'interactive')) verifyTransfer(root, output.manifest, receipt.destination);
  }
  const files = run.outputs.flatMap(output => {
    if (output.disposition === 'pending' && output.kind === 'interactive') return [];
    if (output.disposition !== 'disposable' || !Array.isArray(output.manifest)) throw new Error('Output disposition is not proven');
    return output.manifest;
  });
  let bytes = 0;
  const remaining = [];
  for (const file of files) {
    const target = contained(root, file.path, file.kind === 'symlink');
    let stat;
    try { stat = fs.lstatSync(target); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (stat.dev !== file.dev || stat.ino !== file.ino
      || (file.kind === 'directory' && !stat.isDirectory())
      || (file.kind === 'symlink' && (!stat.isSymbolicLink() || fs.readlinkSync(target) !== file.link))
      || (file.kind === 'file' && (!stat.isFile() || stat.size !== file.size || (file.sha256 && createHash('sha256').update(fs.readFileSync(target)).digest('hex') !== file.sha256)))) {
      return blocked(`owned bytes changed after disposition: ${file.path}`);
    }
    remaining.push(file);
    bytes += file.size ?? 0;
  }
  if (!apply) return { action: 'delete-owned', reason: 'terminal bytes have verified disposition and saved outcome', bytes, reclaimedBytes: 0 };
  if (readOwnedMetadata(metadataFile).ownership.revision !== run.revision) return blocked('metadata revision changed');
  let reclaimedBytes = 0;
  try {
    beginCleanup(run.receipt, receipt);
    for (const file of remaining) {
      const target = contained(root, file.path, file.kind === 'symlink');
      if (file.kind === 'directory') {
        if (fs.readdirSync(target).length === 0) fs.rmdirSync(target);
      } else { fs.unlinkSync(target); reclaimedBytes += file.size ?? 0; }
    }
    const extras = fs.readdirSync(root).filter(name => name !== path.basename(metadataFile));
    if (extras.length) {
      run.cleanup = { state: 'pending', remaining: extras };
      run.revision += 1;
      saveOwnedMetadata(metadataFile, metadata);
    } else removeOwnedRoot(root, metadataFile);
    publishCleanup(run.receipt, receipt, extras, { unlinkedApparentBytes: (receipt.unlinkedApparentBytes ?? 0) + reclaimedBytes, physicalRecovery: 'not measured' });
    return { action: 'delete-owned', reason: extras.length ? 'unknown entries preserved; owner action required' : 'owned intermediates removed; compact receipt retained', bytes, reclaimedBytes, remaining: extras, receipt: run.receipt };
  } catch (error) {
    const surviving = files.filter(file => rootStat(path.join(root, file.path))).map(file => file.path);
    saveOwnedMetadata(run.receipt, { ...receipt, cleanup: 'pending', reason: String(error), remaining: surviving, unlinkedApparentBytes: (receipt.unlinkedApparentBytes ?? 0) + reclaimedBytes });
    return { action: 'cleanup-pending', reason: String(error), bytes, reclaimedBytes, remaining: surviving };
  }
}
