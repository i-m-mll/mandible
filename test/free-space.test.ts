import fs from "node:fs";
import os from "node:os";
import { describe, expect, it } from "vitest";
import { volumeSpace } from "../src/free-space.js";

describe("volumeSpace", () => {
  it.runIf(process.platform === "darwin")("reads the volume's important-usage capacity beside statfs", () => {
    const target = os.tmpdir();
    const space = volumeSpace(`${target}/not-created-yet/child`);
    const stats = fs.statfsSync(target);
    expect(space.capacityBytes).toBe(stats.blocks * stats.bsize);
    expect(Math.abs(space.rawAvailableBytes - stats.bavail * stats.bsize)).toBeLessThan(1024 ** 3);
    expect(space.availableBytes).toBeGreaterThan(0);
    expect(space.availableBytes).toBeLessThanOrEqual(space.capacityBytes);
  });
});
