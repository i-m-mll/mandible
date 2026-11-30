import { fileURLToPath } from 'node:url';
import { runSupervisedCommand } from '../scripts/process-group-supervisor.mjs';
import type { GeneratedStorageOutcome, GeneratedStorageState } from './generated-storage-incident.js';
import { UnsettledStorage, unsettledDisposition, type StorageObservation, type StorageRow } from './generated-storage-unsettled.js';

export const STORAGE_PASS_INTERVAL_MS = 60 * 60 * 1000;
export const STORAGE_RETRY_MS = 60 * 1000;
export const PREVIEW_WORKTREE_CHECK_MS = 60 * 1000;
/** There to stop a hung process: a slice takes 5 s and the entry it is on when that runs out. */
export const STORAGE_SLICE_LIMIT_MS = 120 * 1000;

type StorageCursor = { storage: string; after: string };
export type StorageEvent =
  | { event: 'start'; storage: string; key: string }
  | { event: 'end'; storage: string; key: string; rows: StorageRow[] }
  | ({ event: 'slice'; cursor: StorageCursor | null } & GeneratedStorageState);
/** Reports every event of one slice, the last of them `slice`. Rejects when the slice is killed or fails. */
export type RunGeneratedStorageSlice = (cursor: StorageCursor | null, report: (event: StorageEvent) => void, signal: AbortSignal) => Promise<void>;
export type GeneratedStoragePass = GeneratedStorageOutcome & { entries: StorageObservation['entries']; observedAt: number; slices: number; interrupted: number; durationMs: number };

/** Runs one slice in its own process, so that its synchronous work never blocks the daemon. */
export function generatedStorageSliceRunner({ home, cache, db, limitMs = STORAGE_SLICE_LIMIT_MS }: { home: string; cache: string; db: string; limitMs?: number }): RunGeneratedStorageSlice {
  const script = fileURLToPath(new URL('../scripts/generated-storage.mjs', import.meta.url));
  return async (cursor, report, signal) => {
    const decoder = new TextDecoder();
    let partial = '';
    let malformed: unknown = null;
    const onOutput = (chunk: Buffer, stream: string) => {
      if (stream !== 'stdout') return;
      const lines = (partial + decoder.decode(chunk, { stream: true })).split('\n');
      partial = lines.pop()!;
      // This runs in a stream callback, where a throw would be uncaught.
      try { for (const line of lines) if (!malformed) report(JSON.parse(line)); }
      catch (error) { malformed = error; }
    };
    try {
      await runSupervisedCommand(process.execPath, ['--no-install', script, '--apply', '--home', home, '--cache', cache, '--db', db,
        ...(cursor ? ['--cursor', JSON.stringify(cursor)] : [])], { capture: true, timeout: limitMs, graceMs: 500, signal, onOutput });
    } catch (error) {
      const { timedOut, stderr } = error as { timedOut?: boolean; stderr?: string };
      throw new Error(timedOut ? `stopped at the ${limitMs / 1000} s limit` : stderr?.trim().slice(-1000) || String(error), { cause: error });
    }
    if (malformed) throw new Error(`The storage slice wrote output that is not an event: ${String(malformed)}`);
  };
}

/** The names of the ready previews whose worktree is gone, and what could not be examined. */
export type FindMissingWorktrees = () => { missing: string[]; errors: unknown[] };

/**
 * Storage passes: at start, once an hour, on request, and a minute after a
 * pass that left something to retry. Anything that makes storage removable
 * calls `enqueue`. Nothing announces that a preview's worktree was removed, so
 * a check every minute requests a pass for each one newly found gone. One pass
 * runs at a time, and requests made during it coalesce into one more. A pass continues from each slice's cursor, or after
 * the entry a slice was stopped on, until every class is covered; cleanup
 * alone is retried, never delivery.
 */
export class GeneratedStorageMaintenance {
  private active: Promise<void> | null = null;
  private pending = false;
  private stopped = false;
  private hourly: ReturnType<typeof setInterval> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private worktreeCheck: ReturnType<typeof setInterval> | undefined;
  private missing: ReadonlySet<string> = new Set();
  private readonly controller = new AbortController();
  constructor(private readonly runSlice: RunGeneratedStorageSlice, private readonly unsettled: UnsettledStorage,
    private readonly observe: (pass: GeneratedStoragePass) => void,
    private readonly worktrees: { find: FindMissingWorktrees; failed: (error: unknown) => void }) {}

  start(): void {
    if (this.stopped || this.hourly) return;
    this.hourly = setInterval(() => this.enqueue(), STORAGE_PASS_INTERVAL_MS);
    this.hourly.unref();
    this.worktreeCheck = setInterval(() => this.checkWorktrees(), PREVIEW_WORKTREE_CHECK_MS);
    this.worktreeCheck.unref();
    this.enqueue();
  }

  private checkWorktrees(): void {
    try {
      const { missing, errors } = this.worktrees.find();
      const before = this.missing;
      this.missing = new Set(missing);
      if (missing.some(name => !before.has(name))) this.enqueue();
      for (const error of errors) this.worktrees.failed(error);
    } catch (error) { this.worktrees.failed(error); }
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
        clearTimeout(this.retry);
        const pass = await this.runPass();
        if (!pass) return;
        if (pass.unsettled.some(record => unsettledDisposition(record, pass.observedAt) === 'retry')) {
          this.retry = setTimeout(() => this.enqueue(), STORAGE_RETRY_MS);
          this.retry.unref();
        }
        this.observe(pass);
      }
    } finally { this.active = null; }
  }

  /** Null when stopped: what an aborted pass saw is not recorded, and the startup pass reconciles it again. */
  private async runPass(): Promise<GeneratedStoragePass | null> {
    const startedAt = Date.now();
    const entries: StorageObservation['entries'] = [];
    let slices = 0;
    let outcome: { outcome: 'failed'; error: unknown } | { outcome: 'completed'; result: GeneratedStorageState } | null = null;
    for (let cursor: StorageCursor | null = null; !outcome;) {
      slices += 1;
      let started: { storage: string; key: string } | null = null;
      let finished: Extract<StorageEvent, { event: 'slice' }> | null = null;
      let failure: unknown = null;
      try {
        await this.runSlice(cursor, event => {
          if (event.event === 'start') started = { storage: event.storage, key: event.key };
          else if (event.event === 'slice') finished = event;
          else { started = null; entries.push(event); }
        }, this.controller.signal);
        if (!finished) failure = new Error('The storage slice ended without a result.');
      } catch (error) { failure = error; }
      if (this.stopped) return null;
      const current = started as { storage: string; key: string } | null;
      const result = finished as Extract<StorageEvent, { event: 'slice' }> | null;
      if (failure !== null && current) {
        entries.push({ ...current, rows: [{ ...current, action: 'interrupted', reason: failure instanceof Error ? failure.message : String(failure) }] });
        cursor = { storage: current.storage, after: current.key };
      } else if (failure !== null || !result) outcome = { outcome: 'failed', error: failure };
      else if (result.cursor) cursor = result.cursor;
      else outcome = { outcome: 'completed', result: { defects: result.defects, roots: result.roots, payloads: result.payloads } };
    }
    const observedAt = Date.now();
    try { this.unsettled.record({ entries, complete: outcome.outcome === 'completed' }, observedAt); }
    catch (error) { outcome = { outcome: 'failed', error }; }
    return { ...outcome, entries, unsettled: this.unsettled.list(), observedAt, slices,
      interrupted: entries.filter(({ rows }) => rows.some(({ action }) => action === 'interrupted')).length, durationMs: observedAt - startedAt };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.hourly);
    clearInterval(this.worktreeCheck);
    clearTimeout(this.retry);
    this.controller.abort();
    await this.active;
  }
}
