import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createPendingRelease } from '../scripts/accepted-release.mjs';
import { acceptedReleaseStorage } from '../scripts/accepted-release-retention.mjs';
import { generatedScratchStorage } from '../scripts/generated-scratch.mjs';
import { generatedStorage } from '../scripts/generated-storage.mjs';
import { GeneratedStorageIncident } from '../src/generated-storage-incident.js';
import { createOwnedRun, finalizeOwnedRun, saveOwnedMetadata } from '../scripts/owned-run.mjs';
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

  it.each(['handoffs', 'release', 'scratch run'])('are cleanup-pending behind a lock whose owner cannot be read: %s', async kind => {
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
      [lock, key] = [scratchRun(home, 'locked', producer).lock, 'run/locked'];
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
});

describe('cache root', () => {
  /** A decoded source of `bytes` bytes, written `age` seconds ago, with its manifest. */
  function decoded(root: string, digit: string, bytes: number, age: number) {
    const digest = digit.repeat(64);
    const file = path.join(root, `${digest}.jsonl`);
    fs.writeFileSync(file, Buffer.alloc(bytes));
    const when = Date.now() / 1000 - age;
    fs.utimesSync(file, when, when);
    fs.writeFileSync(path.join(root, `${digit.repeat(63)}f.json`), JSON.stringify({ digest }));
    return file;
  }

  it('trims logical sources over budget to it, oldest first, with their manifests', async () => {
    const { db, options } = installation();
    const root = path.join(options.cache, 'logical-sources');
    fs.mkdirSync(root, { recursive: true });
    const [oldest, older, newest] = [decoded(root, 'a', 400, 30), decoded(root, 'b', 400, 20), decoded(root, 'c', 400, 10)];
    const orphan = path.join(root, `${'d'.repeat(64)}.json`);
    fs.writeFileSync(orphan, JSON.stringify({ digest: 'e'.repeat(64) }));
    const inventory = await generatedStorage({ ...options, db, logicalSourceBudget: 800 } as any);
    expect([oldest, older, newest, orphan].every(file => fs.existsSync(file))).toBe(true);
    expect(inventory.rows.find(row => row.storage === 'logical-sources')?.action).toBe('trim');
    await generatedStorage({ ...options, db, apply: true, logicalSourceBudget: 800 } as any);
    expect([oldest, older, newest, orphan].map(file => fs.existsSync(file))).toEqual([false, true, true, false]);
    expect(fs.readdirSync(root).filter(name => name.endsWith('.json'))).toHaveLength(2);
  });

  it('reports an unclassed entry as a defect that raises the incident', async () => {
    const { db, options } = installation();
    for (const name of ['conversations', 'acceptance', 'production-stderr.log.3', 'unknown-cache']) fs.mkdirSync(path.join(options.cache, name), { recursive: true });
    const { defects, roots, payloads } = await generatedStorage({ ...options, db } as any);
    expect(defects).toEqual([expect.objectContaining({ storage: 'cache', name: 'unknown-cache' })]);
    const found = new GeneratedStorageIncident(db, () => {}).observe({ outcome: 'completed', result: { defects, roots, payloads }, rows: [] });
    expect(found?.defects).toHaveLength(1);
  });
});
