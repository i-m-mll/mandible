import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { RequestQueue } from '../src/request-queue.js';
import { GeneratedStorageMaintenance, STORAGE_PASS_INTERVAL_MS, type GeneratedStoragePass, type StorageEvent } from '../src/generated-storage.js';
import { GENERATED_STORAGE_TASK, GeneratedStorageIncident, type GeneratedStorageFindings } from '../src/generated-storage-incident.js';
import { openDaemonIncident } from '../src/operational-incidents.js';
import { DOMAIN_EVENTS } from '../src/contracts.js';
import { createMigratedDb } from './helpers/ledger-fixtures.js';
import { createNoopHookManager } from './helpers/noop-hook-manager.js';
import { testRuntimeRoot } from './helpers/runtime-isolation.js';
import { waitUntilPasses } from './helpers/wait-until.js';

const storage = 'releases';
type Cursor = { storage: string; after: string } | null;
/** One scripted slice: what it reports, and the error it ends with, if any. */
type Slice = { events: StorageEvent[]; error?: Error };
const entry = (key: string, action: string): StorageEvent[] => [
  { event: 'start', storage, key }, { event: 'end', storage, key, rows: [{ storage, key, action, reason: `${key} reason` }] }];
const end = (cursor: Cursor = null): StorageEvent => ({ event: 'slice', cursor, defects: [], roots: [], payloads: 0 });
const covers = (...events: StorageEvent[][]): Slice => ({ events: [...events.flat(), end()] });

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const noWorktrees = { find: () => ({ missing: [], errors: [] }), failed: () => {} };
const temporary = () => fs.mkdtempSync(path.join(testRuntimeRoot, 'storage-schedule-'));

/** Maintenance over scripted slices; once they run out, every slice is clean. */
function maintenance(scripted: Slice[]) {
  const cursors: Cursor[] = []; const passes: GeneratedStoragePass[] = [];
  const findings: Array<GeneratedStorageFindings | null> = [];
  const db = createMigratedDb();
  const incident = new GeneratedStorageIncident(db, () => {});
  const daemon = new GeneratedStorageMaintenance(async (cursor, report) => {
    cursors.push(cursor);
    const { events, error } = scripted.shift() ?? covers();
    for (const event of events) report(event);
    if (error) throw error;
  }, pass => { passes.push(pass); findings.push(incident.observe(pass)); }, noWorktrees);
  const open = () => openDaemonIncident(db, GENERATED_STORAGE_TASK) !== null;
  return { daemon, cursors, passes, findings, open };
}

it('starts a pass at startup, on approval-request events and hourly, and none on the request checks', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const requested = vi.spyOn(GeneratedStorageMaintenance.prototype, 'enqueue').mockImplementation(() => {});
  const db = createMigratedDb({ path: path.join(temporary(), 'ledger.db') });
  const queue = new RequestQueue({ db, hookManager: createNoopHookManager(), broadcast: () => {} });
  const internals = queue as unknown as { startupRecovery: Promise<void>; runBackstop: () => Promise<void>; broadcast: (event: unknown) => void };
  try {
    await internals.startupRecovery;
    expect(requested).toHaveBeenCalledTimes(1);
    const backstop = vi.spyOn(internals, 'runBackstop').mockResolvedValue();
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(backstop).toHaveBeenCalled();
    expect(requested).toHaveBeenCalledTimes(1);
    for (const [index, event] of [DOMAIN_EVENTS.REQUEST_RESOLVED, DOMAIN_EVENTS.REQUEST_UPDATED, DOMAIN_EVENTS.REQUEST_LIFECYCLE].entries()) {
      internals.broadcast({ event, data: { request_id: 'request', status: 'denied' } });
      expect(requested).toHaveBeenCalledTimes(index + 2);
    }
    await vi.advanceTimersByTimeAsync(STORAGE_PASS_INTERVAL_MS - 15 * 60_000);
    expect(requested).toHaveBeenCalledTimes(5);
  } finally { await queue.dispose(); db.close(); }
});

it('continues at once from a cursor and after an interrupted entry, keeping the rows already reported', async () => {
  vi.useFakeTimers();
  const { daemon, cursors, passes, findings, open } = maintenance([
    { events: [...entry('a', 'busy'), end({ storage, after: 'a' })] },
    { events: [...entry('b', 'cleanup-pending'), { event: 'start', storage, key: 'c' }], error: new Error('stopped at the limit') },
    covers(entry('d', 'disposed')),
  ]);
  daemon.enqueue();
  await vi.advanceTimersByTimeAsync(0);
  expect(cursors).toEqual([null, { storage, after: 'a' }, { storage, after: 'c' }]);
  expect(passes).toEqual([expect.objectContaining({ outcome: 'completed', slices: 3, interrupted: 1 })]);
  expect(open()).toBe(true);
  expect(passes[0].rows.map(({ key, action }) => [key, action])).toEqual([['a', 'busy'], ['b', 'cleanup-pending'], ['c', 'interrupted'], ['d', 'disposed']]);
  expect(findings[0]!.pending.map(({ key, action, reason }) => [key, action, reason])).toEqual([
    ['b', 'cleanup-pending', 'b reason'], ['c', 'interrupted', 'stopped at the limit']]);
  await daemon.stop();
});

it('logs the busy entries of a pass, which raise no incident', () => {
  const db = createMigratedDb();
  const logs: unknown[][] = [];
  const incident = new GeneratedStorageIncident(db, (...entry) => { logs.push(entry); });
  const rows = [{ storage: 'preview-residue', key: 'registrations', action: 'busy', reason: 'Gateway lock is held' }, { storage, key: 'a', action: 'disposed' }];
  try {
    expect(incident.observe({ outcome: 'completed', result: { defects: [], roots: [], payloads: 0 }, rows })).toBeNull();
    expect(logs).toEqual([['info', 'generated_storage_busy', { subsystem: 'request', rows: [rows[0]] }]]);
  } finally { db.close(); }
});

it('runs one pass at a time with at most one more queued', async () => {
  vi.useFakeTimers();
  const gates: Array<() => void> = []; let passes = 0;
  const daemon = new GeneratedStorageMaintenance((_cursor, report) => new Promise(resolve => gates.push(() => { report(end()); resolve(); })),
    () => { passes += 1; }, noWorktrees);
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

it('fails a pass that fails outside an entry, with the findings before it, and resolves on the next pass without one', async () => {
  vi.useFakeTimers();
  const { daemon, passes, findings, open } = maintenance([
    { events: entry('a', 'cleanup-pending'), error: new Error('listing failed') },
    covers(entry('a', 'busy')),
  ]);
  daemon.enqueue();
  await vi.advanceTimersByTimeAsync(0);
  expect(passes[0]).toMatchObject({ outcome: 'failed', error: new Error('listing failed') });
  expect(findings[0]).toMatchObject({ failed: 'listing failed', pending: [{ key: 'a', reason: 'a reason' }] });
  expect(open()).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  daemon.enqueue();
  await vi.advanceTimersByTimeAsync(0);
  expect(findings[1]).toBeNull();
  expect(open()).toBe(false);
  await daemon.stop();
});

it('evicts every pending-only package in the pass admission asks for, and raises while a run is deferred', async () => {
  const modes: string[] = [];
  const db = createMigratedDb();
  const incident = new GeneratedStorageIncident(db, () => {});
  const daemon = new GeneratedStorageMaintenance(async (_cursor, report, _signal, evictPending) => {
    modes.push(evictPending); report(end());
  }, pass => { incident.observe(pass); }, null);
  const open = () => openDaemonIncident(db, GENERATED_STORAGE_TASK) !== null;
  try {
    await daemon.evictPendingPackages();
    daemon.enqueue();
    await waitUntilPasses(() => expect(modes).toEqual(['all', 'cap']));
    incident.acceptanceShortfall('Acceptance waits for free space.');
    expect(open()).toBe(true);
    await daemon.evictPendingPackages();
    expect(open()).toBe(true);
    incident.acceptanceShortfall(null);
    expect(open()).toBe(false);
  } finally { await daemon.stop(); db.close(); }
});
