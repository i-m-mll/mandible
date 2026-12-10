import { AsyncLocalStorage } from "node:async_hooks";
import { isMainThread } from "node:worker_threads";
import type { EventLoopHolder } from "./contracts.js";

/**
 * Attributes main-thread time to the work that spent it, so a stalled event
 * loop names its holders. Every source of main-thread work is labelled where it
 * is dispatched (`attribute`): a route by its operation id, a timer by name, a
 * worker message by kind, an SSE publish by event. A label is charged for the
 * synchronous run of its dispatch, and for every SQLite statement and
 * synchronous child wait it causes later, which `timeBlocking` and
 * `timeChildWait` measure at their single boundaries. JavaScript that runs in
 * an async continuation between those boundaries is not measured; it is the
 * unattributed remainder of a stall.
 *
 * Bun implements neither `async_hooks.createHook` nor a way to sample the main
 * thread's stack from a worker, so continuation turns cannot be timed directly.
 */
export interface Work {
  readonly label: string;
  readonly parent: Work | null;
  /** On-loop time charged to this work and to work it started, in ms. */
  onLoopMs: number;
}

export type LoopHolder = EventLoopHolder;

/**
 * How the main thread spent stalled wall time: CPU near wall time means it was
 * computing; CPU far below it means it waited (I/O, page faults, a lock, or
 * descheduling). Page faults and context switches are process-wide.
 */
export interface LoopUsage {
  /** Wall time of the stalled turns, timer interval included. */
  wall_ms: number;
  /** CPU time the main thread used in them, user and system. */
  cpu_ms: number;
  major_page_faults: number;
  involuntary_context_switches: number;
}

/** One stalled turn: the loop was unavailable for `ms` beyond its timer interval. */
export interface LoopStall extends LoopUsage {
  ms: number;
  holders: LoopHolder[];
  unattributed_ms: number;
  /** Time SQLite calls spent executing, lock waits excluded. */
  sql_ms: number;
  /** Time SQLite calls spent waiting for a database lock. */
  lock_wait_ms: number;
  /** Time synchronous child-process calls blocked the thread. */
  child_wait_ms: number;
}

/** Holders of the stalled turns in one health window. */
export interface StallAttribution extends LoopUsage {
  stalled_ms: number;
  /**
   * Top holders across the window's stalled turns. Statements run outside any
   * labelled work appear under `UNLABELLED` and count toward `unattributed_ms`.
   */
  holders: LoopHolder[];
  unattributed_ms: number;
  sql_ms: number;
  lock_wait_ms: number;
  child_wait_ms: number;
  /** The longest stalled turns, each with its own holders. */
  stalls: LoopStall[];
}

export const UNLABELLED = "unlabelled";
const SQL_PREFIX_CHARS = 120;
const TOP_HOLDERS = 5;
const TURN_HOLDERS = 3;
const RETAINED_STALLS = 8;

interface Charge { ms: number; sqlMs: number; lockWaitMs: number; childWaitMs: number; slowestSqlMs: number; slowestSql: string | null }

const enabled = isMainThread;
const context = new AsyncLocalStorage<Work>();
const frames: Array<Work | null> = [];
let frameStartedAt = 0;
let sinceTick = new Map<string, Charge>();

function charge(work: Work | null, ms: number): Charge {
  const label = work?.label ?? UNLABELLED;
  let entry = sinceTick.get(label);
  if (!entry) sinceTick.set(label, entry = { ms: 0, sqlMs: 0, lockWaitMs: 0, childWaitMs: 0, slowestSqlMs: 0, slowestSql: null });
  entry.ms += ms;
  for (let owner = work; owner; owner = owner.parent) owner.onLoopMs += ms;
  return entry;
}

function enter(work: Work | null): number {
  const now = performance.now();
  if (frames.length > 0) charge(frames[frames.length - 1]!, now - frameStartedAt);
  frames.push(work);
  frameStartedAt = now;
  return now;
}

function exit(startedAt: number, sql: string | null, child = false): void {
  const now = performance.now();
  const entry = charge(frames.pop()!, now - frameStartedAt);
  if (child) entry.childWaitMs += now - startedAt;
  if (sql !== null) {
    entry.sqlMs += now - startedAt;
    if (now - startedAt > entry.slowestSqlMs) {
      entry.slowestSqlMs = now - startedAt;
      entry.slowestSql = sql;
    }
  }
  frameStartedAt = now;
}

/** Record that the innermost blocking call spent `ms` of its time waiting for a database lock. */
export function chargeLockWait(ms: number): void {
  if (!enabled || frames.length === 0) return;
  const label = frames[frames.length - 1]?.label ?? UNLABELLED;
  let entry = sinceTick.get(label);
  if (!entry) sinceTick.set(label, entry = { ms: 0, sqlMs: 0, lockWaitMs: 0, childWaitMs: 0, slowestSqlMs: 0, slowestSql: null });
  entry.lockWaitMs += ms;
}

/** The work the current code runs for: the innermost synchronous frame, else the async context. */
export function currentWork(): Work | null {
  return frames.length > 0 ? frames[frames.length - 1]! : context.getStore() ?? null;
}

/** Run `fn` as new work named `label`, a child of the current work. */
export function runAs<T>(label: string, fn: () => T): T {
  if (!enabled) return fn();
  return runWork({ label, parent: currentWork(), onLoopMs: 0 }, fn);
}

/** Run `fn` as `work`: charge its synchronous run and give its continuations `work` as their context. */
export function runWork<T>(work: Work, fn: () => T): T {
  if (!enabled) return fn();
  const startedAt = enter(work);
  try {
    return context.run(work, fn);
  } finally {
    exit(startedAt, null);
  }
}

/** Wrap a dispatch callback so each call runs as work named `label`. */
export function attribute<Args extends unknown[], Value>(label: string, fn: (...args: Args) => Value): (...args: Args) => Value {
  return (...args) => runAs(label, () => fn(...args));
}

/**
 * Time one SQLite call under the current work. It passes its SQL text
 * uncopied, as a candidate for the work's slowest statement.
 */
export function timeBlocking<T>(fn: () => T, sql: string): T {
  if (!enabled) return fn();
  const startedAt = enter(currentWork());
  try {
    return fn();
  } finally {
    exit(startedAt, sql);
  }
}

/** Time one synchronous child-process call under the current work. */
export function timeChildWait<T>(fn: () => T): T {
  if (!enabled) return fn();
  const startedAt = enter(currentWork());
  try {
    return fn();
  } finally {
    exit(startedAt, null, true);
  }
}

function sqlPrefix(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().slice(0, SQL_PREFIX_CHARS);
}

function roundMs(ms: number): number {
  return Math.round(ms * 10) / 10;
}

function holdersOf(charges: Map<string, Charge>, limit: number): LoopHolder[] {
  return [...charges]
    .sort(([, a], [, b]) => b.ms - a.ms)
    .slice(0, limit)
    .map(([label, entry]) => ({
      label,
      on_loop_ms: roundMs(entry.ms),
      sql_ms: roundMs(entry.sqlMs - entry.lockWaitMs),
      lock_wait_ms: roundMs(entry.lockWaitMs),
      child_wait_ms: roundMs(entry.childWaitMs),
      slowest_sql: entry.slowestSql === null ? null : sqlPrefix(entry.slowestSql),
    }));
}

function blockingTotals(charges: Map<string, Charge>): { sql_ms: number; lock_wait_ms: number; child_wait_ms: number } {
  let sqlMs = 0;
  let lockWaitMs = 0;
  let childWaitMs = 0;
  for (const entry of charges.values()) { sqlMs += entry.sqlMs; lockWaitMs += entry.lockWaitMs; childWaitMs += entry.childWaitMs; }
  return { sql_ms: roundMs(sqlMs - lockWaitMs), lock_wait_ms: roundMs(lockWaitMs), child_wait_ms: roundMs(childWaitMs) };
}

function labelledMs(charges: Map<string, Charge>): number {
  let total = 0;
  for (const [label, entry] of charges) if (label !== UNLABELLED) total += entry.ms;
  return total;
}

/**
 * Detects stalled turns with a drift timer and keeps the holders of each one.
 * The charges made between two ticks belong to the turn the second tick ends.
 */
interface UsageSample { at: number; cpuUs: number; majorFaults: number; involuntarySwitches: number }

function usageSample(): UsageSample {
  const cpu = process.threadCpuUsage();
  const usage = process.resourceUsage();
  return { at: performance.now(), cpuUs: cpu.user + cpu.system, majorFaults: usage.majorPageFault, involuntarySwitches: usage.involuntaryContextSwitches };
}

function emptyUsage(): LoopUsage {
  return { wall_ms: 0, cpu_ms: 0, major_page_faults: 0, involuntary_context_switches: 0 };
}

export class StallAttributor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private last: UsageSample = usageSample();
  private windowUsage = emptyUsage();
  private windowCharges = new Map<string, Charge>();
  private windowStalledMs = 0;
  private windowStalls: LoopStall[] = [];

  constructor(private readonly stallMs: number, private readonly intervalMs = 20) {}

  start(): void {
    if (this.timer || !enabled) return;
    this.last = usageSample();
    sinceTick = new Map();
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Close the current turn and return the window's attribution, starting a new window. */
  drain(): StallAttribution {
    this.tick();
    const attribution: StallAttribution = {
      stalled_ms: roundMs(this.windowStalledMs),
      holders: holdersOf(this.windowCharges, TOP_HOLDERS),
      unattributed_ms: roundMs(Math.max(0, this.windowStalledMs - labelledMs(this.windowCharges))),
      ...blockingTotals(this.windowCharges),
      ...this.windowUsage,
      wall_ms: roundMs(this.windowUsage.wall_ms),
      cpu_ms: roundMs(this.windowUsage.cpu_ms),
      stalls: this.windowStalls,
    };
    this.windowUsage = emptyUsage();
    this.windowCharges = new Map();
    this.windowStalledMs = 0;
    this.windowStalls = [];
    return attribution;
  }

  private tick(): void {
    const sample = usageSample();
    const previous = this.last;
    this.last = sample;
    const stalledMs = sample.at - previous.at - this.intervalMs;
    const charges = sinceTick;
    sinceTick = new Map();
    if (stalledMs < this.stallMs) return;
    const usage: LoopUsage = {
      wall_ms: roundMs(sample.at - previous.at),
      cpu_ms: roundMs((sample.cpuUs - previous.cpuUs) / 1000),
      major_page_faults: sample.majorFaults - previous.majorFaults,
      involuntary_context_switches: sample.involuntarySwitches - previous.involuntarySwitches,
    };
    this.windowUsage.wall_ms += sample.at - previous.at;
    this.windowUsage.cpu_ms += (sample.cpuUs - previous.cpuUs) / 1000;
    this.windowUsage.major_page_faults += usage.major_page_faults;
    this.windowUsage.involuntary_context_switches += usage.involuntary_context_switches;
    this.windowStalledMs += stalledMs;
    for (const [label, entry] of charges) {
      const total = this.windowCharges.get(label);
      if (!total) { this.windowCharges.set(label, { ...entry }); continue; }
      total.ms += entry.ms;
      total.sqlMs += entry.sqlMs;
      total.lockWaitMs += entry.lockWaitMs;
      total.childWaitMs += entry.childWaitMs;
      if (entry.slowestSqlMs > total.slowestSqlMs) { total.slowestSqlMs = entry.slowestSqlMs; total.slowestSql = entry.slowestSql; }
    }
    this.windowStalls.push({
      ms: roundMs(stalledMs),
      holders: holdersOf(charges, TURN_HOLDERS),
      unattributed_ms: roundMs(Math.max(0, stalledMs - labelledMs(charges))),
      ...blockingTotals(charges),
      ...usage,
    });
    this.windowStalls.sort((a, b) => b.ms - a.ms).splice(RETAINED_STALLS);
  }
}
