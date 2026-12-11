import { configureSqliteRuntime } from "./sqlite-runtime.js";
import { SqliteBindings } from "./sqlite-bindings.js";
import { assertNotProductionDbUnderTest } from "../cli/production-db-guard.cjs";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { spawnSync } from "./sync-child.js";
import { chargeLockWait, timeBlocking } from "./main-thread-work.js";

interface NativeStatement {
  sourceSQL: string;
  expandedSQL: string;
  get(...values: any[]): any;
  all(...values: any[]): any[];
  run(...values: any[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  iterate(...values: any[]): Iterable<any>;
  columns(): Array<{ name: string; column: string | null; table: string | null; database: string | null; type: string | null }>;
  setReadBigInts(enabled: boolean): void;
  setReturnArrays(enabled: boolean): void;
  setAllowBareNamedParameters(enabled: boolean): void;
  setAllowUnknownNamedParameters(enabled: boolean): void;
}
export type SqliteAuthorizer = (action: number, first: string | null, second: string | null, database: string | null, trigger: string | null) => number;
interface NativeDatabase {
  readonly isTransaction: boolean;
  readonly isOpen: boolean;
  prepare(sql: string): NativeStatement;
  exec(sql: string): void;
  close(): void;
  serialize(): Uint8Array;
  deserialize(bytes: Uint8Array): void;
  function(name: string, options: { deterministic?: boolean }, fn: (...values: any[]) => any): void;
  setAuthorizer(authorizer: SqliteAuthorizer | null): void;
}

export class SqliteError extends Error {
  readonly code: string;
  readonly primaryCode: number;
  constructor(readonly sqliteCode: number, error: Error) {
    super(error.message, { cause: error });
    this.name = "SqliteError";
    this.primaryCode = sqliteCode & 255;
    this.code = sqliteCode === 2067 ? "SQLITE_CONSTRAINT_UNIQUE"
      : sqliteCode === 1555 ? "SQLITE_CONSTRAINT_PRIMARYKEY"
      : sqliteCode === 787 ? "SQLITE_CONSTRAINT_FOREIGNKEY"
      : ({ 5: "SQLITE_BUSY", 6: "SQLITE_LOCKED", 13: "SQLITE_FULL", 19: "SQLITE_CONSTRAINT" } as Record<number, string>)[this.primaryCode] ?? "SQLITE_ERROR";
  }
}
export function isSqliteBusy(error: unknown): boolean {
  return error instanceof SqliteError && (error.primaryCode === 5 || error.primaryCode === 6);
}
/** The file is damaged or is not a database: SQLITE_CORRUPT or SQLITE_NOTADB. */
export function isSqliteCorrupt(error: unknown): boolean {
  return error instanceof SqliteError && (error.primaryCode === 11 || error.primaryCode === 26);
}
export function isSqliteConstraint(error: unknown): boolean {
  return error instanceof SqliteError && error.primaryCode === 19;
}
function sqliteCall<T>(call: () => T): T {
  try { return call(); } catch (error) {
    if (error instanceof Error && "errcode" in error && typeof error.errcode === "number") throw new SqliteError(error.errcode, error);
    throw error;
  }
}
/** SQLite's own busy handler backs off on this schedule, in ms; the last step repeats. */
/** A checkpoint in these modes waits for readers and writers through the busy handler, and reports "busy" rather than failing. */
const BLOCKING_CHECKPOINT = /^\s*PRAGMA\s+(?:\w+\.)?wal_checkpoint\s*\(\s*(?:full|restart|truncate)\s*\)/i;
const BUSY_DELAYS_MS = [1, 2, 5, 10, 15, 20, 25, 25, 25, 50, 50, 100];
const sleeper = new Int32Array(new SharedArrayBuffer(4));
/**
 * Make `call`, retrying while the database is locked, for up to the
 * connection's busy timeout. Outside a transaction SQLite's own busy handler is
 * off, so a lock wait happens here, where it is charged as lock wait rather
 * than as execution. A call is retried only when it is the start of an
 * autocommit statement: one that failed with SQLITE_BUSY has made no change.
 */
function lockingCall<T>(call: () => T, retryable: boolean, busyTimeoutMs: number): T {
  if (!retryable) return sqliteCall(call);
  const startedAt = performance.now();
  for (let attempt = 0; ; attempt += 1) {
    try { return sqliteCall(call); } catch (error) {
      if (!(error instanceof SqliteError && error.primaryCode === 5)) throw error;
      const remaining = busyTimeoutMs - (performance.now() - startedAt);
      if (remaining <= 0) throw error;
      const sleptAt = performance.now();
      Atomics.wait(sleeper, 0, 0, Math.min(BUSY_DELAYS_MS[attempt] ?? 100, remaining));
      chargeLockWait(performance.now() - sleptAt);
    }
  }
}
function valueForApplication(value: any): any {
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === "bigint" && value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(value);
  return value;
}
function rowForApplication(row: any): any {
  if (row === undefined) return undefined;
  if (Array.isArray(row)) return row.map(valueForApplication);
  const converted: Record<string, any> = {};
  for (const key in row) converted[key] = valueForApplication(row[key]);
  return converted;
}
export class SqliteStatement<Params = unknown> {
  declare readonly parameterType?: Params;
  private readonly bindings: SqliteBindings;
  private readonly sql: string;
  private readonly nativeWaits: boolean;
  constructor(private readonly native: NativeStatement, private readonly db: SqliteDatabase) {
    this.sql = native.sourceSQL;
    this.nativeWaits = BLOCKING_CHECKPOINT.test(this.sql);
    this.bindings = new SqliteBindings(this.sql);
    native.setReadBigInts(true);
    native.setAllowBareNamedParameters(false);
    native.setAllowUnknownNamedParameters(false);
  }
  private call<T>(call: () => T): T {
    return timeBlocking(() => this.nativeWaits ? this.db.nativeWaitingCall(call) : this.db.lockingCall(call), this.sql);
  }
  get(...values: any[]): any { return this.call(() => rowForApplication(this.native.get(...this.bindings.resolve(values)))); }
  all(...values: any[]): any[] { return this.call(() => this.native.all(...this.bindings.resolve(values)).map(rowForApplication)); }
  run(...values: any[]) {
    return this.call(() => {
      const result = this.native.run(...this.bindings.resolve(values));
      return { changes: Number(result.changes), lastInsertRowid: valueForApplication(result.lastInsertRowid) as number | bigint };
    });
  }
  *iterate(...values: any[]): Iterable<any> {
    const sql = this.sql;
    const iterator = timeBlocking(() => sqliteCall(() => this.native.iterate(...this.bindings.resolve(values))[Symbol.iterator]()), sql);
    let first = true;
    try {
      for (;;) {
        const item = first ? this.call(() => iterator.next()) : timeBlocking(() => sqliteCall(() => iterator.next()), sql);
        first = false;
        if (item.done) return;
        yield rowForApplication(item.value);
      }
    } finally { iterator.return?.(); }
  }
  get expandedSQL() { return this.native.expandedSQL; }
  columns() { return sqliteCall(() => this.native.columns()); }
  arrays(): this { this.native.setReturnArrays(true); return this; }
}

type Transaction<Args extends any[], Value> = ((...args: Args) => Value) & {
  deferred(...args: Args): Value;
  immediate(...args: Args): Value;
  exclusive(...args: Args): Value;
};
export interface SqliteOpenOptions { readonly?: boolean; fileMustExist?: boolean; timeout?: number }
let runtimeConfigured = false;

export default class SqliteDatabase {
  private readonly native: NativeDatabase;
  private savepoint = 0;
  private readonly statements = new Map<string, SqliteStatement>();
  private readonly commitCallbacks: Array<{ callbacks: Array<() => void>; managed: boolean }> = [];
  readonly name: string;
  readonly readonly: boolean;
  private busyTimeoutMs: number;
  /** Whether SQLite's own busy handler is on: exactly while the connection is inside a transaction. */
  private nativeWaits = false;
  constructor(filename: string = ":memory:", options: SqliteOpenOptions = {}) {
    if (filename.startsWith("file:") || filename.includes("?")) throw new Error("SQLite requires a plain path, not a URI filename");
    if (filename !== ":memory:") assertNotProductionDbUnderTest(filename);
    if (options.fileMustExist && !fs.existsSync(filename)) throw new Error(`Database does not exist: ${filename}`);
    this.name = filename;
    this.readonly = options.readonly ?? false;
    this.busyTimeoutMs = options.timeout ?? 5000;
    if (!runtimeConfigured) {
      configureSqliteRuntime(DatabaseSync);
      runtimeConfigured = true;
    }
    this.native = sqliteCall(() => new DatabaseSync(filename, { readOnly: this.readonly, enableForeignKeyConstraints: true, allowExtension: false })) as unknown as NativeDatabase;
    try { this.native.exec("PRAGMA busy_timeout = 0"); }
    catch (error) { this.native.close(); throw error; }
  }
  static fromSnapshot(bytes: Uint8Array): SqliteDatabase {
    const db = new SqliteDatabase();
    try { sqliteCall(() => db.native.deserialize(bytes)); return db; }
    catch (error) { db.close(); throw error; }
  }
  serialize(): Buffer { return sqliteCall(() => Buffer.from(this.native.serialize())); }
  get inTransaction() { return this.native.isTransaction; }
  get open() { return this.native.isOpen; }
  close() { this.statements.clear(); this.nativeWaitsOn = this.nativeWaitsOff = null; return sqliteCall(() => this.native.close()); }
  private nativeWaitsOn: NativeStatement | null = null;
  private nativeWaitsOff: NativeStatement | null = null;
  private setNativeWaits(on: boolean): void {
    if (on === this.nativeWaits) return;
    if (on) (this.nativeWaitsOn ??= this.native.prepare(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`)).run();
    else (this.nativeWaitsOff ??= this.native.prepare("PRAGMA busy_timeout = 0")).run();
    this.nativeWaits = on;
  }
  /**
   * Make one call that may wait for a lock. At the start of an autocommit
   * statement the wait happens in `lockingCall` and counts as lock wait. Inside
   * a transaction a retry could repeat work, so SQLite's own busy handler waits
   * and the wait counts as execution; the handler is switched on and off as a
   * call enters or leaves a transaction, whether by `transaction()` or a raw BEGIN.
   */
  lockingCall<T>(call: () => T): T {
    try { return lockingCall(call, !this.native.isTransaction, this.busyTimeoutMs); }
    finally { this.setNativeWaits(this.native.isTransaction); }
  }
  /** Make one call with SQLite's own busy handler on; its lock waits count as execution. */
  nativeWaitingCall<T>(call: () => T): T {
    this.setNativeWaits(true);
    try { return sqliteCall(call); }
    finally { this.setNativeWaits(this.native.isTransaction); }
  }
  /**
   * A script of several statements outside a transaction runs with SQLite's own
   * busy handler, because a retry would repeat the statements that already committed.
   */
  exec(sql: string): this {
    const script = !this.native.isTransaction && sql.trim().replace(/;$/, "").includes(";");
    timeBlocking(() => script ? this.nativeWaitingCall(() => this.native.exec(sql)) : this.lockingCall(() => this.native.exec(sql)), sql);
    return this;
  }
  prepare(sql: string): SqliteStatement { return new SqliteStatement(this.lockingCall(() => this.native.prepare(sql)), this); }
  /** A statement prepared once per connection for this SQL text; for hot paths with constant SQL. Do not change its return mode. */
  statement(sql: string): SqliteStatement {
    let statement = this.statements.get(sql);
    if (!statement) this.statements.set(sql, statement = this.prepare(sql));
    return statement;
  }
  pragma(sql: string, options: { simple?: boolean } = {}): any {
    const busyTimeout = /^\s*busy_timeout\s*(?:=\s*(\d+)\s*)?$/i.exec(sql);
    if (busyTimeout) {
      if (busyTimeout[1] !== undefined) {
        this.busyTimeoutMs = Number(busyTimeout[1]);
        this.nativeWaitsOn = null;
        if (this.nativeWaits) this.native.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`);
      }
      return options.simple ? this.busyTimeoutMs : [{ timeout: this.busyTimeoutMs }];
    }
    const statement = this.prepare(`PRAGMA ${sql}`);
    if (options.simple) { const row = statement.arrays().get(); return row?.[0]; }
    return statement.all();
  }
  function(name: string, options: { deterministic?: boolean }, fn: (...values: any[]) => any): this {
    sqliteCall(() => this.native.function(name, options, fn)); return this;
  }
  setAuthorizer(authorizer: SqliteAuthorizer | null) { sqliteCall(() => this.native.setAuthorizer(authorizer)); }
  prepareSingle(sql: string): SqliteStatement {
    const native = sqliteCall(() => this.native.prepare(sql));
    const tail = sql.slice(native.sourceSQL.length);
    if (tail.trim()) {
      const extra = sqliteCall(() => this.native.prepare(tail));
      try { extra.columns(); } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ERR_INVALID_STATE") return new SqliteStatement(native, this);
        throw error;
      }
      throw new Error("Only one SQL statement is accepted");
    }
    return new SqliteStatement(native, this);
  }
  /**
   * Calling the returned function directly takes the write lock at BEGIN on a writable connection.
   * A deferred transaction that reads before it writes fails at once with SQLITE_BUSY whenever
   * another connection holds or has just released the lock, because SQLite does not invoke the
   * busy handler for an upgrade. Use `.deferred()` only for read-only snapshots.
   */
  afterCommit(callback: () => void): void {
    const callbacks = this.commitCallbacks.at(-1);
    if (callbacks?.managed) callbacks.callbacks.push(callback);
    else if (callbacks) throw new Error("afterCommit requires a managed outer SQLite transaction");
    else if (this.inTransaction) throw new Error("afterCommit requires a managed SQLite transaction");
    else callback();
  }
  transaction<Args extends any[], Value>(callback: (...args: Args) => Value): Transaction<Args, Value> {
    const execute = (mode: string, args: Args): Value => {
      if (callback.constructor.name === "AsyncFunction") throw new Error("SQLite transactions require synchronous callbacks");
      const nested = this.inTransaction;
      const savepoint = `mandible_${++this.savepoint}`;
      this.exec(nested ? `SAVEPOINT ${savepoint}` : `BEGIN ${mode}`);
      const callbacks: Array<() => void> = [];
      this.commitCallbacks.push({ callbacks, managed: !nested || this.commitCallbacks.at(-1)?.managed === true });
      let value: Value;
      try {
        value = callback(...args);
        if (value && (typeof value === "object" || typeof value === "function") && "then" in value) throw new Error("SQLite transactions require synchronous callbacks");
        this.exec(nested ? `RELEASE ${savepoint}` : "COMMIT");
      } catch (error) {
        this.commitCallbacks.pop();
        try { this.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : "ROLLBACK"); }
        catch (rollbackError) { throw new AggregateError([error, rollbackError], "SQLite transaction and rollback failed"); }
        throw error;
      }
      this.commitCallbacks.pop();
      if (nested) this.commitCallbacks.at(-1)?.callbacks.push(...callbacks);
      else {
        const failures: unknown[] = [];
        for (const committed of callbacks) {
          try { committed(); } catch (error) { failures.push(error); }
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, "SQLite post-commit effects failed");
      }
      return value;
    };
    const deferred = (...args: Args) => execute("DEFERRED", args);
    const immediate = (...args: Args) => execute("IMMEDIATE", args);
    const exclusive = (...args: Args) => execute("EXCLUSIVE", args);
    return Object.assign(this.readonly ? deferred : immediate, { deferred, immediate, exclusive });
  }
  #backupCommand(staging: string, compression?: { file: string; zstdLevel: number }): string[] {
    const runtimeUrl = new URL(import.meta.url.endsWith(".ts") ? "./sqlite-runtime.ts" : "./sqlite-runtime.js", import.meta.url).href;
    const phase = (name: BackupPhase) => `process.stderr.write(${JSON.stringify(`${BACKUP_PHASE_MARK}${name}\n`)});`;
    const snapshot = `import {configureSqliteRuntime} from ${JSON.stringify(runtimeUrl)}; import {DatabaseSync,backup} from "node:sqlite"; configureSqliteRuntime(DatabaseSync); ${phase("copy")} const db=new DatabaseSync(process.argv[1],{readOnly:true,timeout:2147483647}); try {await backup(db,process.argv[2],{rate:-1});} finally {db.close();} ${phase("journal-mode switch")} const snapshot=new DatabaseSync(process.argv[2]); try {snapshot.exec("PRAGMA journal_mode=DELETE");} finally {snapshot.close();}`;
    if (!compression) return ["--no-install", "--eval", snapshot, this.name, staging];
    const compress = `${phase("compress")} const fs=await import("node:fs"); const zlib=await import("node:zlib"); const {pipeline}=await import("node:stream/promises"); await pipeline(fs.createReadStream(process.argv[2],{highWaterMark:1<<20}), zlib.createZstdCompress({params:{[zlib.constants.ZSTD_c_compressionLevel]:Number(process.argv[4])}}), fs.createWriteStream(process.argv[3],{mode:0o600}));`;
    return ["--no-install", "--eval", `${snapshot} ${compress}`, this.name, staging, compression.file, String(compression.zstdLevel)];
  }

  #backupDirectory(destination: string): string {
    if (this.name === ":memory:") throw new Error("Online backup requires a file-backed database");
    if (destination.startsWith("file:") || destination.includes("?")) throw new Error("SQLite backup requires a plain destination path");
    return fs.mkdtempSync(path.join(path.dirname(path.resolve(destination)), ".mandible-snapshot-"));
  }

  #backupFailure(stderr: string, outcome: { timedOut: true; budgetMs: number } | { timedOut: false; code: number | null; signal: NodeJS.Signals | null }): Error {
    const lines = stderr.split("\n");
    const phase = lines.filter(line => line.startsWith(BACKUP_PHASE_MARK)).at(-1)?.slice(BACKUP_PHASE_MARK.length) ?? "start";
    const detail = lines.filter(line => !line.startsWith(BACKUP_PHASE_MARK)).join("\n").trim();
    const size = `${(sourceBytes(this.name) / 1e6).toFixed(0)} MB with WAL`;
    const what = outcome.timedOut
      ? `exceeded its ${Math.round(outcome.budgetMs / 1000)} s budget`
      : `failed (${outcome.signal ?? `exit ${outcome.code}`})`;
    return new Error(`SQLite backup of ${this.name} (${size}) ${what} during ${phase}${detail ? `: ${detail}` : ""}`);
  }

  /**
   * Snapshot the committed database, WAL included, from a read-only process,
   * optionally stream it through zstd at `zstdLevel`, and publish the file at
   * `destination`, replacing any file there, only once it is complete and
   * synced. A caller that holds the writer keeps the snapshot equal to what it
   * is about to change.
   */
  durableBackup(destination: string, options: { zstdLevel?: number; budgetMs?: number } = {}): void {
    const directory = this.#backupDirectory(destination);
    const staging = path.join(directory, "snapshot.db");
    const compression = options.zstdLevel === undefined ? undefined : { file: path.join(directory, "snapshot.db.zst"), zstdLevel: options.zstdLevel };
    const budgetMs = options.budgetMs ?? backupBudgetMs(this.name);
    try {
      const child = spawnSync(process.execPath, this.#backupCommand(staging, compression), {
        encoding: "utf8", timeout: budgetMs, killSignal: "SIGKILL", stdio: ["ignore", "ignore", "pipe"],
      });
      if ((child.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") throw this.#backupFailure(child.stderr ?? "", { timedOut: true, budgetMs });
      if (child.error) throw child.error;
      if (child.status !== 0) throw this.#backupFailure(child.stderr, { timedOut: false, code: child.status, signal: child.signal });
      const sync = (file: string) => {
        const fd = fs.openSync(file, "r");
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      };
      const published = compression?.file ?? staging;
      sync(published);
      fs.renameSync(published, destination);
      sync(path.dirname(destination));
      sync(path.dirname(path.dirname(destination)));
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  backup(destination: string, options: { signal?: AbortSignal; budgetMs?: number } = {}): Promise<void> {
    return new Promise((resolve, reject) => {
      const directory = this.#backupDirectory(destination);
      const staging = path.join(directory, "snapshot.db");
      const budgetMs = options.budgetMs ?? backupBudgetMs(this.name);
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(process.execPath, this.#backupCommand(staging), { stdio: ["ignore", "ignore", "pipe"], signal: options.signal });
      } catch (error) {
        fs.rmSync(directory, { recursive: true, force: true });
        reject(error);
        return;
      }
      let detail = "";
      let failure: Error | undefined;
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, budgetMs);
      child.stderr?.setEncoding("utf8").on("data", text => { detail = (detail + text).slice(-8192); });
      child.once("error", error => { failure = error; });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        try {
          if (timedOut) throw this.#backupFailure(detail, { timedOut: true, budgetMs });
          if (failure) throw failure;
          if (code !== 0) throw this.#backupFailure(detail, { timedOut: false, code, signal });
          fs.linkSync(staging, destination);
          resolve();
        } catch (error) { reject(error); }
        finally { fs.rmSync(directory, { recursive: true, force: true }); }
      });
    });
  }
}

type BackupPhase = "copy" | "journal-mode switch" | "compress";
const BACKUP_PHASE_MARK = "mandible-backup-phase:";

function sourceBytes(filename: string): number {
  return [filename, `${filename}-wal`].reduce((total, file) => total + (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0), 0);
}

/**
 * Time allowed for a backup child: 30 s plus 1 s per 20 MB of database and
 * WAL, about 30 times the measured single-step copy rate, so it fires only
 * when the child is stuck.
 */
export function backupBudgetMs(filename: string): number {
  return 30_000 + Math.ceil(sourceBytes(filename) / 20_000);
}
