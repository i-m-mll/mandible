import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createPendingRelease } from '../scripts/accepted-release.mjs';
import { acceptedReleaseStorage } from '../scripts/accepted-release-retention.mjs';
import { generatedScratchStorage } from '../scripts/generated-scratch.mjs';
import { generatedStorage } from '../scripts/generated-storage.mjs';
import { withLifecycleLock } from '../scripts/lifecycle-lock.mjs';
import { createOwnedRun, finalizeOwnedRun, saveOwnedMetadata } from '../scripts/owned-run.mjs';
import { acquireProcessLock } from '../scripts/process-lock.mjs';
import { failedRow } from '../scripts/storage-pass.mjs';
import { deadOwner, retainedRelease } from './helpers/accepted-release-fixture.js';
import { installation } from './helpers/storage-installation.js';

/** A disposable scratch run whose producer has exited. */
function scratchRun(home: string, name: string, processOwner: Awaited<ReturnType<typeof deadOwner>>) {
  const parent = path.join(home, 'cache/acceptance');
  const root = path.join(parent, name);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'data'), 'generated');
  const run = createOwnedRun({ root, instanceId: name, processOwned: true, disposable: true, outputs: [{ path: 'data', kind: 'generated' }] });
  const metadata = path.join(root, 'metadata.json');
  saveOwnedMetadata(metadata, { ownership: { ...run, processOwner } });
  return { parent, root, metadata, lock: path.join(parent, `.${name}.lock`) };
}

/** One whose metadata is gone, so that only its receipt can finish its cleanup. */
function scratchReceipt(home: string, name: string, processOwner: Awaited<ReturnType<typeof deadOwner>>) {
  const run = scratchRun(home, name, processOwner);
  const receipt = finalizeOwnedRun(run.metadata, { expectedRevision: 1, outcome: 'failed', summary: 'Interrupted.' }).ownership.receipt as string;
  fs.unlinkSync(run.metadata);
  return { ...run, receipt };
}

describe.skipIf(process.platform !== 'darwin')('storage entries', () => {
  it('are each covered exactly once across slices, whatever earlier slices removed', async () => {
    const { home, db, options } = installation();
    const producer = await deadOwner();
    const roots = ['a', 'b', 'c'].map(name => scratchRun(home, name, producer).root);
    for (const id of ['one', 'two']) roots.push((await retainedRelease(home, db, id, 'withdrawn', producer)).root);
    const rows = []; const cursors: unknown[] = [];
    for (let cursor; cursor !== null;) {
      const slice: Awaited<ReturnType<typeof generatedStorage>> = await generatedStorage({ ...options, db, apply: true, cursor, until: 0 } as any);
      expect(cursors).not.toContainEqual(slice.cursor);
      rows.push(...slice.rows); cursors.push(cursor = slice.cursor);
    }
    expect(cursors.length).toBeGreaterThan(roots.length);
    expect(roots.filter(root => fs.existsSync(root))).toEqual([]);
    expect(rows.filter(row => row.action === 'delete-owned')).toHaveLength(roots.length);
  });

  it.each(['handoffs', 'release', 'scratch run', 'scratch receipt'])('are cleanup-pending behind a lock whose owner cannot be read: %s', async kind => {
    const { home, db, options } = installation();
    const producer = await deadOwner();
    let lock: string; let key: string;
    if (kind === 'handoffs') {
      const directory = path.join(home, 'config/local-sessions/handoff', `${randomUUID()}-${randomUUID()}`);
      fs.mkdirSync(directory, { recursive: true });
      [lock, key] = [path.join(home, 'config/local-sessions/.gateway.lock'), 'debris'];
    } else if (kind === 'release') {
      const { root } = await retainedRelease(home, db, 'locked', 'withdrawn', producer);
      [lock, key] = [path.join(path.dirname(root), '.locked.lock'), 'accepted-releases/locked'];
    } else {
      const { lock: scratch, receipt } = kind === 'scratch run' ? { ...scratchRun(home, 'locked', producer), receipt: null } : scratchReceipt(home, 'locked', producer);
      [lock, key] = [scratch, receipt ? `receipt/${path.basename(receipt)}` : 'run/locked'];
    }
    fs.mkdirSync(lock);
    const actions = async () => (await generatedStorage({ ...options, db, apply: true })).rows.filter(row => row.key === key).map(row => row.action);
    expect(await actions()).toEqual(['cleanup-pending']);
    fs.rmdirSync(lock);
    expect(await actions()).not.toContain('cleanup-pending');
  });

  it('that are gone by the time they are reconciled are settled', async () => {
    const { home, db } = installation();
    const pending = await createPendingRelease({ storage: path.join(home, 'accepted-releases/.v2'),
      ownership: { runId: 'gone', instanceId: 'gone', project: 'project', workUnit: 'unit' } });
    const { parent, receipt, root } = scratchReceipt(home, 'gone', await deadOwner());
    const listed = [...acceptedReleaseStorage(db, home, { apply: true }).entries(), ...generatedScratchStorage(parent, { apply: true }).entries()];
    expect(listed.map(entry => entry.key).sort()).toEqual(['.v2/gone', `receipt/${path.basename(receipt)}`, 'run/gone']);
    for (const removed of [pending.root, receipt, root]) fs.rmSync(removed, { recursive: true });
    const rows = (await Promise.all(listed.map(entry => entry.reconcile()))).flat();
    expect(rows.filter(row => ['busy', 'cleanup-pending'].includes(row.action))).toEqual([]);
  });

  it.each([
    ['missing', (file: string) => fs.unlinkSync(file)],
    ['unreadable', (file: string) => fs.writeFileSync(file, '{')],
    ['only a PID', (file: string) => fs.writeFileSync(file, String(process.pid))],
    ['left by an earlier holder', (file: string, earlier: string) => fs.writeFileSync(file, earlier)],
  ])('behind a held basic lock have no hold when its owner record is %s', async (_label, replace) => {
    const { home } = installation();
    const lock = path.join(home, '.namespace');
    const earlier = await acquireProcessLock(lock);
    const record = fs.readFileSync(`${lock}.owner`, 'utf8');
    await earlier.release();
    const held = await acquireProcessLock(lock);
    const refused = async () => failedRow(await acquireProcessLock(lock).catch((error: unknown) => error));
    try {
      expect(await refused()).toMatchObject({ action: 'busy', hold: { id: held.hold, lock, pid: process.pid } });
      replace(`${lock}.owner`, record);
      expect(await refused()).toEqual({ action: 'cleanup-pending', reason: expect.stringContaining(lock) });
    } finally { await held.release(); }
  });

  it('keep one hold while its owner outlives the kernel guard', async () => {
    const { home } = installation();
    const root = path.join(home, 'root');
    const refused = async () => failedRow(await withLifecycleLock(root, () => undefined, { recoverStale: true }).catch((error: unknown) => error));
    await expect(withLifecycleLock(root, async () => {
      const before = await refused();
      const { guardPid } = JSON.parse(fs.readFileSync(path.join(home, '.root.lock/owner.json'), 'utf8'));
      process.kill(guardPid, 'SIGKILL');
      const after = await refused();
      expect([before.action, after.action]).toEqual(['busy', 'busy']);
      expect(after.hold!.id).toBe(before.hold!.id);
    })).rejects.toMatchObject({ code: 'PROCESS_LOCK_LOST' });
  });
});
