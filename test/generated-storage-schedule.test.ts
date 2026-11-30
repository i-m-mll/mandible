import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { AuthQueue } from '../src/auth-queue.js';
import { GeneratedStorageMaintenance, STORAGE_PASS_INTERVAL_MS, STORAGE_RETRY_MS, type GeneratedStoragePass, type StorageEvent } from '../src/generated-storage.js';
import { STORAGE_FINDING_AGE_MS, STORAGE_HOLD_FINDING_AGE_MS, UnsettledStorage } from '../src/generated-storage-unsettled.js';
import { GENERATED_STORAGE_TASK, GeneratedStorageIncident } from '../src/generated-storage-incident.js';
import { openDaemonIncident } from '../src/operational-incidents.js';
import { DOMAIN_EVENTS } from '../src/contracts.js';
import { createMigratedDb } from './helpers/ledger-fixtures.js';
import { createNoopHookManager } from './helpers/auth-queue-fixtures.js';
import { testRuntimeRoot } from './helpers/runtime-isolation.js';
import { withLifecycleLock } from '../scripts/lifecycle-lock.mjs';
import { failedRow, runStorageSlice } from '../scripts/storage-pass.mjs';
import { holdLock } from './helpers/lock-holder.js';

const storage = 'releases';
type Cursor = { storage: string; after: string } | null;
/** One scripted slice: what it reports, and the error it ends with, if any. */
type Slice = { events: StorageEvent[]; error?: Error };
const entry = (key: string, action: string): StorageEvent[] => [
  { event: 'start', storage, key }, { event: 'end', storage, key, rows: [{ storage, key, action, reason: `${key} reason` }] }];
const end = (cursor: Cursor = null): StorageEvent => ({ event: 'slice', cursor, defects: [], roots: [], payloads: 0 });
const covers = (...events: StorageEvent[][]): Slice => ({ events: [...events.flat(), end()] });

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const temporary = () => fs.mkdtempSync(path.join(testRuntimeRoot, 'storage-schedule-'));

/** Maintenance over scripted slices; once they run out, `rest` answers every slice. */
function maintenance(scripted: Slice[], { rest = covers(), file = path.join(temporary(), 'unsettled.json') } = {}) {
  const cursors: Cursor[] = []; const passes: GeneratedStoragePass[] = [];
  const db = createMigratedDb();
  const incident = new GeneratedStorageIncident(db, () => {});
  const daemon = new GeneratedStorageMaintenance(async (cursor, report) => {
    cursors.push(cursor);
    const { events, error } = scripted.shift() ?? rest;
    for (const event of events) report(event);
    if (error) throw error;
  }, new UnsettledStorage(file), pass => { passes.push(pass); incident.observe(pass, pass.observedAt); });
  const open = () => openDaemonIncident(db, GENERATED_STORAGE_TASK) !== null;
  return { daemon, cursors, passes, open, file };
}

it('starts a pass at startup, on approval-request events and hourly, and none on the 30-second tick', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const requested = vi.spyOn(GeneratedStorageMaintenance.prototype, 'enqueue').mockImplementation(() => {});
  const db = createMigratedDb({ path: path.join(temporary(), 'ledger.db') });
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
  } finally { await queue.dispose(); db.close(); }
});

it('continues at once from a cursor and after an interrupted entry, keeping the rows already reported', async () => {
  vi.useFakeTimers();
  const { daemon, cursors, passes } = maintenance([
    { events: [...entry('a', 'cleanup-pending'), end({ storage, after: 'a' })] },
    { events: [...entry('b', 'cleanup-pending'), { event: 'start', storage, key: 'c' }], error: new Error('stopped at the limit') },
    covers(entry('d', 'disposed')),
  ]);
  daemon.enqueue();
  await vi.advanceTimersByTimeAsync(0);
  expect(cursors).toEqual([null, { storage, after: 'a' }, { storage, after: 'c' }]);
  expect(passes).toEqual([expect.objectContaining({ outcome: 'completed', slices: 3, interrupted: 1 })]);
  expect(passes[0].unsettled.map(({ entries, action, reason }) => [entries[0].key, action, reason])).toEqual([
    ['a', 'cleanup-pending', 'a reason'], ['b', 'cleanup-pending', 'b reason'], ['c', 'interrupted', 'stopped at the limit']]);
  await daemon.stop();
});

it('runs one pass at a time with at most one more queued', async () => {
  vi.useFakeTimers();
  const gates: Array<() => void> = []; let passes = 0;
  const daemon = new GeneratedStorageMaintenance((_cursor, report) => new Promise(resolve => gates.push(() => { report(end()); resolve(); })),
    new UnsettledStorage(path.join(temporary(), 'unsettled.json')), () => { passes += 1; });
  daemon.enqueue();
  await vi.advanceTimersByTimeAsync(0);
  for (let request = 0; request < 3; request++) daemon.enqueue();
  await vi.advanceTimersByTimeAsync(0);
  expect(gates).toHaveLength(1);
  gates[0]();
  await vi.advanceTimersByTimeAsync(0);
  expect([passes, gates.length]).toEqual([1, 2]);
  gates[1]();
  await vi.advanceTimersByTimeAsync(0);
  expect([passes, gates.length]).toEqual([2, 2]);
  await daemon.stop();
});

it.each(['interrupted', 'cleanup-pending'])('retries a %s entry every minute for 15 minutes across a restart, then leaves the finding to the hourly pass', async action => {
  vi.useFakeTimers();
  const rest = covers(entry('stuck', action), entry('fine', 'disposed'));
  const first = maintenance([], { rest });
  first.daemon.start();
  await vi.advanceTimersByTimeAsync(10 * STORAGE_RETRY_MS);
  expect(first.passes).toHaveLength(11);
  expect(first.open()).toBe(false);
  await first.daemon.stop();
  await vi.advanceTimersByTimeAsync(STORAGE_RETRY_MS);
  expect(first.passes).toHaveLength(11);

  const second = maintenance([], { rest, file: first.file });
  second.daemon.start();
  await vi.advanceTimersByTimeAsync(STORAGE_FINDING_AGE_MS - 11 * STORAGE_RETRY_MS - 1);
  expect(second.open()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(second.open()).toBe(true);
  const passes = second.passes.length;
  await vi.advanceTimersByTimeAsync(30 * STORAGE_RETRY_MS);
  expect(second.passes).toHaveLength(passes);
  await vi.advanceTimersByTimeAsync(STORAGE_PASS_INTERVAL_MS);
  expect(second.passes).toHaveLength(passes + 1);
  expect(second.open()).toBe(true);
  await second.daemon.stop();

  // The entry is gone: the next pass no longer lists it.
  const third = maintenance([], { file: first.file });
  third.daemon.enqueue();
  await vi.advanceTimersByTimeAsync(0);
  expect(third.passes[0].unsettled).toEqual([]);
  await third.daemon.stop();
});

it('starts the 15 minutes again when an entry was settled in between', async () => {
  vi.useFakeTimers();
  const stuck = covers(entry('a', 'cleanup-pending'));
  const { daemon, passes, open } = maintenance([stuck, covers(entry('a', 'disposed')), stuck]);
  daemon.enqueue();
  await vi.advanceTimersByTimeAsync(STORAGE_RETRY_MS);
  expect(passes.map(pass => pass.unsettled.length)).toEqual([1, 0]);
  await vi.advanceTimersByTimeAsync(STORAGE_FINDING_AGE_MS);
  daemon.enqueue();
  await vi.advanceTimersByTimeAsync(0);
  expect(passes.at(-1)!.unsettled).toHaveLength(1);
  expect(open()).toBe(false);
  await daemon.stop();
});

it('fails a pass that fails outside an entry, forgets nothing it did not reach, and resolves on the next clean pass', async () => {
  vi.useFakeTimers();
  const { daemon, passes, open } = maintenance([
    covers(entry('a', 'cleanup-pending'), entry('b', 'cleanup-pending')),
    { events: entry('a', 'disposed'), error: new Error('listing failed') },
  ]);
  daemon.enqueue();
  await vi.advanceTimersByTimeAsync(0);
  expect(open()).toBe(false);
  await vi.advanceTimersByTimeAsync(STORAGE_RETRY_MS);
  expect(passes[1]).toMatchObject({ outcome: 'failed', error: new Error('listing failed'), unsettled: [{ entries: [{ key: 'b' }] }] });
  expect(open()).toBe(true);
  await vi.advanceTimersByTimeAsync(STORAGE_RETRY_MS);
  expect(open()).toBe(false);
  await daemon.stop();
});

it('fails the pass on an unreadable record of unsettled entries, and starts it again', async () => {
  vi.useFakeTimers();
  const file = path.join(temporary(), 'unsettled.json');
  fs.writeFileSync(file, '{');
  const { daemon, passes } = maintenance([covers(entry('a', 'cleanup-pending'))], { file });
  daemon.enqueue();
  await vi.advanceTimersByTimeAsync(0);
  expect(passes[0]).toMatchObject({ outcome: 'failed', unsettled: [{ entries: [{ key: 'a' }] }] });
  await vi.advanceTimersByTimeAsync(STORAGE_RETRY_MS);
  expect(passes[1]).toMatchObject({ outcome: 'completed', unsettled: [] });
  await daemon.stop();
});

/** Passes whose entries all need the lifecycle lock of `root`. Only `Date` is fake, so the locks are real. */
function contended(root: string, file: string) {
  const db = createMigratedDb();
  const incident = new GeneratedStorageIncident(db, () => {});
  const unsettled = new UnsettledStorage(file);
  const reconcile = async () => {
    try { return await withLifecycleLock(root, () => [{ action: 'disposed' }], { recoverStale: true }); }
    catch (error) { return [failedRow(error)]; }
  };
  return async () => {
    const { promise, resolve } = Promise.withResolvers<GeneratedStoragePass>();
    const daemon = new GeneratedStorageMaintenance(async (cursor, report) => {
      const slice = await runStorageSlice([{ name: storage, entries: () => ['a', 'b'].map(key => ({ key, reconcile })) }],
        { cursor, report, until: Infinity } as any);
      report({ event: 'slice', cursor: slice.cursor, defects: [], roots: [], payloads: 0 });
    }, unsettled, resolve);
    daemon.enqueue();
    const observed = await promise;
    await daemon.stop();
    return { unsettled: observed.unsettled, finding: incident.observe(observed, observed.observedAt) };
  };
}

it.skipIf(process.platform !== 'darwin')('makes one finding of a hold that several entries have waited on for 60 minutes, across a restart', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const directory = temporary();
  const root = path.join(directory, 'root');
  const file = path.join(directory, 'unsettled.json');
  const holder = await holdLock(root);
  const since = Date.now();
  try {
    const first = await contended(root, file)();
    expect(first).toEqual({ finding: null, unsettled: [expect.objectContaining({ action: 'busy', since,
      hold: { id: expect.any(String), lock: path.join(directory, '.root.lock.process'), pid: holder.pid },
      entries: [{ storage, key: 'a' }, { storage, key: 'b' }] })] });
    const restarted = contended(root, file);
    vi.setSystemTime(since + 59 * 60_000);
    expect(await restarted()).toEqual({ finding: null, unsettled: [expect.objectContaining({ since })] });
    vi.setSystemTime(since + STORAGE_HOLD_FINDING_AGE_MS);
    expect((await restarted()).finding).toMatchObject({ unsettled: [{ since, hold: first.unsettled[0].hold }] });
  } finally { await holder.exit(); }
});

it.skipIf(process.platform !== 'darwin').each(['another process', 'the same process'])('starts again for a later hold by %s', async by => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const directory = temporary();
  const root = path.join(directory, 'root');
  let holder = await holdLock(root);
  const since = Date.now();
  try {
    const pass = contended(root, path.join(directory, 'unsettled.json'));
    const [before] = (await pass()).unsettled;
    if (by === 'the same process') await holder.retake();
    else { await holder.exit(); holder = await holdLock(root); }
    vi.setSystemTime(since + STORAGE_HOLD_FINDING_AGE_MS);
    const later = await pass();
    expect(later).toEqual({ finding: null, unsettled: [expect.objectContaining({ action: 'busy', since: Date.now() })] });
    expect(later.unsettled[0].hold!.id).not.toBe(before.hold!.id);
    expect(later.unsettled[0].hold!.pid === before.hold!.pid).toBe(by === 'the same process');
  } finally { await holder.exit(); }
});
