import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readImmutableAcceptedRelease, acceptedReleaseDisposition, acceptedReleaseFilesystemReferences, disposeAcceptedRelease, readHandoffRoots } from './accepted-release.mjs';
import { ownedRunReceipt, recoverOwnedRunDisposition, ownedRunIdentityMatches, inspectRunConsumers, saveOwnedMetadata, finalizeOwnedRun, cleanupOwnedRun } from './owned-run.mjs';
import { withInstallationGatewayLock } from './lifecycle-lock.mjs';
import { acceptedReleaseHome, retireAcceptedReleaseRunLock, withAcceptedReleaseRunLock } from './accepted-release-lock.mjs';
import { ACCEPTED_RELEASE_DIRECTORY, VERSIONED_RELEASE_DIRECTORY } from './accepted-release-storage.mjs';
import { generatedOwnerIdle } from './generated-scratch.mjs';
import { failedRow, runStorageSlice } from './storage-pass.mjs';
import { acceptanceScratchPath, clearAcceptanceScratchRecords } from './acceptance-workspace.mjs';
import { runSupervisedCommand } from './process-group-supervisor.mjs';
import { fileURLToPath } from 'node:url';
import { requestCanRepeatExecution, requestHasRetryableStatus } from '../src/request-retry.ts';
import { findRuntimeDeliveryIntents, runtimePublicationSelectsRelease } from '../src/runtime-handoff-proof.ts';
import { MANDIBLE_REBUILD_HOOK_ID } from '../src/runtime-build-scope.ts';
import { readRuntimeHandoffRetirement } from './runtime-handoff-lock.mjs';
import { ledgerRequestNames } from './ledger-request-names.mjs';

function producerAuthority(producer) {
  const file = path.join(producer.scratchRoot, 'metadata.json');
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')).ownership;
  const recovery = ownedRunReceipt({ root: producer.scratchRoot, runId: producer.runId })?.generatedRecovery;
  return recovery && { ...recovery, root: producer.scratchRoot };
}

function producerOwners(metadata) {
  const { ownership, pendingAcceptance } = metadata;
  const owners = [];
  if (pendingAcceptance || ownership?.processOwner || ownership?.processes?.length) {
    const run = pendingAcceptance?.processes
      ? { ...ownership, processes: [...(ownership.processes ?? []), ...pendingAcceptance.processes] } : ownership;
    owners.push({ run, reason: 'acceptance producer lifetime live or uncertain' });
  }
  // A seal is published only after acceptance's child processes have settled.
  // A missing scratch root supplies no additional consumer to observe.
  if (pendingAcceptance && !pendingAcceptance.processes) {
    const root = pendingAcceptance.scratchRoot;
    if (!path.isAbsolute(root ?? '')) throw new Error('Acceptance scratch locator is invalid.');
    const entry = fs.lstatSync(root, { throwIfNoEntry: false });
    if (entry) owners.push({ run: entry.isDirectory() ? producerAuthority(pendingAcceptance) : null,
      reason: 'acceptance consumers live or uncertain' });
  }
  return owners;
}

export function acceptedReleaseProducerReferences(metadata) {
  return producerOwners(metadata).filter(({ run }) => !run || !generatedOwnerIdle(run)).map(({ reason }) => reason);
}

export async function acceptedReleaseProducerReferencesAsync(metadata) {
  const { root, processOwner, processes, outputs } = metadata.ownership;
  const input = { pendingAcceptance: metadata.pendingAcceptance, ownership: { root, processOwner, processes,
    outputs: outputs?.map(output => output.path) } };
  const { stdout, stdoutTruncated } = await runSupervisedCommand(process.execPath, ['--no-install',
    fileURLToPath(new URL('./generated-owner-observation.mjs', import.meta.url)), JSON.stringify(input)], { capture: true, timeout: 5000, graceMs: 100 });
  if (stdoutTruncated) throw new Error('Producer lifetime observation truncated');
  const reasons = JSON.parse(stdout).references;
  if (!Array.isArray(reasons) || reasons.some(reason => typeof reason !== 'string')) throw new Error('Invalid producer reference observation');
  return reasons;
}

async function reconcilePending(db, home, root, apply, acceptanceCache) {
  const file = path.join(root, 'metadata.json');
  const inspect = () => {
    const metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
    const run = metadata.ownership;
    const producer = metadata.pendingAcceptance;
    if (!ownedRunIdentityMatches(root, run) || !producer?.recordId) return { reasons: ['unknown pending custody'] };
    const durableProcesses = producer.processes;
    if (!generatedOwnerIdle(durableProcesses ? { ...run, processes: durableProcesses } : run)) {
      return { reasons: ['pending producer live or uncertain'] };
    }
    const scratch = durableProcesses ? null : producerAuthority(producer);
    if (!durableProcesses && (!scratch || !generatedOwnerIdle(scratch))) return { reasons: ['producer consumers live or uncertain'] };
    const sealed = path.join(path.dirname(root), '.receipts', `${run.runId}-accepted-release.json`);
    if (fs.existsSync(sealed)) return { reasons: ['sealed package belongs to accepted reconciliation'] };
    const names = ledgerRequestNames(db);
    const row = db.prepare(`SELECT status, ${names.request_id} AS request_id FROM ${names.request_candidate_acceptances} WHERE id = ?`).get(producer.recordId);
    if (!row || row.request_id !== producer.requestId || row.status !== 'failed') return { reasons: ['acceptance outcome unresolved'] };
    const consumers = inspectRunConsumers(root);
    if (!consumers.idle) return { reasons: [consumers.reason] };
    return { metadata, run, producer, sealed, processes: durableProcesses ?? scratch.processes };
  };
  const collect = () => {
    const state = inspect();
    if (state.reasons) return { root, action: 'retain', reasons: state.reasons };
    if (!apply) return { root, action: 'dispose', reason: 'failed pending acceptance; producer and consumers stopped' };
    const { metadata, run, producer, sealed, processes } = state;
    db.transaction(() => {
      const row = db.prepare(`SELECT status FROM ${ledgerRequestNames(db).request_candidate_acceptances} WHERE id = ?`).get(producer.recordId);
      if (row?.status !== 'failed' || fs.existsSync(sealed)) throw new Error('Pending acceptance authority changed.');
      if (run.state !== 'terminal') {
        run.processes = processes;
        run.disposable = true; run.outputs = run.outputs.map(output => ({ ...output, kind: 'generated' }));
        saveOwnedMetadata(file, metadata);
        finalizeOwnedRun(file, { expectedRevision: run.revision, outcome: 'failed', summary: 'Interrupted pending package; failed acceptance producer and consumers stopped.' });
      }
    }).immediate();
    const result = cleanupOwnedRun(file, { apply: true });
    if (result.action === 'delete-owned' && !result.remaining?.length && acceptanceCache
        && producer.scratchRoot === acceptanceScratchPath(acceptanceCache, producer.recordId)
        && !fs.lstatSync(producer.scratchRoot, { throwIfNoEntry: false })) {
      clearAcceptanceScratchRecords(acceptanceCache, producer.recordId, home);
    }
    return { root, ...result };
  };
  return apply ? withInstallationGatewayLock(home, () => withAcceptedReleaseRunLock(root, collect, {
    recoverStale: true, onUnavailable: (_state, reason) => ({ root, action: 'absent', reason }),
  })) : collect();
}

/**
 * Historical actions and results are evidence. Only the exact usable selection retains a sealed payload.
 * With `evictPending`, a pending request's selection does not retain it: that package is a cache entry.
 */
export function acceptedReleaseDatabaseReferences(db, reference, receipt, { evictPending = false } = {}) {
  const { record_id: recordId, request_id: requestId } = receipt.acceptance;
  const names = ledgerRequestNames(db);
  const row = db.prepare(`SELECT ${names.withRequestId} FROM ${names.request_candidate_acceptances} WHERE id = ? OR json_extract(result_json, '$.receipt') = ?`).get(recordId ?? null, reference);
  if (!row || (recordId && row.id !== recordId) || (requestId && row.request_id !== requestId)) return [];
  if (row.status === 'running') return ['acceptance producer running'];
  if (row.status !== 'passed' || JSON.parse(row.result_json ?? 'null')?.receipt !== reference
      || Object.entries(receipt.candidate).some(([field, value]) => row[field] !== value)) return [];

  const request = db.prepare(`SELECT * FROM ${names.requests} WHERE id = ?`).get(row.request_id);
  if (!request || row.pin_sha !== request.merge_candidate_pin_sha || row.tree_sha !== request.merge_candidate_tree_sha
      || row.base_sha !== request.merge_preflight_base_sha || row.head_sha !== (request.merge_effective_head_sha ?? request.merge_head_sha)
      || request.custody_work_unit_id && request.custody_work_unit_id !== receipt.retention.work_unit) return [];
  const actions = db.prepare(`SELECT state, payload FROM ${names.request_actions} WHERE ${names.request_id} = ?
    AND kind = 'checkpoint_add' AND json_extract(payload, '$.kind') = 'accepted-release'`).all(request.id);
  if (actions.length !== 1) return [];
  const action = actions[0];
  const selection = JSON.parse(action.payload).payload;
  if (selection?.reference !== reference || selection.acceptanceId !== row.id) return [];

  if (action.state === 'staged' && ['pending', 'approved', 'executing'].includes(request.status)) {
    return evictPending && request.status === 'pending' ? [] : [`selected by live request ${request.id}`];
  }

  const retryRequest = action.state === 'staged' && requestHasRetryableStatus(request);
  const retryDelivery = request.status === 'completed' && request.exit_code === 0 && ['staged', 'applied'].includes(action.state);
  if (!retryRequest && !retryDelivery) return [];

  const hook = db.prepare(`SELECT * FROM ${names.request_hook_executions} WHERE ${names.request_id} = ? AND hook_id = ?`).get(request.id, MANDIBLE_REBUILD_HOOK_ID);
  const identity = hook && { requestId: request.id, executionId: hook.id, hookId: hook.hook_id, commandDigest: hook.command_digest };
  const admitted = !!identity && findRuntimeDeliveryIntents(db, [identity]).size > 0;
  if (retryRequest) {
    return requestCanRepeatExecution(request, admitted) ? [`selected by live request ${request.id}`] : [];
  }

  if (!hook || !['pending', 'running', 'failed'].includes(hook.state) || admitted) return [];
  const home = acceptedReleaseHome(receipt.package.handle.root);
  const journal = path.join(home, 'config/local-sessions/handoff', `${request.id}-${hook.id}`, 'journal.json');
  const retired = readRuntimeHandoffRetirement(journal);
  if (retired && retired.binding.requestId === request.id && retired.binding.executionId === hook.id
      && retired.binding.hookId === hook.hook_id && retired.binding.commandDigest === hook.command_digest) return [];
  return runtimePublicationSelectsRelease(db, identity, selection) ? [`selected by retryable delivery ${hook.id}`] : [];
}

export function claimAcceptedReleaseDisposal(db, reference, receipt, mark, options = {}) {
  return db.transaction(() => {
    const live = acceptedReleaseDatabaseReferences(db, reference, receipt, options);
    if (live.length) throw new Error(`Reference acquired before disposal claim: ${live.join(', ')}`);
    mark();
  }).immediate();
}

/** Packages retained only by a pending request's selection are a cache of this many bytes: a run rebuilds one. */
export const PENDING_PACKAGE_CACHE_BYTES = 4 * 1024 ** 3;
const PACKAGE_USE_DIRECTORY = '.package-use';

function packageUseFile(receipt) {
  const { root, runId } = receipt.package.handle;
  return path.join(path.dirname(root), PACKAGE_USE_DIRECTORY, `${runId}.json`);
}

function readPackageUse(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error?.code === 'ENOENT') return {}; throw error; }
}

function writePackageUse(file, use) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(use));
  fs.renameSync(temporary, file);
}

/** The operator needed this package now: opening its request makes it the last to be evicted. */
export function markAcceptedReleaseNeeded(reference, at = Date.now()) {
  const file = packageUseFile(readImmutableAcceptedRelease(reference));
  writePackageUse(file, { ...readPackageUse(file), needed_at: at });
}

function treeBytes(target) {
  const entry = fs.lstatSync(target);
  if (!entry.isDirectory()) return entry.size;
  return fs.readdirSync(target).reduce((total, name) => total + treeBytes(path.join(target, name)), 0);
}

/** Its size, measured once, and when it was last needed: the later of its run's end and the operator opening its request. */
function packageUse(db, receipt, apply) {
  const file = packageUseFile(receipt);
  const use = readPackageUse(file);
  const bytes = Number.isFinite(use.bytes) ? use.bytes : treeBytes(receipt.package.handle.root);
  if (apply && bytes !== use.bytes) writePackageUse(file, { ...use, bytes });
  const row = db.prepare(`SELECT finished_at FROM ${ledgerRequestNames(db).request_candidate_acceptances} WHERE id = ?`).get(receipt.acceptance.record_id ?? null);
  return { bytes, neededAt: Math.max(row?.finished_at ?? 0, use.needed_at ?? 0) };
}

function sealedReference(file) {
  return `accepted-release:${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}:${Buffer.from(file).toString('base64url')}`;
}

/**
 * The sealed packages to evict from the pending-package cache: past its byte
 * limit, least recently needed first, or with `all` every one of them. A
 * package anything else retains is never a cache entry. An entry that cannot
 * be judged here is left to its own reconciliation, which reports it.
 */
function pendingPackageEvictions(entries, { db, home, roots, apply, evictPending }) {
  const cached = [];
  for (const { file } of entries) {
    if (!file) continue;
    try {
      const reference = sealedReference(file);
      const receipt = readImmutableAcceptedRelease(reference);
      const { root } = receipt.package.handle;
      if (acceptedReleaseDisposition(receipt) || !fs.lstatSync(root, { throwIfNoEntry: false })) continue;
      const metadata = JSON.parse(fs.readFileSync(path.join(root, 'metadata.json'), 'utf8'));
      if (metadata.ownership.state !== 'terminal' && acceptedReleaseProducerReferences(metadata).length) continue;
      if (acceptedReleaseFilesystemReferences(home, reference, roots).length) continue;
      if (!acceptedReleaseDatabaseReferences(db, reference, receipt).length
          || acceptedReleaseDatabaseReferences(db, reference, receipt, { evictPending: true }).length) continue;
      cached.push({ reference, ...packageUse(db, receipt, apply) });
    } catch { continue; }
  }
  if (evictPending === 'all') return new Set(cached.map(({ reference }) => reference));
  let total = 0;
  return new Set(cached.sort((a, b) => b.neededAt - a.neededAt)
    .filter(({ bytes }) => (total += bytes) > PENDING_PACKAGE_CACHE_BYTES).map(({ reference }) => reference));
}

function releaseEntries(storage) {
  const directory = path.join(storage, '.receipts');
  const files = fs.existsSync(directory) ? fs.readdirSync(directory).filter(name => name.endsWith('-accepted-release.json')).map(name => ({ runId: name.slice(0, -'-accepted-release.json'.length), file: path.join(directory, name) })) : [];
  if (fs.existsSync(directory)) for (const name of fs.readdirSync(directory)) {
    const runId = name.endsWith('.json') ? name.slice(0, -5) : '';
    if (/^[a-zA-Z0-9-]+$/.test(runId) && !name.endsWith('-accepted-release.json')
        && !fs.lstatSync(path.join(directory, `${runId}-accepted-release.json`), { throwIfNoEntry: false })) {
      files.push({ runId, recovery: path.join(storage, runId) });
    }
  }
  for (const entry of fs.readdirSync(storage, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || fs.existsSync(path.join(directory, `${entry.name}-accepted-release.json`))) continue;
    if (!fs.lstatSync(path.join(directory, `${entry.name}.json`), { throwIfNoEntry: false })) files.push({ runId: entry.name, root: path.join(storage, entry.name) });
  }
  return files.map(entry => ({ ...entry, storage, key: `${path.basename(storage)}/${entry.runId}` }));
}

async function reconcileAcceptedReleaseEntry({ file, root: pendingRoot, recovery, storage }, { db, home, roots, apply, acceptanceCache, evictions }) {
  try {
    if (recovery) {
      const runId = path.basename(recovery);
      const hasRoot = () => !!fs.lstatSync(recovery, { throwIfNoEntry: false });
      const outcome = ownedRunReceipt({ root: recovery, runId });
      if (!outcome) return [];
      if (outcome.cleanup === 'completed' && !hasRoot()) {
        return apply && await retireAcceptedReleaseRunLock(recovery) ? [{ root: recovery, action: 'retired-lock' }] : [];
      }
      const recover = () => {
        if (fs.lstatSync(path.join(storage, '.receipts', `${runId}-accepted-release.json`), { throwIfNoEntry: false })) {
          return { root: recovery, action: 'retain', reasons: ['sealed package belongs to accepted reconciliation'] };
        }
        if (hasRoot() && outcome.generatedRecovery?.processOwner && !generatedOwnerIdle(outcome.generatedRecovery, recovery)) {
          return { root: recovery, action: 'retain', reasons: ['acceptance producer lifetime live or uncertain'] };
        }
        const result = recoverOwnedRunDisposition(outcome.receipt, { apply });
        if (apply && result.action === 'disposed' && acceptanceCache
            && !fs.lstatSync(acceptanceScratchPath(acceptanceCache, runId), { throwIfNoEntry: false })) {
          clearAcceptanceScratchRecords(acceptanceCache, runId, home);
        }
        return { root: recovery, ...result };
      };
      return [apply ? await withInstallationGatewayLock(home, () => withAcceptedReleaseRunLock(recovery, recover, {
        mode: 'recover', recoverStale: true, onUnavailable: (state, reason) => ({
          root: recovery, action: state === 'completed' ? 'disposed' : 'skip', reason,
        }),
      })) : recover()];
    }
    if (pendingRoot) return [await reconcilePending(db, home, pendingRoot, apply, acceptanceCache)];
    const reference = sealedReference(file);
    const receipt = readImmutableAcceptedRelease(reference);
    const root = receipt.package.handle.root;
    const outcome = acceptedReleaseDisposition(receipt);
    const hasRoot = !!fs.lstatSync(root, { throwIfNoEntry: false });
    const selection = { evictPending: evictions.has(reference) };
    if (!hasRoot && outcome?.cleanup === 'completed') {
      if (apply) {
        await retireAcceptedReleaseRunLock(root);
        fs.rmSync(packageUseFile(receipt), { force: true });
      }
      return [{ reference, action: 'disposed', reason: 'payload removed; cleanup completed' }];
    }
    if (!hasRoot && !outcome) return [{ reference, action: 'skip', reason: 'missing payload without cleanup evidence' }];
    if (outcome) {
      const reasons = [...acceptedReleaseFilesystemReferences(home, reference, roots), ...acceptedReleaseDatabaseReferences(db, reference, receipt, selection)];
      if (reasons.length) return [{ reference, action: 'retain', reasons }];
      const claim = mark => claimAcceptedReleaseDisposal(db, reference, receipt, mark, selection);
      const result = apply ? await disposeAcceptedRelease(reference, receipt.candidate, 'Resume recorded disposition.', { home, claim })
        : recoverOwnedRunDisposition(outcome.receipt);
      return [{ reference, ...result }];
    }
    const metadata = JSON.parse(fs.readFileSync(path.join(root, 'metadata.json'), 'utf8'));
    const run = metadata.ownership;
    const reasons = [...acceptedReleaseFilesystemReferences(home, reference, roots), ...acceptedReleaseDatabaseReferences(db, reference, receipt, selection)];
    if (run.state !== 'terminal') reasons.push(...acceptedReleaseProducerReferences(metadata));
    if (reasons.length) return [{ reference, action: 'retain', reasons }];
    const why = selection.evictPending ? 'Evicted from the pending-package cache.' : 'Operational references released.';
    if (!apply) return [{ reference, action: 'dispose', reason: why }];
    const claim = mark => claimAcceptedReleaseDisposal(db, reference, receipt, mark, selection);
    return [{ reference, ...await disposeAcceptedRelease(reference, receipt.candidate, why, { home, claim }) }];
  } catch (error) {
    // Acceptance may have removed its pending package since it was listed.
    if (pendingRoot && !fs.lstatSync(pendingRoot, { throwIfNoEntry: false })) return [];
    return [{ file: file ?? recovery ?? pendingRoot, ...failedRow(error) }];
  }
}

/** `evictPending`: `cap` bounds the pending-package cache; `all` evicts every package only a pending request retains. */
export function acceptedReleaseStorage(db, home, { apply = false, acceptanceCache, evictPending = 'cap' } = {}) {
  return { name: 'releases', entries: () => {
    const location = path.join(home, ACCEPTED_RELEASE_DIRECTORY);
    if (!fs.existsSync(location)) return [];
    const storage = fs.realpathSync(location);
    const versioned = path.join(storage, VERSIONED_RELEASE_DIRECTORY);
    const versionedEntry = fs.lstatSync(versioned, { throwIfNoEntry: false });
    if (versionedEntry && !versionedEntry.isDirectory()) throw new Error('Versioned accepted release storage is not canonical.');
    const context = { db, home, roots: readHandoffRoots(home), apply, acceptanceCache, evictPending };
    const entries = [...releaseEntries(storage), ...(versionedEntry ? releaseEntries(versioned) : [])];
    const evictions = pendingPackageEvictions(entries, context);
    return entries.map(entry => ({ key: entry.key, reconcile: () => reconcileAcceptedReleaseEntry(entry, { ...context, evictions }) }));
  } };
}

export async function reconcileAcceptedReleases(db, home, { until, ...options } = {}) {
  return (await runStorageSlice([acceptedReleaseStorage(db, home, options)], { until })).rows;
}
