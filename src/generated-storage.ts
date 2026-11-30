import { fileURLToPath } from 'node:url';
import { runSupervisedCommand } from '../scripts/process-group-supervisor.mjs';
import type { GeneratedStorageOutcome, GeneratedStorageResult, StorageRow } from './generated-storage-incident.js';

export const STORAGE_PASS_INTERVAL_MS = 60 * 60 * 1000;
export const STORAGE_BUSY_RETRY_MS = 60 * 1000;

type StorageCursor = { storage: string; after: string };
export type GeneratedStorageSlice = GeneratedStorageResult & { cursor: StorageCursor | null };
export type RunGeneratedStorageSlice = (cursor: StorageCursor | null, signal: AbortSignal) => Promise<GeneratedStorageSlice>;
export type GeneratedStoragePass = GeneratedStorageOutcome & { slices: number; busy: number; durationMs: number };

/** Runs one slice in its own process, so that its synchronous work never blocks the daemon. */
export function generatedStorageSliceRunner(home: string, db: string): RunGeneratedStorageSlice {
  const script = fileURLToPath(new URL('../scripts/generated-storage.mjs', import.meta.url));
  return async (cursor, signal) => {
    const { stdout } = await runSupervisedCommand(process.execPath, ['--no-install', script, '--apply', '--home', home, '--db', db,
      ...(cursor ? ['--cursor', JSON.stringify(cursor)] : [])], { capture: true, timeout: 7000, graceMs: 500, signal });
    return JSON.parse(stdout);
  };
}

/**
 * Storage passes: at start, once an hour, on request, and a minute after a
 * pass that met a busy lock. Anything that makes storage removable calls
 * `enqueue`. One pass runs at a time, and requests made during it coalesce
 * into one more. A pass continues from each slice's cursor until every class
 * is covered; cleanup alone is retried, never delivery.
 */
export class GeneratedStorageMaintenance {
  private active: Promise<void> | null = null;
  private pending = false;
  private stopped = false;
  private hourly: ReturnType<typeof setInterval> | undefined;
  private busyRetry: ReturnType<typeof setTimeout> | undefined;
  private readonly controller = new AbortController();
  constructor(private readonly runSlice: RunGeneratedStorageSlice, private readonly observe: (pass: GeneratedStoragePass) => void) {}

  start(): void {
    if (this.stopped || this.hourly) return;
    this.hourly = setInterval(() => this.enqueue(), STORAGE_PASS_INTERVAL_MS);
    this.hourly.unref();
    this.enqueue();
  }

  enqueue(): void {
    if (this.stopped) return;
    this.pending = true;
    this.active ??= Promise.resolve().then(() => this.drain());
  }

  private async drain(): Promise<void> {
    try {
      while (this.pending && !this.stopped) {
        this.pending = false;
        clearTimeout(this.busyRetry);
        const pass = await this.runPass();
        if (this.stopped) return;
        if (pass.busy) {
          this.busyRetry = setTimeout(() => this.enqueue(), STORAGE_BUSY_RETRY_MS);
          this.busyRetry.unref();
        }
        this.observe(pass);
      }
    } finally { this.active = null; }
  }

  private async runPass(): Promise<GeneratedStoragePass> {
    const startedAt = Date.now();
    const rows: StorageRow[] = [];
    let slices = 0;
    const measured = () => ({ slices, busy: rows.filter(row => row.action === 'busy').length, durationMs: Date.now() - startedAt });
    try {
      let cursor: StorageCursor | null = null;
      for (;;) {
        slices += 1;
        const slice: GeneratedStorageSlice = await this.runSlice(cursor, this.controller.signal);
        rows.push(...slice.rows);
        cursor = slice.cursor;
        if (!cursor) return { outcome: 'completed', result: { ...slice, rows }, ...measured() };
      }
    } catch (error) { return { outcome: 'failed', error, ...measured() }; }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.hourly);
    clearTimeout(this.busyRetry);
    this.controller.abort();
    await this.active;
  }
}
