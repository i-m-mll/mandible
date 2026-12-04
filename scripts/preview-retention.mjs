import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import Database from '../src/sqlite.ts';
import { readLastInteraction } from '../src/preview-interaction.ts';
import { assertPreviewHomePair, isDefaultPreviewBaseDir, previewLedgerRefusal, previewPaths, previewServesBranch, repositoryOf, worktreeExists } from './preview-custody.mjs';
import net from 'node:net';
import { productionLocalApiSocketPath } from '../src/local-api-socket.ts';
import { PreviewDiscardInterruptedError, assertOrdinaryPreviewLifecycleAllowed, assertPreviewKnown, inspectPreview, mandibleHome,
  previewInstanceId, previewOutsidePaths, previewResidue, reloadLocalFrontDoor, withPreview } from './preview-discard.mjs';
import { withInstallationGatewayLock } from './lifecycle-lock.mjs';
import { nameBusyLock, withLockNamespace } from './preview-lock.mjs';
import { discardOrphanRegistrations, orphanRegistrations } from './preview-registration.mjs';
import { failedRow } from './storage-pass.mjs';
import { ledgerRequestNames } from './ledger-request-names.mjs';

export const PREVIEW_USE_WINDOW_MS = 2 * 60 * 60 * 1000;

/**
 * Whether a preview is kept, from facts alone. The first rule that applies
 * decides. Rule 0, an operation in progress, is met where the preview's lock is
 * taken: its holder is never classified. A preview that is not running needs no
 * other fact. `lastUsedAt` is null without evidence of use.
 */
export function previewRetention(facts, now) {
  if (!facts.running) return { keep: false, rule: 1, reason: facts.reason };
  if (!facts.worktreeExists) return { keep: false, rule: 2, reason: 'its worktree no longer exists' };
  if (facts.unsettledRequest) return { keep: true, rule: 3, reason: `its branch is the head of merge request ${facts.unsettledRequest.slice(0, 8)}` };
  if (facts.lastUsedAt !== null && now - facts.lastUsedAt < PREVIEW_USE_WINDOW_MS) return { keep: true, rule: 4, reason: 'it was used in the last 2 hours' };
  return { keep: false, rule: 5, reason: 'it was not used in the last 2 hours' };
}

/** The last recorded use, or the launch or refresh that a preview with no record completed. A record that cannot be read is an error. */
function lastUsedAt(root, metadata) {
  const recorded = readLastInteraction(root);
  if (recorded.ok) return recorded.at;
  if (recorded.error !== 'missing') throw new Error(`The last interaction with ${root} cannot be read: ${recorded.error}`);
  const completed = Date.parse(metadata.refreshedAt ?? metadata.startedAt);
  return Number.isFinite(completed) ? completed : null;
}

/** The unsettled merge request whose head is this preview's branch. A request whose repository cannot be told counts. */
function unsettledRequest(db, { branch, worktree }) {
  const requests = db.prepare(`SELECT id, COALESCE(target_repo_root, cwd) AS checkout FROM ${ledgerRequestNames(db).requests}
    WHERE type = 'merge' AND head_branch = ? AND status IN ('pending', 'approved', 'executing')`).all(branch);
  return requests.find(({ checkout }) => !checkout || !worktreeExists(checkout) || repositoryOf(checkout) === repositoryOf(worktree))?.id ?? null;
}

/** The retention function applied to an inspected preview, with the installation's ledger in `db`. It throws for one that may be running. */
export function retainPreview(preview, db) {
  assertPreviewKnown(preview);
  const { metadata } = preview;
  if (preview.state !== 'running') return previewRetention({ running: false, reason: preview.reason }, Date.now());
  if (!worktreeExists(metadata.worktree)) return previewRetention({ running: true, worktreeExists: false }, Date.now());
  return previewRetention({ running: true, worktreeExists: true, unsettledRequest: unsettledRequest(db, metadata),
    lastUsedAt: lastUsedAt(preview.root, metadata) }, Date.now());
}

function assertLedgerMayJudge(binding) {
  const refusal = previewLedgerRefusal(binding);
  if (refusal) throw new Error(refusal);
}

/**
 * `retainPreview` with the ledger at `file`, which must be allowed to judge the
 * preview. It is opened read-only and only for a running preview: no other needs it.
 */
export function retainFromLedger(file) {
  return preview => {
    assertLedgerMayJudge({ base: path.dirname(preview.root), home: mandibleHome(), ledger: file });
    if (preview.state !== 'running') return retainPreview(preview, null);
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try { return retainPreview(preview, db); }
    finally { db.close(); }
  };
}

/**
 * Discard the preview at `root` unless `retain(preview)` keeps it, all under
 * its lock. `retain` is asked again once the gateway lock is held, so a use or
 * request that came during the wait for it counts. Returns one row: `absent`,
 * `keep` or `discard`, or the unsettled actions of `runStorageSlice`, of which
 * `interrupted` means that the discard has begun and any other that nothing
 * has changed. With `residue`, a root that no longer exists has its
 * `previewResidue` removed, as `remove`.
 */
export async function reconcilePreview(root, retain, { residue = false, ...options } = {}) {
  let discarded = false;
  try {
    return await withPreview(root, async preview => {
      if (preview.state === 'absent') {
        return residue && preview.discardResidue().length ? { action: 'remove', reason: 'its root no longer exists' } : { action: 'absent' };
      }
      const disposition = retain(preview);
      const { keep, ...row } = disposition.keep ? disposition : await preview.discard({ retain });
      discarded = !keep;
      return { action: keep ? 'keep' : 'discard', ...row };
    }, options);
  } catch (error) {
    if (error instanceof PreviewDiscardInterruptedError) return { action: 'interrupted', reason: error.message };
    if (discarded) return { action: 'interrupted', reason: `Preview discard interrupted while removing its lock files: ${error}` };
    return failedRow(error);
  }
}

/**
 * Discard the preview of a branch that is being removed. With
 * `retain`, as when the removal was inferred, the retention function may keep it.
 * Debris, or a preview of another branch or repository, is `absent`: it does
 * not hold this branch.
 */
export async function reconcileBranchPreview({ branch, checkout, retain = () => ({ keep: false, reason: 'its branch is being removed' }) }, options) {
  const { unrelated, ...row } = await reconcilePreview(previewPaths(branch).root, preview => {
    if (!previewServesBranch(preview.metadata, branch, checkout)) return { keep: true, unrelated: true };
    return retain(preview);
  }, options);
  return unrelated ? { action: 'absent' } : row;
}

/**
 * Names of the previews that exist in the cache: each root, and each root that
 * only its lock files remain of, which may be a launch that has not yet
 * created its root.
 */
function cacheNames(base) {
  if (!fs.existsSync(base)) return [];
  const names = fs.readdirSync(base).map(name => name.startsWith('.')
    ? /^\.([^.].*)\.lock(?:\.process(?:\.owner)?)?$/.exec(name)?.[1] : name);
  return [...new Set(names.filter(Boolean))];
}

/** Names with an authority in the Mandible home, whether or not their root exists. */
function authorityNames(home) {
  const directory = path.join(home, 'preview-authorities');
  return fs.existsSync(directory) ? fs.readdirSync(directory).filter(name => !name.startsWith('.')) : [];
}

/**
 * The previews cache as a storage class: every name in the cache or with an
 * authority. A name whose root does not exist loses its `previewResidue`. The
 * daemon's pass never waits for the gateway lock.
 */
export function previewStorage(base, { home, db, apply, ...effects }) {
  assertLedgerMayJudge({ base, home, ledger: db.name });
  assertPreviewHomePair({ base, home });
  const retain = preview => retainPreview(preview, db);
  const reconcile = async name => {
    const root = path.join(base, name);
    if (!apply) {
      const preview = inspectPreview(root, { base });
      if (preview.state === 'absent') return previewResidue(preview.root, home).length ? [{ action: 'remove', reason: 'its root no longer exists' }] : [];
      const { keep, ...row } = retain(preview);
      return [{ action: keep ? 'keep' : 'discard', ...row }];
    }
    const row = await reconcilePreview(root, retain, { base, home, deadOwnerGraceMs: 0, gatewayWaitMs: 0, residue: true, ...effects });
    return row.action === 'absent' ? [] : [row];
  };
  const names = () => [...new Set([...cacheNames(base), ...authorityNames(home)])];
  return { name: 'previews', entries: () => names().map(key => ({ key, reconcile: () => reconcile(key) })) };
}

/** Whether something listens on the socket at `file`. Anything but a refusal or a missing socket counts as listening. */
const listening = file => new Promise(resolve => {
  const client = net.createConnection(file);
  client.setTimeout(1000);
  client.once('connect', () => { client.destroy(); resolve(true); });
  client.once('timeout', () => { client.destroy(); resolve(true); });
  client.once('error', error => resolve(!['ECONNREFUSED', 'ENOENT', 'ENOTSOCK'].includes(error.code)));
});

/**
 * Preview sockets and outboxes in the local-API directory of no instance in
 * `live`. A socket that something listens on is kept with its outbox: a daemon
 * runs there that this cache does not know of.
 */
async function orphanLocalApi(live) {
  const directory = path.dirname(productionLocalApiSocketPath({ HOME: process.env.HOME }));
  if (!fs.existsSync(directory)) return [];
  const own = new Set([...live].map(root => path.basename(previewOutsidePaths({ root }).socket, '.sock')));
  const candidates = fs.readdirSync(directory).map(name => /^(preview-[0-9a-f]{16})\.(?:sock|execution-outbox)$/.exec(name))
    .filter(match => match && !own.has(match[1]));
  const kept = new Set();
  for (const stem of new Set(candidates.map(match => match[1]))) {
    const socket = path.join(directory, `${stem}.sock`);
    if (fs.lstatSync(socket, { throwIfNoEntry: false }) && await listening(socket)) kept.add(stem);
  }
  return candidates.filter(match => !kept.has(match[1])).map(match => path.join(directory, match[0]));
}

/**
 * State keyed by instance ID that belongs to no preview in the cache at `base`,
 * in two entries. `registrations`: registrations with their gateway blocks,
 * bindings and certificate directories, in the home. `local-api`: sockets and
 * outboxes in the user's local-API directory, which only the default cache's
 * previews use. A preview exists while its name has a root or a lock file in
 * the cache; a launch holds its lock file from before it creates anything.
 *
 * The names are read under the cache's lock-namespace guard, which every
 * preview operation takes before its own lock. `registrations` takes the
 * gateway lock first and releases the guard before it removes anything or
 * reloads: a launch that held a lock file when the names were read is among
 * them, and one that starts later cannot register before the gateway lock is
 * free. `local-api` holds the guard while it reads the names and removes. No
 * lock is waited for: a held one is `busy`. A registration that cannot be
 * removed is a `cleanup-pending` row of its own, naming its `instance`.
 */
export function previewResidueStorage(base, { home, apply, reloadGateway = token => reloadLocalFrontDoor(token, home) }) {
  assertPreviewHomePair({ base, home });
  const live = () => new Set(cacheNames(base).map(name => path.join(base, name)));
  const instances = roots => new Set([...roots].map(previewInstanceId));
  const row = counts => Object.values(counts).some(count => count > 0) ? [{ action: 'remove', ...counts }] : [];
  const localRow = local => row({ sockets: local.filter(file => file.endsWith('.sock')).length, outboxes: local.filter(file => !file.endsWith('.sock')).length });
  const failed = operation => async () => {
    try { return await operation(); }
    catch (error) { return [failedRow(error)]; }
  };
  const registrations = failed(async () => {
    if (!apply) {
      const found = orphanRegistrations({ home, live: instances(live()) });
      return row({ registrations: found.rows.length, bindings: found.bindingFiles.length, certificates: found.certificates.length });
    }
    assertOrdinaryPreviewLifecycleAllowed(home);
    let entered = false;
    const { reloaded, failed, ...counts } = await withInstallationGatewayLock(home, async token => {
      entered = true;
      const roots = await withLockNamespace(base, async () => live());
      return discardOrphanRegistrations({ home, live: instances(roots), reload: reloadGateway, token });
    }).catch(error => { throw entered ? error : nameBusyLock(error, 'Gateway lock'); });
    return [...row(counts).map(removed => ({ ...removed, reloaded })),
      ...failed.map(({ instanceId, error }) => ({ ...failedRow(error), instance: instanceId }))];
  });
  const localApi = failed(async () => {
    if (!apply) return localRow(await orphanLocalApi(live()));
    assertOrdinaryPreviewLifecycleAllowed(home);
    return localRow(await withLockNamespace(base, async assertHeld => {
      const local = await orphanLocalApi(live());
      assertHeld();
      for (const target of local) fs.rmSync(target, { recursive: true, force: true });
      return local;
    }));
  });
  const entries = [{ key: 'registrations', reconcile: registrations }, ...isDefaultPreviewBaseDir(base) ? [{ key: 'local-api', reconcile: localApi }] : []];
  return { name: 'preview-residue', entries: () => entries };
}

/** The daemon discards a branch's preview through this command line, because stopping processes and removing a root block. */
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { branch: { type: 'string' }, checkout: { type: 'string' }, db: { type: 'string' } } });
  if (!values.branch?.trim() || !values.checkout) {
    console.error('Usage: bun scripts/preview-retention.mjs --branch <branch> --checkout <path> [--db <ledger>]\nDiscards the preview of the branch, unless --db is given and the retention function keeps it, and prints one row as JSON.');
    process.exit(2);
  }
  const { branch, checkout, db } = values;
  console.log(JSON.stringify(await reconcileBranchPreview({ branch, checkout, ...(db ? { retain: retainFromLedger(db) } : {}) })));
}
