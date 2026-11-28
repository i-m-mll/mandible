import fs from "node:fs";

/**
 * Preview disk policy: a preview may allocate what its own inputs can grow to,
 * provided the volume keeps a free-space floor proportional to its capacity.
 */
export const PREVIEW_SPACE_POLICY = "mandible-preview-space@2";
export const PREVIEW_SPACE_MARGIN_BYTES = 128 * 1024 * 1024;
const MIN_FLOOR_BYTES = 4 * 1024 ** 3;
const FLOOR_CAPACITY_FRACTION = 0.05;

export function volumeSpace(directory, volume = fs.statfsSync(directory)) {
  const blockBytes = Number(volume.bsize);
  return { availableBytes: Number(volume.bavail) * blockBytes, capacityBytes: Number(volume.blocks ?? 0) * blockBytes };
}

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
  if (space.availableBytes - requiredBytes < floor) {
    throw new Error(`Insufficient free space for ${stage}: available=${space.availableBytes}, estimated_required=${requiredBytes}, free_space_floor=${floor}`);
  }
  return { available_bytes: space.availableBytes, estimated_required_bytes: requiredBytes, free_space_floor_bytes: floor };
}
