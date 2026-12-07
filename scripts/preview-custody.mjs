import fs from 'node:fs';
import path from 'node:path';
import { resolvesToProductionDbPath as samePath } from '../cli/production-db-guard.cjs';
import { getMandibleCacheDir, getUserHome } from '../src/platform-paths.ts';
import { ownedRunIdentityMatches, saveOwnedMetadata, ownedRunReceipt, processReleaseBlocked } from './owned-run.mjs';
import { withPreviewLock } from './preview-lock.mjs';

export async function withPreviewRun(handle, operation) {
  if (!handle?.root || !handle.runId) throw new Error('Exact preview run handle required');
  return withPreviewLock(handle.root, async () => {
    const file = path.join(handle.root, 'metadata.json');
    const metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!ownedRunIdentityMatches(handle.root, metadata.ownership) || metadata.ownership.runId !== handle.runId
      || (handle.revision !== undefined && metadata.ownership.revision !== handle.revision)) throw new Error('Preview run identity or revision changed');
    const save = () => { metadata.ownership.revision++; saveOwnedMetadata(file, metadata); };
    return operation(metadata, save);
  });
}

export function acquirePreviewConsumer(handle, child) {
  return withPreviewRun(handle, (metadata, save) => {
    const run = metadata.ownership;
    if (run.state !== 'active' || run.lifecycle?.phase !== 'ready') throw new Error('Preview is not accepting consumers');
    if (child.expectedGeneration !== metadata.instanceEnv.MANDIBLE_BACKEND_GENERATION
      || JSON.stringify(child.expectedSource) !== JSON.stringify(run.source)) throw new Error('Preview generation changed before native acquisition');
    if (!child.runId || child.consumerId !== child.runId || path.resolve(child.metadataFile) !== path.join(path.resolve(child.root), 'metadata.json')) throw new Error('Native consumer requires its exact owned run ID and receipt path');
    run.consumers ??= [];
    if (!child.newInstance && run.consumers.some(entry => entry.state !== 'released')) throw new Error('Preview already has a native consumer; reuse it or request a new instance');
    const childStat = fs.lstatSync(child.root);
    if (!childStat.isDirectory() || childStat.isSymbolicLink() || !child.rootIdentity
      || childStat.dev !== child.rootIdentity.dev || childStat.ino !== child.rootIdentity.ino) throw new Error('Native consumer root identity changed');
    const receipt = JSON.parse(fs.readFileSync(child.metadataFile, 'utf8'));
    if (!child.attemptId || receipt.attemptId !== child.attemptId || receipt.ownership?.runId !== child.runId) throw new Error('Native consumer acquisition attempt changed');
    const previous = run.consumers.find(entry => entry.consumerId === child.consumerId);
    if (previous) throw new Error('Native consumer already acquired');
    const association = { ...child, parent: { root: run.root, runId: run.runId }, state: 'pending',
      generation: metadata.instanceEnv.MANDIBLE_BACKEND_GENERATION, source: run.source };
    run.consumers.push(association);
    save();
    return association;
  });
}

export function publishPreviewConsumer(reservation, identity) {
  return withPreviewRun(reservation.parent, (metadata, save) => {
    const run = metadata.ownership;
    const consumer = run.consumers?.find(entry => entry.consumerId === reservation.consumerId);
    if (!consumer || consumer.state !== 'pending'
      || consumer.generation !== metadata.instanceEnv.MANDIBLE_BACKEND_GENERATION
      || JSON.stringify(consumer.source) !== JSON.stringify(run.source)) throw new Error('Preview consumer reservation or generation changed');
    const child = JSON.parse(fs.readFileSync(consumer.metadataFile, 'utf8'));
    if (child.ownership?.runId !== consumer.runId || !ownedRunIdentityMatches(consumer.root, child.ownership)
      || child.parent?.runId !== run.runId || path.resolve(child.parent?.root ?? '') !== run.root) throw new Error('Native child receipt does not belong to reserved preview run');
    if (consumer.attemptId !== reservation.attemptId || child.attemptId !== reservation.attemptId) throw new Error('Native publish attempt changed');
    if (JSON.stringify(identity.build) !== JSON.stringify(child.build)
      || JSON.stringify(child.build) !== JSON.stringify(run.source)) throw new Error('Native child build differs from selected source identity');
    consumer.state = 'attached'; consumer.identity = identity;
    consumer.rootIdentity = child.ownership.rootIdentity;
    save();
    return consumer;
  });
}

export function verifyPreviewConsumerStopped(consumer) {
  const child = JSON.parse(fs.readFileSync(consumer.metadataFile, 'utf8'));
  if (child.ownership?.runId !== consumer.runId || !ownedRunIdentityMatches(consumer.root, child.ownership)
    || child.ownership.rootIdentity.dev !== consumer.rootIdentity.dev || child.ownership.rootIdentity.ino !== consumer.rootIdentity.ino) throw new Error('Native consumer root identity changed');
  const stopped = child.status === 'stopped';
  if (processReleaseBlocked(child, stopped)) throw new Error('Native consumer still has a live process');
  if (processReleaseBlocked(child.buildProcess, stopped || Boolean(child.buildProcess?.finishedAt))) throw new Error('Native consumer still has a live build process');
  if (child.buildProcess?.remaining?.some(entry => processReleaseBlocked(entry, stopped))) throw new Error('Native consumer still has live build descendants');
  if (child.status !== 'stopped') {
    if (!['visible', 'loading', 'failed', 'launched', 'launching'].includes(child.status)) throw new Error('Native consumer must be reconciled stopped before backend refresh or reacquisition');
    child.status = 'stopped'; child.stoppedAt = new Date().toISOString(); child.ownership.revision++;
    saveOwnedMetadata(consumer.metadataFile, child);
  }
  return child;
}

export function reacquirePreviewConsumer(handle, child) {
  return withPreviewRun(handle, (metadata, save) => withPreviewLock(child.root, () => {
    const run = metadata.ownership;
    const previous = run.consumers?.find(entry => entry.consumerId === child.consumerId);
    if (!previous || previous.state === 'released' || previous.runId !== child.runId || previous.root !== child.root
      || previous.metadataFile !== child.metadataFile || previous.generation !== child.expectedPriorGeneration
      || JSON.stringify(previous.source) !== JSON.stringify(child.expectedPriorSource)
      || previous.attemptId !== child.expectedPriorAttemptId) throw new Error('Native reacquisition association changed');
    const receipt = verifyPreviewConsumerStopped(previous);
    if (!child.attemptId || receipt.attemptId !== child.expectedPriorAttemptId) throw new Error('Native reacquisition attempt changed');
    if (run.state !== 'active' || run.lifecycle.phase !== 'ready'
      || child.expectedGeneration !== metadata.instanceEnv.MANDIBLE_BACKEND_GENERATION
      || JSON.stringify(child.expectedSource) !== JSON.stringify(run.source)) throw new Error('Parent preview changed before native reacquisition');
    previous.state = 'pending'; previous.generation = child.expectedGeneration; previous.source = child.expectedSource;
    previous.attemptId = child.attemptId;
    receipt.attemptId = child.attemptId; receipt.status = 'preparing'; receipt.ownership.revision++;
    receipt.reservation = { ...previous };
    saveOwnedMetadata(child.metadataFile, receipt);
    save();
    return previous;
  }));
}

/** Discarding a preview removes its native children first, so a parent run that no longer exists holds no consumer. */
export async function releasePreviewConsumer(reservation) {
  const { root, runId } = reservation.parent;
  return withPreviewLock(root, () => {
    const file = path.join(root, 'metadata.json');
    const metadata = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    if (metadata?.ownership?.runId !== runId) return { ...reservation, state: 'released' };
    if (!ownedRunIdentityMatches(root, metadata.ownership)) throw new Error('Preview run identity changed');
    const consumer = metadata.ownership.consumers?.find(entry => entry.consumerId === reservation.consumerId);
    if (!consumer) throw new Error('Native consumer reservation missing');
    if (consumer.attemptId !== reservation.attemptId) throw new Error('Native release attempt changed');
    if (consumer.state === 'released') return consumer;
    const receipt = ownedRunReceipt({ root: consumer.root, runId: consumer.runId });
    if (!receipt || receipt.cleanup !== 'completed') throw new Error('Native child cleanup is not completed');
    consumer.state = 'released'; consumer.receipt = receipt.receipt;
    metadata.ownership.revision++;
    saveOwnedMetadata(file, metadata);
    return consumer;
  });
}

const defaultPreviewBaseDir = () => path.join(getMandibleCacheDir(), 'previews');
const defaultMandibleHome = () => path.join(getUserHome(), '.mandible');

/** Whether `base` is the user's default previews cache, whose previews keep their sockets and outboxes in the user's local-API directory. */
export function isDefaultPreviewBaseDir(base) {
  return samePath(base, defaultPreviewBaseDir());
}

export function previewBaseDir(override = null) {
  const selected = override ?? process.env.MANDIBLE_PREVIEW_BASE_DIR ?? defaultPreviewBaseDir();
  return path.resolve(selected.replace(/^~(?=$|\/)/, () => getUserHome()));
}

/**
 * Why `ledger`, with Mandible home `home`, may not judge the previews in
 * `base`, or null when it may. Only the user's own ledger records the requests
 * that keep the previews in the user's default cache.
 */
export function previewLedgerRefusal({ base, home, ledger }) {
  const userMandible = defaultMandibleHome();
  if (!isDefaultPreviewBaseDir(base)
    || samePath(home, userMandible) && samePath(ledger, path.join(userMandible, 'mandible.db'))) return null;
  return `The ledger ${ledger} with home ${home} may not judge the previews in ${base}: only ${path.join(userMandible, 'mandible.db')} may`;
}

/**
 * Why the previews in `base` may not keep their state in the Mandible home
 * `home`, or null when they may. One cache per home: the default cache pairs
 * only with the default home, and any other cache only with another home, so
 * reconciling one cache never removes another's state from a shared home.
 */
export function previewHomeRefusal({ base, home }) {
  if (isDefaultPreviewBaseDir(base) === samePath(home, defaultMandibleHome())) return null;
  return `The previews in ${base} may not keep their state in the Mandible home ${home}: the default cache ${defaultPreviewBaseDir()} pairs only with the default home ${defaultMandibleHome()}, and any other cache only with another home`;
}

export function assertPreviewHomePair(binding) {
  const refusal = previewHomeRefusal(binding);
  if (refusal) throw new Error(refusal);
}

/** Native runs live beside the previews they attach to. */
export function nativePreviewBaseDir() {
  return path.join(path.dirname(previewBaseDir()), 'native-previews');
}

export function previewPaths(branch) {
  const slug = branch.trim().replace(/^refs\/heads\//, '').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120);
  const root = path.join(previewBaseDir(), slug);
  return { root, metadata: path.join(root, 'metadata.json') };
}

export function withPreviewLifecycle(branch, operation) {
  return withPreviewLock(previewPaths(branch).root, operation);
}

/** A worktree exists while its `.git` entry does. Only an absent path proves otherwise; any other failure is thrown. */
export function worktreeExists(worktree) {
  if (typeof worktree !== 'string') return false;
  try { fs.statSync(path.join(worktree, '.git')); return true; }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false; throw error; }
}

/** The common Git directory of a checkout or worktree that exists, read without starting Git. */
export function repositoryOf(worktree) {
  const entry = path.join(worktree, '.git');
  if (fs.statSync(entry).isDirectory()) return fs.realpathSync(entry);
  const target = /^gitdir: (.+)$/m.exec(fs.readFileSync(entry, 'utf8'))?.[1];
  if (!target) throw new Error(`Not a Git worktree: ${worktree}`);
  const directory = path.resolve(worktree, target);
  return fs.realpathSync(path.resolve(directory, fs.readFileSync(path.join(directory, 'commondir'), 'utf8').trim()));
}

/** Whether a preview's metadata records `branch` of the repository of `checkout`. Branches and repositories can share a root name. */
export function previewServesBranch(metadata, branch, checkout) {
  return metadata?.branch === branch
    && (!worktreeExists(metadata.worktree) || repositoryOf(metadata.worktree) === repositoryOf(checkout));
}

/** The metadata file of a root as it stands, without the proof of identity `inspectPreview` gives. Null when it is absent or unreadable. */
export function peekPreview(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'metadata.json'), 'utf8')); }
  catch { return null; }
}

/**
 * The names in the previews cache of the ready previews whose recorded worktree
 * no longer exists. A root whose metadata cannot be read is not a ready
 * preview, and one whose worktree cannot be examined is listed in `errors`.
 */
export function findMissingWorktrees(base) {
  const missing = [];
  const errors = [];
  let names;
  try { names = fs.readdirSync(base); }
  catch (error) { if (error.code === 'ENOENT') return { missing, errors }; throw error; }
  for (const name of names.filter(name => !name.startsWith('.'))) {
    const metadata = peekPreview(path.join(base, name));
    if (metadata?.ownership?.lifecycle?.phase !== 'ready') continue;
    try { if (!worktreeExists(metadata.worktree)) missing.push(name); }
    catch (error) { errors.push(error); }
  }
  return { missing, errors };
}
