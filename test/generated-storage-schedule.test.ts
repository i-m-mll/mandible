import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { AuthQueue } from '../src/auth-queue.js';
import { GeneratedStorageMaintenance, STORAGE_BUSY_RETRY_MS, STORAGE_PASS_INTERVAL_MS, type GeneratedStoragePass, type GeneratedStorageSlice } from '../src/generated-storage.js';
import { GENERATED_STORAGE_TASK, GeneratedStorageIncident } from '../src/generated-storage-incident.js';
import { openDaemonIncident } from '../src/operational-incidents.js';
import { DOMAIN_EVENTS } from '../src/contracts.js';
import { createMigratedDb } from './helpers/ledger-fixtures.js';
import { createNoopHookManager } from './helpers/auth-queue-fixtures.js';
import { testRuntimeRoot } from './helpers/runtime-isolation.js';

const slice = (fields: Partial<GeneratedStorageSlice> = {}): GeneratedStorageSlice => ({ rows: [], defects: [], roots: [], payloads: 0, cursor: null, ...fields });
const row = (action: string) => ({ storage: 'releases', action });

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** Passes over scripted slices; a slice not scripted is complete and clean. */
function maintenance(scripted: Array<GeneratedStorageSlice | Error> = []) {
  const cursors: unknown[] = []; const passes: GeneratedStoragePass[] = [];
  const storage = new GeneratedStorageMaintenance(async cursor => {
    cursors.push(cursor);
    const next = scripted.shift() ?? slice();
    if (next instanceof Error) throw next;
    return next;
  }, pass => passes.push(pass));
  return { storage, cursors, passes };
}

it('starts a pass at startup, on approval-request events and hourly, and none on the 30-second tick', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const requested = vi.spyOn(GeneratedStorageMaintenance.prototype, 'enqueue').mockImplementation(() => {});
  const root = fs.mkdtempSync(path.join(testRuntimeRoot, 'storage-schedule-'));
  const db = createMigratedDb({ path: path.join(root, 'ledger.db') });
  const queue = new AuthQueue({ db, hookManager: createNoopHookManager(), broadcast: () => {} });
  const internals = queue as unknown as { startupRecovery: Promise<void>; sweepSuccessfulMergeFinalizers: () => Promise<void>; broadcast: (event: unknown) => void };
  try {
    await internals.startupRecovery;
    expect(requested).toHaveBeenCalledTimes(1);
    const idleWork = vi.spyOn(internals, 'sweepSuccessfulMergeFinalizers').mockResolvedValue();
    await vi.advanceTimersByTimeAsync(10 * 30_000);
    expect(idleWork).toHaveBeenCalled();
    expect(requested).toHaveBeenCalledTimes(1);
    for (const [index, event] of [DOMAIN_EVENTS.AUTH_RESOLVED, DOMAIN_EVENTS.AUTH_UPDATED, DOMAIN_EVENTS.AUTH_LIFECYCLE].entries()) {
      internals.broadcast({ event, data: { request_id: 'request', status: 'denied' } });
      expect(requested).toHaveBeenCalledTimes(index + 2);
    }
    await vi.advanceTimersByTimeAsync(STORAGE_PASS_INTERVAL_MS - 10 * 30_000);
    expect(requested).toHaveBeenCalledTimes(5);
  } finally { await queue.dispose(); db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

it('continues a pass at once from its cursor and reports it only when every class is covered', async () => {
  vi.useFakeTimers();
  const cursor = { storage: 'releases', after: 'k' };
  const { storage, cursors, passes } = maintenance([slice({ rows: [row('cleanup-pending')], cursor }), slice({ rows: [row('disposed')] })]);
  storage.enqueue();
  await vi.advanceTimersByTimeAsync(0);
  expect(cursors).toEqual([null, cursor]);
  expect(passes).toEqual([expect.objectContaining({ outcome: 'completed', slices: 2, result: expect.objectContaining({ rows: [row('cleanup-pending'), row('disposed')] }) })]);
  await storage.stop();
});

it('runs one pass at a time with at most one more queued', async () => {
  vi.useFakeTimers();
  const gates: Array<() => void> = []; let passes = 0;
  const storage = new GeneratedStorageMaintenance(() => new Promise(resolve => gates.push(() => resolve(slice()))), () => { passes += 1; });
  storage.enqueue();
  await vi.advanceTimersByTimeAsync(0);
  for (let request = 0; request < 3; request++) storage.enqueue();
  await vi.advanceTimersByTimeAsync(0);
  expect(gates).toHaveLength(1);
  gates[0]();
  await vi.advanceTimersByTimeAsync(0);
  expect([passes, gates.length]).toEqual([1, 2]);
  gates[1]();
  await vi.advanceTimersByTimeAsync(0);
  expect([passes, gates.length]).toEqual([2, 2]);
  await storage.stop();
});

it('retries once a minute after a busy lock until none is busy, and not after stopping', async () => {
  vi.useFakeTimers();
  const cursor = { storage: 'releases', after: 'k' };
  const { storage, passes } = maintenance([slice({ rows: [row('busy')], cursor }), slice(), slice({ rows: [row('busy')] }), slice(), slice({ rows: [row('busy')] })]);
  storage.enqueue();
  await vi.advanceTimersByTimeAsync(STORAGE_BUSY_RETRY_MS - 1);
  expect(passes).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(passes).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(STORAGE_BUSY_RETRY_MS);
  expect(passes.map(pass => pass.busy)).toEqual([1, 1, 0]);
  await vi.advanceTimersByTimeAsync(10 * STORAGE_BUSY_RETRY_MS);
  expect(passes).toHaveLength(3);
  storage.enqueue();
  await vi.advanceTimersByTimeAsync(0);
  await storage.stop();
  await vi.advanceTimersByTimeAsync(10 * STORAGE_BUSY_RETRY_MS);
  expect(passes).toHaveLength(4);
});

it('opens the incident on a finding or a failed pass, not on a busy lock, and resolves it on the next clean complete pass', async () => {
  vi.useFakeTimers();
  const db = createMigratedDb();
  const incident = new GeneratedStorageIncident(db, () => {});
  const scripted: Array<GeneratedStorageSlice | Error> = [];
  const storage = new GeneratedStorageMaintenance(async () => {
    const next = scripted.shift() ?? slice();
    if (next instanceof Error) throw next;
    return next;
  }, pass => { incident.observe(pass); });
  const open = async (...slices: Array<GeneratedStorageSlice | Error>) => {
    scripted.push(...slices); storage.enqueue();
    await vi.advanceTimersByTimeAsync(1000);
    expect(scripted).toEqual([]);
    return openDaemonIncident(db, GENERATED_STORAGE_TASK) !== null;
  };
  const cursor = { storage: 'handoffs', after: 'debris' };
  try {
    expect(await open(slice({ rows: [row('busy')] }))).toBe(false);
    expect(await open(slice({ rows: [row('cleanup-pending')], cursor }), slice())).toBe(true);
    expect(await open(slice())).toBe(false);
    expect(await open(slice({ cursor }), new Error('stopped'))).toBe(true);
    expect(await open(slice({ rows: [row('busy')] }))).toBe(false);
  } finally { await storage.stop(); db.close(); }
});
