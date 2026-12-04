import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type Db } from "../src/db.js";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import { registerTrashRoutes } from "../src/routes/trash.js";
import { Router } from "../src/server.js";
import {
  gcTrashEntries,
  listTrashEntries,
  restoreTrashEntry,
  startTrashGcScheduler,
  stopTrashGcScheduler,
  trashBranch,
  type TrashCreateInput,
} from "../src/trash-service.js";
import { stagedDeletionsSettled } from "../src/staged-deletion.js";
import { deriveReapingSafety, RepoScanner } from "../src/repo-scanner.js";
import { createLedgerIssue, migratedMemoryDb } from "./helpers/ledger-fixtures.js";
import { currentHolds } from "../src/landed-issues.js";
import { waitUntil } from "./helpers/wait-until.js";
import { useCommandProbe } from "./helpers/event-loop-blocking.js";
import { holdLock } from "./helpers/lock-holder.js";
import { launchPreview } from "./helpers/preview-fixture.js";
import { expectPrivatePaths } from "./helpers/private-paths.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";
import { previewPaths } from "../scripts/preview-custody.mjs";
import { withPreview } from "../scripts/preview-discard.mjs";

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout.trim();
}

async function createTrashEntry(db: Db, input: TrashCreateInput, now?: number) {
  const removal = await trashBranch(db, input, now);
  if (removal.result !== "trashed") throw new Error(`expected trash custody, got ${removal.result}`);
  return removal;
}

describe.sequential("trash custody", () => {
  let tempDir: string;
  let repoRoot: string;
  let featureWorktree: string;
  let db: Db;
  let projectId: string;
  let checkoutId: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-trash-"));
    vi.stubEnv("MANDIBLE_PREVIEW_BASE_DIR", path.join(tempDir, "preview-cache"));
    vi.stubEnv("MANDIBLE_HOME", path.join(tempDir, "mandible-home"));
    vi.stubEnv("MANDIBLE_DB", path.join(tempDir, "mandible-home", "mandible.db"));
    expectPrivatePaths(process.env.MANDIBLE_DB!, tempDir, testRuntimeRoot);
    repoRoot = path.join(tempDir, "repo");
    featureWorktree = path.join(repoRoot, "worktrees", "feature-trash");
    fs.mkdirSync(repoRoot, { recursive: true });
    git(repoRoot, ["init", "-b", "main"]);
    git(repoRoot, ["config", "user.name", "Trash Test"]);
    git(repoRoot, ["config", "user.email", "trash-test@example.invalid"]);
    fs.writeFileSync(path.join(repoRoot, "tracked.txt"), "base\n");
    git(repoRoot, ["add", "tracked.txt"]);
    git(repoRoot, ["commit", "-m", "base"]);
    git(repoRoot, ["branch", "feature/trash"]);
    fs.mkdirSync(path.dirname(featureWorktree), { recursive: true });
    git(repoRoot, ["worktree", "add", featureWorktree, "feature/trash"]);

    db = migratedMemoryDb();
    projectId = addProject(db, { project_key: "trash-test", display_name: "Trash Test" }, 1).id;
    checkoutId = addOrUpdateCheckout(db, "trash-test", {
      root: repoRoot,
      work_repo_id: "path-derived-local-id",
      name: "repo",
      default_branch: "main",
    }, 2).checkout.id;
  });

  afterEach(() => {
    stopTrashGcScheduler();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("snapshots tracked and untracked bytes, removes local refs, and restores them", async () => {
    const expectedWorktreePath = fs.realpathSync(featureWorktree);
    fs.writeFileSync(path.join(featureWorktree, "tracked.txt"), "dirty tracked\n");
    fs.writeFileSync(path.join(featureWorktree, "untracked.bin"), Buffer.from([0, 1, 2, 255]));

    const created = await createTrashEntry(db, {
      project: "trash-test",
      branch: "feature/trash",
      reason: "superseded",
      actor: "test-worker",
      issue_refs: ["5cb1eb3"],
    }, 1_000);

    expect(created.outcome).toMatchObject({
      worktree_removed: true,
      branch_removed: true,
      worktree_path: expectedWorktreePath,
      ignored: { kept: 0, ref: null },
    });
    expect(db.prepare(
      `SELECT project_id, checkout_id, repo_root, branch, issue_refs_json,
              reason, actor, snapshot_ref, snapshot_oid, original_oid,
              retention_policy, retention_days, state, created_at, expires_at
         FROM trash_entries WHERE id = ?`,
    ).get(created.entry.id)).toEqual({
      project_id: projectId,
      checkout_id: checkoutId,
      repo_root: repoRoot,
      branch: "feature/trash",
      issue_refs_json: '["5cb1eb3"]',
      reason: "superseded",
      actor: "test-worker",
      snapshot_ref: created.entry.snapshot_ref,
      snapshot_oid: created.entry.snapshot_oid,
      original_oid: created.entry.original_oid,
      retention_policy: "trash-retention.v1",
      retention_days: 30,
      state: "active",
      created_at: 1_000,
      expires_at: 2_592_001_000,
    });
    expect(fs.existsSync(featureWorktree)).toBe(false);
    expect(git(repoRoot, ["show-ref", "--verify", created.entry.snapshot_ref])).toContain(
      created.entry.snapshot_oid,
    );
    expect(spawnSync("git", ["rev-parse", "--verify", "refs/heads/feature/trash"], {
      cwd: repoRoot,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    }).status).not.toBe(0);
    expect(git(repoRoot, ["show", `${created.entry.snapshot_ref}:tracked.txt`])).toBe("dirty tracked");
    const restoredBytes = spawnSync("git", ["show", `${created.entry.snapshot_ref}:untracked.bin`], {
      cwd: repoRoot,
      encoding: "buffer",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    }).stdout as Buffer;
    expect([...restoredBytes]).toEqual([0, 1, 2, 255]);

    const restoredPath = path.join(repoRoot, "worktrees", "feature-restored");
    const restored = await restoreTrashEntry(db, created.entry.id, {
      worktree_path: restoredPath,
      actor: "test-worker",
    }, 2_000);
    expect(restored.entry.state).toBe("restored");
    expect(fs.readFileSync(path.join(restoredPath, "tracked.txt"), "utf8")).toBe("dirty tracked\n");
    expect([...fs.readFileSync(path.join(restoredPath, "untracked.bin"))]).toEqual([0, 1, 2, 255]);
  });

  // Issue 75ae810 — a superseded trash closes the lane, so its committed unit
  // stops holding the issue; restore reopens the lane; a merged trash does not.
  it("abandons the branch's committed unit on a superseded trash and reinstates it on restore", async () => {
    const issue = createLedgerIssue(db, { project_id: projectId, title: "Held issue" });
    const unitState = (id: string) => (db.prepare("SELECT state FROM work_units WHERE id = ?").get(id) as { state: string }).state;
    const insertUnit = (id: string, branch: string) => db.prepare(
      `INSERT INTO work_units (id, issue_id, ledger_issue_id, repo_id, branch, kind, state, assigned_session_id, created_at)
       VALUES (?, ?, ?, 'trash-test', ?, 'solo', 'committed', 'live-holder', 1)`,
    ).run(id, issue.short_id, issue.id, branch);
    insertUnit("unit-superseded", "feature/trash");
    const held = {
      issue_id: issue.id, short_id: issue.short_id, title: issue.title, open_children: [],
      unmerged_units: [{ id: "unit-superseded", branch: "feature/trash" }],
    } as unknown as Parameters<typeof currentHolds>[1];
    expect(currentHolds(db, held)).toContain("unit-sup");

    const created = await createTrashEntry(db, {
      project: "trash-test", branch: "feature/trash", reason: "superseded", actor: "test-worker",
    }, 1_000);
    expect(created.outcome.abandoned_units).toEqual([{ id: "unit-superseded", prior_state: "committed" }]);
    expect(created.entry.outcome.abandoned_units).toEqual([{ id: "unit-superseded", prior_state: "committed" }]);
    expect(unitState("unit-superseded")).toBe("abandoned");
    expect(currentHolds(db, held)).toBeNull();

    await restoreTrashEntry(db, created.entry.id, { actor: "test-worker" }, 2_000);
    expect(unitState("unit-superseded")).toBe("committed");

    git(repoRoot, ["branch", "feature/merged"]);
    insertUnit("unit-merged", "feature/merged");
    const merged = await createTrashEntry(db, { project: "trash-test", branch: "feature/merged", reason: "merged" }, 3_000);
    expect(merged.outcome.abandoned_units).toEqual([]);
    expect(unitState("unit-merged")).toBe("committed");
  });

  it("keeps unique ignored files outside the branch and restores them as ignored files", async () => {
    fs.writeFileSync(path.join(featureWorktree, ".gitignore"), ".env\nnode_modules/\nshared\nnotes/\n");
    git(featureWorktree, ["add", ".gitignore"]);
    git(featureWorktree, ["commit", "-m", "ignore rules"]);
    fs.writeFileSync(path.join(featureWorktree, ".env"), "SECRET=1\n");
    fs.mkdirSync(path.join(featureWorktree, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(featureWorktree, "node_modules", "pkg", "index.js"), "x");
    const sharedTarget = path.join(tempDir, "shared-target");
    fs.mkdirSync(sharedTarget);
    fs.writeFileSync(path.join(sharedTarget, "big.bin"), "shared bytes");
    fs.symlinkSync(sharedTarget, path.join(featureWorktree, "shared"));
    fs.mkdirSync(path.join(featureWorktree, "notes", "deep", "build"), { recursive: true });
    fs.writeFileSync(path.join(featureWorktree, "notes", "deep", "n.txt"), "proof");
    fs.writeFileSync(path.join(featureWorktree, "notes", "deep", "build", "out.o"), "rebuildable");
    fs.writeFileSync(path.join(featureWorktree, "notes", "run.sh"), "#!/bin/sh\n", { mode: 0o755 });

    const created = await createTrashEntry(db, {
      project: "trash-test",
      branch: "feature/trash",
      reason: "merged",
      actor: "request-land",
    }, 1_000);

    expect(created.outcome.ignored).toMatchObject({
      kept: 3,
      skipped: 3,
      refused: 0,
      kept_paths: [".env", "notes/deep/n.txt", "notes/run.sh"],
      ref: `refs/mandible/trash-ignored/${created.entry.id}`,
    });
    expect(created.entry.outcome).toMatchObject({ ignored: { kept: 3 } });
    expect(fs.existsSync(featureWorktree)).toBe(false);
    expect(git(repoRoot, ["ls-tree", "-r", "--name-only", created.entry.snapshot_oid]).split("\n"))
      .toEqual([".gitignore", "tracked.txt"]);

    const restoredPath = path.join(repoRoot, "worktrees", "feature-restored");
    await restoreTrashEntry(db, created.entry.id, { worktree_path: restoredPath }, 2_000);
    expect(fs.readFileSync(path.join(restoredPath, ".env"), "utf8")).toBe("SECRET=1\n");
    expect(fs.readFileSync(path.join(restoredPath, "notes", "deep", "n.txt"), "utf8")).toBe("proof");
    expect(fs.statSync(path.join(restoredPath, "notes", "run.sh")).mode & 0o111).not.toBe(0);
    expect(fs.existsSync(path.join(restoredPath, "node_modules"))).toBe(false);
    expect(fs.existsSync(path.join(restoredPath, "shared"))).toBe(false);
    expect(git(restoredPath, ["status", "--porcelain"])).toBe("");
    expect(git(restoredPath, ["status", "--porcelain", "--ignored"])).toBe("!! .env\n!! notes/");
    expect(git(restoredPath, ["rev-parse", "HEAD"])).toBe(created.entry.original_oid);

    expect(await gcTrashEntries(db, { now: created.entry.expires_at })).toMatchObject({ expired: 1 });
    expect(git(repoRoot, ["for-each-ref", "refs/mandible/"])).toBe("");
  });

  it("refuses removal when unique ignored bytes exceed the repo-configured limit", async () => {
    fs.writeFileSync(path.join(repoRoot, ".mandible.toml"), [
      "[trash.ignored]",
      "max_preserved_bytes = 10",
      'extra_rebuildable_dirs = ["coverage"]',
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(featureWorktree, ".gitignore"), "*.bin\ncoverage/\n");
    fs.mkdirSync(path.join(featureWorktree, "coverage"));
    fs.writeFileSync(path.join(featureWorktree, "coverage", "report.bin"), Buffer.alloc(100));
    fs.writeFileSync(path.join(featureWorktree, "data.bin"), Buffer.alloc(11));

    let refusal: unknown;
    try {
      await createTrashEntry(db, { project: "trash-test", branch: "feature/trash", reason: "merged" }, 1_000);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({
      code: "ignored_files_refused",
      detail: {
        outcome: { worktree_removed: false, branch_removed: false },
        ignored: {
          kept: 0,
          skipped: 1,
          refused: 1,
          total_bytes: 11,
          limit_bytes: 10,
          files: [{ path: "data.bin", bytes: 11 }],
        },
      },
    });
    expect(fs.readFileSync(path.join(featureWorktree, "data.bin")).length).toBe(11);
    expect(git(repoRoot, ["rev-parse", "--verify", "refs/heads/feature/trash"])).not.toBe("");
    expect(git(repoRoot, ["for-each-ref", "refs/mandible/"])).toBe("");
    expect((await listTrashEntries(db))).toEqual([]);
  });

  /** Give `feature/trash` a commit of its own and land it on main, so that the branch is merged. */
  function landFeatureCommit(): void {
    fs.writeFileSync(path.join(featureWorktree, "feature.txt"), "feature\n");
    git(featureWorktree, ["add", "feature.txt"]);
    git(featureWorktree, ["commit", "-m", "feature"]);
    git(repoRoot, ["merge", "--ff-only", "feature/trash"]);
  }

  it("removes a proven-merged worktree holding only rebuildable ignored files without custody", async () => {
    landFeatureCommit();
    fs.appendFileSync(path.join(repoRoot, ".git", "info", "exclude"), "node_modules/\nshared\n");
    fs.mkdirSync(path.join(featureWorktree, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(featureWorktree, "node_modules", "pkg", "index.js"), "x");
    const sharedTarget = path.join(tempDir, "shared-target");
    fs.mkdirSync(sharedTarget);
    fs.symlinkSync(sharedTarget, path.join(featureWorktree, "shared"));

    const removal = await trashBranch(db, {
      project: "trash-test",
      branch: "feature/trash",
      reason: "merged",
      merged_into: "main",
    }, 1_000);

    expect(removal).toMatchObject({
      result: "removed",
      entry: null,
      outcome: {
        worktree_removed: true,
        branch_removed: true,
        merge_evidence: "merged",
        ignored: { kept: 0, skipped: 2, ref: null },
      },
    });
    expect(fs.existsSync(featureWorktree)).toBe(false);
    expect(fs.existsSync(sharedTarget)).toBe(true);
    expect(spawnSync("git", ["rev-parse", "--verify", "refs/heads/feature/trash"], { cwd: repoRoot }).status)
      .not.toBe(0);
    expect(git(repoRoot, ["for-each-ref", "refs/mandible/"])).toBe("");
    expect((await listTrashEntries(db))).toEqual([]);
  });

  it("exposes the thin versioned route and list envelope", async () => {
    const router = new Router();
    registerTrashRoutes(router, db);
    const created = await router.invoke({
      method: "POST",
      url: "/api/v1/trash",
      body: {
        project: "trash-test",
        branch: "feature/trash",
        reason: "manual",
        issue_refs: ["50d4a6b"],
      },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      entry: { project_key: "trash-test", branch: "feature/trash", issue_refs: ["50d4a6b"] },
      outcome: { worktree_removed: true, branch_removed: true },
    });
    const createdEntry = (created.body as { entry: Record<string, unknown> }).entry;
    expect(createdEntry.issue_refs_json).toBeUndefined();
    expect(createdEntry.outcome_json).toBeUndefined();

    const listed = await router.invoke({ method: "GET", url: "/api/v1/trash?project=trash-test" });
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({ entries: [{ branch: "feature/trash" }] });
  });

  it("expires an entry whose snapshot ref is gone, and fails one whose ref points elsewhere", async () => {
    const created = await createTrashEntry(db, {
      project: "trash-test",
      branch: "feature/trash",
      reason: "merged",
      retention_days: 1,
    }, 1_000);
    git(repoRoot, ["update-ref", "-d", created.entry.snapshot_ref, created.entry.snapshot_oid]);
    git(repoRoot, ["branch", "feature/moved-ref", "main"]);
    const moved = await createTrashEntry(db, {
      project: "trash-test", branch: "feature/moved-ref", reason: "merged", retention_days: 1,
    }, 1_000);
    const elsewhere = git(repoRoot, ["commit-tree", "-m", "elsewhere", `${moved.entry.snapshot_oid}^{tree}`]);
    git(repoRoot, ["update-ref", moved.entry.snapshot_ref, elsewhere]);

    expect(await gcTrashEntries(db, { now: 86_401_001 })).toMatchObject({ expired: 1, failed: 1 });
    const states = Object.fromEntries((await listTrashEntries(db)).map(({ id, state }) => [id, state]));
    expect(states).toEqual({ [created.entry.id]: "expired", [moved.entry.id]: "gc_failed" });
    expect(git(repoRoot, ["rev-parse", moved.entry.snapshot_ref])).toBe(elsewhere);
  });

  it("fails closed on protected branches, path-derived project ids, and restore collisions", async () => {
    await expect(createTrashEntry(db, {
      project: "trash-test",
      branch: "main",
      reason: "manual",
    })).rejects.toThrow(/protected\/default branch/);
    await expect(createTrashEntry(db, {
      project: "path-derived-local-id",
      branch: "feature/trash",
      reason: "manual",
    })).rejects.toThrow(/path-derived work_repo_id/);

    const created = await createTrashEntry(db, {
      project: "trash-test",
      branch: "feature/trash",
      reason: "manual",
    });
    git(repoRoot, ["branch", "feature/trash", "main"]);
    await expect(restoreTrashEntry(db, created.entry.id)).rejects.toThrow(/branch already exists/);
    expect(git(repoRoot, ["show-ref", "--verify", created.entry.snapshot_ref])).toContain(
      created.entry.snapshot_oid,
    );
  });

  it("fails closed when a dirty submodule or embedded repository cannot be captured losslessly", async () => {
    const submoduleRepo = path.join(tempDir, "submodule-source");
    fs.mkdirSync(submoduleRepo);
    git(submoduleRepo, ["init", "-b", "main"]);
    git(submoduleRepo, ["config", "user.name", "Trash Test"]);
    git(submoduleRepo, ["config", "user.email", "trash-test@example.invalid"]);
    fs.writeFileSync(path.join(submoduleRepo, "nested.txt"), "committed\n");
    git(submoduleRepo, ["add", "nested.txt"]);
    git(submoduleRepo, ["commit", "-m", "nested base"]);
    git(featureWorktree, [
      "-c", "protocol.file.allow=always", "submodule", "add", submoduleRepo, "module",
    ]);
    git(featureWorktree, ["commit", "-am", "add submodule"]);
    fs.writeFileSync(path.join(featureWorktree, "module", "nested.txt"), "dirty nested\n");

    await expect(createTrashEntry(db, {
      project: "trash-test",
      branch: "feature/trash",
      reason: "manual",
    })).rejects.toThrow(/dirty submodule/);
    expect(fs.existsSync(featureWorktree)).toBe(true);
    expect((await listTrashEntries(db))).toEqual([]);
  });

  it("rejects a clean tracked submodule advanced to an uncustodied local commit", async () => {
    const submoduleRepo = path.join(tempDir, "advanced-submodule-source");
    fs.mkdirSync(submoduleRepo);
    git(submoduleRepo, ["init", "-b", "main"]);
    git(submoduleRepo, ["config", "user.name", "Trash Test"]);
    git(submoduleRepo, ["config", "user.email", "trash-test@example.invalid"]);
    fs.writeFileSync(path.join(submoduleRepo, "nested.txt"), "base\n");
    git(submoduleRepo, ["add", "nested.txt"]);
    git(submoduleRepo, ["commit", "-m", "nested base"]);
    git(featureWorktree, [
      "-c", "protocol.file.allow=always", "submodule", "add", submoduleRepo, "module",
    ]);
    git(featureWorktree, ["commit", "-am", "add submodule"]);

    const modulePath = path.join(featureWorktree, "module");
    git(modulePath, ["config", "user.name", "Trash Test"]);
    git(modulePath, ["config", "user.email", "trash-test@example.invalid"]);
    fs.writeFileSync(path.join(modulePath, "nested.txt"), "local commit only\n");
    git(modulePath, ["add", "nested.txt"]);
    git(modulePath, ["commit", "-m", "uncustodied local commit"]);
    expect(git(modulePath, ["status", "--porcelain"])).toBe("");

    await expect(createTrashEntry(db, {
      project: "trash-test",
      branch: "feature/trash",
      reason: "manual",
    })).rejects.toThrow(/advanced tracked gitlinks/);
    expect(fs.existsSync(featureWorktree)).toBe(true);
    expect((await listTrashEntries(db))).toEqual([]);
  });

  it("rejects an untracked embedded repository before removing the worktree", async () => {
    const embedded = path.join(featureWorktree, "embedded");
    fs.mkdirSync(embedded);
    git(embedded, ["init", "-b", "main"]);
    git(embedded, ["config", "user.name", "Trash Test"]);
    git(embedded, ["config", "user.email", "trash-test@example.invalid"]);
    fs.writeFileSync(path.join(embedded, "nested.txt"), "nested\n");
    git(embedded, ["add", "nested.txt"]);
    git(embedded, ["commit", "-m", "embedded base"]);

    await expect(createTrashEntry(db, {
      project: "trash-test",
      branch: "feature/trash",
      reason: "manual",
    })).rejects.toThrow(/embedded repositories/);
    expect(fs.existsSync(featureWorktree)).toBe(true);
    expect((await listTrashEntries(db))).toEqual([]);
  });

  function removingDir(): string {
    return path.join(repoRoot, ".git", "mandible-removing");
  }

  function branchPresent(branch: string): boolean {
    return spawnSync("git", ["rev-parse", "--verify", `refs/heads/${branch}`], {
      cwd: repoRoot,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    }).status === 0;
  }

  function registered(worktreePath: string): boolean {
    return git(repoRoot, ["worktree", "list", "--porcelain"]).includes(`worktree ${fs.realpathSync(worktreePath)}`);
  }

  it("refuses a removal it cannot stage and leaves the worktree, branch and ledger as they were", async () => {
    fs.writeFileSync(path.join(featureWorktree, "tracked.txt"), "dirty\n");
    fs.writeFileSync(removingDir(), "blocker");
    const input: TrashCreateInput = { project: "trash-test", branch: "feature/trash", reason: "manual" };

    const failure = await trashBranch(db, input).then(() => null, (error: unknown) => error);
    expect(failure).toMatchObject({ code: "removal_refused", message: expect.stringContaining(featureWorktree) });
    expect((failure as Error).message).toMatch(/ENOTDIR|EEXIST|not a directory|file exists/i);
    expect(registered(featureWorktree)).toBe(true);
    expect(git(featureWorktree, ["status", "--porcelain"])).toContain("tracked.txt");
    expect(branchPresent("feature/trash")).toBe(true);
    expect(git(repoRoot, ["for-each-ref", "refs/mandible/"])).toBe("");
    expect(db.prepare("SELECT COUNT(*) AS n FROM trash_entries").get()).toEqual({ n: 0 });

    fs.rmSync(removingDir());
    expect((await trashBranch(db, input)).result).toBe("trashed");
    expect(fs.existsSync(featureWorktree)).toBe(false);
  });

  it("removes a branch in one project while another project's removal holds its mutation", async () => {
    const hooks = path.join(tempDir, "hooks");
    const hold = path.join(tempDir, "hold");
    const entered = path.join(tempDir, "entered");
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "reference-transaction"),
      `#!/bin/sh\nif [ -f "${hold}" ]; then touch "${entered}"; while [ -f "${hold}" ]; do sleep 0.01; done; fi\n`, { mode: 0o755 });
    git(repoRoot, ["config", "core.hooksPath", hooks]);
    const otherRoot = path.join(tempDir, "other");
    fs.mkdirSync(otherRoot);
    git(otherRoot, ["init", "-b", "main"]);
    git(otherRoot, ["config", "user.name", "Trash Test"]);
    git(otherRoot, ["config", "user.email", "trash-test@example.invalid"]);
    git(otherRoot, ["commit", "--allow-empty", "-m", "base"]);
    git(otherRoot, ["branch", "feature/other"]);
    addProject(db, { project_key: "trash-other", display_name: "Trash Other" }, 3);
    addOrUpdateCheckout(db, "trash-other", { root: otherRoot, work_repo_id: "other-local-id", name: "other", default_branch: "main" }, 4);

    fs.writeFileSync(hold, "");
    const held = trashBranch(db, { project: "trash-test", branch: "feature/trash", reason: "manual" });
    try {
      await waitUntil(() => fs.existsSync(entered), "the first project's removal to hold its ref update");
      const other = await trashBranch(db, { project: "trash-other", branch: "feature/other", reason: "manual" });
      expect(other.result).toBe("trashed");
      expect(fs.existsSync(featureWorktree)).toBe(true);
    } finally {
      fs.rmSync(hold, { force: true });
    }
    expect((await held).result).toBe("trashed");
  });

  it("completes a removal while a process keeps writing into the worktree", async () => {
    const writer = spawn(process.execPath, ["-e", `
      const fs = require("node:fs");
      fs.writeFileSync("first", "x");
      process.stdout.write("ready\\n");
      for (let i = 0; ; i++) { try { fs.writeFileSync("w" + i, "x"); } catch {} }
    `], { cwd: featureWorktree, stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise<void>((resolve, reject) => {
        writer.stdout!.once("data", () => resolve());
        writer.once("exit", (code) => reject(new Error(`writer exited ${code}`)));
      });
      const removal = await trashBranch(db, { project: "trash-test", branch: "feature/trash", reason: "manual" });
      expect(removal.result).toBe("trashed");
      expect(fs.existsSync(featureWorktree)).toBe(false);
      expect(git(repoRoot, ["worktree", "list", "--porcelain"])).not.toContain("feature-trash");
      expect(fs.existsSync(path.join(repoRoot, ".git", "worktrees", "feature-trash"))).toBe(false);
      expect(branchPresent("feature/trash")).toBe(false);
      expect(git(repoRoot, ["for-each-ref", "--format=%(refname)", "refs/mandible/trash/"])).toContain(removal.entry!.id);
    } finally {
      writer.kill("SIGKILL");
      await new Promise((resolve) => writer.exitCode !== null || writer.signalCode !== null ? resolve(null) : writer.once("exit", resolve));
    }
    await gcTrashEntries(db);
    await stagedDeletionsSettled();
    expect(fs.readdirSync(removingDir())).toEqual([]);
  });

  it("returns once the worktree is staged and deletes the staged files in the background", async () => {
    landFeatureCommit();
    for (let i = 0; i < 20; i++) {
      const dir = path.join(featureWorktree, "node_modules", `d${i}`);
      fs.mkdirSync(dir, { recursive: true });
      for (let j = 0; j < 250; j++) fs.writeFileSync(path.join(dir, `f${j}`), "x");
    }
    fs.appendFileSync(path.join(repoRoot, ".git", "info", "exclude"), "node_modules/\n");

    const removal = await trashBranch(db, { project: "trash-test", branch: "feature/trash", reason: "merged", merged_into: "main" });
    expect(removal.result).toBe("removed");
    expect(fs.existsSync(featureWorktree)).toBe(false);
    expect(branchPresent("feature/trash")).toBe(false);
    expect(fs.readdirSync(removingDir())).toHaveLength(1);

    await stagedDeletionsSettled();
    expect(fs.readdirSync(removingDir())).toEqual([]);
  });

  it("deletes what an interrupted deletion left staged at the next sweep", async () => {
    const leftover = path.join(removingDir(), "interrupted", "nested");
    fs.mkdirSync(leftover, { recursive: true });
    fs.writeFileSync(path.join(leftover, "file"), "x");

    expect((await trashBranch(db, { project: "trash-test", branch: "feature/trash", reason: "manual" })).result).toBe("trashed");
    await stagedDeletionsSettled();
    expect(fs.readdirSync(removingDir())).toEqual([]);
  });

  it("puts a worktree back when Git refuses to remove its admin entry", async () => {
    git(repoRoot, ["worktree", "lock", featureWorktree]);
    const failure = await trashBranch(db, { project: "trash-test", branch: "feature/trash", reason: "manual" })
      .then(() => null, (error: unknown) => error);
    expect(failure).toMatchObject({ code: "removal_refused", message: expect.stringContaining("locked") });
    expect(fs.existsSync(path.join(featureWorktree, "tracked.txt"))).toBe(true);
    expect(registered(featureWorktree)).toBe(true);
    expect(branchPresent("feature/trash")).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM trash_entries").get()).toEqual({ n: 0 });
  });

  it("restores a remove_failed entry from live Git facts without overwriting a moved branch", async () => {
    fs.writeFileSync(path.join(featureWorktree, "tracked.txt"), "custodied\n");
    const created = await createTrashEntry(db, {
      project: "trash-test",
      branch: "feature/trash",
      reason: "manual",
    });
    db.prepare("UPDATE trash_entries SET state = 'remove_failed' WHERE id = ?").run(created.entry.id);
    git(repoRoot, ["update-ref", "refs/heads/feature/trash", created.entry.original_oid]);

    const restored = await restoreTrashEntry(db, created.entry.id);
    expect(restored.entry).toMatchObject({ state: "restored" });
    expect(git(repoRoot, ["rev-parse", "refs/heads/feature/trash"])).toBe(created.entry.snapshot_oid);

    const secondBranch = "feature/moved";
    git(repoRoot, ["branch", secondBranch, "main"]);
    const secondWorktree = path.join(repoRoot, "worktrees", "feature-moved");
    git(repoRoot, ["worktree", "add", secondWorktree, secondBranch]);
    const second = await createTrashEntry(db, {
      project: "trash-test",
      branch: secondBranch,
      reason: "manual",
    });
    db.prepare("UPDATE trash_entries SET state = 'remove_failed' WHERE id = ?").run(second.entry.id);
    git(repoRoot, ["branch", secondBranch, "main"]);
    fs.writeFileSync(path.join(repoRoot, "moved.txt"), "moved\n");
    git(repoRoot, ["add", "moved.txt"]);
    git(repoRoot, ["commit", "-m", "move branch authority"]);
    git(repoRoot, ["update-ref", `refs/heads/${secondBranch}`, "HEAD"]);
    await expect(restoreTrashEntry(db, second.entry.id)).rejects.toThrow(/moved after custody/);
  });

  it("reports exact removal finality even when outcome persistence also fails", async () => {
    db.exec(`CREATE TRIGGER fail_all_trash_updates
      BEFORE UPDATE ON trash_entries
      BEGIN
        SELECT RAISE(ABORT, 'recording unavailable');
      END`);

    let failure: unknown;
    try {
      await createTrashEntry(db, {
        project: "trash-test",
        branch: "feature/trash",
        reason: "manual",
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: "remove_failed",
      detail: {
        outcome: {
          worktree_removed: true,
          branch_removed: true,
          worktree_path: fs.realpathSync(path.dirname(featureWorktree)) + "/feature-trash",
        },
        recording_error: expect.stringContaining("recording unavailable"),
      },
    });
    expect(fs.existsSync(featureWorktree)).toBe(false);
    expect(spawnSync("git", ["rev-parse", "--verify", "refs/heads/feature/trash"], {
      cwd: repoRoot,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    }).status).not.toBe(0);
  });

  it("rejects restore paths whose existing parent escapes through a symlink", async () => {
    const created = await createTrashEntry(db, {
      project: "trash-test",
      branch: "feature/trash",
      reason: "manual",
    });
    const outside = path.join(tempDir, "outside");
    fs.mkdirSync(outside);
    const link = path.join(repoRoot, "outside-link");
    fs.symlinkSync(outside, link, "dir");
    await expect(restoreTrashEntry(db, created.entry.id, {
      worktree_path: path.join(link, "restored"),
    })).rejects.toThrow(/resolving symlinks/);
    expect(fs.existsSync(path.join(outside, "restored"))).toBe(false);
  });

  it("discards the branch's preview with it, but not debris or another repository's preview at its root", async () => {
    landFeatureCommit();
    const { root } = previewPaths("feature/trash");
    const request = { project: "trash-test", branch: "feature/trash", reason: "merged" as const, merged_into: "main" };
    const preview = await launchPreview({ root, branch: "feature/trash", worktree: featureWorktree });

    const holder = await holdLock({ root });
    await expect(trashBranch(db, request)).rejects.toMatchObject({ code: "preview_unsettled" });
    await holder.release();
    expect(fs.existsSync(featureWorktree) && preview.running()).toBe(true);

    expect((await trashBranch(db, request)).result).toBe("removed");
    expect([fs.existsSync(featureWorktree), fs.existsSync(root), preview.running()]).toEqual([false, false, false]);

    const branchAgain = () => {
      git(repoRoot, ["worktree", "add", "-b", "feature/trash", featureWorktree, "main"]);
      git(featureWorktree, ["commit", "--allow-empty", "-m", "again"]);
      git(repoRoot, ["merge", "--ff-only", "feature/trash"]);
    };
    branchAgain();
    fs.mkdirSync(root);
    expect((await trashBranch(db, request)).result).toBe("removed");
    expect(fs.existsSync(root)).toBe(true);
    fs.rmSync(root, { recursive: true });

    branchAgain();
    const other = path.join(tempDir, "other");
    git(tempDir, ["init", other]);
    const foreign = await launchPreview({ root, branch: "feature/trash", worktree: other });
    expect((await trashBranch(db, request)).result).toBe("removed");
    expect(fs.existsSync(featureWorktree)).toBe(false);
    expect(foreign.running() && fs.existsSync(root)).toBe(true);
  });

  it("preserves Mandible docs and Codex app-managed worktrees at the public service boundary", async () => {
    const managed = [
      {
        branch: "feature/docs-managed",
        worktree: path.join(repoRoot, ".git", "mandible-docs-worktrees", "feature-docs-managed"),
      },
      {
        branch: "feature/codex-managed",
        worktree: path.join(tempDir, ".codex", "worktrees", "feature-codex-managed"),
      },
    ];
    for (const candidate of managed) {
      git(repoRoot, ["branch", candidate.branch, "main"]);
      fs.mkdirSync(path.dirname(candidate.worktree), { recursive: true });
      git(repoRoot, ["worktree", "add", candidate.worktree, candidate.branch]);
      await expect(createTrashEntry(db, {
        project: "trash-test",
        branch: candidate.branch,
        reason: "manual",
      })).rejects.toThrow(/app-managed worktree/);
      expect(fs.existsSync(candidate.worktree)).toBe(true);
      expect(git(repoRoot, ["rev-parse", "--verify", `refs/heads/${candidate.branch}`])).not.toBe("");
    }
    expect((await listTrashEntries(db))).toEqual([]);
  });

  it("runs deferred GC automatically in the daemon scheduler", async () => {
    const created = await createTrashEntry(db, {
      project: "trash-test",
      branch: "feature/trash",
      reason: "merged",
      retention_days: 1,
    }, 1_000);
    vi.useFakeTimers();
    vi.setSystemTime(86_401_001);
    startTrashGcScheduler(db, () => {}, { startupDelayMs: 1, intervalMs: 3_600_000 });
    vi.advanceTimersByTime(1);

    await waitUntil(async () => (await listTrashEntries(db))[0]?.state === "expired", "the scheduled GC pass");
    expect((await listTrashEntries(db))[0]).toMatchObject({ id: created.entry.id, state: "expired" });
    expect(spawnSync("git", ["rev-parse", "--verify", created.entry.snapshot_ref], {
      cwd: repoRoot,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    }).status).not.toBe(0);
  });

  it("trashes and restores a dirty worktree with ignored custody without blocking the event loop on Git", async () => {
    landFeatureCommit();
    fs.writeFileSync(path.join(featureWorktree, ".gitignore"), ".env\n");
    fs.writeFileSync(path.join(featureWorktree, ".env"), "SECRET=1\n");
    fs.writeFileSync(path.join(featureWorktree, "tracked.txt"), "dirty tracked\n");
    const restoredPath = path.join(repoRoot, "worktrees", "feature-restored");
    const probe = await useCommandProbe(["git"]);
    let created: Awaited<ReturnType<typeof createTrashEntry>> | undefined;
    await probe.run(async () => {
      created = await createTrashEntry(db, {
        project: "trash-test", branch: "feature/trash", reason: "merged", merged_into: "main",
      }, 1_000);
      await restoreTrashEntry(db, created.entry.id, { worktree_path: restoredPath }, 2_000);
    });
    expect(created?.outcome).toMatchObject({ merge_evidence: "merged", ignored: { kept: 1 } });
    expect(fs.readFileSync(path.join(restoredPath, "tracked.txt"), "utf8")).toBe("dirty tracked\n");
    expect(fs.readFileSync(path.join(restoredPath, ".env"), "utf8")).toBe("SECRET=1\n");
  });

  it("expires a due entry without blocking the event loop on Git", async () => {
    const created = await createTrashEntry(db, {
      project: "trash-test",
      branch: "feature/trash",
      reason: "merged",
      retention_days: 1,
    }, 1_000);
    const probe = await useCommandProbe(["git"]);
    let result: unknown;
    await probe.run(async () => {
      result = await gcTrashEntries(db, { now: 86_401_001 });
    });
    expect(result).toMatchObject({ expired: 1, failed: 0 });
    expect((await listTrashEntries(db))[0]).toMatchObject({ id: created.entry.id, state: "expired" });
  });

  it("durably replays gc_pending when final DB recording fails after ref deletion", async () => {
    const created = await createTrashEntry(db, {
      project: "trash-test",
      branch: "feature/trash",
      reason: "merged",
      retention_days: 1,
    }, 1_000);
    db.exec(`CREATE TRIGGER fail_trash_expire
      BEFORE UPDATE OF state ON trash_entries
      WHEN NEW.state = 'expired'
      BEGIN
        SELECT RAISE(ABORT, 'finalize failed');
      END`);

    expect(await gcTrashEntries(db, { now: 86_401_001 })).toMatchObject({ expired: 0, failed: 1 });
    expect((await listTrashEntries(db))[0]).toMatchObject({ state: "gc_pending" });
    expect(spawnSync("git", ["rev-parse", "--verify", created.entry.snapshot_ref], {
      cwd: repoRoot,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    }).status).not.toBe(0);
    db.exec("DROP TRIGGER fail_trash_expire");

    expect(await gcTrashEntries(db, { now: 86_401_001 })).toMatchObject({ expired: 1, failed: 0 });
    expect((await listTrashEntries(db))[0]).toMatchObject({
      state: "expired",
      outcome: { replayed_pending: true },
    });
  });

  it("preserves gc_pending when the exact snapshot ref cannot be inspected", async () => {
    const created = await createTrashEntry(db, {
      project: "trash-test",
      branch: "feature/trash",
      reason: "merged",
      retention_days: 1,
    }, 1_000);
    const nonRepoRoot = path.join(tempDir, "not-a-repository");
    fs.mkdirSync(nonRepoRoot);
    db.prepare("UPDATE trash_entries SET state = 'gc_pending', repo_root = ? WHERE id = ?")
      .run(nonRepoRoot, created.entry.id);

    expect(await gcTrashEntries(db, { now: 86_401_001 })).toMatchObject({ expired: 0, failed: 1 });
    expect((await listTrashEntries(db))[0]).toMatchObject({
      state: "gc_pending",
      expired_at: null,
      last_error: expect.stringContaining("cannot inspect trash snapshot ref"),
    });
    expect(git(repoRoot, ["show-ref", "--verify", created.entry.snapshot_ref])).toContain(
      created.entry.snapshot_oid,
    );
  });

  describe("an interrupted removal", () => {
    type Step = "inserted" | "staged" | "admin_removed" | "ref_deleted";
    const input: TrashCreateInput = { project: "trash-test", branch: "feature/trash", reason: "manual" };

    /** Freeze the repository and the trash ledger as a daemon killed at this instant leaves them. */
    function freeze(): () => Promise<void> {
      const frozen = path.join(tempDir, "frozen");
      fs.cpSync(repoRoot, frozen, { recursive: true, verbatimSymlinks: true });
      const rows = db.prepare("SELECT * FROM trash_entries").all() as Array<Record<string, unknown>>;
      return async () => {
        await stagedDeletionsSettled();
        fs.rmSync(repoRoot, { recursive: true, force: true });
        fs.renameSync(frozen, repoRoot);
        db.prepare("DELETE FROM trash_entries").run();
        for (const row of rows) {
          const columns = Object.keys(row);
          db.prepare(`INSERT INTO trash_entries (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
            .run(...columns.map((column) => row[column]));
        }
      };
    }

    /** Run a removal and stop it at `step`, leaving what a daemon that died there leaves. */
    async function interrupt(step: Step, request: TrashCreateInput = input, now = 1_000): Promise<void> {
      if (step === "inserted" || step === "staged") {
        const rename = fs.renameSync;
        let thaw: (() => Promise<void>) | null = null;
        const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
          if (thaw || path.resolve(String(from)) !== fs.realpathSync(featureWorktree)) return rename(from, to);
          if (step === "staged") rename(from, to);
          thaw = freeze();
          throw new Error("daemon killed");
        });
        await trashBranch(db, request, now).catch(() => null);
        spy.mockRestore();
        await thaw!();
        return;
      }
      if (step === "admin_removed") {
        const hooks = path.join(tempDir, "hooks");
        fs.mkdirSync(hooks, { recursive: true });
        fs.writeFileSync(path.join(hooks, "reference-transaction"),
          `#!/bin/sh\n[ "$1" = prepared ] && grep -q " refs/heads/${request.branch}$" && exit 1\nexit 0\n`, { mode: 0o755 });
        git(repoRoot, ["config", "core.hooksPath", hooks]);
        await expect(trashBranch(db, request, now)).rejects.toMatchObject({ code: "remove_failed" });
        git(repoRoot, ["config", "--unset", "core.hooksPath"]);
        return;
      }
      db.exec(`CREATE TRIGGER interrupt_finish BEFORE UPDATE OF state ON trash_entries
        WHEN NEW.state = 'active' BEGIN SELECT RAISE(ABORT, 'daemon killed'); END`);
      await expect(trashBranch(db, request, now)).rejects.toMatchObject({ code: "remove_failed" });
      db.exec("DROP TRIGGER interrupt_finish");
    }

    function entries(): Array<{ id: string; state: string }> {
      return db.prepare("SELECT id, state FROM trash_entries ORDER BY created_at, id").all() as Array<{ id: string; state: string }>;
    }

    function refPresent(ref: string): boolean {
      return spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], { cwd: repoRoot }).status === 0;
    }

    /** A worktree with a tracked change, an untracked file and a kept ignored file; returns its files. */
    function dirtyWorktree(): Record<string, string> {
      fs.appendFileSync(path.join(repoRoot, ".git", "info", "exclude"), ".env\n*.local\n");
      const files = { "tracked.txt": "dirty tracked\n", "untracked.txt": "untracked\n", ".env": "SECRET=1\n" };
      for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(featureWorktree, name), content);
      return files;
    }

    function filesAt(root: string, names: string[]): Record<string, string | null> {
      return Object.fromEntries(names.map((name) => {
        const file = path.join(root, name);
        return [name, fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null];
      }));
    }

    async function expectRestores(id: string, files: Record<string, string>): Promise<void> {
      const restoredPath = path.join(repoRoot, "worktrees", "feature-restored");
      await restoreTrashEntry(db, id, { worktree_path: restoredPath }, 6_000);
      expect(filesAt(restoredPath, Object.keys(files))).toEqual(files);
    }

    it.each<Step>(["inserted", "staged", "admin_removed", "ref_deleted"])(
      "is finished by the next removal after it stopped at %s, and restores what the worktree held",
      async (step) => {
        const files = dirtyWorktree();
        await interrupt(step);
        const [unfinished] = entries();
        expect(entries()).toEqual([{ id: unfinished.id, state: "remove_failed" }]);

        const resumed = await trashBranch(db, input, 5_000);
        expect(resumed).toMatchObject({ result: "trashed", entry: { id: unfinished.id, state: "active", expires_at: 5_000 + 30 * 86_400_000 } });
        expect(resumed.outcome).toMatchObject({ branch_removed: true, worktree_removed: true });
        expect(entries()).toEqual([{ id: unfinished.id, state: "active" }]);
        expect([branchPresent("feature/trash"), fs.existsSync(featureWorktree)]).toEqual([false, false]);
        expect(git(repoRoot, ["worktree", "list", "--porcelain"])).not.toContain("feature-trash");
        await expectRestores(unfinished.id, files);
      },
    );

    it("removes a proven-merged branch whose removal stopped after its worktree was staged", async () => {
      landFeatureCommit();
      const merged: TrashCreateInput = { ...input, reason: "merged", merged_into: "main" };
      await interrupt("staged", merged);
      expect([branchPresent("feature/trash"), fs.existsSync(featureWorktree), entries()]).toEqual([true, false, []]);

      expect((await trashBranch(db, merged)).result).toBe("removed");
      expect([branchPresent("feature/trash"), entries()]).toEqual([false, []]);
      expect(git(repoRoot, ["worktree", "list", "--porcelain"])).not.toContain("feature-trash");
    });

    it("finishes a worktree whose files were deleted in place, and restores them", async () => {
      const files = dirtyWorktree();
      await interrupt("inserted");
      for (const name of Object.keys(files)) fs.rmSync(path.join(featureWorktree, name));
      const [unfinished] = entries();

      expect(await trashBranch(db, input, 5_000)).toMatchObject({ result: "trashed", entry: { id: unfinished.id, state: "active" } });
      expect(fs.existsSync(featureWorktree)).toBe(false);
      await expectRestores(unfinished.id, files);
    });

    const laterWork: Array<{ work: string; cause: string; apply: () => void; held: (newEntryId: string) => string }> = [
      {
        work: "a new untracked file",
        cause: "worktree_changed",
        apply: () => fs.writeFileSync(path.join(featureWorktree, "later.txt"), "later\n"),
        held: (id) => git(repoRoot, ["show", `refs/mandible/trash/${id}:later.txt`]),
      },
      {
        work: "a changed file",
        cause: "worktree_changed",
        apply: () => fs.writeFileSync(path.join(featureWorktree, "tracked.txt"), "later\n"),
        held: (id) => git(repoRoot, ["show", `refs/mandible/trash/${id}:tracked.txt`]),
      },
      {
        work: "a new commit",
        cause: "branch_moved",
        apply: () => {
          fs.writeFileSync(path.join(featureWorktree, "committed.txt"), "later\n");
          git(featureWorktree, ["add", "committed.txt"]);
          git(featureWorktree, ["commit", "-m", "later"]);
        },
        held: (id) => git(repoRoot, ["show", `refs/mandible/trash/${id}:committed.txt`]),
      },
      {
        work: "a new kept ignored file",
        cause: "worktree_changed",
        apply: () => fs.writeFileSync(path.join(featureWorktree, "notes.local"), "later\n"),
        held: (id) => git(repoRoot, ["show", `refs/mandible/trash-ignored/${id}:notes.local`]),
      },
    ];

    it.each(laterWork)("is cancelled with its snapshot kept when the worktree gained $work, and a new removal keeps it", async ({ cause, apply, held }) => {
      dirtyWorktree();
      await interrupt("inserted");
      const [old] = await listTrashEntries(db);
      apply();

      const removal = await trashBranch(db, input, 5_000);
      expect(removal.result).toBe("trashed");
      expect(removal.entry!.id).not.toBe(old.id);
      expect(Object.fromEntries((await listTrashEntries(db)).map((entry) => [entry.id, entry.state])))
        .toEqual({ [old.id]: "restored", [removal.entry!.id]: "active" });
      expect((await listTrashEntries(db)).find((entry) => entry.id === old.id)!.outcome).toMatchObject({ cancelled: { cause } });
      expect(refPresent(old.snapshot_ref) && refPresent(`refs/mandible/trash-ignored/${old.id}`)).toBe(true);
      expect(held(removal.entry!.id)).toBe("later");
    });

    it.each(laterWork)("is cancelled by the GC pass, which leaves the branch and a worktree that gained $work untouched", async ({ cause, apply }) => {
      const files = dirtyWorktree();
      await interrupt("inserted");
      const [old] = await listTrashEntries(db);
      apply();
      const tip = git(repoRoot, ["rev-parse", "refs/heads/feature/trash"]);
      const status = git(featureWorktree, ["status", "--porcelain", "--ignored"]);

      expect((await gcTrashEntries(db, { now: 5_000 })).resumed).toEqual([{ id: old.id, status: "cancelled" }]);
      expect((await listTrashEntries(db))[0]).toMatchObject({ id: old.id, state: "restored", outcome: { cancelled: { cause } } });
      expect(refPresent(old.snapshot_ref)).toBe(true);
      expect(git(repoRoot, ["rev-parse", "refs/heads/feature/trash"])).toBe(tip);
      expect(git(featureWorktree, ["status", "--porcelain", "--ignored"])).toBe(status);
      expect(filesAt(featureWorktree, [".env", "untracked.txt"])).toEqual({ ".env": files[".env"], "untracked.txt": files["untracked.txt"] });
    });

    const unsnapshottable: Array<{ refusal: string; apply: () => void; undo: () => void }> = [
      {
        refusal: "embedded_repository",
        apply: () => {
          const nested = path.join(featureWorktree, "nested");
          fs.mkdirSync(nested);
          git(nested, ["init", "-q", "-b", "main"]);
          fs.writeFileSync(path.join(nested, "f"), "x");
          git(nested, ["add", "f"]);
          git(nested, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "n"]);
        },
        undo: () => fs.rmSync(path.join(featureWorktree, "nested"), { recursive: true, force: true }),
      },
      {
        refusal: "ignored_files_refused",
        apply: () => {
          fs.writeFileSync(path.join(repoRoot, ".mandible.toml"), "[trash.ignored]\nmax_preserved_bytes = 10\n");
          fs.appendFileSync(path.join(repoRoot, ".git", "info", "exclude"), "*.bin\n");
          fs.writeFileSync(path.join(featureWorktree, "data.bin"), Buffer.alloc(11));
        },
        undo: () => fs.rmSync(path.join(featureWorktree, "data.bin")),
      },
    ];

    it.each(unsnapshottable)("is cancelled when the worktree gained work no snapshot can hold ($refusal), which the next removal refuses until it is gone", async ({ refusal, apply, undo }) => {
      await interrupt("inserted");
      const [unfinished] = entries();
      fs.writeFileSync(path.join(featureWorktree, "tracked.txt"), "new work after the crash\n");
      apply();
      const tip = git(repoRoot, ["rev-parse", "refs/heads/feature/trash"]);
      const status = git(featureWorktree, ["status", "--porcelain", "--ignored"]);

      expect((await gcTrashEntries(db, { now: 5_000 })).resumed).toEqual([{ id: unfinished.id, status: "cancelled" }]);
      expect((await listTrashEntries(db))[0]).toMatchObject({
        id: unfinished.id, state: "restored", outcome: { cancelled: { cause: "worktree_unsnapshottable", refusal } },
      });
      expect([git(repoRoot, ["rev-parse", "refs/heads/feature/trash"]), git(featureWorktree, ["status", "--porcelain", "--ignored"])]).toEqual([tip, status]);

      await expect(trashBranch(db, input, 6_000)).rejects.toMatchObject({ code: refusal });
      expect(entries()).toEqual([{ id: unfinished.id, state: "restored" }]);

      undo();
      const removal = await trashBranch(db, input, 7_000);
      expect(removal.result).toBe("trashed");
      expect(git(repoRoot, ["show", `${removal.entry!.snapshot_ref}:tracked.txt`])).toBe("new work after the crash");
    });

    /** Another registered checkout of the project, holding `branch` when given. */
    function otherCheckout(branch?: string): string {
      const otherRoot = path.join(tempDir, "other-checkout");
      fs.mkdirSync(otherRoot);
      git(otherRoot, ["init", "-b", "main"]);
      git(otherRoot, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-m", "base"]);
      if (branch) git(otherRoot, ["branch", branch]);
      addOrUpdateCheckout(db, "trash-test", { root: otherRoot, work_repo_id: "other-checkout-id", name: "other", default_branch: "main" }, 3);
      return otherRoot;
    }

    it("is ambiguous with a branch of its name in another checkout, and changes nothing", async () => {
      await interrupt("inserted");
      const [unfinished] = entries();
      const otherRoot = otherCheckout("feature/trash");

      await expect(trashBranch(db, input, 5_000)).rejects.toMatchObject({ code: "ambiguous_checkout" });
      expect(entries()).toEqual([{ id: unfinished.id, state: "remove_failed" }]);
      expect([branchPresent("feature/trash"), fs.existsSync(featureWorktree)]).toEqual([true, true]);
      expect(git(otherRoot, ["rev-parse", "--verify", "refs/heads/feature/trash"])).not.toBe("");
    });

    it.each<Step>(["admin_removed", "ref_deleted"])("is finished in its own checkout after it stopped at %s, and records no worktree it never had", async (step) => {
      const bare: TrashCreateInput = { ...input, branch: "feature/bare" };
      git(repoRoot, ["branch", "feature/bare"]);
      await interrupt(step, bare);
      const [unfinished] = entries();
      otherCheckout();

      const resumed = await trashBranch(db, bare, 5_000);
      expect(resumed).toMatchObject({ result: "trashed", entry: { id: unfinished.id, state: "active" } });
      expect(resumed.outcome).toMatchObject({ branch_removed: true, worktree_removed: false, worktree_path: null });
    });

    it("is never expired while unfinished, is held by a preview in use, and expires a retention period after the GC pass finishes it", async () => {
      dirtyWorktree();
      await interrupt("inserted", { ...input, retention_days: 1 });
      const [entry] = await listTrashEntries(db);
      const day = 86_400_000;
      const preview = await launchPreview({ root: previewPaths("feature/trash").root, branch: "feature/trash", worktree: featureWorktree });

      const held = await gcTrashEntries(db, { now: 10 * day });
      expect(held).toMatchObject({ resumed: [{ id: entry.id, status: "failed" }], outcomes: [] });
      expect((await listTrashEntries(db))[0]).toMatchObject({ state: "remove_failed" });
      expect([refPresent(entry.snapshot_ref), fs.existsSync(path.join(featureWorktree, ".env")), preview.running()]).toEqual([true, true, true]);

      await withPreview(previewPaths("feature/trash").root, (record) => record.discard());
      expect((await gcTrashEntries(db, { now: 10 * day })).resumed).toEqual([{ id: entry.id, status: "finished" }]);
      expect((await listTrashEntries(db))[0]).toMatchObject({ state: "active", expires_at: 11 * day });
      expect([branchPresent("feature/trash"), fs.existsSync(featureWorktree)]).toEqual([false, false]);

      expect(await gcTrashEntries(db, { now: 11 * day - 1 })).toMatchObject({ expired: 0 });
      expect(await gcTrashEntries(db, { now: 11 * day })).toMatchObject({ expired: 1 });
      expect(refPresent(entry.snapshot_ref)).toBe(false);
    });
  });

  it("uses the canonical checkout default for scanner reaping facts", async () => {
    git(repoRoot, ["branch", "-m", "main", "trunk"]);
    db.prepare("UPDATE ledger_project_checkouts SET default_branch = 'trunk' WHERE id = ?")
      .run(checkoutId);
    const scanner = new RepoScanner({ db, repo_roots: [repoRoot] });
    await scanner.scanAllAsync();

    expect(scanner.getBranch(repoRoot, "feature/trash")).toMatchObject({
      default_branch: "trunk",
      ahead_default: 0,
      behind_default: 0,
      worktree_inventory_known: true,
      worktree_status_known: true,
      default_comparison_known: true,
      reaping: { facts_known: true },
    });
  });
});

describe("scanner reaping safety", () => {
  const base = {
    branch: "feature/done",
    repo_root: "/repo",
    is_dirty: false,
    is_current: false,
    is_worktree: true,
    worktree_path: "/repo/worktrees/feature__done",
    ahead_default: 0,
    default_branch: "main",
    worktree_inventory_known: true,
    worktree_status_known: true,
    default_comparison_known: true,
  };

  it("requires clean+merged, app-managed, canonical, non-current, non-protected facts", async () => {
    expect(deriveReapingSafety(base, { projectIds: ["prj-one"] })).toMatchObject({
      candidate: true,
      clean: true,
      merged: true,
      app_managed: false,
      canonical_project: true,
      ambiguous: false,
      blockers: [],
    });
    expect(deriveReapingSafety(
      {
        ...base,
        is_dirty: true,
        is_current: true,
        worktree_path: "/repo/.codex/worktrees/feature__done",
      },
      { projectIds: ["prj-one", "prj-two"] },
    )).toMatchObject({
      candidate: false,
      app_managed: true,
      ambiguous: true,
      blockers: expect.arrayContaining(["dirty", "current", "app_managed", "ambiguous_project"]),
    });
  });

  it("blocks candidates whenever a destructive Git fact is unknown", async () => {
    expect(deriveReapingSafety({
      ...base,
      worktree_inventory_known: false,
      worktree_status_known: false,
      default_comparison_known: false,
    }, { projectIds: ["prj-one"] })).toMatchObject({
      candidate: false,
      clean: false,
      merged: false,
      facts_known: false,
      blockers: expect.arrayContaining([
        "unknown_worktree_inventory",
        "unknown_worktree_status",
        "unknown_default_comparison",
      ]),
    });
  });
});
