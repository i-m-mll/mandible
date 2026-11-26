import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Db } from "../src/db.js";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import {
  MAINTENANCE_INTERVAL_MS,
  resetRepoMaintenance,
  runningRepoMaintenance,
  startDueRepoMaintenance,
  stopRepoMaintenance,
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

  beforeEach(() => {
    resetRepoMaintenance();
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
    await stopRepoMaintenance();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("packs loose objects and writes a commit-graph while keeping custody refs reachable", async () => {
    const blob = git(repo, ["hash-object", "-w", "--stdin"], "only in custody\n");
    const tree = git(repo, ["mktree"], `100644 blob ${blob}\tcustody.txt\n`);
    const snapshot = git(repo, ["commit-tree", tree, "-p", "HEAD", "-m", "snapshot"]);
    git(repo, ["update-ref", "refs/mandible/trash/kept", snapshot]);
    expect(objectCount(repo, "count")).toBeGreaterThan(300);
    expect(objectCount(repo, "in-pack")).toBe(0);

    await startDueRepoMaintenance(db, 10 * MAINTENANCE_INTERVAL_MS);
    await runningRepoMaintenance(key);

    expect(objectCount(repo, "in-pack")).toBeGreaterThan(300);
    expect(fs.existsSync(path.join(repo, ".git", "objects", "info", "commit-graphs"))
      || fs.existsSync(path.join(repo, ".git", "objects", "info", "commit-graph"))).toBe(true);
    expect(git(repo, ["cat-file", "-p", `refs/mandible/trash/kept:custody.txt`])).toBe("only in custody");
    git(repo, ["fsck", "--connectivity-only", "--no-dangling"]);
  });

  it("waits out a live maintenance lock and clears a stale one", async () => {
    const lock = path.join(key, "objects", "maintenance.lock");
    fs.writeFileSync(lock, "");
    await startDueRepoMaintenance(db, 10 * MAINTENANCE_INTERVAL_MS);
    expect(runningRepoMaintenance(key)).toBeNull();

    const stale = new Date(Date.now() - 2 * MAINTENANCE_INTERVAL_MS);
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

  it("never runs during an operation that holds the repository, and reruns a stopped pass", async () => {
    await startDueRepoMaintenance(db, 10 * MAINTENANCE_INTERVAL_MS);
    expect(runningRepoMaintenance(key)).not.toBeNull();

    await withRepoMaintenancePaused(path.join(repo, "."), async () => {
      expect(runningRepoMaintenance(key)).toBeNull();
      await startDueRepoMaintenance(db, 20 * MAINTENANCE_INTERVAL_MS);
      expect(runningRepoMaintenance(key)).toBeNull();
    });

    await startDueRepoMaintenance(db, 10 * MAINTENANCE_INTERVAL_MS);
    expect(runningRepoMaintenance(key)).not.toBeNull();
  });
});
