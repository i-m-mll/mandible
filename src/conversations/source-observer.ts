import {
  openLogicalSource, LogicalSourceChangedError, isCodexLogicalSource, sourceFilesystemIdentity, sameSourceFilesystemIdentity,
  type LogicalSourceHandle, type SourceFilesystemIdentity,
} from "./logical-source.js";
import { createHash, type Hash } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import type { ConversationSourceAlias } from "./source-types.js";

const TAIL_HASH_BYTES = 4096;

export function numericSourceExtent(stat: fs.BigIntStats): { byteLength: number; fileMtimeMs: number } {
  const byteLength = Number(stat.size);
  if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
    throw new SourceObservationError("conversation source extent exceeds safe integer range", "unsupported");
  }
  return { byteLength, fileMtimeMs: Number(stat.mtimeNs) / 1_000_000 };
}

export interface StableSourceObservation {
  path: string;
  byteLength: number;
  fileMtimeMs: number;
  contentSha256: string;
  tailHash: string;
  bytes: Buffer | null;
  filesystemIdentity: SourceFilesystemIdentity;
}

export interface StableSourceExtentObservation {
  contentSha256?: string;
  path: string;
  byteLength: number;
  fileMtimeMs: number;
  tailHash: string;
  filesystemIdentity: SourceFilesystemIdentity;
}

export interface SourceReadObservation {
  position: number;
  length: number;
  fileSize: number;
}

export interface SourceByteRange {
  offset: number;
  length: number;
}

export interface StableSourceRangeObservation {
  path: string;
  byteLength: number;
  fileMtimeMs: number;
  filesystemIdentity: SourceFilesystemIdentity;
  ranges: Buffer[];
  prefixSha256?: string;
}

export type SourceReadInstrumentation = (read: SourceReadObservation) => void;

export class SourceObservationError extends Error {
  constructor(
    message: string,
    readonly kind: "unavailable" | "unsupported" | "changed" | "cancelled",
  ) {
    super(message);
  }
}

/** The extent `[0, byteLength)` of one file that a version seals, with the SHA-256 of the extent's last block. */
export interface SealedExtent {
  inode: string;
  byteLength: number;
  tailSha256: string;
  /** The file's change time when it was observed holding the extent. */
  ctimeNs: string;
}

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** SHA-256 of the last block of `[0, byteLength)`, or null if the file no longer holds that many bytes. */
function extentTailSha256(handle: LogicalSourceHandle, byteLength: number): string | null {
  const length = Math.min(TAIL_HASH_BYTES, byteLength);
  const tail = Buffer.alloc(length);
  return handle.readSync(tail, 0, length, byteLength - length) === length ? sha256(tail) : null;
}

/**
 * The file's current stat if it still holds `extent`, else null. It holds the
 * extent while it is the same inode, at least as long, and the extent's last
 * block is unchanged. Bytes past the extent are a later pass's work, so an
 * append keeps the extent; a rewrite in place changes its last block, even
 * when it leaves the file longer. An append always lengthens the file, so one
 * of exactly the extent's length whose change time moved was rewritten.
 * Every check between a snapshot and its
 * publication applies this rule. It is synchronous, so the in-transaction
 * publication guard can apply it too; it reads one block.
 */
export function holdsSealedExtent(handle: LogicalSourceHandle, extent: SealedExtent): fs.BigIntStats | null {
  const stat = handle.statSync();
  const size = Number(stat.size);
  if (stat.ino.toString(10) !== extent.inode || size < extent.byteLength
      || (size === extent.byteLength && stat.ctimeNs.toString(10) !== extent.ctimeNs)) return null;
  return extentTailSha256(handle, extent.byteLength) === extent.tailSha256 ? stat : null;
}

/** Where a record scan of the prefix resumes: the records it closed and the start of the record still open at its end. */
export interface PrefixRecordResume {
  count: number;
  start: number;
}

/** A sealed prefix proved by one full hash, kept so later passes check only its last block and extend its digest. */
export interface SealedPrefixProof {
  state: Hash;
  records: PrefixRecordResume | null;
}

interface PrefixProofKey {
  path: string;
  inode: string;
  byteLength: number;
  contentSha256: string;
}

const MAX_PREFIX_PROOFS = 256;
const prefixProofs = new Map<string, SealedPrefixProof & { checkSha256: string; ctimeNs: string }>();

function prefixProofKey(key: PrefixProofKey): string {
  return `${key.path}\0${key.inode}\0${key.byteLength}\0${key.contentSha256.toLowerCase()}`;
}

/** SHA-256 of a prefix that keeps the digest state and the prefix's last block, so the proof can be recorded. */
export class PrefixDigest {
  private readonly hash: Hash;
  private tail: Buffer;

  constructor(from?: { state: Hash; tail: Buffer }) {
    this.hash = from ? from.state.copy() : createHash("sha256");
    this.tail = from ? Buffer.from(from.tail) : Buffer.alloc(0);
  }

  update(bytes: Buffer): void {
    this.hash.update(bytes);
    this.tail = bytes.length >= TAIL_HASH_BYTES
      ? Buffer.from(bytes.subarray(bytes.length - TAIL_HASH_BYTES))
      : Buffer.concat([this.tail, bytes]).subarray(-TAIL_HASH_BYTES);
  }

  /** SHA-256 of the last block of the bytes so far. */
  tailSha256(): string {
    return sha256(this.tail);
  }

  /** Digest the prefix; with `proof`, record it as proved for that file and byte length. */
  digest(proof?: { handle: LogicalSourceHandle; identity: SourceFilesystemIdentity; byteLength: number; records: PrefixRecordResume | null }): string {
    const state = proof && proof.handle.logicalHash === null ? this.hash.copy() : null;
    const contentSha256 = this.hash.digest("hex");
    if (proof && state) {
      const key = prefixProofKey({ path: proof.handle.physicalPath, inode: proof.identity.inode, byteLength: proof.byteLength, contentSha256 });
      prefixProofs.delete(key);
      prefixProofs.set(key, {
        state, records: proof.records, ctimeNs: proof.identity.ctimeNs,
        checkSha256: this.tailSha256(),
      });
      if (prefixProofs.size > MAX_PREFIX_PROOFS) prefixProofs.delete(prefixProofs.keys().next().value!);
    }
    return contentSha256;
  }
}

/**
 * The recorded proof of `[0, byteLength)` with `contentSha256` on this file,
 * if the file has only grown since and the prefix's last block is unchanged;
 * null means the prefix needs a full proof. A file of the same length whose
 * change time moved was rewritten, not appended to, so it needs the full proof.
 * Reads only the last block. Decoded sources have their own logical hash and are never recorded.
 */
export async function provenSealedPrefix(
  handle: LogicalSourceHandle,
  current: { identity: SourceFilesystemIdentity; byteLength: number },
  prefix: { byteLength: number; contentSha256: string },
  onRead?: (position: number, length: number) => void,
): Promise<(SealedPrefixProof & { tail: Buffer }) | null> {
  if (handle.logicalHash !== null) return null;
  const key = prefixProofKey({ path: handle.physicalPath, inode: current.identity.inode, byteLength: prefix.byteLength, contentSha256: prefix.contentSha256 });
  const proof = prefixProofs.get(key);
  if (!proof || (current.byteLength <= prefix.byteLength && current.identity.ctimeNs !== proof.ctimeNs)) return null;
  const length = Math.min(TAIL_HASH_BYTES, prefix.byteLength);
  const tail = Buffer.alloc(length);
  onRead?.(prefix.byteLength - length, length);
  const { bytesRead } = await handle.read(tail, 0, length, prefix.byteLength - length);
  if (bytesRead !== length || sha256(tail) !== proof.checkSha256) {
    prefixProofs.delete(key);
    return null;
  }
  return { state: proof.state, records: proof.records, tail };
}

export function prefixDigestFrom(proof: SealedPrefixProof & { tail: Buffer }): PrefixDigest {
  return new PrefixDigest({ state: proof.state, tail: proof.tail });
}

export interface VerifiedSourceExpectation {
  byteLength: number;
  contentSha256: string;
  filesystemIdentity: SourceFilesystemIdentity;
}

/** One selected logical descriptor and one sealed version proof for a complete read. */
export class VerifiedSourceLease {
  private observed: fs.BigIntStats | null = null;
  /** The expected extent, once proved on this file. */
  private sealed: SealedExtent | null = null;

  private constructor(
    private readonly handle: LogicalSourceHandle,
    private readonly expected: VerifiedSourceExpectation,
    private readonly signal?: AbortSignal,
    private readonly instrumentation?: SourceReadInstrumentation,
    private readonly onVerification?: (milliseconds: number) => void,
  ) {}

  static async open(
    alias: ConversationSourceAlias,
    expected: VerifiedSourceExpectation,
    options: { signal?: AbortSignal; instrumentation?: SourceReadInstrumentation; onVerification?: (milliseconds: number) => void } = {},
  ): Promise<VerifiedSourceLease> {
    if (options.signal?.aborted) throw new SourceObservationError("conversation source read cancelled", "cancelled");
    const root = path.resolve(alias.rootPath);
    const declared = path.resolve(root, alias.relativePath);
    if (declared !== path.resolve(alias.path) || !insideSourceRoot(root, declared)) {
      throw new SourceObservationError("conversation source alias escapes its declared root", "unavailable");
    }
    const opening = performance.now();
    const handle = await openLogicalSource(declared, { rootPath: root });
    options.onVerification?.(performance.now() - opening);
    const lease = new VerifiedSourceLease(handle, expected, options.signal, options.instrumentation, options.onVerification);
    try { await lease.verify(); return lease; }
    catch (error) { await handle.close(); throw error; }
  }

  private checkCancellation(): void {
    if (this.signal?.aborted) throw new SourceObservationError("conversation source read cancelled", "cancelled");
  }

  private async stat(): Promise<fs.BigIntStats> {
    this.checkCancellation();
    try { return await this.handle.stat({ bigint: true }); }
    catch (error) {
      if (error instanceof LogicalSourceChangedError) throw new SourceObservationError(error.message, "changed");
      throw new SourceObservationError(error instanceof Error ? error.message : "source unavailable", "unavailable");
    }
  }

  private async read(bytes: Buffer, offset: number, length: number, position: number): Promise<number> {
    try { return (await this.handle.read(bytes, offset, length, position)).bytesRead; }
    catch (error) { throw new SourceObservationError(error instanceof Error ? error.message : "source read failed", "unavailable"); }
  }

  async verify(): Promise<void> {
    const started = performance.now();
    try { await this.verifyState(); }
    finally { this.onVerification?.(performance.now() - started); }
  }

  /** Whether the file still holds the proved extent; records the stat it was judged on. */
  private holds(extent: SealedExtent): boolean {
    this.checkCancellation();
    let stat: fs.BigIntStats | null;
    try { stat = holdsSealedExtent(this.handle, extent); }
    catch (error) {
      if (error instanceof LogicalSourceChangedError) throw new SourceObservationError(error.message, "changed");
      throw new SourceObservationError(error instanceof Error ? error.message : "source unavailable", "unavailable");
    }
    if (stat) this.observed = stat;
    return stat !== null;
  }

  private async verifyState(): Promise<void> {
    if (this.sealed && this.holds(this.sealed)) return;
    const before = await this.stat();
    const identity = sourceFilesystemIdentity(before);
    const length = numericSourceExtent(before).byteLength;
    if (length < this.expected.byteLength) throw new SourceObservationError("source no longer contains indexed extent", "changed");
    const exact = sameSourceFilesystemIdentity(identity, this.expected.filesystemIdentity)
      && length === this.expected.byteLength;
    const decoded = this.handle.logicalHash === this.expected.contentSha256 && length === this.expected.byteLength;
    let tailSha256: string | null;
    if (exact || decoded) tailSha256 = extentTailSha256(this.handle, this.expected.byteLength);
    else {
      const authority = this.sealed?.inode ?? this.expected.filesystemIdentity.inode;
      if (identity.inode !== authority && length !== this.expected.byteLength) {
        throw new SourceObservationError("replacement source does not match indexed extent", "changed");
      }
      const proven = await provenSealedPrefix(this.handle, { identity, byteLength: length }, this.expected,
        (position, size) => this.instrumentation?.({ position, length: size, fileSize: length }));
      tailSha256 = proven ? sha256(proven.tail) : await this.proveSealedPrefix(identity, length);
    }
    // Reads stay inside the sealed extent, so an append to the same file during verification changes nothing they return.
    this.sealed = tailSha256 === null ? null : { inode: identity.inode, byteLength: this.expected.byteLength, tailSha256, ctimeNs: identity.ctimeNs };
    if (!this.sealed || !this.holds(this.sealed)) {
      this.sealed = null;
      throw new SourceObservationError("source changed during version verification", "changed");
    }
  }

  /** Hash the expected extent in full and return the SHA-256 of its last block. */
  private async proveSealedPrefix(identity: SourceFilesystemIdentity, fileSize: number): Promise<string> {
    const digest = new PrefixDigest();
    const chunk = Buffer.alloc(64 * 1024);
    for (let offset = 0; offset < this.expected.byteLength;) {
      this.checkCancellation();
      const size = Math.min(chunk.length, this.expected.byteLength - offset);
      this.instrumentation?.({ position: offset, length: size, fileSize });
      const bytesRead = await this.read(chunk, 0, size, offset);
      if (bytesRead !== size) throw new SourceObservationError("source changed during sealed-prefix proof", "changed");
      digest.update(chunk.subarray(0, size));
      offset += size;
    }
    const proof = { handle: this.handle, identity, byteLength: this.expected.byteLength, records: null };
    if (digest.digest(proof) !== this.expected.contentSha256) {
      throw new SourceObservationError("conversation source prefix no longer matches its indexed version", "changed");
    }
    return digest.tailSha256();
  }

  async readRanges(
    ranges: readonly SourceByteRange[],
    options: { maxRangeBytes: number; maxTotalBytes: number },
  ): Promise<Map<string, Buffer>> {
    await this.verify();
    const total = ranges.reduce((sum, range) => sum + range.length, 0);
    if (!Number.isSafeInteger(total) || total > options.maxTotalBytes || ranges.some(range =>
      !Number.isSafeInteger(range.offset) || range.offset < 0 || !Number.isSafeInteger(range.length)
      || range.length < 0 || range.length > options.maxRangeBytes
      || range.offset + range.length > this.expected.byteLength)) {
      throw new SourceObservationError("source page exceeds its bounded indexed ranges", "unsupported");
    }
    const records = new Map<string, Buffer>();
    for (const range of ranges) {
      this.checkCancellation();
      const bytes = Buffer.alloc(range.length);
      for (let offset = 0; offset < range.length;) {
        this.checkCancellation();
        const length = Math.min(64 * 1024, range.length - offset);
        this.instrumentation?.({ position: range.offset + offset, length, fileSize: Number(this.observed!.size) });
        const bytesRead = await this.read(bytes, offset, length, range.offset + offset);
        if (bytesRead !== length) throw new SourceObservationError("source changed during record read", "changed");
        offset += length;
      }
      records.set(`${range.offset}:${range.length}`, bytes);
    }
    await this.verify();
    return records;
  }

  close(): Promise<void> { return this.handle.close(); }
}

export class ConversationSourceChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConversationSourceChangedError";
  }
}

export function insideSourceRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

/**
 * Open and observe one declared source alias without following a final symlink.
 * The descriptor is checked before and after the read so callers never compare
 * indexed facts with bytes from a moving or replaced file.
 */
export async function observeStableSourceAlias(
  alias: ConversationSourceAlias,
  options: {
    captureBytes?: boolean;
    maxBytes?: number;
    instrumentation?: SourceReadInstrumentation;
  } = {},
): Promise<StableSourceObservation> {
  if (alias.availability !== "available" && !isCodexLogicalSource(alias.path)) {
    throw new SourceObservationError("conversation source alias is unavailable", "unavailable");
  }
  try {
    const declaredRoot = path.resolve(alias.rootPath);
    const declared = path.resolve(alias.rootPath, alias.relativePath);
    if (declared !== path.resolve(alias.path) || !insideSourceRoot(declaredRoot, declared)) {
      throw new SourceObservationError("conversation source alias escapes its declared root", "unavailable");
    }
    const handle = await openLogicalSource(declared, { rootPath: declaredRoot });
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile()) {
        throw new SourceObservationError("conversation source is not a regular file", "unavailable");
      }
      const beforeExtent = numericSourceExtent(before);
      const beforeIdentity = sourceFilesystemIdentity(before);
      if (options.captureBytes && options.maxBytes !== undefined && beforeExtent.byteLength > options.maxBytes) {
        throw new SourceObservationError("source exceeds bounded cold-read limit", "unsupported");
      }
      const captureBytes = options.captureBytes === true;
      const captured = captureBytes ? Buffer.alloc(beforeExtent.byteLength) : null;
      const contentHash = createHash("sha256");
      const tailLength = Math.min(TAIL_HASH_BYTES, beforeExtent.byteLength);
      let position = 0;
      const chunk = Buffer.alloc(Math.min(64 * 1024, Math.max(1, beforeExtent.byteLength)));
      if (handle.logicalHash && !captureBytes) position = beforeExtent.byteLength;
      while (position < beforeExtent.byteLength) {
        const requested = Math.min(chunk.length, beforeExtent.byteLength - position);
        options.instrumentation?.({ position, length: requested, fileSize: beforeExtent.byteLength });
        const { bytesRead } = await handle.read(chunk, 0, requested, position);
        if (bytesRead === 0) break;
        const slice = chunk.subarray(0, bytesRead);
        contentHash.update(slice);
        if (captured) slice.copy(captured, position);
        position += bytesRead;
      }
      const tail = Buffer.alloc(tailLength);
      if (tailLength > 0) {
        options.instrumentation?.({
          position: beforeExtent.byteLength - tailLength,
          length: tailLength,
          fileSize: beforeExtent.byteLength,
        });
        const tailRead = await handle.read(tail, 0, tailLength, beforeExtent.byteLength - tailLength);
        if (tailRead.bytesRead !== tailLength) {
          throw new SourceObservationError("conversation source changed while reading its tail", "changed");
        }
      }
      const after = await handle.stat({ bigint: true });
      const afterExtent = numericSourceExtent(after);
      if (
        position !== beforeExtent.byteLength
        || !sameSourceFilesystemIdentity(beforeIdentity, sourceFilesystemIdentity(after))
        || beforeExtent.byteLength !== afterExtent.byteLength || before.mtimeNs !== after.mtimeNs
      ) {
        throw new SourceObservationError("conversation source changed while being observed", "changed");
      }
      return {
        path: alias.path,
        byteLength: beforeExtent.byteLength,
        fileMtimeMs: beforeExtent.fileMtimeMs,
        contentSha256: handle.logicalHash ?? contentHash.digest("hex"),
        tailHash: beforeExtent.byteLength === 0 ? "" : createHash("sha256").update(tail).digest("hex"),
        bytes: captured,
        filesystemIdentity: beforeIdentity,
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof SourceObservationError) throw error;
    if (error instanceof LogicalSourceChangedError) throw new SourceObservationError(error.message, "changed");
    throw new SourceObservationError(
      error instanceof Error ? error.message : "conversation source could not be read",
      "unavailable",
    );
  }
}

/**
 * Validate a declared source through the same root/realpath/no-follow boundary
 * while reading only its tail. This is the bounded fast path for comparing an
 * already indexed extent; changed extents still use the full hashing observer.
 */
export async function observeStableSourceAliasExtent(
  alias: ConversationSourceAlias,
  options: { instrumentation?: SourceReadInstrumentation } = {},
): Promise<StableSourceExtentObservation> {
  if (alias.availability !== "available" && !isCodexLogicalSource(alias.path)) {
    throw new SourceObservationError("conversation source alias is unavailable", "unavailable");
  }
  try {
    const declaredRoot = path.resolve(alias.rootPath);
    const declared = path.resolve(alias.rootPath, alias.relativePath);
    if (declared !== path.resolve(alias.path) || !insideSourceRoot(declaredRoot, declared)) {
      throw new SourceObservationError("conversation source alias escapes its declared root", "unavailable");
    }
    const handle = await openLogicalSource(declared, { rootPath: declaredRoot });
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile()) {
        throw new SourceObservationError("conversation source is not a regular file", "unavailable");
      }
      const beforeExtent = numericSourceExtent(before);
      const beforeIdentity = sourceFilesystemIdentity(before);
      const tailLength = Math.min(TAIL_HASH_BYTES, beforeExtent.byteLength);
      const tail = Buffer.alloc(tailLength);
      if (tailLength > 0) {
        options.instrumentation?.({
          position: beforeExtent.byteLength - tailLength,
          length: tailLength,
          fileSize: beforeExtent.byteLength,
        });
        const tailRead = await handle.read(tail, 0, tailLength, beforeExtent.byteLength - tailLength);
        if (tailRead.bytesRead !== tailLength) {
          throw new SourceObservationError("conversation source changed while reading its tail", "changed");
        }
      }
      const after = await handle.stat({ bigint: true });
      const afterExtent = numericSourceExtent(after);
      if (
        !sameSourceFilesystemIdentity(beforeIdentity, sourceFilesystemIdentity(after))
        || beforeExtent.byteLength !== afterExtent.byteLength || before.mtimeNs !== after.mtimeNs
      ) {
        throw new SourceObservationError("conversation source changed while being observed", "changed");
      }
      return {
        path: alias.path,
        ...(handle.logicalHash ? { contentSha256: handle.logicalHash } : {}),
        byteLength: beforeExtent.byteLength,
        fileMtimeMs: beforeExtent.fileMtimeMs,
        tailHash: beforeExtent.byteLength === 0 ? "" : createHash("sha256").update(tail).digest("hex"),
        filesystemIdentity: beforeIdentity,
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof SourceObservationError) throw error;
    if (error instanceof LogicalSourceChangedError) throw new SourceObservationError(error.message, "changed");
    throw new SourceObservationError(
      error instanceof Error ? error.message : "conversation source could not be read",
      "unavailable",
    );
  }
}

/**
 * Read only caller-selected immutable JSONL records from one verified alias.
 * The descriptor and extent are checked before and after the reads, so a large
 * transcript never has to be materialized merely to show one page. When an
 * indexed prefix is supplied, it is streamed through SHA-256 and the requested
 * ranges are captured from that same stream; appended bytes are never retained.
 */
export async function observeStableSourceAliasRanges(
  alias: ConversationSourceAlias,
  ranges: readonly SourceByteRange[],
  options: {
    maxRangeBytes?: number;
    maxTotalBytes?: number;
    instrumentation?: SourceReadInstrumentation;
    /** Stream and verify an indexed prefix while capturing requested ranges from those same bytes. */
    prefix?: { byteLength: number; contentSha256: string; filesystemIdentity: Pick<SourceFilesystemIdentity, "inode"> };
  } = {},
): Promise<StableSourceRangeObservation> {
  if (alias.availability !== "available" && !isCodexLogicalSource(alias.path)) {
    throw new SourceObservationError("conversation source alias is unavailable", "unavailable");
  }
  const maxRangeBytes = options.maxRangeBytes ?? 64 * 1024 * 1024;
  const maxTotalBytes = options.maxTotalBytes ?? 128 * 1024 * 1024;
  const totalRequested = ranges.reduce((sum, range) => sum + range.length, 0);
  if (ranges.some((range) => !Number.isSafeInteger(range.offset) || range.offset < 0
      || !Number.isSafeInteger(range.length) || range.length < 0 || range.length > maxRangeBytes)
      || !Number.isSafeInteger(totalRequested) || totalRequested > maxTotalBytes) {
    throw new SourceObservationError("requested source page exceeds bounded range-read limit", "unsupported");
  }
  const prefix = options.prefix;
  if (prefix && (!Number.isSafeInteger(prefix.byteLength) || prefix.byteLength < 0
      || !/^[a-f0-9]{64}$/i.test(prefix.contentSha256)
      || ranges.some((range) => range.offset + range.length > prefix.byteLength))) {
    throw new SourceObservationError("requested source page is outside its indexed prefix", "unsupported");
  }
  try {
    const declaredRoot = path.resolve(alias.rootPath);
    const declared = path.resolve(alias.rootPath, alias.relativePath);
    if (declared !== path.resolve(alias.path) || !insideSourceRoot(declaredRoot, declared)) {
      throw new SourceObservationError("conversation source alias escapes its declared root", "unavailable");
    }
    const handle = await openLogicalSource(declared, { rootPath: declaredRoot });
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile()) throw new SourceObservationError("conversation source is not a regular file", "unavailable");
      const beforeExtent = numericSourceExtent(before);
      const beforeIdentity = sourceFilesystemIdentity(before);
      const buffers = ranges.map((range) => Buffer.alloc(range.length));
      if (prefix) {
        if (beforeExtent.byteLength < prefix.byteLength
            || beforeIdentity.inode !== prefix.filesystemIdentity.inode) {
          throw new SourceObservationError("conversation source no longer contains the indexed prefix", "changed");
        }
        const proven = await provenSealedPrefix(handle, { identity: beforeIdentity, byteLength: beforeExtent.byteLength }, prefix,
          (position, length) => options.instrumentation?.({ position, length, fileSize: beforeExtent.byteLength }));
        const prefixSha256 = prefix.contentSha256.toLowerCase();
        let tailSha256: string;
        if (proven) {
          tailSha256 = sha256(proven.tail);
          for (const [index, range] of ranges.entries()) {
            options.instrumentation?.({ position: range.offset, length: range.length, fileSize: beforeExtent.byteLength });
            const result = await handle.read(buffers[index], 0, range.length, range.offset);
            if (result.bytesRead !== range.length) {
              throw new SourceObservationError("conversation source changed while reading its indexed prefix", "changed");
            }
          }
        } else {
          const orderedRanges = ranges.map((range, index) => ({ ...range, index }))
            .sort((left, right) => left.offset - right.offset || left.length - right.length);
          const prefixHash = new PrefixDigest();
          const chunk = Buffer.alloc(64 * 1024);
          let position = 0;
          let rangeIndex = 0;
          while (position < prefix.byteLength) {
            const requested = Math.min(chunk.length, prefix.byteLength - position);
            options.instrumentation?.({ position, length: requested, fileSize: beforeExtent.byteLength });
            const result = await handle.read(chunk, 0, requested, position);
            if (result.bytesRead !== requested) {
              throw new SourceObservationError("conversation source changed while hashing its indexed prefix", "changed");
            }
            const chunkEnd = position + requested;
            const bytes = chunk.subarray(0, requested);
            prefixHash.update(bytes);
            while (rangeIndex < orderedRanges.length && orderedRanges[rangeIndex].offset < chunkEnd) {
              const range = orderedRanges[rangeIndex];
              const overlapStart = Math.max(position, range.offset);
              const overlapEnd = Math.min(chunkEnd, range.offset + range.length);
              if (overlapStart < overlapEnd) {
                bytes.copy(
                  buffers[range.index],
                  overlapStart - range.offset,
                  overlapStart - position,
                  overlapEnd - position,
                );
              }
              if (range.offset + range.length <= chunkEnd) rangeIndex += 1;
              else break;
            }
            position = chunkEnd;
          }
          if (prefixHash.digest({ handle, identity: beforeIdentity, byteLength: prefix.byteLength, records: null }) !== prefixSha256) {
            throw new SourceObservationError("conversation source prefix no longer matches its indexed version", "changed");
          }
          tailSha256 = prefixHash.tailSha256();
        }
        const after = holdsSealedExtent(handle, { ...beforeIdentity, byteLength: prefix.byteLength, tailSha256 });
        if (!after) {
          throw new SourceObservationError("conversation source changed while its indexed prefix was verified", "changed");
        }
        const afterExtent = numericSourceExtent(after);
        const afterIdentity = sourceFilesystemIdentity(after);
        return {
          path: alias.path,
          byteLength: afterExtent.byteLength,
          fileMtimeMs: afterExtent.fileMtimeMs,
          filesystemIdentity: afterIdentity,
          ranges: buffers,
          prefixSha256,
        };
      }
      for (const [index, range] of ranges.entries()) {
        if (range.offset + range.length > beforeExtent.byteLength) {
          throw new SourceObservationError("source record range is outside the observed extent", "changed");
        }
        let read = 0;
        while (read < range.length) {
          const length = Math.min(1024 * 1024, range.length - read);
          options.instrumentation?.({ position: range.offset + read, length, fileSize: beforeExtent.byteLength });
          const result = await handle.read(buffers[index], read, length, range.offset + read);
          if (result.bytesRead === 0) break;
          read += result.bytesRead;
        }
        if (read !== range.length) {
          throw new SourceObservationError("conversation source changed during range read", "changed");
        }
      }
      const after = await handle.stat({ bigint: true });
      const afterExtent = numericSourceExtent(after);
      if (!sameSourceFilesystemIdentity(beforeIdentity, sourceFilesystemIdentity(after))
          || beforeExtent.byteLength !== afterExtent.byteLength || before.mtimeNs !== after.mtimeNs) {
        throw new SourceObservationError("conversation source changed while ranges were read", "changed");
      }
      return {
        path: alias.path,
        byteLength: beforeExtent.byteLength,
        fileMtimeMs: beforeExtent.fileMtimeMs,
        filesystemIdentity: beforeIdentity,
        ranges: buffers,
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof SourceObservationError) throw error;
    if (error instanceof LogicalSourceChangedError) throw new SourceObservationError(error.message, "changed");
    throw new SourceObservationError(
      error instanceof Error ? error.message : "conversation source ranges could not be read",
      "unavailable",
    );
  }
}
