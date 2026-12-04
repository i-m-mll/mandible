import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { GeneratedStorageMaintenance, generatedStorageSliceRunner, type GeneratedStoragePass, type StorageEvent } from '../src/generated-storage.js';
import { GeneratedStorageIncident } from '../src/generated-storage-incident.js';
import { certifiedRelease, deadOwner, retainedRelease } from './helpers/accepted-release-fixture.js';
import { installation } from './helpers/storage-installation.js';
import { waitUntil } from './helpers/wait-until.js';

const preload = path.resolve('test/helpers/storage-fault.mjs');
afterEach(() => { vi.unstubAllEnvs(); });

const faultEnv = (root: string, point: string, action: 'kill' | 'hang', marker: string) => {
  vi.stubEnv('BUN_OPTIONS', `--preload=${preload}`);
  vi.stubEnv('MANDIBLE_TEST_STORAGE_FAULT', JSON.stringify({ root, point, action, marker }));
};

type SliceOptions = Omit<Parameters<typeof generatedStorageSliceRunner>[0], 'previews'>;

/** One pass of the real slice process. */
function startPass(options: SliceOptions) {
  const { promise, resolve } = Promise.withResolvers<GeneratedStoragePass>();
  const events: StorageEvent[] = [];
  const run = generatedStorageSliceRunner({ ...options, daemonPass: true });
  const maintenance = new GeneratedStorageMaintenance((cursor, report, signal) => run(cursor, event => { events.push(event); report(event); }, signal), resolve,
    { find: () => ({ missing: [], errors: [] }), failed: () => {} });
  maintenance.enqueue();
  return { maintenance, promise, events };
}

async function pass(options: SliceOptions) {
  const { maintenance, promise, events } = startPass(options);
  const result = await promise;
  await maintenance.stop();
  return { ...result, events };
}

const cleanup = (root: string) => JSON.parse(fs.readFileSync(path.join(path.dirname(root), '.receipts', `${path.basename(root)}.json`), 'utf8')).cleanup;

describe.skipIf(process.platform !== 'darwin')('the storage slice process', () => {
  it('disposes of several releases in one pass without stopping a slice', async () => {
    const { home, db, options } = installation();
    const producer = await deadOwner();
    const roots: string[] = [];
    for (const id of ['a', 'b', 'c']) roots.push((await retainedRelease(home, db, id, 'withdrawn', producer)).root);
    expect(await pass(options)).toMatchObject({ outcome: 'completed', interrupted: 0 });
    expect(roots.filter(root => fs.existsSync(root))).toEqual([]);
  });

  it('stops a hung disposal, reconciles the entries on both sides of it, reports it, and completes it on the next pass', async () => {
    const { home, db, options } = installation();
    const producer = await deadOwner();
    const roots: Record<string, string> = {};
    for (const id of ['a', 'b', 'c']) roots[id] = (await retainedRelease(home, db, id, 'withdrawn', producer)).root;
    faultEnv(roots.b, 'files partly removed', 'hang', path.join(home, 'hung'));
    const first = await pass({ ...options, limitMs: 6000 });
    expect(first).toMatchObject({ outcome: 'completed', slices: 2, interrupted: 1 });
    const incident = new GeneratedStorageIncident(db, () => {});
    expect(incident.observe(first)?.pending).toEqual([{ storage: 'releases', key: 'accepted-releases/b', action: 'interrupted', reason: 'stopped at the 6 s limit' }]);
    expect(Object.values(roots).map(root => fs.existsSync(root))).toEqual([false, true, false]);
    expect(incident.observe(await pass(options))).toBeNull();
    expect(fs.existsSync(roots.b)).toBe(false);
  });

  it('stops during a disposal without waiting for it, and the startup pass completes it', async () => {
    const { home, db, options } = installation();
    const { root } = await certifiedRelease(home, db, 'stopped', 'withdrawn', await deadOwner());
    const marker = path.join(home, 'hung');
    faultEnv(root, 'files partly removed', 'hang', marker);
    const { maintenance } = startPass(options);
    await waitUntil(() => fs.existsSync(marker), 'the disposal to start removing files');
    const stopping = performance.now();
    await maintenance.stop();
    // The slice limit is 120 s.
    expect(performance.now() - stopping).toBeLessThan(10_000);
    expect(() => process.kill(Number(fs.readFileSync(marker, 'utf8')), 0)).toThrow();
    expect(fs.existsSync(root)).toBe(true);
    expect(await pass(options)).toMatchObject({ outcome: 'completed', interrupted: 0 });
    expect(fs.existsSync(root)).toBe(false);
  });

  it('completes a disposal that was killed at any step', async () => {
    const producer = await deadOwner();
    const points = ['marked', 'receipt saved', 'files partly removed', 'metadata removed', 'cleanup recorded'];
    await Promise.all(points.flatMap(point => [retainedRelease, certifiedRelease].map(async create => {
      const { home, db, options } = installation();
      const { root } = await create(home, db, 'killed', 'withdrawn', producer);
      const marker = path.join(home, 'killed');
      const child = spawn(process.execPath, ['--no-install', `--preload=${preload}`, path.resolve('scripts/generated-storage.mjs'), '--apply',
        '--home', options.home, '--cache', options.cache, '--db', options.db], { stdio: 'ignore',
        env: { ...process.env, MANDIBLE_TEST_STORAGE_FAULT: JSON.stringify({ root, point, action: 'kill', marker }) } });
      const [, signal] = await once(child, 'exit');
      expect([signal, fs.existsSync(marker)], point).toEqual(['SIGKILL', true]);
      expect(await pass(options), point).toMatchObject({ outcome: 'completed', interrupted: 0 });
      expect([fs.existsSync(root), cleanup(root)], point).toEqual([false, 'completed']);
      const locks = path.join(path.dirname(root), '.run-locks');
      expect(fs.existsSync(locks) ? fs.readdirSync(locks) : [], point).toEqual([]);
    })));
  });
});
