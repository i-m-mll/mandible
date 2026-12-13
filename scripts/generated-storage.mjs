#!/usr/bin/env bun
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import Database from '../src/sqlite.ts';
import { failedRow, runStorageSlice } from './storage-pass.mjs';
import { previewResidueStorage, previewStorage } from './preview-retention.mjs';
import { generatedScratchStorage } from './generated-scratch.mjs';
import { acceptedReleaseStorage } from './accepted-release-retention.mjs';
import { withAcceptedReleaseRunLock } from './accepted-release-lock.mjs';
import { ACCEPTED_RELEASE_DIRECTORY, VERSIONED_RELEASE_DIRECTORY, isVersionedReleaseStorage } from './accepted-release-storage.mjs';
import { readHandoffRoots, reconcileHandoffDebris } from './accepted-release.mjs';
import { ledgerBackupStorage } from './ledger-backup-retention.mjs';
import { ledgerBackupDirectory } from '../src/ledger-backups.ts';
import { withOwnedRunLock, finalizeOwnedRun, saveOwnedMetadata, ownedRunIdentityMatches } from './owned-run.mjs';
import { getMandibleCacheDir } from '../src/platform-paths.ts';
import { trimLogicalSourceCache } from '../src/conversations/logical-source.ts';

const SCRATCH_CACHES = ['acceptance', 'route-cost-sweep'];
const LOGICAL_SOURCES = 'logical-sources';

/**
 * Entries directly under the cache root that their owner bounds, or that
 * nothing bounds yet, by name and the module that writes them. With the
 * classes of `storageClasses`, these are every entry the cache root may hold.
 */
const OWNED_CACHE_ENTRIES = [
  ['conversations', 'src/conversations/structure-cache-path.ts, src/conversations/prose-index.ts'],
  ['previews', 'scripts/preview-retention.mjs, in the daemon pass'],
  ['native-previews', 'scripts/preview-custody.mjs'],
  ['agent-rpc', 'src/file-rpc-transport.ts'],
  ['cli', 'src/cowork-cli-cache.ts'],
  ['local-api', 'src/local-api-socket.ts'],
  ['package-tools', 'scripts/stage-app-payload.mjs'],
  ['daemon-load', 'scripts/daemon-load.ts'],
  ['backups', 'src/ledger/backup.ts, legacy metadata backup location'],
  ['restart-availability.json', 'src/restart-availability.ts'],
  [/^(production|local-front-door|launchd)-std(err|out)\.log(\.\d+)?$/, 'src/daemon-log.ts, scripts/service-definitions.mjs'],
];
const CLASSED_CACHE_ENTRIES = [...SCRATCH_CACHES, LOGICAL_SOURCES, ...OWNED_CACHE_ENTRIES.map(([name]) => name)];

/** The cache root's entries that no class covers, as pass defects. */
export function unclassedCacheEntries(cache) {
  if (!fs.existsSync(cache)) return [];
  return fs.readdirSync(cache).filter(name => !CLASSED_CACHE_ENTRIES.some(rule => typeof rule === 'string' ? rule === name : rule.test(name)))
    .map(name => ({ kind: 'defect', storage: 'cache', name, reason: 'unclassed cache entry' }));
}

/** Decoded provider sources: rebuilt on demand, so kept within their byte budget. */
function logicalSourceStorage(root, { apply, budget }) {
  return { name: LOGICAL_SOURCES, entries: () => fs.existsSync(root) ? [{ key: 'budget', reconcile: async () => {
    try {
      const { used, evicted, orphans } = await trimLogicalSourceCache(root, { apply, budget });
      return [{ action: evicted.length || orphans.length ? (apply ? 'trimmed' : 'trim') : 'within-budget',
        reason: `${evicted.length} entries and ${orphans.length} orphan manifests; ${used} bytes remain` }];
    } catch (error) { return [failedRow(error)]; }
  } }] : [] };
}

/**
 * Every class a pass covers, in order. A class added here needs nothing else:
 * see `runStorageSlice`. Previews and ledger backups are only for the
 * daemon's pass: acceptance runs an unapproved candidate's code on the live
 * home, ledger and cache.
 */
function storageClasses({ home, cache, db, apply, daemonPass, evictPending, logicalSourceBudget }) {
  const daemonOnly = daemonPass ? [previewStorage(path.join(cache, 'previews'), { home, db, apply }), previewResidueStorage(path.join(cache, 'previews'), { home, apply }),
    ledgerBackupStorage(ledgerBackupDirectory(db.name), { apply })] : [];
  return [
    ...SCRATCH_CACHES.map(name => generatedScratchStorage(path.join(cache, name), { apply })),
    { name: 'handoffs', entries: () => [{ key: 'debris', reconcile: () => reconcileHandoffDebris(home, { apply }) }] },
    acceptedReleaseStorage(db, home, { apply, acceptanceCache: path.join(cache, 'acceptance'), evictPending }),
    logicalSourceStorage(path.join(cache, LOGICAL_SOURCES), { apply, budget: logicalSourceBudget }),
    ...daemonOnly,
  ];
}

/** One slice of a pass. The pass is complete when `cursor` is null; otherwise the next slice continues from it. */
export async function generatedStorage({ home, cache, db, apply = false, daemonPass = false, evictPending = 'cap', cursor, until, report, logicalSourceBudget }) {
  const slice = await runStorageSlice(storageClasses({ home, cache, db, apply, daemonPass, evictPending, logicalSourceBudget }), { cursor, until, report });
  const { entries } = readHandoffRoots(home);
  const defects = [...entries.filter(entry => entry.kind === 'defect'), ...unclassedCacheEntries(cache)];
  const roots = entries.filter(entry => entry.kind === 'root');
  return { apply, ...slice, defects, roots, payloads: acceptedPayloads(home) };
}

/** Payload directories present in both accepted-release stores; receipts and locks are dot entries. */
export function acceptedPayloads(home) {
  const storage = path.join(home, ACCEPTED_RELEASE_DIRECTORY);
  return [storage, path.join(storage, VERSIONED_RELEASE_DIRECTORY)].reduce((count, directory) => count
    + (fs.existsSync(directory) ? fs.readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).length : 0), 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { home: { type: 'string' }, db: { type: 'string' }, cache: { type: 'string' },
    apply: { type: 'boolean', default: false }, 'daemon-pass': { type: 'boolean', default: false }, 'evict-pending-packages': { type: 'boolean', default: false }, cursor: { type: 'string' },
    retain: { type: 'string' }, release: { type: 'string' }, reason: { type: 'string' }, 'review-by': { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('Usage: bun scripts/generated-storage.mjs [--apply] [--daemon-pass] [--home <path>] [--db <path>] [--cache <path>] [--cursor <json>] [--evict-pending-packages]\nInventory is read-only by default. --evict-pending-packages evicts every package only a pending request retains, not just those past the cache limit. --daemon-pass adds the previews cache and migration backups; with --apply it requires --home, --db and --cache. Investigation: --apply --retain <metadata.json> --reason <need> --review-by <ISO-date>; release: --apply --release <metadata.json> --reason <resolution>.');
    process.exit(0);
  }
  if (values.retain || values.release) {
    if (!values.apply || !values.reason?.trim() || values.retain && values.release) throw new Error('Investigation changes require --apply, one --retain/--release metadata path and --reason.');
    const file = path.resolve(values.retain || values.release);
    const root = path.dirname(file);
    const storage = fs.realpathSync(path.dirname(root));
    const acceptedStorage = path.basename(storage) === ACCEPTED_RELEASE_DIRECTORY || isVersionedReleaseStorage(storage);
    if (acceptedStorage && values.retain) throw new Error('Investigation holds apply to diagnostic scratch only.');
    const withRunLock = acceptedStorage ? withAcceptedReleaseRunLock : withOwnedRunLock;
    const result = await withRunLock(root, () => {
      const metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
      const { ownership } = metadata;
      if (values.release && ownership.state !== 'investigating') throw new Error('Only an explicitly retained investigation can be released.');
      if (values.release) {
        if (!ownedRunIdentityMatches(path.dirname(file), ownership)) throw new Error('Investigation root identity changed.');
        ownership.state = ownership.investigation.priorState ?? 'creating';
        ownership.investigation = { ...ownership.investigation, releasedAt: new Date().toISOString(), releaseReason: values.reason };
        ownership.revision += 1;
        saveOwnedMetadata(file, metadata);
        return metadata;
      }
      if (!ownership.workUnit) throw new Error('Retained investigation requires an existing work-unit owner; use route sweep --keep with --project and --work-unit.');
      return finalizeOwnedRun(file, { expectedRevision: ownership.revision, outcome: 'investigating', summary: values.reason, reviewBy: values['review-by'] });
    }, { recoverStale: true });
    console.log(JSON.stringify(result));
  } else {
    if (values.apply && values['daemon-pass'] && !(values.home && values.db && values.cache)) {
      console.error('--apply --daemon-pass requires --home, --db and --cache.');
      process.exit(2);
    }
    const home = path.resolve(values.home || process.env.MANDIBLE_HOME || path.join(os.homedir(), '.mandible'));
    const cache = path.resolve(values.cache || getMandibleCacheDir());
    const db = new Database(values.db || process.env.MANDIBLE_DB || path.join(home, 'mandible.db'), { readonly: !values.apply, fileMustExist: true });
    // Written synchronously: an entry that hangs must already have been reported.
    const report = event => fs.writeSync(1, `${JSON.stringify(event)}\n`);
    try {
      const { rows: _reported, ...slice } = await generatedStorage({ home, cache, db, apply: values.apply, daemonPass: values['daemon-pass'], evictPending: values['evict-pending-packages'] ? 'all' : 'cap', cursor: values.cursor ? JSON.parse(values.cursor) : undefined, report });
      report({ event: 'slice', ...slice });
    }
    finally { db.close(); }
  }
}
