import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";


/** Provider aliases always name logical JSONL; encoding is a physical observation. */
export function canonicalSourcePath(filename: string): string {
  return isCodexLogicalSource(filename) && filename.endsWith(".zst") ? filename.slice(0, -4) : filename;
}

export function sourceRepresentationPaths(filename: string, provider?: string): string[] {
  const codex = provider === "codex" || isCodexLogicalSource(filename);
  const canonical = codex && filename.endsWith(".jsonl.zst") ? filename.slice(0, -4) : filename;
  return codex ? [canonical, `${canonical}.zst`] : [canonical];
}

/** Collision checks test logical occupancy, including non-provider restore roots. */
export function sourceRepresentationExistsSync(filename: string, provider?: string): boolean {
  for (const candidate of sourceRepresentationPaths(filename, provider)) {
    try { fs.lstatSync(candidate); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return false;
}

export function isCodexLogicalSource(filename: string): boolean {
  return /[/\\]\.codex[/\\](sessions|archived_sessions)[/\\].+\.jsonl(?:\.zst)?$/.test(filename);
}

export class LogicalSourceChangedError extends Error {}

interface CachedSource {
  token: string;
  digest: string;
  size: number;
  nativeId: string;
  cacheToken: string;
}

export interface LogicalSourceOptions {
  rootPath?: string;
  cacheRoot?: string;
  maxLogicalBytes?: number;
  cacheBytes?: number;
  reserveBytes?: number;
  onDecode?: (bytes: number) => void;
  /**
   * The file's own bytes. By default a Codex rollout that continues another
   * (`session_meta.history_base`) reads as its whole transcript: each base's
   * bytes up to the point it is continued from, then its own.
   */
  ownBytes?: boolean;
}

export type LogicalSourceHandle = FileHandle & {
  readonly encoding: "raw" | "zstd";
  readonly physicalPath: string;
  readonly logicalHash: string | null;
  /** Synchronous revalidation for the final in-transaction publication guard. */
  statSync(): fs.BigIntStats;
  /** Synchronous positional read of logical bytes, for the same guard. */
  readSync(buffer: Buffer, offset: number, length: number, position: number): number;
};

const flights = new Map<string, Promise<CachedSource>>();
const leases = new Map<string, number>();
let activeDecodes = 0;
const decodeWaiters: Array<() => void> = [];
/** The byte budget of the decoded-source cache, kept at decode time and by the storage pass. */
export const LOGICAL_SOURCE_CACHE_BYTES = 2 * 1024 ** 3;
const DEFAULT_MAX_LOGICAL_BYTES = 1024 ** 3;
const DEFAULT_RESERVE_BYTES = 256 * 1024 ** 2;

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** The daemon and ingestion workers share one disk budget and cold decode lane. */
async function withCacheWriter<T>(root: string, run: () => Promise<T>): Promise<T> {
  const lock = path.join(root, ".writer");
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await fs.promises.mkdir(lock, { mode: 0o700 });
      await fs.promises.writeFile(path.join(lock, "owner"), String(process.pid), { mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = Number(await fs.promises.readFile(path.join(lock, "owner"), "utf8").catch(() => "0"));
      if (owner > 0 && !processAlive(owner)) {
        const reap = path.join(lock, "reap");
        try {
          const claim = await fs.promises.open(reap, "wx", 0o600);
          await claim.close();
          const currentOwner = Number(await fs.promises.readFile(path.join(lock, "owner"), "utf8"));
          if (currentOwner === owner && !processAlive(owner)) await fs.promises.rm(lock, { recursive: true, force: true });
          else await fs.promises.unlink(reap);
        } catch (error) {
          if (!["EEXIST", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        }
        continue;
      }
      if (Date.now() >= deadline) throw new Error("logical source cache writer timed out");
      await new Promise<void>((resolve, reject) => {
        const watcher = fs.watch(root, () => { clearTimeout(timer); watcher.close(); resolve(); });
        const timer = setTimeout(() => { watcher.close(); resolve(); }, 100);
        watcher.once("error", (error) => { clearTimeout(timer); watcher.close(); reject(error); });
      });
    }
  }
  try {
    for (const name of await fs.promises.readdir(root)) {
      if (name.startsWith(".decode-") || name.endsWith(".tmp")) await fs.promises.unlink(path.join(root, name));
    }
    return await run();
  }
  finally { await fs.promises.rm(lock, { recursive: true, force: true }); }
}

async function decodeSlot<T>(run: () => Promise<T>): Promise<T> {
  if (activeDecodes >= 2) await new Promise<void>((resolve) => decodeWaiters.push(resolve));
  else activeDecodes++;
  try { return await run(); }
  finally {
    const next = decodeWaiters.shift();
    if (next) next();
    else activeDecodes--;
  }
}

/** A file's identity at its canonical path; `st_dev` is excluded because macOS reassigns it per mount. */
export interface SourceFilesystemIdentity {
  inode: string;
  ctimeNs: string;
}

export function sourceFilesystemIdentity(stat: fs.BigIntStats): SourceFilesystemIdentity {
  return {
    inode: stat.ino.toString(10),
    ctimeNs: stat.ctimeNs.toString(10),
  };
}

export function sameSourceFilesystemIdentity(
  left: SourceFilesystemIdentity,
  right: SourceFilesystemIdentity,
): boolean {
  return left.inode === right.inode && left.ctimeNs === right.ctimeNs;
}

function token(stat: fs.BigIntStats): string {
  return [stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function selectedPath(filename: string): Promise<string> {
  const candidates = sourceRepresentationPaths(filename);
  for (const candidate of candidates) {
    try { await fs.promises.lstat(candidate); return candidate; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return candidates[candidates.length - 1];
}

async function openProvider(filename: string, declaredRoot?: string): Promise<{ handle: FileHandle; physicalPath: string }> {
  const physicalPath = await selectedPath(filename);
  const canonical = path.resolve(canonicalSourcePath(filename));
  const providerRoot = isCodexLogicalSource(canonical)
    ? canonical.match(/^(.*[/\\]\.codex[/\\](?:sessions|archived_sessions))[/\\]/)![1]
    : path.dirname(canonical);
  const root = path.resolve(declaredRoot ?? providerRoot);
  if (!inside(root, canonical)) throw new Error("conversation source escapes its declared root");
  const [realRoot, realParent] = await Promise.all([
    fs.promises.realpath(root), fs.promises.realpath(path.dirname(physicalPath)),
  ]);
  if (!inside(realRoot, realParent)) throw new Error("conversation source escaped through a symlink");
  if ((await fs.promises.lstat(physicalPath)).isSymbolicLink()) throw new Error(`symlink source rejected: ${physicalPath}`);
  const handle = await fs.promises.open(physicalPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  if (!(await handle.stat()).isFile()) {
    await handle.close();
    throw new Error("conversation source is not a regular file");
  }
  return { handle, physicalPath };
}

export type LogicalSourceTrim = { used: number; evicted: string[]; orphans: string[] };

/**
 * Removes unleased decoded entries, oldest write first, until at most `budget`
 * bytes remain, then every manifest whose entry is gone. With `apply` the
 * caller holds the writer lock; without it nothing changes.
 */
async function evictToBudget(root: string, budget: number, apply: boolean): Promise<LogicalSourceTrim> {
  const names = await fs.promises.readdir(root);
  const held = new Set<string>();
  for (const name of names) {
    const match = name.match(/^\.lease-([a-f0-9]{64})-(\d+)-/);
    if (!match) continue;
    if (processAlive(Number(match[2]))) held.add(path.join(root, `${match[1]}.jsonl`));
    else if (apply) await unlinkIfPresent(path.join(root, name));
  }
  const files = (await Promise.all(names
    .filter((name) => /^[a-f0-9]{64}\.jsonl$/.test(name))
    .map(async (name) => {
      const filename = path.join(root, name);
      return { filename, stat: await fs.promises.stat(filename).catch(() => null) };
    }))).filter((entry) => entry.stat !== null);
  let used = files.reduce((sum, entry) => sum + entry.stat!.size, 0);
  const evicted: string[] = [];
  for (const entry of files.sort((a, b) => a.stat!.mtimeMs - b.stat!.mtimeMs)) {
    if (used <= budget) break;
    if (leases.get(entry.filename) || held.has(entry.filename)) continue;
    if (apply) await unlinkIfPresent(entry.filename);
    evicted.push(path.basename(entry.filename));
    used -= entry.stat!.size;
  }
  const kept = new Set(files.map((entry) => path.basename(entry.filename)).filter((name) => !evicted.includes(name)));
  const orphans: string[] = [];
  for (const name of names.filter((candidate) => /^[a-f0-9]{64}\.json$/.test(candidate))) {
    let digest: unknown;
    try { digest = (JSON.parse(await fs.promises.readFile(path.join(root, name), "utf8")) as Partial<CachedSource>).digest; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (typeof digest === "string" && kept.has(`${digest}.jsonl`)) continue;
    if (apply) await unlinkIfPresent(path.join(root, name));
    orphans.push(name);
  }
  return { used, evicted, orphans };
}

async function unlinkIfPresent(file: string): Promise<void> {
  await fs.promises.unlink(file).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
}

/** Brings the decoded-source cache at `root` within `budget`; inventory only unless `apply`. */
export async function trimLogicalSourceCache(root: string, { apply = false, budget = LOGICAL_SOURCE_CACHE_BYTES } = {}): Promise<LogicalSourceTrim> {
  if (!fs.existsSync(root)) return { used: 0, evicted: [], orphans: [] };
  return apply ? await withCacheWriter(root, () => evictToBudget(root, budget, true)) : await evictToBudget(root, budget, false);
}

async function cacheRoom(root: string, required: number, options: LogicalSourceOptions): Promise<void> {
  const quota = options.cacheBytes ?? LOGICAL_SOURCE_CACHE_BYTES;
  if (required > quota) throw new Error("logical source exceeds seekable cache quota");
  const { used } = await evictToBudget(root, quota - required, true);
  if (used + required > quota) throw new Error("seekable cache quota is occupied by active readers");
  const space = await fs.promises.statfs(root, { bigint: true });
  if (space.bavail * space.bsize < BigInt(required + (options.reserveBytes ?? DEFAULT_RESERVE_BYTES))) {
    throw new Error("insufficient free space for logical source cache");
  }
}

async function decode(
  provider: FileHandle, physicalPath: string, before: fs.BigIntStats,
  root: string, manifest: string, options: LogicalSourceOptions,
): Promise<CachedSource> {
  const temporary = path.join(root, `.decode-${process.pid}-${randomUUID()}`);
  const output = await fs.promises.open(temporary, "wx", 0o600);
  let size = 0;
  let header = Buffer.alloc(0);
  const hash = createHash("sha256");
  const limit = Math.min(options.maxLogicalBytes ?? DEFAULT_MAX_LOGICAL_BYTES, options.cacheBytes ?? LOGICAL_SOURCE_CACHE_BYTES);
  try {
    await cacheRoom(root, limit, options);
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > limit) { callback(new Error("decoded source exceeds logical byte budget")); return; }
        hash.update(chunk);
        if (header.length < 256 * 1024 && header.indexOf(0x0a) < 0) {
          header = Buffer.concat([header, chunk.subarray(0, 256 * 1024 - header.length)]);
        }
        options.onDecode?.(chunk.length);
        // The up-front reservation bounds disk use even for highly compressed frames.
        callback(null, chunk);
      },
    });
    const createZstdDecompress = (zlib as typeof zlib & { createZstdDecompress: () => Transform }).createZstdDecompress;
    await pipeline(provider.createReadStream({ start: 0, end: Number(before.size) - 1, autoClose: false }), createZstdDecompress(), meter,
      new Writable({
        write(chunk: Buffer, _encoding, callback) {
          output.writeFile(chunk).then(() => callback(), callback);
        },
      }));
    const after = await provider.stat({ bigint: true });
    const current = await fs.promises.lstat(physicalPath, { bigint: true });
    if (token(before) !== token(after) || token(before) !== token(current)
        || await selectedPath(canonicalSourcePath(physicalPath)) !== physicalPath) {
      throw new LogicalSourceChangedError("compressed provider source changed during decode");
    }
    const firstLine = header.subarray(0, header.indexOf(0x0a) < 0 ? header.length : header.indexOf(0x0a)).toString("utf8");
    const record = JSON.parse(firstLine) as { type?: string; payload?: { id?: string } };
    if (record.type !== "session_meta" || typeof record.payload?.id !== "string" || !record.payload.id.trim()) {
      throw new Error("compressed Codex rollout has no native session identity");
    }
    const entry: CachedSource = { token: token(before), digest: hash.digest("hex"), size, nativeId: record.payload.id, cacheToken: "" };
    await output.sync();
    await output.chmod(0o400);
    const destination = path.join(root, `${entry.digest}.jsonl`);
    await fs.promises.rename(temporary, destination);
    entry.cacheToken = token(await fs.promises.stat(destination, { bigint: true }));
    const manifestTemp = `${manifest}.${randomUUID()}.tmp`;
    await fs.promises.writeFile(manifestTemp, JSON.stringify(entry), { flag: "wx", mode: 0o600 });
    await fs.promises.rename(manifestTemp, manifest);
    return entry;
  } finally {
    await output.close();
    await fs.promises.unlink(temporary).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
}

/** Open seekable logical bytes, keeping the provider descriptor as authority for the lease. */
export async function openLogicalSource(filename: string, options: LogicalSourceOptions = {}): Promise<LogicalSourceHandle> {
  if (options.ownBytes || !isCodexLogicalSource(path.resolve(filename))) return openOwnBytes(filename, options);
  const parts = await openCodexHistory(filename, options);
  return parts.length === 1 ? parts[0].handle : composeCodexHistory(parts);
}

async function openOwnBytes(filename: string, options: LogicalSourceOptions): Promise<LogicalSourceHandle> {
  const { handle: provider, physicalPath } = await openProvider(filename, options.rootPath);
  const before = await provider.stat({ bigint: true });
  let reader = provider;
  let cachePath: string | null = null;
  let leasePath: string | null = null;
  let entry: CachedSource | null = null;
  try {
    const compressed = physicalPath !== canonicalSourcePath(physicalPath);
    if (compressed) {
      const root = options.cacheRoot ?? path.join(process.env.XDG_CACHE_HOME ?? path.join(process.env.HOME || os.homedir(), ".cache"), "mandible", "logical-sources");
      await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
      await fs.promises.chmod(root, 0o700);
      const key = createHash("sha256").update(`${physicalPath}\0${token(before)}`).digest("hex");
      const manifest = path.join(root, `${createHash("sha256").update(physicalPath).digest("hex")}.json`);
      const flightKey = `${root}/${key}`;
      const cachedSource = async (): Promise<CachedSource | null> => {
        try {
          const cached = JSON.parse(await fs.promises.readFile(manifest, "utf8")) as CachedSource;
          if (cached.token === token(before) && /^[a-f0-9]{64}$/.test(cached.digest)
              && token(await fs.promises.stat(path.join(root, `${cached.digest}.jsonl`), { bigint: true })) === cached.cacheToken) return cached;
        } catch (error) {
          if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        return null;
      };
      let flight = flights.get(flightKey);
      if (!flight) {
        flight = (async () => await cachedSource() ?? withCacheWriter(root, async () =>
          await cachedSource() ?? decodeSlot(() => decode(provider, physicalPath, before, root, manifest, options))))();
        flights.set(flightKey, flight);
        void flight.finally(() => flights.delete(flightKey)).catch(() => {});
      }
      entry = await flight;
      if (entry.size > (options.maxLogicalBytes ?? DEFAULT_MAX_LOGICAL_BYTES)) throw new Error("decoded source exceeds logical byte budget");
      const acquire = async () => {
        const candidate = path.join(root, `${entry!.digest}.jsonl`);
        reader = await fs.promises.open(candidate, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
        cachePath = candidate;
        leases.set(candidate, (leases.get(candidate) ?? 0) + 1);
        leasePath = path.join(root, `.lease-${entry!.digest}-${process.pid}-${randomUUID()}`);
        await fs.promises.writeFile(leasePath, "", { flag: "wx", mode: 0o600 });
      };
      try { await acquire(); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || reader !== provider) throw error;
        // An unleased cache entry may disappear after lookup. Retry publication
        // and acquire its descriptor/lease within the eviction writer protocol.
        await withCacheWriter(root, async () => {
          entry = await cachedSource() ?? await decodeSlot(() => decode(provider, physicalPath, before, root, manifest, options));
          await acquire();
        });
      }
    }
    let closed = false;
    const logicalStat = async (statOptions?: { bigint?: boolean }) => {
      const observed = await provider.stat({ bigint: true });
      const currentPath = await selectedPath(filename);
      const current = await fs.promises.lstat(currentPath, { bigint: true });
      if (currentPath !== physicalPath || current.dev !== before.dev || current.ino !== before.ino
          || (compressed && (token(observed) !== token(before) || token(current) !== token(before)))) {
        throw new LogicalSourceChangedError("provider source changed during logical read");
      }
      const stat = statOptions?.bigint ? observed : await provider.stat();
      return entry ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat,
        { size: statOptions?.bigint ? BigInt(entry.size) : entry.size }) : stat;
    };
    await logicalStat();
    return new Proxy(reader, {
      get(target, property) {
        if (property === "encoding") return compressed ? "zstd" : "raw";
        if (property === "physicalPath") return physicalPath;
        if (property === "logicalHash") return entry?.digest ?? null;
        if (property === "statSync") return () => {
          const candidates = sourceRepresentationPaths(filename);
          let selected = candidates[candidates.length - 1];
          for (const candidate of candidates) {
            try { fs.lstatSync(candidate); selected = candidate; break; }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
          }
          const observed = fs.fstatSync(provider.fd, { bigint: true });
          const current = fs.lstatSync(selected, { bigint: true });
          if (selected !== physicalPath || current.dev !== before.dev || current.ino !== before.ino
              || (compressed && (token(observed) !== token(before) || token(current) !== token(before)))) {
            throw new LogicalSourceChangedError("provider source changed during logical read");
          }
          return entry ? Object.assign(Object.create(Object.getPrototypeOf(observed)), observed, { size: BigInt(entry.size) }) : observed;
        };
        if (property === "readSync") return (buffer: Buffer, offset: number, length: number, position: number) =>
          fs.readSync(target.fd, buffer, offset, length, position);
        if (property === "stat") return logicalStat;
        if (property === "close") return async () => {
          if (closed) return;
          closed = true;
          try { if (reader !== provider) await reader.close(); }
          finally {
            if (cachePath) leases.set(cachePath, Math.max(0, (leases.get(cachePath) ?? 1) - 1));
            if (leasePath) await fs.promises.unlink(leasePath);
            await provider.close();
          }
        };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as LogicalSourceHandle;
  } catch (error) {
    if (reader !== provider) await reader.close();
    if (cachePath) leases.set(cachePath, Math.max(0, (leases.get(cachePath) ?? 1) - 1));
    if (leasePath) await fs.promises.unlink(leasePath);
    await provider.close();
    throw error;
  }
}

export async function logicalSourceStat(filename: string): Promise<fs.Stats & { physicalGeneration: SourceFilesystemIdentity }> {
  const handle = await openLogicalSource(filename);
  try {
    const exact = await handle.stat({ bigint: true });
    return Object.assign(await handle.stat(), { physicalGeneration: sourceFilesystemIdentity(exact) });
  }
  finally { await handle.close(); }
}

export async function logicalSourceExists(filename: string): Promise<boolean> {
  try { const { handle } = await openProvider(filename); await handle.close(); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

/** Physical metadata and unsealed prefixes are for discovery only, never content proof. */
export async function inspectSourceRepresentation(filename: string): Promise<{
  path: string; physicalPath: string; size: number; mtimeMs: number;
  physicalGeneration: SourceFilesystemIdentity;
}> {
  const { handle, physicalPath } = await openProvider(filename);
  try {
    const stat = await handle.stat({ bigint: true });
    return { path: canonicalSourcePath(filename), physicalPath, size: Number(stat.size), mtimeMs: Number(stat.mtimeNs) / 1_000_000,
      physicalGeneration: sourceFilesystemIdentity(stat) };
  } finally { await handle.close(); }
}

const ASCII_LOWERCASE = Uint8Array.from({ length: 256 }, (_, byte) => byte >= 65 && byte <= 90 ? byte + 32 : byte);
/** Non-ASCII characters that lowercase into an ASCII letter, so their bytes cannot rule out a literal holding that letter. */
const ASCII_CASE_FOLDS = [{ letter: "k", codePoint: 0x212a }, { letter: "i", codePoint: 0x130 }];
const JSON_UNICODE_ESCAPE = Buffer.from("\\u");
const JSON_UNICODE_ESCAPE_BYTES = 6;
const RAW_SCAN_CHUNK_BYTES = 1024 * 1024;

function lowercaseInPlace(bytes: Buffer): Buffer {
  for (let index = 0; index < bytes.length; index++) bytes[index] = ASCII_LOWERCASE[bytes[index]!]!;
  return bytes;
}

const COMMON_FIRST = " etaoinsrhldcumfpgwybvkxjqz";

/** Every case spelling of the literal's rarest three bytes; any match contains one, so a chunk without any needs no lowercasing. */
function caseVariantAnchors(literal: Buffer): Buffer[] {
  let anchor = literal.subarray(0, 3);
  let rarity = -1;
  for (let start = 0; start + 3 <= literal.length; start++) {
    const window = literal.subarray(start, start + 3);
    const score = [...window].reduce((sum, byte) => {
      const rank = COMMON_FIRST.indexOf(String.fromCharCode(byte));
      return sum + (rank < 0 ? COMMON_FIRST.length : rank);
    }, 0);
    if (score > rarity) { anchor = window; rarity = score; }
  }
  return [...anchor].reduce<number[][]>((spellings, byte) => spellings.flatMap(prefix => {
    const upper = byte >= 97 && byte <= 122 ? byte - 32 : byte;
    return upper === byte ? [[...prefix, byte]] : [[...prefix, byte], [...prefix, upper]];
  }), [[]]).map(bytes => Buffer.from(bytes));
}

function rawLiteralScanner(lowercaseAsciiLiteral: string): (chunk: Buffer) => boolean {
  const literal = Buffer.from(lowercaseAsciiLiteral);
  const anchors = caseVariantAnchors(literal);
  const folds = ASCII_CASE_FOLDS.filter(fold => lowercaseAsciiLiteral.includes(fold.letter)).map(fold => ({ codePoint: fold.codePoint, utf8: Buffer.from(String.fromCodePoint(fold.codePoint)) }));
  const overlap = Math.max(literal.length - 1, JSON_UNICODE_ESCAPE_BYTES - 1);
  const unprovable = (bytes: Buffer) => {
    if (folds.some(fold => bytes.includes(fold.utf8))) return true;
    for (let at = bytes.indexOf(JSON_UNICODE_ESCAPE); at >= 0 && at + JSON_UNICODE_ESCAPE_BYTES <= bytes.length; at = bytes.indexOf(JSON_UNICODE_ESCAPE, at + JSON_UNICODE_ESCAPE.length)) {
      const code = Number.parseInt(bytes.toString("latin1", at + JSON_UNICODE_ESCAPE.length, at + JSON_UNICODE_ESCAPE_BYTES), 16);
      if (code < 0x80 ? literal.includes(ASCII_LOWERCASE[code]!) : folds.some(fold => fold.codePoint === code)) return true;
    }
    return false;
  };
  let tail = Buffer.alloc(0);
  return chunk => {
    const seam = Buffer.concat([tail, chunk.subarray(0, overlap)]);
    tail = Buffer.concat([tail, chunk.subarray(-overlap)]).subarray(-overlap);
    if (unprovable(chunk) || unprovable(seam) || lowercaseInPlace(seam).includes(literal)) return true;
    return anchors.some(anchor => chunk.includes(anchor)) && lowercaseInPlace(chunk).includes(literal);
  };
}

export interface LogicalSourceGeneration {
  byteLength: number;
  filesystemInode: string | null;
  filesystemCtimeNs: string | null;
}

/**
 * Case-insensitive raw scan: false proves the version has no match, true only
 * means a parser must look. Bytes that are not this version or an append to it
 * prove nothing about it, so they also answer true. Compressed sources are
 * decoded as a stream, because a corpus scan must not churn the seekable cache.
 */
/** An aborted probe answers true: it has not ruled the source out. */
export async function logicalSourceMayContain(filename: string, lowercaseAsciiLiteral: string, version: LogicalSourceGeneration, signal?: AbortSignal): Promise<boolean> {
  const { handle, physicalPath } = await openProvider(filename);
  try {
    const stat = await handle.stat({ bigint: true });
    const size = Number(stat.size);
    const unchanged = String(stat.ctimeNs) === version.filesystemCtimeNs;
    const compressed = physicalPath !== canonicalSourcePath(physicalPath);
    if (String(stat.ino) !== version.filesystemInode
        || (compressed ? !unchanged : size < version.byteLength || (size === version.byteLength && !unchanged))) return true;
    const found = rawLiteralScanner(lowercaseAsciiLiteral);
    if (compressed) {
      const createZstdDecompress = (zlib as typeof zlib & { createZstdDecompress: (options: { chunkSize: number }) => Transform }).createZstdDecompress;
      const provider = handle.createReadStream({ start: 0, autoClose: false, highWaterMark: RAW_SCAN_CHUNK_BYTES });
      const decoded = provider.pipe(createZstdDecompress({ chunkSize: RAW_SCAN_CHUNK_BYTES }));
      provider.on("error", error => decoded.destroy(error));
      try {
        for await (const chunk of decoded) if (signal?.aborted || found(chunk as Buffer)) return true;
        return false;
      } finally { decoded.destroy(); provider.destroy(); }
    }
    const chunk = Buffer.allocUnsafe(Math.max(1, Math.min(RAW_SCAN_CHUNK_BYTES, size)));
    for (;;) {
      if (signal?.aborted) return true;
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) return false;
      if (found(chunk.subarray(0, bytesRead))) return true;
    }
  } finally { await handle.close(); }
}

export async function readLogicalSourcePrefix(filename: string, maxBytes = 256 * 1024): Promise<Buffer> {
  const { handle, physicalPath } = await openProvider(filename);
  try {
    const before = await handle.stat({ bigint: true });
    const source = Readable.from((async function* () {
      let offset = 0;
      while (offset < Number(before.size)) {
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, Number(before.size) - offset));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
        if (!bytesRead) break;
        offset += bytesRead;
        yield chunk.subarray(0, bytesRead);
      }
    })());
    const createZstdDecompress = (zlib as typeof zlib & { createZstdDecompress: () => Transform }).createZstdDecompress;
    const input = physicalPath.endsWith(".zst") ? source.pipe(createZstdDecompress()) : source;
    if (input !== source) source.on("error", (error) => input.destroy(error));
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of input) {
        const bytes = (chunk as Buffer).subarray(0, maxBytes - size);
        chunks.push(bytes);
        size += bytes.length;
        if (size === maxBytes) break;
      }
    } finally { input.destroy(); source.destroy(); }
    if (token(before) !== token(await handle.stat({ bigint: true }))) {
      throw new LogicalSourceChangedError("provider changed during prefix read");
    }
    return Buffer.concat(chunks, size);
  } finally { await handle.close(); }
}

export async function* discoverLogicalSources(root: string): AsyncGenerator<string> {
  const seen = new Set<string>();
  async function* walk(directory: string): AsyncGenerator<string> {
    const entries = await fs.promises.readdir(directory, { withFileTypes: true }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) yield* walk(filename);
      else if (entry.isFile() && /\.jsonl(?:\.zst)?$/.test(filename)) {
        const canonical = canonicalSourcePath(filename);
        if (!seen.has(canonical)) { seen.add(canonical); yield canonical; }
      }
    }
  }
  yield* walk(root);
}

/**
 * A Codex rollout continues another when its header carries
 * `history_base = {thread_id, end_ordinal_exclusive, end_byte_offset}`: its
 * transcript is that rollout's transcript up to `end_byte_offset` of the base
 * file's own bytes (`end_ordinal_exclusive` records in all), then its own
 * records. `thread_id` names the base rollout: a thread's first rollout by its
 * thread id, a further one (`rollout-<ts>-<thread>_<id>.jsonl`) by the id after
 * the underscore. A further rollout of the same thread (paginated history, an
 * edited message) and a fork both continue this way.
 */
export interface CodexHistoryBase {
  rolloutId: string;
  endOrdinalExclusive: number;
  endByteOffset: number;
}

/** A transcript that cannot be composed because a rollout it continues is missing or does not match its reference. */
export class CodexHistoryUnavailableError extends Error {}

/** One rollout of a composed Codex transcript, oldest first; the last is the rollout that was opened. */
export interface CodexHistoryPart {
  path: string;
  /** The `id` of the rollout's own first `session_meta`. */
  sessionId: string | null;
  handle: LogicalSourceHandle;
  /** How many of the rollout's own bytes the transcript holds; null for the last, which holds all of them. */
  byteLength: number | null;
}

const MAX_HEADER_BYTES = 16 * 1024 * 1024;

async function readRolloutHeader(handle: LogicalSourceHandle, filename: string): Promise<{ sessionId: string | null; historyBase: CodexHistoryBase | null }> {
  const chunks: Buffer[] = [];
  let length = 0;
  let line: string | null = null;
  while (length < MAX_HEADER_BYTES) {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, length);
    const newline = chunk.subarray(0, bytesRead).indexOf(0x0a);
    chunks.push(chunk.subarray(0, newline < 0 ? bytesRead : newline));
    length += bytesRead;
    if (newline >= 0 || bytesRead === 0) { line = Buffer.concat(chunks).toString("utf8"); break; }
  }
  if (line === null) throw new CodexHistoryUnavailableError(`Codex rollout header exceeds ${MAX_HEADER_BYTES} bytes: ${filename}`);
  let record: { type?: unknown; payload?: { id?: unknown; history_base?: unknown } };
  try { record = JSON.parse(line); }
  catch { return { sessionId: null, historyBase: null }; }
  if (record?.type !== "session_meta" || !record.payload || typeof record.payload !== "object") return { sessionId: null, historyBase: null };
  const sessionId = typeof record.payload.id === "string" && record.payload.id ? record.payload.id : null;
  const base = record.payload.history_base;
  if (base === undefined || base === null) return { sessionId, historyBase: null };
  const { thread_id: rolloutId, end_ordinal_exclusive: endOrdinalExclusive, end_byte_offset: endByteOffset } = base as Record<string, unknown>;
  if (typeof rolloutId !== "string" || !/^[\w-]+$/.test(rolloutId)
      || !Number.isSafeInteger(endOrdinalExclusive) || (endOrdinalExclusive as number) < 0
      || !Number.isSafeInteger(endByteOffset) || (endByteOffset as number) < 0) {
    throw new CodexHistoryUnavailableError(`Codex rollout has an unrecognized history_base: ${filename}`);
  }
  return { sessionId, historyBase: { rolloutId, endOrdinalExclusive: endOrdinalExclusive as number, endByteOffset: endByteOffset as number } };
}

const rolloutLocations = new Map<string, string>();

/** The day directories a UUIDv7 rollout id can be filed under: its UTC day and the days either side, for any local offset. */
function rolloutDayDirectories(codexRoot: string, rolloutId: string): string[] {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(rolloutId)) return [];
  const created = parseInt(rolloutId.slice(0, 13).replace("-", ""), 16);
  return [-1, 0, 1].map((days) => {
    const day = new Date(created + days * 86_400_000);
    return path.join(codexRoot, "sessions", String(day.getUTCFullYear()),
      String(day.getUTCMonth() + 1).padStart(2, "0"), String(day.getUTCDate()).padStart(2, "0"));
  });
}

/** The canonical path of the rollout `rolloutId` names under `codexRoot`, live sessions before archived ones. */
async function findCodexRollout(codexRoot: string, rolloutId: string): Promise<string | null> {
  const key = `${codexRoot}\0${rolloutId}`;
  const cached = rolloutLocations.get(key);
  if (cached && sourceRepresentationExistsSync(cached, "codex")) return cached;
  const suffixes = [`-${rolloutId}.jsonl`, `_${rolloutId}.jsonl`];
  for (const directory of [...rolloutDayDirectories(codexRoot, rolloutId), path.join(codexRoot, "archived_sessions")]) {
    const names = await fs.promises.readdir(directory).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [] as string[];
      throw error;
    });
    const name = names.map((entry) => entry.replace(/\.zst$/, "")).find((entry) => entry.startsWith("rollout-") && suffixes.some((suffix) => entry.endsWith(suffix)));
    if (name) {
      const found = path.join(directory, name);
      rolloutLocations.set(key, found);
      return found;
    }
  }
  return null;
}

/**
 * The rollouts whose bytes make up the Codex transcript at `filename`, each
 * opened for its own bytes: the bases it continues, oldest first, then itself.
 * Ingestion reads their concatenation and custody captures each file.
 */
export async function openCodexHistory(filename: string, options: LogicalSourceOptions = {}): Promise<CodexHistoryPart[]> {
  const parts: CodexHistoryPart[] = [];
  try {
    let current = path.resolve(canonicalSourcePath(filename));
    let byteLength: number | null = null;
    let opening = openOwnBytes(filename, options);
    for (;;) {
      const handle = await opening;
      const part: CodexHistoryPart = { path: current, sessionId: null, handle, byteLength };
      parts.unshift(part);
      const header = await readRolloutHeader(handle, current);
      part.sessionId = header.sessionId;
      if (byteLength !== null) {
        const size = Number((await handle.stat({ bigint: true })).size);
        const boundary = Buffer.alloc(1, 0x0a);
        if (byteLength > 0) await handle.read(boundary, 0, 1, byteLength - 1);
        if (size < byteLength || boundary[0] !== 0x0a) {
          throw new CodexHistoryUnavailableError(`Codex history base rollout does not end a record at byte ${byteLength}: ${current}`);
        }
      }
      if (!header.historyBase) return parts;
      const codexRoot = current.match(/^(.*[/\\]\.codex)[/\\](?:sessions|archived_sessions)[/\\]/)?.[1];
      const base = codexRoot ? await findCodexRollout(codexRoot, header.historyBase.rolloutId) : null;
      if (!base) throw new CodexHistoryUnavailableError(`Codex history base rollout ${header.historyBase.rolloutId} of ${current} is unavailable`);
      if (parts.some((part) => part.path === base)) throw new CodexHistoryUnavailableError(`Codex history bases form a cycle at ${base}`);
      current = base;
      byteLength = header.historyBase.endByteOffset;
      opening = openOwnBytes(base, { ...options, rootPath: undefined });
    }
  } catch (error) {
    await Promise.all(parts.map((part) => part.handle.close()));
    throw error;
  }
}

/** One seekable transcript over the parts of a composed Codex history; the head's descriptor stays the authority for change checks. */
function composeCodexHistory(parts: CodexHistoryPart[]): LogicalSourceHandle {
  const head = parts[parts.length - 1].handle;
  const prefixLength = parts.slice(0, -1).reduce((sum, part) => sum + part.byteLength!, 0);
  const sized = <T extends fs.Stats | fs.BigIntStats>(stat: T): T => Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
    size: typeof stat.size === "bigint" ? BigInt(prefixLength) + stat.size : prefixLength + (stat.size as number),
  });
  /** The next piece of a read of `length` bytes at `at`: which part holds it, where in that part, and how much of it. */
  const span = (at: number, length: number) => {
    let start = 0;
    const part = parts.find((candidate) => {
      if (candidate.byteLength === null || at < start + candidate.byteLength) return true;
      start += candidate.byteLength;
      return false;
    })!;
    const within = at - start;
    return { part, within, wanted: Math.min(length, part.byteLength === null ? length : part.byteLength - within) };
  };
  const shortRead = (part: CodexHistoryPart): boolean => {
    if (part.byteLength === null) return true;
    throw new LogicalSourceChangedError(`Codex history base shrank: ${part.path}`);
  };
  let cursor = 0;
  const read = async (buffer: Buffer, offset = 0, length = buffer.byteLength - offset, position: number | null = null) => {
    if (!Buffer.isBuffer(buffer)) throw new TypeError("composed Codex history reads take a buffer");
    let at = position ?? cursor;
    let filled = 0;
    while (filled < length) {
      const { part, within, wanted } = span(at, length - filled);
      const { bytesRead } = await part.handle.read(buffer, offset + filled, wanted, within);
      filled += bytesRead;
      at += bytesRead;
      if (bytesRead < wanted && shortRead(part)) break;
    }
    if (position === null) cursor = at;
    return { bytesRead: filled, buffer };
  };
  const readSync = (buffer: Buffer, offset: number, length: number, position: number) => {
    let filled = 0;
    while (filled < length) {
      const { part, within, wanted } = span(position + filled, length - filled);
      const bytesRead = part.handle.readSync(buffer, offset + filled, wanted, within);
      filled += bytesRead;
      if (bytesRead < wanted && shortRead(part)) break;
    }
    return filled;
  };
  const createReadStream = (streamOptions: { start?: number; end?: number; highWaterMark?: number } = {}) => {
    const chunkSize = streamOptions.highWaterMark ?? 64 * 1024;
    const stop = streamOptions.end === undefined ? Infinity : streamOptions.end + 1;
    return Readable.from((async function* () {
      for (let position = streamOptions.start ?? 0; position < stop;) {
        const chunk = Buffer.allocUnsafe(Math.min(chunkSize, stop - position));
        const { bytesRead } = await read(chunk, 0, chunk.length, position);
        if (bytesRead === 0) return;
        position += bytesRead;
        yield chunk.subarray(0, bytesRead);
      }
    })(), { objectMode: false });
  };
  const members: Record<string | symbol, unknown> = {
    read,
    readSync,
    createReadStream,
    stat: async (statOptions?: { bigint?: boolean }) => sized(await head.stat(statOptions as { bigint: true })),
    statSync: () => sized(head.statSync()),
    close: async () => { await Promise.all(parts.map((part) => part.handle.close())); },
    logicalHash: null,
    encoding: head.encoding,
    physicalPath: head.physicalPath,
  };
  return new Proxy(head, {
    get(target, property) {
      if (Object.hasOwn(members, property)) return members[property];
      const value = Reflect.get(target, property, target);
      if (typeof value === "function") {
        return () => { throw new TypeError(`composed Codex history does not support ${String(property)}`); };
      }
      return value;
    },
  }) as LogicalSourceHandle;
}
