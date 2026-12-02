import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import Database from '../src/sqlite.ts';
import { readLastInteraction } from '../src/preview-interaction.ts';
import { previewLedgerRefusal, previewPaths, previewServesBranch, repositoryOf, worktreeExists } from './preview-custody.mjs';
import { PreviewDiscardInterruptedError, assertPreviewKnown, inspectPreview, mandibleHome, withPreview } from './preview-discard.mjs';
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
 * has changed.
 */
export async function reconcilePreview(root, retain, options) {
  let discarded = false;
  try {
    return await withPreview(root, async preview => {
      if (preview.state === 'absent') return { action: 'absent' };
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

/** Names that stand for a root in the previews cache: each root, and each root that only its lock files remain of. */
function entryNames(base) {
  if (!fs.existsSync(base)) return [];
  const names = fs.readdirSync(base).map(name => name.startsWith('.')
    ? /^\.([^.].*)\.lock(?:\.process(?:\.owner)?)?$/.exec(name)?.[1] : name);
  return [...new Set(names.filter(Boolean))];
}

/** The previews cache as a storage class. The daemon's pass never waits for the gateway lock. */
export function previewStorage(base, { home, db, apply }) {
  assertLedgerMayJudge({ base, home, ledger: db.name });
  const retain = preview => retainPreview(preview, db);
  const reconcile = async name => {
    const root = path.join(base, name);
    if (!apply) {
      const preview = inspectPreview(root, { base });
      if (preview.state === 'absent') return [];
      const { keep, ...row } = retain(preview);
      return [{ action: keep ? 'keep' : 'discard', ...row }];
    }
    const row = await reconcilePreview(root, retain, { base, home, deadOwnerGraceMs: 0, gatewayWaitMs: 0 });
    return row.action === 'absent' ? [] : [row];
  };
  return { name: 'previews', entries: () => entryNames(base).map(key => ({ key, reconcile: () => reconcile(key) })) };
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
