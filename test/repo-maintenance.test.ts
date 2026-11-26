import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Db } from "../src/db.js";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import {
  MAINTENANCE_INTERVAL_MS,
  MAINTENANCE_OVERDUE_MS,
  resetRepoMaintenance,
  runningRepoMaintenance,
  startDueRepoMaintenance,
  withRepoMaintenancePaused,
} from "../src/repo-maintenance.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";

function git(cwd: string, args: string[], input?: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", input });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout.trim();
}

function objectCount(repo: string, field: "count" | "in-pack"): number {
  return Number(new RegExp(`^${field}: (\\d+)$`, "m").exec(git(repo, ["count-objects", "-v"]))![1]);
}

describe.sequential("repo maintenance", () => {
  let tempDir: string;
  let repo: string;
  let key: string;
  let db: Db;

  beforeEach(async () => {
    await resetRepoMaintenance();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-maintenance-"));
    repo = path.join(tempDir, "repo");
    fs.mkdirSync(repo);
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.name", "Maintenance Test"]);
    git(repo, ["config", "user.email", "maintenance-test@example.invalid"]);
    for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(repo, `f${i}`), `${i}\n`);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "base"]);
    key = fs.realpathSync(path.join(repo, ".git"));
    db = migratedMemoryDb();
    addProject(db, { project_key: "maintained", display_name: "Maintained" }, 1);
    addOrUpdateCheckout(db, "maintained", { root: repo, work_repo_id: "maintained-local", name: "repo", default_branch: "main" }, 2);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await resetRepoMaintenance();
    vi.unstubAllEnvs();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("packs loose objects and writes a commit-graph without deleting unreachable objects", async () => {
    const dangling = git(repo, ["hash-object", "-w", "--stdin"], "reachable from nothing\n");
    const month = new Date(Date.now() - 30 * 24 * MAINTENANCE_INTERVAL_MS);
    fs.utimesSync(path.join(repo, ".git", "objects", dangling.slice(0, 2), dangling.slice(2)), month, month);
    expect(objectCount(repo, "count")).toBeGreaterThan(300);
    expect(objectCount(repo, "in-pack")).toBe(0);

    await startDueRepoMaintenance(db, 10 * MAINTENANCE_INTERVAL_MS);
    await runningRepoMaintenance(key);

    expect(objectCount(repo, "in-pack")).toBeGreaterThan(300);
    expect(fs.existsSync(path.join(repo, ".git", "objects", "info", "commit-graphs"))
      || fs.existsSync(path.join(repo, ".git", "objects", "info", "commit-graph"))).toBe(true);
    expect(git(repo, ["cat-file", "-p", dangling])).toBe("reachable from nothing");
  });

  it("waits out a live maintenance lock and clears a stale one", async () => {
    const lock = path.join(key, "objects", "maintenance.lock");
    fs.writeFileSync(lock, "");
    await startDueRepoMaintenance(db, 10 * MAINTENANCE_INTERVAL_MS);
    expect(runningRepoMaintenance(key)).toBeNull();

    const stale = new Date(Date.now() - 25 * MAINTENANCE_INTERVAL_MS);
    fs.utimesSync(lock, stale, stale);
    await startDueRepoMaintenance(db, 11 * MAINTENANCE_INTERVAL_MS);
    await runningRepoMaintenance(key);
    expect(objectCount(repo, "in-pack")).toBeGreaterThan(300);
  });

  it("reruns only after the interval and only when refs changed", async () => {
    await startDueRepoMaintenance(db, 10 * MAINTENANCE_INTERVAL_MS);
    await runningRepoMaintenance(key);

    await startDueRepoMaintenance(db, 12 * MAINTENANCE_INTERVAL_MS);
    expect(runningRepoMaintenance(key)).toBeNull();

    git(repo, ["commit", "--allow-empty", "-m", "change"]);
    await startDueRepoMaintenance(db, 12.5 * MAINTENANCE_INTERVAL_MS);
    expect(runningRepoMaintenance(key)).toBeNull();
    await startDueRepoMaintenance(db, 13 * MAINTENANCE_INTERVAL_MS);
    expect(runningRepoMaintenance(key)).not.toBeNull();
  });

  it("starts no pass while an operation holds the repository", async () => {
    await withRepoMaintenancePaused(path.join(repo, "."), async () => {
      await startDueRepoMaintenance(db, 10 * MAINTENANCE_INTERVAL_MS);
      expect(runningRepoMaintenance(key)).toBeNull();
    });

    await startDueRepoMaintenance(db, 10 * MAINTENANCE_INTERVAL_MS);
    expect(runningRepoMaintenance(key)).not.toBeNull();
  });

  it("lets other repositories start once a pass is overdue", async () => {
    const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    const bin = path.join(tempDir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ "$1" = maintenance ]; then sleep 2; exit 0; fi\nexec ${realGit} "$@"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    const other = path.join(tempDir, "other");
    fs.mkdirSync(other);
    git(other, ["init", "-b", "main"]);
    git(other, ["commit", "--allow-empty", "-m", "base"]);
    addProject(db, { project_key: "other", display_name: "Other" }, 3);
    addOrUpdateCheckout(db, "other", { root: other, work_repo_id: "other-local", name: "other", default_branch: "main" }, 4);
    const otherKey = fs.realpathSync(path.join(other, ".git"));

    await startDueRepoMaintenance(db, 10 * MAINTENANCE_INTERVAL_MS);
    const [hung, waiting] = runningRepoMaintenance(key) ? [key, otherKey] : [otherKey, key];
    await startDueRepoMaintenance(db, 10 * MAINTENANCE_INTERVAL_MS);
    expect(runningRepoMaintenance(waiting)).toBeNull();

    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + MAINTENANCE_OVERDUE_MS);
    await startDueRepoMaintenance(db, 10 * MAINTENANCE_INTERVAL_MS);
    expect(runningRepoMaintenance(waiting)).not.toBeNull();
    expect(runningRepoMaintenance(hung)).not.toBeNull();
  });
});
