import fs from "node:fs";
import { RAW_FREE_FLOOR_BYTES, fitsFreeSpace, volumeSpace } from "../src/free-space.ts";

/**
 * Preview disk policy: a preview may allocate what its own inputs can grow to,
 * provided the volume keeps a free-space floor proportional to its capacity.
 */
export const PREVIEW_SPACE_POLICY = "mandible-preview-space@2";
export const PREVIEW_SPACE_MARGIN_BYTES = 128 * 1024 * 1024;
const MIN_FLOOR_BYTES = 4 * 1024 ** 3;
const FLOOR_CAPACITY_FRACTION = 0.05;

export { volumeSpace };

export function freeSpaceFloorBytes(capacityBytes) {
  return Math.max(MIN_FLOOR_BYTES, Math.ceil(capacityBytes * FLOOR_CAPACITY_FRACTION));
}

/** Bytes of a SQLite database file and its WAL, or 0 when absent. */
export function sqliteFamilyBytes(file) {
  let total = 0;
  for (const candidate of [file, `${file}-wal`]) {
    try { total += fs.statSync(candidate).size; } catch (error) { if (error?.code !== "ENOENT") throw error; }
  }
  return total;
}

export function assertStageFits({ stage, directory, requiredBytes, floorBytes }) {
  const space = volumeSpace(directory);
  const floor = floorBytes ?? freeSpaceFloorBytes(space.capacityBytes);
  if (!fitsFreeSpace(space, requiredBytes, floor)) {
    throw new Error(`Insufficient free space for ${stage}: available=${space.availableBytes}, raw_available=${space.rawAvailableBytes}, estimated_required=${requiredBytes}, free_space_floor=${floor}, raw_free_space_floor=${RAW_FREE_FLOOR_BYTES}`);
  }
  return { available_bytes: space.availableBytes, raw_available_bytes: space.rawAvailableBytes, estimated_required_bytes: requiredBytes, free_space_floor_bytes: floor };
}
