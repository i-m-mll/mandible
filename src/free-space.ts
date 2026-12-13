/// <reference path="./bun-ffi.d.ts" />
import fs from "node:fs";
import path from "node:path";
import { dlopen, FFIType } from "bun:ffi";

/**
 * Free space on the volume holding a path.
 *
 * `availableBytes` is what a user-initiated write can count on. On macOS that
 * is the volume's important-usage capacity, which includes purgeable space
 * (APFS local snapshots, caches) that the OS frees on demand; `statfs` leaves
 * it out. Elsewhere it is `statfs` `bavail`. `rawAvailableBytes` is always
 * `statfs`: purging is asynchronous, so admission also keeps a raw floor.
 */
export interface VolumeSpace {
  availableBytes: number;
  rawAvailableBytes: number;
  capacityBytes: number;
}

/** Below this much `statfs` free space nothing is admitted, whatever purging promises. */
export const RAW_FREE_FLOOR_BYTES = 5 * 1024 ** 3;

const IMPORTANT_USAGE_KEY = "NSURLVolumeAvailableCapacityForImportantUsageKey";
const K_CF_STRING_ENCODING_UTF8 = 0x08000100;
const K_CF_NUMBER_SINT64_TYPE = 4;

type CoreFoundation = {
  CFStringCreateWithCString(allocator: null, text: Buffer, encoding: number): bigint;
  CFURLCreateFromFileSystemRepresentation(allocator: null, buffer: Buffer, length: number, isDirectory: boolean): bigint;
  CFURLCopyResourcePropertyForKey(url: bigint, key: bigint, value: BigUint64Array, error: null): boolean;
  CFNumberGetValue(number: bigint, type: number, value: BigInt64Array): boolean;
  CFRelease(ref: bigint): void;
};

let coreFoundation: { symbols: CoreFoundation; key: bigint } | null = null;

/** CoreFoundation through `bun:ffi`. CF references are passed as u64: small CFNumbers are tagged pointers above 2^53. */
function loadCoreFoundation() {
  if (coreFoundation) return coreFoundation;
  const { symbols } = dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", {
    CFStringCreateWithCString: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.u64 },
    CFURLCreateFromFileSystemRepresentation: { args: [FFIType.ptr, FFIType.ptr, FFIType.i64, FFIType.bool], returns: FFIType.u64 },
    CFURLCopyResourcePropertyForKey: { args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
    CFNumberGetValue: { args: [FFIType.u64, FFIType.i32, FFIType.ptr], returns: FFIType.bool },
    CFRelease: { args: [FFIType.u64], returns: FFIType.void },
  });
  const cf = symbols as unknown as CoreFoundation;
  const key = cf.CFStringCreateWithCString(null, Buffer.from(`${IMPORTANT_USAGE_KEY}\0`), K_CF_STRING_ENCODING_UTF8);
  if (!key) throw new Error("CoreFoundation could not create the important-usage capacity key");
  coreFoundation = { symbols: cf, key };
  return coreFoundation;
}

function importantUsageBytes(existing: string): number {
  const { symbols: cf, key } = loadCoreFoundation();
  const encoded = Buffer.from(existing);
  const url = cf.CFURLCreateFromFileSystemRepresentation(null, encoded, encoded.length, true);
  if (!url) throw new Error(`CoreFoundation could not make a URL for ${existing}`);
  try {
    const value = new BigUint64Array(1);
    if (!cf.CFURLCopyResourcePropertyForKey(url, key, value, null) || !value[0]) {
      throw new Error(`The volume holding ${existing} reports no important-usage capacity`);
    }
    try {
      const bytes = new BigInt64Array(1);
      if (!cf.CFNumberGetValue(value[0], K_CF_NUMBER_SINT64_TYPE, bytes)) throw new Error("Important-usage capacity is not a 64-bit integer");
      return Number(bytes[0]);
    } finally { cf.CFRelease(value[0]); }
  } finally { cf.CFRelease(url); }
}

/** The nearest existing ancestor: a path that does not exist yet is measured on the volume that would hold it. */
function existingAncestor(target: string): string {
  let probe = path.resolve(target);
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return probe;
}

export function volumeSpace(target: string): VolumeSpace {
  const existing = existingAncestor(target);
  const stats = fs.statfsSync(existing);
  const rawAvailableBytes = Number(stats.bavail) * Number(stats.bsize);
  return {
    availableBytes: process.platform === "darwin" ? importantUsageBytes(existing) : rawAvailableBytes,
    rawAvailableBytes,
    capacityBytes: Number(stats.blocks) * Number(stats.bsize),
  };
}

/** The free space Mandible keeps for everything else on a volume: 5% of its capacity, and at least 4 GiB. */
export function freeSpaceFloorBytes(capacityBytes: number): number {
  return Math.max(4 * 1024 ** 3, Math.ceil(capacityBytes * 0.05));
}

/** Whether writing `requiredBytes` leaves `floorBytes` available and the raw floor intact. */
export function fitsFreeSpace(space: VolumeSpace, requiredBytes: number, floorBytes: number): boolean {
  return space.availableBytes - requiredBytes >= floorBytes && space.rawAvailableBytes >= RAW_FREE_FLOOR_BYTES;
}
