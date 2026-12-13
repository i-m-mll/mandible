/**
 * @vitest-environment node
 *
 * The merge finalizer lists every branch a merge landed as pending; the
 * checkout's removal runner removes them, records each result in
 * `BRANCH_REMOVAL_OUTPUT`, and retries a branch kept for a preview in use once
 * the preview is discarded.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RequestQueue } from "../src/request-queue.js";
import type { Db } from "../src/db.js";
import type { GeneratedStorageMaintenance } from "../src/generated-storage.js";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import { BRANCH_REMOVAL_OUTPUT, REMOVE_MERGED_BRANCHES_STEP, type BranchRemovalOutput } from "../src/notices/contract.js";
import { createOutcomeReporter } from "../src/notices/report.js";
import { trashBranch } from "../src/trash-service.js";
import { withPreview } from "../scripts/preview-discard.mjs";
import { previewPaths } from "../scripts/preview-custody.mjs";
import { REQUEST_MERGE_REVIEW, approvePausedFixtureRequest, completeFixturePublication, createRequestCheckRepo, git, registerWorkRepo, writeFile } from "./helpers/request-queue-fixtures.js";
import { createNoopHookManager } from "./helpers/noop-hook-manager.js";
import { createMigratedDb } from "./helpers/ledger-fixtures.js";
import { launchPreview } from "./helpers/preview-fixture.js";
import { expectPrivatePaths } from "./helpers/private-paths.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";
import { waitUntil } from "./helpers/wait-until.js";
import { backstopRecoveries, recordDaemonEvents } from "./helpers/daemon-events.js";
import { openDaemonIncident } from "../src/operational-incidents.js";

vi.mock("../src/trash-service.js", async (actual) => {
  const module = await actual<typeof import("../src/trash-service.js")>();
  return { ...module, trashBranch: vi.fn(module.trashBranch) };
});

// A private ledger may only judge previews outside the default cache, and the
// database guard refuses the default ledger to a test's child processes. So the
// real slices here cover the cache that MANDIBLE_PREVIEW_BASE_DIR names.
vi.mock("../src/generated-storage.js", async (actual) => {
  const module = await actual<typeof import("../src/generated-storage.js")>();
  const generatedStorageSliceRunner: typeof module.generatedStorageSliceRunner = options =>
    module.generatedStorageSliceRunner({ ...options, cache: path.dirname(process.env.MANDIBLE_PREVIEW_BASE_DIR!), daemonPass: true });
  return { ...module, generatedStorageSliceRunner };
});

const HEAD = "feature/x";

let db: Db;
let repo: string;
let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(testRuntimeRoot, "removal-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("MANDIBLE_HOME", path.join(home, "mandible-home"));
  vi.stubEnv("MANDIBLE_DB", path.join(home, "mandible-home", "mandible.db"));
  vi.stubEnv("MANDIBLE_PREVIEW_BASE_DIR", path.join(home, "cache", "previews"));
  expectPrivatePaths(process.env.MANDIBLE_DB!, home);
  fs.mkdirSync(path.join(home, "mandible-home"));
  db = createMigratedDb({ path: path.join(home, "mandible-home", "mandible.db"),
    operator: { slug: "request-test-operator", display_name: "Request Test Operator" }, now: 1 });
  repo = fs.realpathSync(createRequestCheckRepo());
  addProject(db, { project_key: "removal-test", display_name: "Removal Test" }, 1);
  addOrUpdateCheckout(db, "removal-test", { root: repo, name: "repo", default_branch: "main" }, 2);
  registerWorkRepo(db, repo);
  git(repo, ["checkout", "-b", HEAD, "main"]);
  writeFile(repo, "head.txt", "head\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", HEAD]);
  git(repo, ["checkout", "main"]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
  db.close();
  fs.rmSync(home, { recursive: true, force: true });
});

/**
 * A `feature/lane-<name>` lane with its own worktree and one commit, registered as a
 * resolved work unit beneath `parent` (the head by default), as `wt merge`
 * leaves it, and merged into it unless `merged` is false.
 */
function lane(name: string, options: { merged?: boolean; parent?: { branch: string; worktree: string } } = {}): { branch: string; worktree: string } {
  const branch = `feature/lane-${name}`;
  const worktree = path.join(repo, "worktrees", name);
  git(repo, ["worktree", "add", "-b", branch, worktree, options.parent?.branch ?? HEAD]);
  writeFile(worktree, `${name}.txt`, `${name}\n`);
  git(worktree, ["add", "."]);
  git(worktree, ["commit", "-m", branch]);
  if (options.merged !== false) {
    if (options.parent) git(options.parent.worktree, ["merge", "--no-ff", "--no-edit", branch]);
    else {
      git(repo, ["checkout", HEAD]);
      git(repo, ["merge", "--no-ff", "--no-edit", branch]);
      git(repo, ["checkout", "main"]);
    }
  }
  registerUnit(`wu-${name}`, branch, options.parent?.branch ?? HEAD, "resolved");
  return { branch, worktree };
}

function registerUnit(id: string, branch: string, parent: string | null, state: string, issue = `${id}-issue`): void {
  db.prepare(
    `INSERT INTO work_units (id, issue_id, repo_id, branch, parent_branch, kind, state, created_at)
     VALUES (?, ?, ?, ?, ?, 'solo', ?, 1)`,
  ).run(id, issue, path.basename(repo), branch, parent, state);
}

async function merge(queue: RequestQueue, at = { root: repo, project: "removal-test" }): Promise<string> {
  const request = await queue.submit({
    ...REQUEST_MERGE_REVIEW,
    type: "merge",
    command: `mandible auth merge ${HEAD} --into main`,
    title: "Branch removal",
    repo: at.project,
    cwd: at.root,
    base_branch: "main",
    head_branch: HEAD,
    merge_head_sha: git(at.root, ["rev-parse", HEAD]),
    execution_mode: "daemon",
  });
  await approvePausedFixtureRequest(queue, request.id);
  await completeFixturePublication(queue, request.id);
  return request.id;
}

function finalizerState(id: string): Record<string, { state: string; output?: unknown }> {
  const row = db.prepare("SELECT merge_finalizer_state FROM requests WHERE id = ?").get(id) as { merge_finalizer_state: string };
  return JSON.parse(row.merge_finalizer_state);
}

function results(id: string): Record<string, string> {
  const output = BRANCH_REMOVAL_OUTPUT.parse(finalizerState(id)[REMOVE_MERGED_BRANCHES_STEP].output);
  return Object.fromEntries(output.branches.map(entry => [entry.branch, entry.reason ? `${entry.result} ${entry.reason}` : entry.result]));
}

function branchExists(branch: string): boolean {
  return git(repo, ["for-each-ref", "--format=%(refname:short)", `refs/heads/${branch}`]) === branch;
}

/** A completed merge whose daemon stopped before the branch-removal step ran. */
async function mergeStoppedBeforeRemoval(): Promise<string> {
  const stopped = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false });
  vi.spyOn(stopped as unknown as { landedBranches(): Promise<unknown> }, "landedBranches")
    .mockRejectedValue(new Error("daemon stopped"));
  const id = await merge(stopped);
  await stopped.drainFinalizers();
  await stopped.dispose();
  expect(finalizerState(id)[REMOVE_MERGED_BRANCHES_STEP].state).toBe("pending");
  return id;
}

describe("merged-branch removal", () => {
  it("records each landed branch, then removes the preview's branch once the preview is discarded", async () => {
    const clean = lane("clean");
    const ignored = lane("ignored");
    fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), "notes.local\n");
    writeFile(ignored.worktree, "notes.local", "kept notes\n");
    const unmerged = lane("unmerged", { merged: false });
    const preview = lane("preview");
    const { root } = await launchPreview({ root: previewPaths(preview.branch).root, ...preview });
    const locked = lane("locked");
    git(repo, ["worktree", "lock", locked.worktree]);

    const queue = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false });
    try {
      const id = await merge(queue);
      await queue.drainFinalizers();
      expect(finalizerState(id)[REMOVE_MERGED_BRANCHES_STEP].state).toBe("done");
      expect(results(id)).toEqual({
        [HEAD]: "removed",
        [clean.branch]: "removed",
        [ignored.branch]: "trashed",
        [unmerged.branch]: "kept not_merged",
        [preview.branch]: "kept preview_in_use",
        [locked.branch]: "kept trash_refused",
      });
      const detail = () => BRANCH_REMOVAL_OUTPUT.parse(finalizerState(id)[REMOVE_MERGED_BRANCHES_STEP].output)
        .branches.find(entry => entry.branch === locked.branch)?.detail;
      expect(detail()).toMatch(/locked/);
      expect(fs.existsSync(locked.worktree) && branchExists(locked.branch)).toBe(true);
      expect([clean.worktree, ignored.worktree].some(fs.existsSync)).toBe(false);
      expect(fs.existsSync(unmerged.worktree) && fs.existsSync(preview.worktree)).toBe(true);

      const retry = () => (queue as unknown as { removeBranches(scope: "sweep"): Promise<void> }).removeBranches("sweep");
      await retry();
      expect(results(id)[preview.branch]).toBe("kept preview_in_use");

      await withPreview(root, entry => entry.discard());
      git(repo, ["worktree", "unlock", locked.worktree]);
      await retry();
      expect(results(id)[locked.branch]).toBe("removed");
      expect(detail()).toBeUndefined();
      expect(results(id)[preview.branch]).toBe("removed");
      expect(results(id)[unmerged.branch]).toBe("kept not_merged");
      expect(fs.existsSync(preview.worktree)).toBe(false);
      expect(branchExists(preview.branch)).toBe(false);
      expect(branchExists(unmerged.branch)).toBe(true);
    } finally {
      await queue.dispose();
    }
  });

  it.each([
    { unit: "resolved by its merge into the head", name: `${HEAD}__preview`, before: "resolved" },
    { unit: "committed and resolved by this merge", name: "integration/preview", before: "committed" },
  ])("keeps the branch of a preview in use with its work unit $unit, and removes it as soon as a pass discards the preview", async ({ name, before }) => {
    const landed = lane("preview");
    git(repo, ["branch", "-m", landed.branch, name]);
    db.prepare("DELETE FROM work_units").run();
    registerUnit("unit", name, HEAD, before);
    const preview = await launchPreview({ root: previewPaths(name).root, branch: name, worktree: landed.worktree });

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const queue = new RequestQueue({ db, hookManager: createNoopHookManager() });
    const storage = (queue as unknown as { generatedStorage: GeneratedStorageMaintenance }).generatedStorage;
    try {
      const id = await merge(queue);
      await queue.drainFinalizers();
      await waitUntil(() => results(id)[HEAD] === "removed" && results(id)[name] !== "pending", "the removals");
      expect(results(id)[name]).toBe("kept preview_in_use");
      expect(db.prepare("SELECT state FROM work_units").get()).toEqual({ state: "resolved" });
      expect([branchExists(name), fs.existsSync(landed.worktree), preview.running()]).toEqual([true, true, true]);

      preview.idle(3 * 60 * 60_000);
      storage.enqueue();
      await waitUntil(() => results(id)[name] === "removed", "the branch to be removed");
      expect([branchExists(name), fs.existsSync(landed.worktree), fs.existsSync(preview.root), preview.running()]).toEqual([false, false, false, false]);
    } finally {
      await queue.dispose();
    }
  });

  it("keeps the branch and its unused preview in the default cache when the ledger is private", async () => {
    vi.stubEnv("MANDIBLE_PREVIEW_BASE_DIR", undefined);
    expectPrivatePaths(db.name, home);
    const landed = lane("preview");
    const preview = await launchPreview({ root: previewPaths(landed.branch).root, ...landed, idleMs: 3 * 60 * 60_000 });
    const metadata = () => fs.readFileSync(path.join(preview.root, "metadata.json"), "utf8");
    const before = metadata();
    const queue = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false });
    try {
      const id = await merge(queue);
      await queue.drainFinalizers();
      expect(results(id)).toEqual({ [HEAD]: "removed", [landed.branch]: "kept trash_refused" });
      await expect(trashBranch(db, { project: "removal-test", branch: landed.branch, reason: "merged", merged_into: "main", inferred: true }))
        .rejects.toMatchObject({ code: "preview_unsettled", message: expect.stringContaining("may not judge") });
      expect([branchExists(landed.branch), fs.existsSync(landed.worktree), preview.running(), metadata()]).toEqual([true, true, true, before]);
    } finally {
      await queue.dispose();
    }
  });

  it("retries a kept branch after a restart when something else discarded its preview", async () => {
    const landed = lane("preview");
    const preview = await launchPreview({ root: previewPaths(landed.branch).root, ...landed });
    const stopped = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false });
    const id = await merge(stopped);
    await stopped.drainFinalizers();
    expect(results(id)[landed.branch]).toBe("kept preview_in_use");
    await stopped.dispose();
    await withPreview(preview.root, entry => entry.discard());

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const restarted = new RequestQueue({ db, hookManager: createNoopHookManager() });
    try {
      await waitUntil(() => results(id)[landed.branch] === "removed", "the branch to be removed");
      expect(branchExists(landed.branch)).toBe(false);
    } finally {
      await restarted.dispose();
    }
  });

  it("removes at startup the pending branches of a merge finalized before a restart, with no periodic check", async () => {
    const child = lane("child");
    const stopped = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false });
    vi.spyOn(stopped as unknown as { removeBranches(): Promise<void> }, "removeBranches").mockResolvedValue();
    const id = await merge(stopped);
    await stopped.drainFinalizers();
    await stopped.dispose();
    expect(finalizerState(id)[REMOVE_MERGED_BRANCHES_STEP].state).toBe("done");
    expect(results(id)).toEqual({ [HEAD]: "pending", [child.branch]: "pending" });

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const restarted = new RequestQueue({ db, hookManager: createNoopHookManager() });
    try {
      await waitUntil(() => Object.values(results(id)).every(result => result === "removed"), "the startup removal");
      expect([branchExists(HEAD), branchExists(child.branch), fs.existsSync(child.worktree)]).toEqual([false, false, false]);
    } finally {
      await restarted.dispose();
    }
  });

  it("retries a refused branch 30 s and then 2 minutes later, then leaves it to the periodic check", async () => {
    const locked = lane("locked");
    git(repo, ["worktree", "lock", locked.worktree]);
    vi.mocked(trashBranch).mockClear();
    const attempts = () => vi.mocked(trashBranch).mock.calls.filter(([, input]) => input.branch === locked.branch).length;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const queue = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false });
    try {
      const id = await merge(queue);
      await queue.drainFinalizers();
      expect(results(id)[locked.branch]).toBe("kept trash_refused");
      expect(attempts()).toBe(1);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(attempts()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await waitUntil(() => attempts() === 2, "the first retry");
      await queue.drainFinalizers();
      await vi.advanceTimersByTimeAsync(120_000);
      await waitUntil(() => attempts() === 3, "the second retry");
      await queue.drainFinalizers();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      await queue.drainFinalizers();
      expect(attempts()).toBe(3);

      git(repo, ["worktree", "unlock", locked.worktree]);
      await (queue as unknown as { removeBranches(scope: "sweep"): Promise<void> }).removeBranches("sweep");
      expect(results(id)[locked.branch]).toBe("removed");
    } finally {
      await queue.dispose();
    }
  });

  it("removes on the 15-minute check the branches of a merge whose removal never started, and reports it", async () => {
    const child = lane("child");
    const events = recordDaemonEvents();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const queue = new RequestQueue({ db, hookManager: createNoopHookManager() });
    try {
      await (queue as unknown as { startupRecovery: Promise<void> }).startupRecovery;
      const runner = queue as unknown as { removeBranches(scope: unknown): Promise<void> };
      const removeBranches = runner.removeBranches.bind(queue);
      vi.spyOn(runner, "removeBranches").mockImplementation(scope => typeof scope === "object" ? Promise.resolve() : removeBranches(scope));
      const id = await merge(queue);
      await queue.drainFinalizers();
      expect(results(id)).toEqual({ [HEAD]: "pending", [child.branch]: "pending" });

      await vi.advanceTimersByTimeAsync(15 * 60_000);
      await waitUntil(() => Object.values(results(id)).every(result => result === "removed"), "the backstop removal");
      expect(backstopRecoveries(events)).toEqual([{ job: "branch_removal", request_id: id }]);
      expect(openDaemonIncident(db, "request-backstop/branch_removal")).toBeNull();
    } finally {
      await queue.dispose();
    }
  });

  it("removes the head and the resolved lanes registered beneath it, and no branch the merge merely contains", async () => {
    const sibling = "feature/sibling";
    const siblingWorktree = path.join(repo, "worktrees", "sibling");
    git(repo, ["worktree", "add", "-b", sibling, siblingWorktree, HEAD]);
    writeFile(siblingWorktree, "sibling.txt", "sibling\n");
    git(siblingWorktree, ["add", "."]);
    git(siblingWorktree, ["commit", "-m", sibling]);
    git(repo, ["branch", "-D", HEAD]);
    git(repo, ["branch", HEAD, sibling]);
    registerUnit("wu-sibling", sibling, "main", "open", "shared");
    registerUnit("wu-head", HEAD, sibling, "open", "shared");

    const outer = lane("outer", { merged: false });
    const nested = lane("nested", { parent: outer });
    git(repo, ["checkout", HEAD]);
    git(repo, ["merge", "--no-ff", "--no-edit", outer.branch]);
    git(repo, ["checkout", "main"]);
    const dirty = lane("dirty");
    writeFile(dirty.worktree, "draft.txt", "uncommitted\n");
    const held = lane("held");
    registerUnit("wu-held-open", held.branch, HEAD, "open");
    db.prepare("UPDATE work_units SET request_id = 'another-request' WHERE id = 'wu-held-open'").run();

    const fresh = (branch: string, base: string) => {
      const worktree = path.join(repo, "worktrees", branch.replaceAll("/", "__"));
      git(repo, ["worktree", "add", "-b", branch, worktree, base]);
      writeFile(worktree, "draft.txt", "uncommitted\n");
      return worktree;
    };
    const freshMain = fresh("feature/fresh", "main");
    const freshChild = fresh(`${HEAD}__fresh`, HEAD);
    registerUnit("wu-fresh", "feature/fresh", "main", "open");
    registerUnit("wu-fresh-child", `${HEAD}__fresh`, HEAD, "open");

    const queue = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false });
    try {
      const id = await merge(queue);
      await queue.drainFinalizers();
      expect(results(id)).toEqual({
        [HEAD]: "removed",
        [outer.branch]: "removed",
        [nested.branch]: "removed",
        [dirty.branch]: "kept uncommitted_changes",
        [held.branch]: "kept work_unit_open",
      });
      expect([HEAD, outer.branch, nested.branch].some(branchExists)).toBe(false);
      expect([sibling, "feature/fresh", `${HEAD}__fresh`, dirty.branch, held.branch].every(branchExists)).toBe(true);
      expect([siblingWorktree, freshMain, freshChild, held.worktree].every(fs.existsSync)).toBe(true);
      expect(fs.readFileSync(path.join(dirty.worktree, "draft.txt"), "utf8")).toBe("uncommitted\n");
      expect(fs.readFileSync(path.join(freshMain, "draft.txt"), "utf8")).toBe("uncommitted\n");
    } finally {
      await queue.dispose();
    }
  });

  it("resumes pending removals after a restart without losing branches removed before it", async () => {
    const first = lane("first");
    const second = lane("second");
    const id = await mergeStoppedBeforeRemoval();

    // The step had listed its candidates and removed the first lane when the daemon stopped.
    const listed: BranchRemovalOutput = { branches: [HEAD, first.branch, second.branch].map(branch => ({
      branch, result: "pending" as const, reason: null, worktree_path: null,
    })) };
    const state = finalizerState(id);
    state[REMOVE_MERGED_BRANCHES_STEP] = { ...state[REMOVE_MERGED_BRANCHES_STEP], output: listed };
    db.prepare("UPDATE requests SET merge_finalizer_state = ? WHERE id = ?").run(JSON.stringify(state), id);
    git(repo, ["worktree", "remove", "--force", first.worktree]);
    git(repo, ["branch", "-D", first.branch]);

    const restarted = new RequestQueue({ db, hookManager: createNoopHookManager() });
    try {
      await waitUntil(() => Object.values(results(id)).every(result => result !== "pending"), "the runner to remove the pending branches");
      expect(results(id)).toEqual({ [HEAD]: "removed", [first.branch]: "removed", [second.branch]: "removed" });
      expect(fs.existsSync(second.worktree)).toBe(false);
    } finally {
      await restarted.dispose();
    }
  });

  it("removes a branch kept as trash_refused whose earlier removal was left unfinished", async () => {
    const stranded = lane("stranded");
    fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), "notes.local\n");
    writeFile(stranded.worktree, "notes.local", "kept notes\n");
    const hooks = path.join(home, "hooks");
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "reference-transaction"),
      `#!/bin/sh\n[ "$1" = prepared ] && grep -q " refs/heads/${stranded.branch}$" && exit 1\nexit 0\n`, { mode: 0o755 });
    git(repo, ["config", "core.hooksPath", hooks]);
    await expect(trashBranch(db, { project: "removal-test", branch: stranded.branch, reason: "merged", merged_into: HEAD }))
      .rejects.toMatchObject({ code: "remove_failed" });
    git(repo, ["config", "--unset", "core.hooksPath"]);
    expect(db.prepare("SELECT state FROM trash_entries").all()).toEqual([{ state: "remove_failed" }]);

    const id = await mergeStoppedBeforeRemoval();
    const state = finalizerState(id);
    const output: BranchRemovalOutput = { branches: [
      { branch: HEAD, result: "pending", reason: null, worktree_path: null },
      { branch: stranded.branch, result: "kept", reason: "trash_refused", detail: "branch already has a live trash entry", worktree_path: stranded.worktree },
    ] };
    state[REMOVE_MERGED_BRANCHES_STEP] = { ...state[REMOVE_MERGED_BRANCHES_STEP], output };
    db.prepare("UPDATE requests SET merge_finalizer_state = ? WHERE id = ?").run(JSON.stringify(state), id);

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const restarted = new RequestQueue({ db, hookManager: createNoopHookManager() });
    try {
      await waitUntil(() => results(id)[stranded.branch] === "trashed", "the stranded branch to be removed");
      expect(branchExists(stranded.branch)).toBe(false);
      expect(db.prepare("SELECT state, json_extract(outcome_json, '$.branch_removed') AS removed FROM trash_entries").all())
        .toEqual([{ state: "active", removed: 1 }]);
    } finally {
      await restarted.dispose();
    }
  });

  it("removes and retries nothing from a preview instance's copy of the ledger", async () => {
    const child = lane("child");
    const id = await mergeStoppedBeforeRemoval();
    const preview = new RequestQueue({ db, hookManager: createNoopHookManager(), allowExternalEffects: false });
    try {
      const finalizers = (preview as unknown as { finalizerQueue: { enqueue(id: string): boolean } }).finalizerQueue;
      expect(finalizers.enqueue(id)).toBe(true);
      await preview.drainFinalizers();
      expect(finalizerState(id)[REMOVE_MERGED_BRANCHES_STEP]).toMatchObject({ state: "pending", error: expect.stringContaining("copied request preview") });

      const kept: BranchRemovalOutput = { branches: [HEAD, child.branch].map(branch => ({
        branch, result: "kept" as const, reason: "preview_in_use" as const, worktree_path: null,
      })) };
      const state = finalizerState(id);
      state[REMOVE_MERGED_BRANCHES_STEP] = { state: "done", attempts: 1, at: 0, output: kept } as never;
      db.prepare("UPDATE requests SET merge_finalizer_state = ?, merge_finalized_at = 1 WHERE id = ?").run(JSON.stringify(state), id);
      await (preview as unknown as { removeBranches(scope: "sweep"): Promise<void> }).removeBranches("sweep");
      expect(results(id)).toEqual({ [HEAD]: "kept preview_in_use", [child.branch]: "kept preview_in_use" });
      expect(branchExists(HEAD) && branchExists(child.branch) && fs.existsSync(child.worktree)).toBe(true);
    } finally {
      await preview.dispose();
    }
  });

  it("finalizes a merge in one repository while a removal in another is held", async () => {
    lane("held");
    const other = fs.realpathSync(createRequestCheckRepo());
    addProject(db, { project_key: "other-test", display_name: "Other Test" }, 3);
    addOrUpdateCheckout(db, "other-test", { root: other, name: "other", default_branch: "main" }, 4);
    registerWorkRepo(db, other);
    git(other, ["checkout", "-b", HEAD, "main"]);
    writeFile(other, "other.txt", "other\n");
    git(other, ["add", "."]);
    git(other, ["commit", "-m", HEAD]);
    git(other, ["checkout", "main"]);

    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const trash = vi.mocked(trashBranch);
    const real = trash.getMockImplementation()!;
    trash.mockImplementation(async (database, input) => {
      if (input.checkout_root === repo) await held;
      return real(database, input);
    });

    const queue = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false });
    try {
      const blocked = await merge(queue);
      await waitUntil(() => trash.mock.calls.some(([, input]) => input.checkout_root === repo), "the first removal to start");
      const report = createOutcomeReporter(db)(blocked)!;
      expect(queue.getRequestExact(blocked)?.merge_finalized_at).toEqual(expect.any(Number));
      expect(report.steps.filter(step => step.kind === "finalizer").every(step => step.state === "done")).toBe(true);
      expect(report.steps.filter(step => step.kind === "branch_removal").map(step => step.state)).toEqual(["pending", "pending"]);

      const landed = await merge(queue, { root: other, project: "other-test" });
      await waitUntil(() => queue.getRequestExact(landed)?.merge_finalized_at, "the other repository's merge to finalize");
      expect(finalizerState(landed).revalidate_pending?.state).toBe("done");
      await waitUntil(() => results(landed)[HEAD] === "removed", "the other repository's branch to be removed");
      expect(Object.values(results(blocked))).toEqual(["pending", "pending"]);

      release();
      await queue.drainFinalizers();
      expect(Object.values(results(blocked))).toEqual(["removed", "removed"]);
    } finally {
      release();
      await queue.dispose();
    }
  });

  it("lets a self-merge restart wait for the removal in hand, then stops the runner", async () => {
    lane("first");
    lane("second");
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const trash = vi.mocked(trashBranch);
    const real = trash.getMockImplementation()!;
    let calls = 0;
    trash.mockImplementation(async (database, input) => {
      calls += 1;
      if (calls === 1) await held;
      return real(database, input);
    });

    let restarted = 0;
    const queue = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false, restartFn: () => { restarted += 1; } });
    try {
      const id = await merge(queue);
      await waitUntil(() => calls === 1, "the first removal to start");
      const drain = (queue as unknown as { drainAndRestart(id: string): Promise<void> }).drainAndRestart("self");
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(restarted).toBe(0);
      release();
      await drain;
      expect(restarted).toBe(1);
      expect(calls).toBe(1);
      expect(Object.values(results(id)).filter(result => result === "pending")).toHaveLength(2);
    } finally {
      release();
      await queue.dispose();
    }
  });

  it("fails a merge's branches only after sweeps miss its checkout, and removes them once it returns", async () => {
    lane("child");
    const queue = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false });
    type Runner = { removeBranches(scope: { merge: unknown } | "sweep"): Promise<void> };
    const runner = queue as unknown as Runner;
    try {
      const held = vi.spyOn(runner, "removeBranches").mockResolvedValue();
      const id = await merge(queue);
      await queue.drainFinalizers();
      held.mockRestore();
      expect(results(id)).toEqual({ [HEAD]: "pending", "feature/lane-child": "pending" });
      const removal = () => createOutcomeReporter(db)(id)!.steps.filter(step => step.kind === "branch_removal")
        .map(step => ({ state: step.state, detail: "detail" in step ? step.detail : undefined }));

      const away = `${repo}.away`;
      fs.renameSync(repo, away);
      for (let kick = 0; kick < 5; kick++) await runner.removeBranches({ merge: queue.getRequestExact(id) });
      await runner.removeBranches("sweep");
      await runner.removeBranches("sweep");
      expect(Object.values(results(id))).toEqual(["pending", "pending"]);
      await runner.removeBranches("sweep");
      const gone = { state: "failed", detail: `checkout ${repo} no longer exists` };
      expect(removal()).toEqual([gone, gone]);
      const settled = finalizerState(id)[REMOVE_MERGED_BRANCHES_STEP];
      await runner.removeBranches("sweep");
      expect(finalizerState(id)[REMOVE_MERGED_BRANCHES_STEP]).toEqual(settled);

      fs.renameSync(away, repo);
      await runner.removeBranches("sweep");
      expect(results(id)).toEqual({ [HEAD]: "removed", "feature/lane-child": "removed" });
      expect(branchExists(HEAD)).toBe(false);
    } finally {
      await queue.dispose();
    }
  });
});
