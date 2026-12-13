import { expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { waitUntil } from './helpers/wait-until.js';
import Database from '../src/sqlite.ts';
import { createOwnedRun, saveOwnedMetadata, finalizeOwnedRun, cleanupOwnedRun, withOwnedRunLock, recoverOwnedRunDisposition } from '../scripts/owned-run.mjs';
import { processIdentity, withInstallationGatewayLock } from '../scripts/lifecycle-lock.mjs';
import { reconcileGeneratedScratch, generatedChildrenIdle } from '../scripts/generated-scratch.mjs';
import { createPendingRelease, disposePendingRelease, retainAcceptedRelease, applicationIdentity, assertAcceptedReleaseAvailable, disposeAcceptedRelease, acceptedReleaseFilesystemReferences, readHandoffRoots } from '../scripts/accepted-release.mjs';
import { reconcileAcceptedReleases, acceptedReleaseDatabaseReferences, markAcceptedReleaseNeeded } from '../scripts/accepted-release-retention.mjs';
import { retireAcceptedReleaseRunLock, withAcceptedReleaseRunLock } from '../scripts/accepted-release-lock.mjs';
import { installedFileIdentity } from '../scripts/installed-release.mjs';
import { addRequestAction, updateRequestAction, setRequestActionVeto } from '../src/request-actions.js';
import { createMigratedDb } from './helpers/ledger-fixtures.js';
import { runSupervisedCommand } from '../scripts/process-group-supervisor.mjs';
import { generatedStorage, acceptedPayloads } from '../scripts/generated-storage.mjs';
import { ACCEPTED_PAYLOAD_ALARM, GeneratedStorageIncident, GENERATED_STORAGE_TASK, type GeneratedStorageState, type StorageRow } from '../src/generated-storage-incident.js';
import { openDaemonIncident } from '../src/operational-incidents.js';
import { candidate, deadOwner, retainedRelease as release } from './helpers/accepted-release-fixture.js';

const idle = { inspect: () => ({ idle: true }) };
const temporary = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mandible-storage-')));

it('recovers dead disposable scratch and interrupted deletion; live, unknown, and explicitly retained material survives', async () => {
  const parent = temporary();
  const owner = await deadOwner();
  try {
    for (const name of ['orphan', 'live', 'unknown', 'interactive', 'investigation']) {
      const root = path.join(parent, name); fs.mkdirSync(root); fs.writeFileSync(path.join(root, 'data'), name);
      if (name === 'unknown') continue;
      const run = createOwnedRun({ root, instanceId: name, project: 'project', workUnit: 'unit', disposable: name !== 'interactive', outputs: [{ path: 'data', kind: name === 'interactive' ? 'interactive' : 'generated' }] });
      if (name !== 'live') run.processOwner = owner;
      const metadata = path.join(root, 'metadata.json'); saveOwnedMetadata(metadata, { ownership: run });
      if (name === 'investigation') {
        finalizeOwnedRun(metadata, { expectedRevision: 1, outcome: 'investigating', summary: 'Reproduction owned by unit', reviewBy: new Date(Date.now() + 60000).toISOString() }, idle);
        const state = JSON.parse(fs.readFileSync(metadata, 'utf8')); state.ownership.investigation.reviewBy = 1; saveOwnedMetadata(metadata, state);
      }
    }
    expect((await reconcileGeneratedScratch(parent, { ...idle })).find(row => row.root === path.join(parent, 'orphan'))?.action).toBe('delete-owned');
    expect(fs.existsSync(path.join(parent, 'orphan/data'))).toBe(true);
    const remove = fs.rmSync;
    const failure = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      if (String(file) === path.join(parent, 'orphan/data')) throw new Error('simulated interrupted unlink');
      return remove(file, options);
    });
    try { expect((await reconcileGeneratedScratch(parent, { ...idle, apply: true })).some(row => row.action === 'cleanup-pending')).toBe(true); }
    finally { failure.mockRestore(); }
    expect(fs.existsSync(path.join(parent, 'orphan/metadata.json'))).toBe(true);
    await reconcileGeneratedScratch(parent, { ...idle, apply: true });
    expect(fs.existsSync(path.join(parent, 'orphan'))).toBe(false);
    for (const name of ['live', 'unknown', 'interactive', 'investigation']) expect(fs.readFileSync(path.join(parent, name, 'data'), 'utf8')).toBe(name);
    const root = path.join(parent, 'receipt-retry'); fs.mkdirSync(root); fs.writeFileSync(path.join(root, 'data'), 'generated');
    const run = createOwnedRun({ root, instanceId: 'receipt-retry', processOwned: true, disposable: true, outputs: [{ path: 'data', kind: 'generated' }] }); run.processOwner = owner;
    const metadata = path.join(root, 'metadata.json'); saveOwnedMetadata(metadata, { ownership: run });
    const final = finalizeOwnedRun(metadata, { expectedRevision: 1, outcome: 'failed', summary: 'Measured failure; no replay.' }, idle);
    fs.unlinkSync(metadata);
    await reconcileGeneratedScratch(parent, { ...idle, apply: true });
    expect(fs.existsSync(root)).toBe(false);
    const receipt = JSON.parse(fs.readFileSync(final.ownership.receipt, 'utf8'));
    expect(receipt).toMatchObject({ outcome: 'failed', cleanup: 'completed', summary: 'Measured failure; no replay.' });
    saveOwnedMetadata(final.ownership.receipt, { ...receipt, cleanup: 'pending' });
    recoverOwnedRunDisposition(final.ownership.receipt, { ...idle, apply: true });
    expect(JSON.parse(fs.readFileSync(final.ownership.receipt, 'utf8')).cleanup).toBe('completed');
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
});

function stageSelection(db: Database, request: string, pkg: Awaited<ReturnType<typeof release>>) {
  return addRequestAction(db, { id: request } as any, { kind: 'checkpoint_add', target_issue_ref: 'issue',
    payload: { kind: 'accepted-release', payload: { acceptanceId: pkg.receipt.acceptance.record_id, reference: pkg.reference } } }, 1);
}

function retentionDb(file: string) {
  return createMigratedDb({ path: file });
}

it('retains operational roots and evidence while reclaiming abandoned payloads idempotently', async () => {
  const home = temporary(); const db = retentionDb(path.join(home, 'db')); const producer = await deadOwner();
  try {
    const packages = new Map<string, Awaited<ReturnType<typeof release>>>();
    for (const [id, status] of [['current', 'completed'], ['pending', 'pending'], ['prior', 'completed'], ['replacement', 'completed'], ['investigation', 'withdrawn'], ['abandoned', 'superseded']]) packages.set(id, await release(home, db, id, status, producer));
    const runtime = path.join(home, 'config/local-sessions'); fs.mkdirSync(path.join(runtime, 'handoff/failed'), { recursive: true });
    fs.writeFileSync(path.join(runtime, 'bundle-owner.json'), JSON.stringify({ acceptedRelease: packages.get('current')!.reference }));
    const journal = { schema: 'mandible-runtime-handoff@1', phase: 'failed', binding: { acceptedRelease: { reference: packages.get('replacement')!.reference }, bundleOwner: { acceptedRelease: packages.get('prior')!.reference } } };
    fs.writeFileSync(path.join(runtime, 'handoff/failed/journal.json'), JSON.stringify(journal));
    const investigation = packages.get('investigation')!;
    finalizeOwnedRun(investigation.metadataFile, { expectedRevision: 1, outcome: 'investigating', summary: 'Explicit investigation', reviewBy: new Date(Date.now() + 60000).toISOString() }, idle);
    const selected = packages.get('pending')!;
    stageSelection(db, 'pending', selected);
    assertAcceptedReleaseAvailable(selected.reference);
    const auditBytes = fs.readFileSync(Buffer.from(packages.get('abandoned')!.reference.split(':')[2], 'base64url').toString());
    const plan = await reconcileAcceptedReleases(db, home);
    expect(plan.filter(row => row.action === 'dispose')).toHaveLength(2);
    expect(fs.existsSync(packages.get('abandoned')!.root)).toBe(true);
    const beforeInventory = fs.readFileSync(packages.get('abandoned')!.metadataFile);
    const inventory = await runSupervisedCommand(process.execPath, [path.resolve('scripts/generated-storage.mjs'), '--home', home, '--db', db.name, '--cache', path.join(home, 'cache')], { capture: true, timeout: 3000, graceMs: 100 });
    expect(inventory.stdout.trim().split('\n').flatMap(line => JSON.parse(line).rows ?? []).filter((row: { action: string }) => row.action === 'dispose')).toHaveLength(2);
    expect(fs.readFileSync(packages.get('abandoned')!.metadataFile)).toEqual(beforeInventory);
    await reconcileAcceptedReleases(db, home, { apply: true });
    const retiredPair = ['process', 'process.owner'].map(suffix => path.join(home, 'accepted-releases', `.abandoned.lock.${suffix}`));
    for (const file of retiredPair) fs.unlinkSync(file);
    const completed = await reconcileAcceptedReleases(db, home, { apply: true });
    expect(completed).toContainEqual(expect.objectContaining({ reference: packages.get('abandoned')!.reference, action: 'disposed' }));
    expect(retiredPair.some(file => fs.existsSync(file))).toBe(false);
    for (const [id, pkg] of packages) expect(fs.existsSync(pkg.root)).toBe(!['abandoned', 'investigation'].includes(id));
    expect(fs.readFileSync(Buffer.from(packages.get('abandoned')!.reference.split(':')[2], 'base64url').toString())).toEqual(auditBytes);
    expect(fs.existsSync(packages.get('abandoned')!.evidence)).toBe(true);
    const prior = packages.get('prior')!.reference;
    const journalFile = path.join(runtime, 'handoff/failed/journal.json');
    const replacement = packages.get('replacement')!.reference;
    expect(acceptedReleaseFilesystemReferences(home, prior)).toHaveLength(1);
    expect(acceptedReleaseFilesystemReferences(home, replacement)).toHaveLength(1);
    // A fenced journal no longer needs its predecessor; its own release holds its helper until that is fenced.
    const terminal = { ...journal, bindingDigest: 'binding', attempt: { state: 'complete', fence: { reason: 'terminal-completion' } }, cleanup: { state: 'pending' } };
    fs.writeFileSync(journalFile, JSON.stringify(terminal));
    expect(acceptedReleaseFilesystemReferences(home, prior)).toEqual([]);
    expect(acceptedReleaseFilesystemReferences(home, replacement)).toHaveLength(1);
    fs.writeFileSync(journalFile, JSON.stringify({ ...terminal, helperFencedAt: 1 }));
    expect(acceptedReleaseFilesystemReferences(home, replacement)).toEqual([]);
    const scratch = path.join(home, 'scratch'); fs.mkdirSync(scratch); fs.writeFileSync(path.join(scratch, 'data'), 'generated');
    const scratchOwner = createOwnedRun({ root: scratch, instanceId: 'scratch', project: 'project', workUnit: 'unit', disposable: true, outputs: [{ path: 'data', kind: 'generated' }] }); scratchOwner.processOwner = producer;
    saveOwnedMetadata(path.join(scratch, 'metadata.json'), { ownership: scratchOwner });
    const unsealed = await createPendingRelease({ storage: path.join(home, 'accepted-releases'), ownership: { runId: 'unsealed', instanceId: 'unsealed', project: 'project', workUnit: 'unit' } });
    fs.mkdirSync(unsealed.app); fs.writeFileSync(path.join(unsealed.app, 'program'), 'not yet sealed');
    const unsealedFile = path.join(unsealed.root, 'metadata.json');
    const pendingMetadata = JSON.parse(fs.readFileSync(unsealedFile, 'utf8'));
    pendingMetadata.ownership.processOwner = producer;
    pendingMetadata.pendingAcceptance = { recordId: 'abandoned', requestId: 'abandoned', scratchRoot: scratch, runId: scratchOwner.runId };
    saveOwnedMetadata(unsealedFile, pendingMetadata);
    db.prepare("UPDATE request_candidate_acceptances SET status = 'failed' WHERE id = 'abandoned'").run();
    const remove = fs.rmSync;
    const interrupted = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      if (String(file) === unsealed.app) throw new Error('interrupted pending package unlink');
      return remove(file, options);
    });
    try { await reconcileAcceptedReleases(db, home, { apply: true }); } finally { interrupted.mockRestore(); }
    expect(fs.existsSync(unsealedFile)).toBe(true);
    fs.unlinkSync(unsealedFile);
    await reconcileAcceptedReleases(db, home, { apply: true });
    expect(fs.existsSync(unsealed.root)).toBe(false);
    const unsealedOutcome = path.join(home, 'accepted-releases/.receipts/unsealed.json');
    const outcome = JSON.parse(fs.readFileSync(unsealedOutcome, 'utf8'));
    expect(outcome.cleanup).toBe('completed');
    // Recover a crash after the root disappeared while the external receipt still says pending.
    saveOwnedMetadata(unsealedOutcome, { ...outcome, cleanup: 'pending' });
    await reconcileAcceptedReleases(db, home, { apply: true });
    expect(JSON.parse(fs.readFileSync(unsealedOutcome, 'utf8')).cleanup).toBe('completed');
    fs.writeFileSync(path.join(runtime, 'handoff-active.json'), '{');
    expect(readHandoffRoots(home).entries).toContainEqual({ kind: 'defect', name: 'handoff-active.json', reason: 'unreadable handoff ownership' });
    expect(acceptedReleaseFilesystemReferences(home, 'unreferenced')).toHaveLength(1);
  } finally { db.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

it('serializes reference acquisition with disposal and protects sealed/running and abort-before-drain producers', async () => {
  const home = temporary(); const db = retentionDb(path.join(home, 'db')); const producer = await deadOwner();
  try {
    const pkg = await release(home, db, 'race', 'withdrawn', producer);
    db.prepare("UPDATE request_candidate_acceptances SET status = 'running', finished_at = NULL, result_json = NULL").run();
    expect(acceptedReleaseDatabaseReferences(db, pkg.reference, pkg.receipt)).toContain('acceptance producer running');
    db.prepare("UPDATE request_candidate_acceptances SET status = 'failed', finished_at = 2").run();
    const metadata = JSON.parse(fs.readFileSync(pkg.metadataFile, 'utf8')); metadata.ownership.processOwner = { pid: process.pid, identity: processIdentity(process.pid) }; saveOwnedMetadata(pkg.metadataFile, metadata);
    expect((await reconcileAcceptedReleases(db, home, { apply: true }))[0].action).toBe('retain');
    metadata.ownership.processOwner = producer; saveOwnedMetadata(pkg.metadataFile, metadata);
    let releaseGateway!: () => void; let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const hold = withInstallationGatewayLock(home, async () => { entered(); await new Promise<void>(resolve => { releaseGateway = resolve; }); });
    await ready;
    const denied = await reconcileAcceptedReleases(db, home, { apply: true });
    expect(denied[0].action).toBe('busy');
    db.transaction(() => {
      assertAcceptedReleaseAvailable(pkg.reference);
      db.prepare("UPDATE requests SET status = 'pending'").run();
      db.prepare("UPDATE request_candidate_acceptances SET status = 'passed', result_json = ?").run(JSON.stringify({ receipt: pkg.reference }));
    }).immediate();
    const staged = stageSelection(db, 'race', pkg);
    releaseGateway(); await hold;
    expect((await reconcileAcceptedReleases(db, home, { apply: true }))[0].action).toBe('retain');
    db.prepare("UPDATE requests SET status = 'withdrawn'").run();
    db.prepare('DELETE FROM request_actions WHERE id = ?').run(staged.id);
    const disposalRace = reconcileAcceptedReleases(db, home, { apply: true });
    let carried: { id: string };
    db.transaction(() => {
      db.prepare("UPDATE requests SET status = 'pending' WHERE id = 'race'").run();
      carried = stageSelection(db, 'race', pkg);
    }).immediate();
    expect((await disposalRace)[0]).toMatchObject({ action: 'cleanup-pending', reason: expect.stringContaining('Reference acquired before disposal claim') });
    expect(fs.existsSync(pkg.app)).toBe(true);
    expect(acceptedReleaseDatabaseReferences(db, pkg.reference, pkg.receipt)).toContain('selected by live request race');
    db.prepare('DELETE FROM request_actions WHERE id = ?').run(carried!.id);
    db.prepare("UPDATE requests SET status = 'withdrawn' WHERE id = 'race'").run();
    const claim = (mark: () => void) => db.transaction(() => {
      expect(acceptedReleaseDatabaseReferences(db, pkg.reference, pkg.receipt)).toEqual([]);
      mark();
      expect(() => assertAcceptedReleaseAvailable(pkg.reference)).toThrow('claimed for disposal');
      const action = { kind: 'checkpoint_add', target_issue_ref: 'issue', payload: { kind: 'accepted-release', payload: { reference: pkg.reference } } };
      expect(() => addRequestAction(db, { id: 'race' } as any, action, 1)).toThrow('claimed for disposal');
      db.prepare("INSERT INTO request_actions (id, request_id, kind, state, payload, ordinal, staged_at, updated_at, target_issue_ref) VALUES ('action', 'race', 'checkpoint_add', 'vetoed', ?, 1, 1, 1, 'issue')").run(JSON.stringify(action.payload));
      expect(() => updateRequestAction(db, { id: 'race' } as any, 'action', action, 1)).toThrow('claimed for disposal');
      expect(() => setRequestActionVeto(db, 'race', 'action', false, 1)).toThrow('claimed for disposal');
    }).immediate();
    await disposeAcceptedRelease(pkg.reference, candidate, 'Final operational reference released', { home, claim });
    expect(fs.existsSync(pkg.root)).toBe(false);
    expect(() => assertAcceptedReleaseAvailable(pkg.reference)).toThrow();
  } finally { db.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

it('bounds packages only a pending request retains, least recently needed first, and never evicts an approved one', async () => {
  const home = temporary(); const db = retentionDb(path.join(home, 'db')); const producer = await deadOwner();
  // A recorded size is trusted, so a fixture stands for a full-size app.
  const sized = (pkg: Awaited<ReturnType<typeof release>>, neededAt: number) => {
    const file = path.join(path.dirname(pkg.root), '.package-use', `${pkg.receipt.package.handle.runId}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ bytes: 1024 ** 3, needed_at: neededAt }));
  };
  try {
    const pending = [];
    for (let index = 0; index < 6; index += 1) {
      const pkg = await release(home, db, `pending-${index}`, 'pending', producer);
      stageSelection(db, `pending-${index}`, pkg); sized(pkg, 100 + index);
      pending.push(pkg);
    }
    markAcceptedReleaseNeeded(pending[0].reference, 1_000);
    const held = [];
    for (const status of ['approved', 'executing']) {
      const pkg = await release(home, db, status, status, producer);
      stageSelection(db, status, pkg); sized(pkg, 0);
      held.push(pkg);
    }
    await reconcileAcceptedReleases(db, home, { apply: true });
    expect(pending.map(pkg => fs.existsSync(pkg.app))).toEqual([true, false, false, true, true, true]);
    await reconcileAcceptedReleases(db, home, { apply: true, evictPending: 'all' });
    expect(pending.some(pkg => fs.existsSync(pkg.app))).toBe(false);
    expect(held.every(pkg => fs.existsSync(pkg.app))).toBe(true);
    expect(() => assertAcceptedReleaseAvailable(pending[0].reference)).toThrow();
  } finally { db.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

it('keeps exact retryable selections and reclaims dismissed or superseded requests with stale history', async () => {
  const home = temporary(); const db = retentionDb(path.join(home, 'db')); const producer = await deadOwner();
  try {
    const pkg = await release(home, db, 'retry', 'failed', producer);
    const selection = stageSelection(db, 'retry', pkg);
    const status = db.prepare("UPDATE requests SET status = ? WHERE id = 'retry'");
    for (const eligible of ['failed', 'expired', 'needs_rebase']) {
      status.run(eligible);
      expect(await reconcileAcceptedReleases(db, home, { apply: true })).toContainEqual(
        expect.objectContaining({ reference: pkg.reference, action: 'retain' }));
      expect(fs.existsSync(pkg.app)).toBe(true);
    }
    db.prepare("UPDATE requests SET merge_candidate_pin_sha = ? WHERE id = 'retry'").run('e'.repeat(40));
    expect(acceptedReleaseDatabaseReferences(db, pkg.reference, pkg.receipt)).toEqual([]);
    db.prepare("UPDATE requests SET merge_candidate_pin_sha = ? WHERE id = 'retry'").run(candidate.pin_sha);
    status.run('dismissed');
    db.prepare("UPDATE requests SET last_executed_at = 2 WHERE id = 'retry'").run();
    db.prepare(`INSERT INTO request_hook_executions (id, request_id, hook_id, command, command_digest, required,
      state, attempts, max_attempts, created_at, updated_at)
      VALUES ('old-hook', 'retry', 'builtin-mandible-rebuild', 'true', ?, 1, 'failed', 0, 3, 1, 2)`).run('a'.repeat(64));
    expect(acceptedReleaseDatabaseReferences(db, pkg.reference, pkg.receipt)).toEqual([]);
    status.run('superseded');
    db.prepare("UPDATE request_actions SET state = 'vetoed' WHERE id = ?").run(selection.id);
    await reconcileAcceptedReleases(db, home, { apply: true });
    expect(fs.existsSync(pkg.app)).toBe(false);
    expect(db.prepare("SELECT status, last_executed_at FROM requests WHERE id = 'retry'").get()).toEqual({ status: 'superseded', last_executed_at: 2 });
    expect(db.prepare("SELECT attempts, state FROM request_hook_executions WHERE id = 'old-hook'").get()).toEqual({ attempts: 0, state: 'failed' });
  } finally { db.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

it('reclaims an interrupted unsealed package from its own process records after cache loss', async () => {
  const home = temporary();
  const db = retentionDb(path.join(home, 'db'));
  const producer = await deadOwner();
  try {
    const runId = 'interrupted';
    const storage = path.join(home, 'accepted-releases', '.v2');
    const pending = await createPendingRelease({ storage, ownership: { runId, instanceId: 'fixture', project: 'project', workUnit: 'unit' } });
    fs.mkdirSync(pending.app);
    const metadataFile = path.join(pending.root, 'metadata.json');
    const activeConsumer = { pid: process.pid, identity: processIdentity(process.pid) };
    const pendingAcceptance = { recordId: runId, runId, requestId: 'request', scratchRoot: path.join(home, 'deleted-cache', `candidate-${runId}`),
      processes: [activeConsumer] };
    const save = () => saveOwnedMetadata(metadataFile, { ownership: { ...pending.ownership, processOwner: producer }, pendingAcceptance });
    save();
    db.prepare("INSERT INTO requests (id, status, command, title, created_at, updated_at, expires_at) VALUES ('request', 'dismissed', 'true', 'fixture', 1, 2, 100)").run();
    db.prepare("INSERT INTO request_candidate_acceptances (id, request_id, pin_sha, tree_sha, base_sha, head_sha, status, started_at, finished_at) VALUES (?, 'request', ?, ?, ?, ?, 'failed', 1, 2)")
      .run(runId, ...Object.values(candidate));
    expect(await reconcileAcceptedReleases(db, home, { apply: true })).toContainEqual(
      expect.objectContaining({ root: pending.root, action: 'retain', reasons: ['pending producer live or uncertain'] }));
    pendingAcceptance.processes = [producer];
    save();
    expect(await reconcileAcceptedReleases(db, home, { apply: true })).toContainEqual(
      expect.objectContaining({ root: pending.root, action: 'delete-owned' }));
    expect(fs.existsSync(pending.root)).toBe(false);
    expect(fs.existsSync(path.join(storage, '.run-locks', runId + '.process'))).toBe(false);
  } finally { db.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

it('shares active accepted-release locks with legacy callers and refuses reuse of a terminal run ID', async () => {
  const home = temporary();
  const storage = path.join(home, 'accepted-releases');
  const ownership = { runId: 'retained', instanceId: 'fixture', project: 'project', workUnit: 'unit' };
  try {
    const pending = await createPendingRelease({ storage, ownership });
    const processLock = path.join(storage, '.retained.lock.process');
    const original = fs.statSync(processLock);
    await withOwnedRunLock(pending.root, async () => {
      await expect(disposePendingRelease(pending, null, 'Abandoned fixture')).rejects.toMatchObject({ code: 'PROCESS_LOCK_BUSY' });
    });
    await withAcceptedReleaseRunLock(pending.root, async () => {
      await expect(withOwnedRunLock(pending.root, () => undefined)).rejects.toMatchObject({ code: 'PROCESS_LOCK_BUSY' });
      const independent = await createPendingRelease({ storage, ownership: { ...ownership, runId: 'independent' } });
      expect(fs.existsSync(path.join(independent.root, 'metadata.json'))).toBe(true);
    });
    expect(await disposePendingRelease(pending, null, 'Abandoned fixture')).toMatchObject({ action: 'delete-owned', remaining: [] });
    expect(fs.existsSync(pending.root)).toBe(false);
    expect(fs.statSync(processLock).ino).toBe(original.ino);
    expect(fs.existsSync(`${processLock}.owner`)).toBe(true);
    await expect(createPendingRelease({ storage, ownership })).rejects.toThrow('run ID already has custody or disposition');
    await expect(withAcceptedReleaseRunLock(pending.root, () => undefined, { mode: 'recover' })).rejects.toThrow('cleanup is complete');
    expect(fs.existsSync(pending.root)).toBe(false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

it('retires terminal v2 locks only after the live child releases and refuses to reopen them', async () => {
  const home = temporary();
  const storage = path.join(home, 'accepted-releases', '.v2');
  const ownership = { runId: 'negotiated', instanceId: 'fixture', project: 'project', workUnit: 'unit' };
  try {
    const pending = await createPendingRelease({ storage, ownership });
    const processLock = path.join(storage, '.run-locks', 'negotiated.process');
    const legacyLock = path.join(storage, '.negotiated.lock.process');
    expect(fs.existsSync(processLock)).toBe(true);
    expect(fs.existsSync(legacyLock)).toBe(false);
    expect(pending.ownership.schema).not.toBe('mandible-owned-run@1');
    expect(await retireAcceptedReleaseRunLock(pending.root)).toBe(false);
    await withAcceptedReleaseRunLock(pending.root, async () => {
      const metadata = path.join(pending.root, 'metadata.json');
      finalizeOwnedRun(metadata, { expectedRevision: 1, outcome: 'failed', summary: 'Completed fixture disposition' }, idle);
      expect(cleanupOwnedRun(metadata, { apply: true, ...idle }).action).toBe('delete-owned');
      await expect(retireAcceptedReleaseRunLock(pending.root)).rejects.toMatchObject({ code: 'PROCESS_LOCK_BUSY' });
      expect(fs.existsSync(processLock)).toBe(true);
      await expect(withAcceptedReleaseRunLock(pending.root, () => undefined, { mode: 'recover' })).rejects.toThrow('cleanup is complete');
    });
    expect(fs.existsSync(processLock)).toBe(false);
    expect(fs.existsSync(`${processLock}.owner`)).toBe(false);
    await expect(createPendingRelease({ storage, ownership })).rejects.toThrow('run ID already has custody or disposition');
    await withOwnedRunLock(pending.root, () => undefined);
    expect(fs.existsSync(legacyLock)).toBe(true);
    expect(fs.existsSync(processLock)).toBe(false);
    expect(await retireAcceptedReleaseRunLock(pending.root)).toBe(false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

it('retries interrupted lock retirement from the v2 compact outcome', async () => {
  const home = temporary();
  const db = retentionDb(path.join(home, 'db'));
  const storage = path.join(home, 'accepted-releases', '.v2');
  const ownership = { runId: 'interrupted', instanceId: 'fixture', project: 'project', workUnit: 'unit' };
  try {
    const pending = await createPendingRelease({ storage, ownership });
    const lock = path.join(storage, '.run-locks', 'interrupted');
    await withOwnedRunLock(pending.root, () => {
      const metadata = path.join(pending.root, 'metadata.json');
      finalizeOwnedRun(metadata, { expectedRevision: 1, outcome: 'failed', summary: 'Completed fixture disposition' }, idle);
      expect(cleanupOwnedRun(metadata, { apply: true, ...idle }).action).toBe('delete-owned');
    }, { lock });
    fs.unlinkSync(`${lock}.process.owner`);
    expect(fs.existsSync(`${lock}.process`)).toBe(true);
    expect(await reconcileAcceptedReleases(db, home, { apply: true })).toContainEqual({ storage: 'releases', key: '.v2/interrupted', root: pending.root, action: 'retired-lock' });
    expect(fs.existsSync(`${lock}.process`)).toBe(false);
    expect(await reconcileAcceptedReleases(db, home, { apply: true })).toEqual([]);
  } finally { db.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

it('reconciles accepted dispositions without cached admission proof and only completes after root removal', async () => {
  const home = temporary();
  const db = retentionDb(path.join(home, 'db'));
  try {
    const producer = await deadOwner();
    const fresh = await release(home, db, 'cache-missing', 'withdrawn', producer);
    fs.unlinkSync(fresh.evidence);
    const prior = await release(home, db, 'premature-completed', 'withdrawn', producer);
    await disposeAcceptedRelease(prior.reference, candidate, 'Recorded disposal before crash.', { home, database: db.name, deferCleanup: true });
    const priorOutcome = path.join(home, 'accepted-releases/.receipts/premature-completed.json');
    const receipt = JSON.parse(fs.readFileSync(priorOutcome, 'utf8'));
    saveOwnedMetadata(priorOutcome, { ...receipt, cleanup: 'completed', remaining: [] });
    fs.unlinkSync(prior.evidence);
    expect((await reconcileAcceptedReleases(db, home)).filter(result => result.action === 'dispose' || result.action === 'delete-owned')).toHaveLength(2);

    const remove = fs.rmdirSync;
    const interruption = vi.spyOn(fs, 'rmdirSync').mockImplementation((file, options) => {
      if (file === prior.root) {
        expect(JSON.parse(fs.readFileSync(priorOutcome, 'utf8')).cleanup).toBe('pending');
        remove(file, options);
        throw new Error('interrupted after root removal');
      }
      remove(file, options);
    });
    try { await reconcileAcceptedReleases(db, home, { apply: true }); }
    finally { interruption.mockRestore(); }
    expect(fs.existsSync(fresh.root)).toBe(false);
    expect(fs.existsSync(prior.root)).toBe(false);
    expect(JSON.parse(fs.readFileSync(priorOutcome, 'utf8')).cleanup).toBe('pending');
    await reconcileAcceptedReleases(db, home, { apply: true });
    expect(JSON.parse(fs.readFileSync(priorOutcome, 'utf8')).cleanup).toBe('completed');
  } finally { db.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

const handoffName = '65c24abe-1ca0-4bf4-907f-57e6d152c104-f06ef5e5-468e-45e6-af0f-8649713a7ef5';
const storagePass = (home: string, db: Database, apply = false) => generatedStorage({ home, cache: path.join(home, 'cache'), db, apply });
const handoffRows = (result: Awaited<ReturnType<typeof storagePass>>) => result.rows.filter(row => row.storage === 'handoffs');
const completed = ({ rows = [], ...result }: Partial<GeneratedStorageState> & { rows?: StorageRow[] }) => ({ outcome: 'completed' as const, result: { defects: [], roots: [], payloads: 0, ...result }, rows });

it.each([
  ['empty', {}],
  ['an interrupted journal write', { [`journal.json.${process.pid}.tmp`]: '{' }],
  ['protocol-1 verification locks', { '.verification.lock.process': '', '.verification.lock.process.owner': '{}' }],
  ['a stray pre-journal record', { 'preparation.json': '{"requestId":"r"}' }],
])('sweeps a handoff directory holding %s and disposes the release it never claimed', async (_label, contents) => {
  const home = temporary(); const db = retentionDb(path.join(home, 'db'));
  try {
    const pkg = await release(home, db, 'unreferenced', 'withdrawn', await deadOwner());
    const directory = path.join(home, 'config/local-sessions/handoff', handoffName); fs.mkdirSync(directory, { recursive: true });
    for (const [name, bytes] of Object.entries(contents)) fs.writeFileSync(path.join(directory, name), bytes);
    const plan = await storagePass(home, db);
    expect(plan.rows).toContainEqual(expect.objectContaining({ reference: pkg.reference, action: 'dispose' }));
    expect(handoffRows(plan)).toEqual([{ storage: 'handoffs', key: 'debris', directory, action: 'sweep' }]);
    expect(plan.defects).toEqual([]);
    const applied = await storagePass(home, db, true);
    expect(handoffRows(applied)).toEqual([{ storage: 'handoffs', key: 'debris', directory, action: 'swept' }]);
    expect(fs.existsSync(directory)).toBe(false);
    expect(fs.existsSync(pkg.root)).toBe(false);
  } finally { db.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

it('lets an unsettled journal hold only the release it names', async () => {
  const home = temporary(); const db = retentionDb(path.join(home, 'db')); const producer = await deadOwner();
  try {
    const named = await release(home, db, 'named', 'withdrawn', producer);
    const other = await release(home, db, 'other', 'withdrawn', producer);
    const directory = path.join(home, 'config/local-sessions/handoff', handoffName); fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'journal.json'), JSON.stringify({ schema: 'mandible-runtime-handoff@1', phase: 'failed', binding: { acceptedRelease: { reference: named.reference } } }));
    await storagePass(home, db, true);
    expect(fs.existsSync(named.root)).toBe(true);
    expect(fs.existsSync(other.root)).toBe(false);
    expect(fs.existsSync(directory)).toBe(true);
    // A finished handoff may hold its release while settling, but not for a day after its fence, however often cleanup retries rewrite it.
    const incident = new GeneratedStorageIncident(db, () => {});
    const journal = (fields: object) => fs.writeFileSync(path.join(directory, 'journal.json'), JSON.stringify({ schema: 'mandible-runtime-handoff@1',
      binding: { acceptedRelease: { reference: named.reference } }, ...fields }));
    const now = Date.now(); const dayAgo = now - 25 * 60 * 60 * 1000;
    const stale = async () => (incident.observe(completed(await storagePass(home, db)), now)?.stale ?? []).map(root => root.name);
    const finished = (fencedAt: number) => journal({ phase: 'complete', updatedAt: now, attempt: { state: 'complete', fence: { fencedAt, reason: 'terminal-completion' } } });
    finished(now - 60_000);
    expect(await stale()).toEqual([]);
    finished(dayAgo);
    expect(await stale()).toEqual([handoffName]);
    // An admission that failed before it published its owner pointer is never fenced and holds just as permanently.
    journal({ phase: 'failed', updatedAt: now, deadline: dayAgo });
    expect(await stale()).toEqual([handoffName]);
    expect(openDaemonIncident(db, GENERATED_STORAGE_TASK)).not.toBeNull();
  } finally { db.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

it('holds every release on an unreadable journal and keeps one incident open until a clean pass', async () => {
  const home = temporary(); const db = retentionDb(path.join(home, 'db'));
  const incident = new GeneratedStorageIncident(db, () => {});
  try {
    const pkg = await release(home, db, 'held', 'withdrawn', await deadOwner());
    const directory = path.join(home, 'config/local-sessions/handoff', handoffName); fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'journal.json'), '{');
    for (let pass = 0; pass < 2; pass++) {
      const result = await storagePass(home, db, true);
      expect(result.defects).toEqual([expect.objectContaining({ kind: 'defect', name: handoffName })]);
      expect(result.rows).toContainEqual(expect.objectContaining({ reference: pkg.reference, action: 'retain' }));
      expect(incident.observe(completed(result))).not.toBeNull();
    }
    expect(fs.existsSync(pkg.root)).toBe(true);
    const raised = openDaemonIncident(db, GENERATED_STORAGE_TASK);
    expect(raised).not.toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS n FROM operational_incidents').get()).toEqual({ n: 1 });
    fs.unlinkSync(path.join(directory, 'journal.json'));
    expect(incident.observe(completed(await storagePass(home, db, true)))).toBeNull();
    expect(openDaemonIncident(db, GENERATED_STORAGE_TASK)).toBeNull();
    expect(fs.existsSync(pkg.root)).toBe(false);
  } finally { db.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

it('raises on accumulated payloads whatever stops cleanup, and resolves once the count falls', () => {
  const home = temporary(); const db = retentionDb(path.join(home, 'db'));
  const incident = new GeneratedStorageIncident(db, () => {});
  try {
    const storage = path.join(home, 'accepted-releases');
    for (let index = 0; index <= ACCEPTED_PAYLOAD_ALARM; index++) fs.mkdirSync(path.join(storage, index % 2 ? '.v2' : '', `payload-${index}`), { recursive: true });
    fs.mkdirSync(path.join(storage, '.receipts'));
    expect(acceptedPayloads(home)).toBe(ACCEPTED_PAYLOAD_ALARM + 1);
    incident.observe(completed({ payloads: acceptedPayloads(home) }));
    const raised = openDaemonIncident(db, GENERATED_STORAGE_TASK);
    expect(raised).not.toBeNull();
    fs.rmSync(storage, { recursive: true });
    incident.observe(completed({ payloads: acceptedPayloads(home) }));
    expect(openDaemonIncident(db, GENERATED_STORAGE_TASK)).toBeNull();
  } finally { db.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

it('ignores a plain file or a foreign directory beside the handoffs: no hold, no defect, no sweep', async () => {
  const home = temporary(); const db = retentionDb(path.join(home, 'db'));
  try {
    const pkg = await release(home, db, 'unreferenced', 'withdrawn', await deadOwner());
    const handoffs = path.join(home, 'config/local-sessions/handoff'); fs.mkdirSync(handoffs, { recursive: true });
    const finder = path.join(handoffs, '.DS_Store'); fs.writeFileSync(finder, 'finder');
    const notes = path.join(handoffs, 'notes'); fs.mkdirSync(notes); fs.writeFileSync(path.join(notes, 'todo'), 'mine');
    const result = await storagePass(home, db, true);
    expect(result.defects).toEqual([]);
    expect(handoffRows(result)).toEqual([]);
    expect(fs.existsSync(pkg.root)).toBe(false);
    expect(fs.readFileSync(finder, 'utf8')).toBe('finder');
    expect(fs.readFileSync(path.join(notes, 'todo'), 'utf8')).toBe('mine');
  } finally { db.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

it('leaves debris to a later pass while admission holds the gateway lock, without failing the pass or raising', async () => {
  const home = temporary(); const db = retentionDb(path.join(home, 'db'));
  const incident = new GeneratedStorageIncident(db, () => {});
  try {
    const pkg = await release(home, db, 'unreferenced', 'withdrawn', await deadOwner());
    const directory = path.join(home, 'config/local-sessions/handoff', handoffName); fs.mkdirSync(directory, { recursive: true });
    let releaseGateway!: () => void; let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const hold = withInstallationGatewayLock(home, async () => { entered(); await new Promise<void>(resolve => { releaseGateway = resolve; }); });
    await ready;
    const result = await storagePass(home, db, true);
    expect(handoffRows(result)).toEqual([expect.objectContaining({ directory, action: 'busy' })]);
    expect(result.rows).toContainEqual(expect.objectContaining({ storage: 'releases', action: 'busy' }));
    expect(fs.existsSync(directory)).toBe(true);
    expect(fs.existsSync(pkg.root)).toBe(true);
    expect(incident.observe(completed(result))).toBeNull();
    expect(openDaemonIncident(db, GENERATED_STORAGE_TASK)).toBeNull();
    releaseGateway(); await hold;
    expect(handoffRows(await storagePass(home, db, true))).toEqual([{ storage: 'handoffs', key: 'debris', directory, action: 'swept' }]);
  } finally { db.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

it('separates a held scratch lock, which is busy, from a lock whose owner record is unreadable, which is a finding', async () => {
  const home = temporary(); const db = retentionDb(path.join(home, 'db'));
  const incident = new GeneratedStorageIncident(db, () => {});
  try {
    const parent = path.join(home, 'cache/acceptance'); const root = path.join(parent, 'interrupted');
    fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(path.join(root, 'data'), 'generated');
    const run = createOwnedRun({ root, instanceId: 'interrupted', processOwned: true, disposable: true, outputs: [{ path: 'data', kind: 'generated' }] });
    const metadata = path.join(root, 'metadata.json'); saveOwnedMetadata(metadata, { ownership: { ...run, processOwner: await deadOwner() } });
    finalizeOwnedRun(metadata, { expectedRevision: 1, outcome: 'failed', summary: 'Interrupted.' }, idle);
    fs.unlinkSync(metadata);
    const receipt = async () => {
      const result = await storagePass(home, db, true);
      return { action: result.rows.find(row => 'file' in row)?.action, found: incident.observe(completed(result)) };
    };
    await withOwnedRunLock(root, async () => expect(await receipt()).toEqual({ action: 'busy', found: null }));
    expect(openDaemonIncident(db, GENERATED_STORAGE_TASK)).toBeNull();
    const lock = path.join(parent, '.interrupted.lock'); fs.mkdirSync(lock);
    expect(await receipt()).toMatchObject({ action: 'cleanup-pending', found: { pending: [{ action: 'cleanup-pending' }] } });
    expect(openDaemonIncident(db, GENERATED_STORAGE_TASK)).not.toBeNull();
    fs.rmdirSync(lock);
    expect((await receipt()).found).toBeNull();
    expect(openDaemonIncident(db, GENERATED_STORAGE_TASK)).toBeNull();
    expect(fs.existsSync(root)).toBe(false);
  } finally { db.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

it('treats a recorded process group as live while a member remains and ended once its leader PID is reused', async () => {
  const root = temporary();
  const exited = (child: ReturnType<typeof spawn>) => new Promise(resolve => child.once('exit', resolve));
  const survivor = spawn('/bin/sh', ['-c', 'sleep 30 & read line'], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  const reuser = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
  try {
    await withOwnedRunLock(root, async () => {
      const leader = { pid: survivor.pid, identity: processIdentity(survivor.pid), group: true };
      const leaderExit = exited(survivor);
      survivor.stdin!.end();
      await leaderExit;
      expect(generatedChildrenIdle({ outputs: [], processes: [leader] }, root)).toBe(false);
      process.kill(-survivor.pid!, 'SIGKILL');
      await waitUntil(() => generatedChildrenIdle({ outputs: [], processes: [leader] }, root), 'the killed process group to end');
      const reused = { pid: reuser.pid, identity: 'Thu Nov 23 19:00:00 2026     /usr/bin/node acceptance', group: true };
      expect(generatedChildrenIdle({ outputs: [], processes: [reused] }, root)).toBe(true);
    });
  } finally {
    for (const child of [survivor, reuser]) try { process.kill(-child.pid!, 'SIGKILL'); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});
