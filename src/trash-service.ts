import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

import type { Db } from "./db.js";
import { getDaemonLogger } from "./daemon-log.js";
import { protectedBranchNames } from "./protected-branches.js";
import { listProjects, resolveProjectRef, resolveProjectRefAsync, type RegistryCheckout, type RegistryProject } from "./ledger/project-registry.js";
import { withRepoMaintenancePaused } from "./repo-maintenance.js";
import { sweepStaged, withStagedRemoval } from "./staged-deletion.js";
import { isPreservedAppWorktreePath } from "./worktree-preservation.js";
import { peekPreview, previewPaths, previewServesBranch, withPreviewLifecycle } from "../scripts/preview-custody.mjs";
import { discardBranchPreview } from "./branch-preview.js";
import { parseJsonObject } from "./row-coerce.js";
import { mutateWorkUnit } from "./work-unit-history.js";
import {
  classifyIgnored,
  ignoredStatusPaths,
  readIgnoredPolicy,
  type IgnoredFile,
} from "./trash-ignored.js";
import { attribute } from "./main-thread-work.js";

export const TRASH_RETENTION_POLICY = "trash-retention.v1";
export const DEFAULT_TRASH_RETENTION_DAYS = 30;

export type TrashReason = "superseded" | "merged" | "abandoned" | "manual";
export type TrashState =
  | "active"
  | "remove_failed"
  | "restored"
  | "expired"
  | "restore_failed"
  | "gc_pending"
  | "gc_failed";

export interface TrashEntry {
  id: string;
  project_id: string;
  project_key: string;
  checkout_id: string;
  repo_root: string;
  branch: string;
  issue_refs: string[];
  reason: TrashReason;
  actor: string;
  snapshot_ref: string;
  snapshot_oid: string;
  original_oid: string;
  retention_policy: typeof TRASH_RETENTION_POLICY;
  retention_days: number;
  state: TrashState;
  created_at: number;
  expires_at: number;
  restored_at: number | null;
  expired_at: number | null;
  last_error: string | null;
  outcome: Record<string, unknown>;
}

export interface TrashCreateInput {
  project: string;
  branch: string;
  reason: TrashReason;
  actor?: string;
  issue_refs?: string[];
  checkout_root?: string;
  retention_days?: number;
  merged_into?: string;
  /**
   * The removal was inferred rather than asked for by the branch's name, so a
   * preview that the retention function keeps holds the branch. Otherwise the
   * branch's preview is discarded with it.
   */
  inferred?: boolean;
  /**
   * The branch is a registered delivery of a merge into `merged_into`, so a
   * tip the target contains proves it merged even with no commits of its own.
   */
  delivered?: boolean;
}

export interface TrashRestoreInput {
  worktree_path?: string;
  actor?: string;
}

export class TrashServiceError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 400,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "TrashServiceError";
  }
}

interface TrashRow {
  id: string;
  project_id: string;
  project_key: string;
  checkout_id: string;
  repo_root: string;
  branch: string;
  issue_refs_json: string;
  reason: TrashReason;
  actor: string;
  snapshot_ref: string;
  snapshot_oid: string;
  original_oid: string;
  retention_policy: typeof TRASH_RETENTION_POLICY;
  retention_days: number;
  state: TrashState;
  created_at: number;
  expires_at: number;
  restored_at: number | null;
  expired_at: number | null;
  last_error: string | null;
  outcome_json: string;
}

interface GitWorktree {
  path: string;
  branch: string | null;
}

/**
 * Ignored files kept in trash custody. They live in a parentless commit under
 * their own ref, separate from the tracked snapshot, because restore makes the
 * snapshot commit the branch tip and ignored bytes must never enter the branch.
 */
export interface IgnoredCustody {
  kept: number;
  skipped: number;
  refused: number;
  kept_bytes: number;
  limit_bytes: number | null;
  kept_paths: string[];
  kept_paths_truncated: boolean;
  ref: string | null;
  oid: string | null;
}

export interface TrashCreateOutcome {
  worktree_removed: boolean;
  branch_removed: boolean;
  worktree_path: string | null;
  merge_evidence: MergeEvidence | null;
  ignored: IgnoredCustody;
  /** Units a superseded or abandoned trash abandoned; restore puts each back to `prior_state`. */
  abandoned_units: AbandonedUnit[];
}

export interface AbandonedUnit {
  id: string;
  prior_state: "open" | "committed";
}

/** Trash reasons that close the branch's lane, so its unfinished work units end with it. */
const LANE_CLOSING_REASONS: ReadonlySet<TrashReason> = new Set(["superseded", "abandoned"]);

const IGNORED_PATH_REPORT_LIMIT = 50;
const TRASH_IDENTITY = {
  GIT_AUTHOR_NAME: "Mandible Trash",
  GIT_AUTHOR_EMAIL: "trash@mandible.local",
  GIT_COMMITTER_NAME: "Mandible Trash",
  GIT_COMMITTER_EMAIL: "trash@mandible.local",
};

function ignoredCustodyRef(entryId: string): string {
  return `refs/mandible/trash-ignored/${entryId}`;
}

/** One finished Git run. */
type GitRun = { error?: Error; status: number | null; stdout: Buffer; stderr: string };

function gitEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...process.env, GIT_OPTIONAL_LOCKS: "0", ...env };
}

/** Run Git off the event loop. Every trash operation runs in the daemon, so none may wait on Git synchronously. */
function runGit(cwd: string, args: string[], options: { env?: NodeJS.ProcessEnv; input?: string } = {}): Promise<GitRun> {
  return new Promise((resolve) => {
    const child = execFile("git", args, {
      cwd, encoding: "buffer", env: gitEnv(options.env), maxBuffer: 1024 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      const code = (error as { code?: unknown } | null)?.code;
      resolve({
        error: error && typeof code !== "number" ? error : undefined,
        status: typeof code === "number" ? code : error ? null : 0,
        stdout,
        stderr: stderr.toString("utf8"),
      });
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input ?? "");
  });
}

async function git(
  cwd: string,
  args: string[],
  options: { allowFailure?: boolean; env?: NodeJS.ProcessEnv; input?: string } = {},
): Promise<string> {
  const result = await runGit(cwd, args, options);
  if (result.error) {
    throw new TrashServiceError(result.error.message, "git_unavailable", 500);
  }
  const stdout = result.stdout.toString("utf8");
  if (result.status !== 0) {
    if (options.allowFailure) return "";
    const message = (result.stderr || stdout || `git exited ${result.status}`).trim();
    throw new TrashServiceError(message, "git_failed", 409, { args });
  }
  return stdout.trim();
}

const projectMutations = new Map<string, Promise<unknown>>();

/**
 * Run a project's trash mutations one at a time. Each checks state, then runs
 * Git, then records the result; serializing them keeps that sequence atomic
 * with respect to every other create, restore and GC step in the project,
 * while other projects' mutations proceed.
 */
function serializedInProject<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
  const result = (projectMutations.get(projectId) ?? Promise.resolve()).then(operation);
  const tail = result.then(() => undefined, () => undefined);
  projectMutations.set(projectId, tail);
  void tail.then(() => {
    if (projectMutations.get(projectId) === tail) projectMutations.delete(projectId);
  });
  return result;
}

async function parseWorktrees(repoRoot: string): Promise<GitWorktree[]> {
  const raw = await git(repoRoot, ["worktree", "list", "--porcelain", "-z"]);
  const records = raw.split("\0\0").filter(Boolean);
  return records.map((record) => {
    let worktreePath = "";
    let branch: string | null = null;
    for (const field of record.split("\0")) {
      if (field.startsWith("worktree ")) worktreePath = field.slice("worktree ".length);
      if (field.startsWith("branch refs/heads/")) branch = field.slice("branch refs/heads/".length);
    }
    return { path: worktreePath, branch };
  }).filter((entry) => entry.path !== "");
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function validateNewWorktreePath(repoRoot: string, requested: string): string {
  const requestedPath = path.resolve(requested);
  if (fs.existsSync(requestedPath)) {
    throw new TrashServiceError("worktree_path must not already exist", "worktree_path_exists", 409);
  }

  let existingParent = path.dirname(requestedPath);
  while (!fs.existsSync(existingParent)) {
    const next = path.dirname(existingParent);
    if (next === existingParent) break;
    existingParent = next;
  }
  let realRepoRoot: string;
  let realParent: string;
  try {
    realRepoRoot = fs.realpathSync(repoRoot);
    realParent = fs.realpathSync(existingParent);
  } catch {
    throw new TrashServiceError(
      "worktree_path parent cannot be resolved safely",
      "invalid_worktree_path",
      409,
    );
  }
  if (realParent !== realRepoRoot && !isInside(realRepoRoot, realParent)) {
    throw new TrashServiceError(
      "worktree_path must remain inside the registered checkout after resolving symlinks",
      "invalid_worktree_path",
      409,
    );
  }
  return requestedPath;
}

async function validateBranch(repoRoot: string, branch: string): Promise<string> {
  const value = branch.trim();
  if (!value || value.startsWith("refs/") || value === "HEAD") {
    throw new TrashServiceError("branch must be a normal local branch name", "invalid_branch");
  }
  await git(repoRoot, ["check-ref-format", "--branch", value]);
  return value;
}

async function resolveProject(db: Db, ref: string): Promise<RegistryProject> {
  const result = await resolveProjectRefAsync(db, ref);
  if ((!result.ok && result.reason === "ambiguous")) {
    throw new TrashServiceError(`ambiguous project ref: ${ref}`, "ambiguous_project", 409, {
      candidates: result.candidates ?? [],
    });
  }
  if (!result.ok) {
    throw new TrashServiceError(`project not found: ${ref}`, "project_not_found", 404);
  }
  if (result.matched_by === "work_repo_id") {
    throw new TrashServiceError(
      "path-derived work_repo_id cannot authorize trash custody; use a canonical project ref",
      "noncanonical_project_ref",
      409,
      { matched_by: result.matched_by },
    );
  }
  return result.project;
}

async function branchOid(repoRoot: string, branch: string): Promise<string | null> {
  const ref = `refs/heads/${branch}`;
  return await git(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], {
    allowFailure: true,
  }) || null;
}

/**
 * The checkout a removal acts in: the one named, or else the only checkout
 * where the branch exists or that holds an unfinished removal of it. An
 * unfinished removal finishes in its own checkout even after its branch is gone.
 */
async function chooseCheckout(
  project: RegistryProject,
  branch: string,
  checkoutRoot: string | undefined,
  unfinishedIn: ReadonlySet<string>,
): Promise<RegistryCheckout> {
  if (checkoutRoot) {
    const normalized = path.resolve(checkoutRoot);
    const checkout = project.checkouts.find((candidate) => path.resolve(candidate.root) === normalized);
    if (!checkout) {
      throw new TrashServiceError(
        "checkout_root is not registered to the canonical project",
        "checkout_not_registered",
        409,
      );
    }
    if (!unfinishedIn.has(checkout.id) && (!fs.existsSync(checkout.root) || !await branchOid(checkout.root, branch))) {
      throw new TrashServiceError("branch is not present in the selected checkout", "branch_not_found", 404);
    }
    return checkout;
  }

  const present = await Promise.all(project.checkouts.map(
    async (checkout) => unfinishedIn.has(checkout.id) || fs.existsSync(checkout.root) && await branchOid(checkout.root, branch) !== null,
  ));
  const candidates = project.checkouts.filter((_checkout, index) => present[index]);
  if (candidates.length === 0) {
    throw new TrashServiceError("branch not found in a registered project checkout", "branch_not_found", 404);
  }
  if (candidates.length > 1) {
    throw new TrashServiceError(
      "branch exists in multiple registered checkouts; checkout_root is required",
      "ambiguous_checkout",
      409,
      { roots: candidates.map((checkout) => checkout.root) },
    );
  }
  return candidates[0];
}

async function indexGitlinks(cwd: string, env?: NodeJS.ProcessEnv): Promise<Map<string, string>> {
  const output = await git(cwd, ["ls-files", "--stage", "-z"], { env });
  const gitlinks = new Map<string, string>();
  for (const record of output.split("\0")) {
    const match = record.match(/^160000 ([0-9a-f]+) [0-3]\t([\s\S]+)$/);
    if (match) gitlinks.set(match[2], match[1]);
  }
  return gitlinks;
}

async function commitGitlinks(cwd: string, commitOid: string): Promise<Map<string, string>> {
  const output = await git(cwd, ["ls-tree", "-r", "-z", commitOid]);
  const gitlinks = new Map<string, string>();
  for (const record of output.split("\0")) {
    const match = record.match(/^160000 commit ([0-9a-f]+)\t([\s\S]+)$/);
    if (match) gitlinks.set(match[2], match[1]);
  }
  return gitlinks;
}

async function assertTrackedGitlinksClean(worktreePath: string, gitlinks: Map<string, string>): Promise<void> {
  for (const relativePath of gitlinks.keys()) {
    const nestedPath = path.join(worktreePath, relativePath);
    if (!fs.existsSync(path.join(nestedPath, ".git"))) continue;
    const result = await runGit(nestedPath, ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"]);
    if (result.status !== 0) {
      throw new TrashServiceError(
        `cannot inspect nested repository before trashing: ${relativePath}`,
        "nested_repository_unknown",
        409,
        { path: relativePath },
      );
    }
    if (result.stdout.toString("utf8").trim()) {
      throw new TrashServiceError(
        `dirty submodule cannot be snapshotted losslessly: ${relativePath}`,
        "dirty_submodule",
        409,
        { path: relativePath },
      );
    }
  }
}

async function captureWorktreeTree(
  worktreePath: string,
  originalOid: string,
  entryId: string,
): Promise<{ dirty: boolean; tree: string }> {
  const status = await git(worktreePath, [
    "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none",
  ]);
  if (!status) {
    return { dirty: false, tree: await git(worktreePath, ["rev-parse", `${originalOid}^{tree}`]) };
  }

  const indexPath = path.join(os.tmpdir(), `mandible-trash-index-${entryId}`);
  const env = { GIT_INDEX_FILE: indexPath };
  try {
    const originalGitlinks = await commitGitlinks(worktreePath, originalOid);
    await assertTrackedGitlinksClean(worktreePath, originalGitlinks);
    await git(worktreePath, ["read-tree", originalOid], { env });
    await git(worktreePath, ["add", "-A", "--", "."], { env });
    const capturedGitlinks = await indexGitlinks(worktreePath, env);
    const embedded = [...capturedGitlinks.keys()].filter((candidate) => !originalGitlinks.has(candidate));
    if (embedded.length > 0) {
      throw new TrashServiceError(
        `embedded repositories cannot be snapshotted losslessly: ${embedded.join(", ")}`,
        "embedded_repository",
        409,
        { paths: embedded },
      );
    }
    const advanced = [...capturedGitlinks].flatMap(([gitlinkPath, capturedOid]) => {
      const originalGitlinkOid = originalGitlinks.get(gitlinkPath);
      return originalGitlinkOid && originalGitlinkOid !== capturedOid
        ? [{ path: gitlinkPath, original_oid: originalGitlinkOid, captured_oid: capturedOid }]
        : [];
    });
    if (advanced.length > 0) {
      throw new TrashServiceError(
        `advanced tracked gitlinks cannot be snapshotted losslessly: ${advanced.map((item) => item.path).join(", ")}`,
        "advanced_gitlink",
        409,
        { gitlinks: advanced },
      );
    }
    const tree = await git(worktreePath, ["write-tree"], { env });
    return { dirty: true, tree };
  } finally {
    fs.rmSync(indexPath, { force: true });
    fs.rmSync(`${indexPath}.lock`, { force: true });
  }
}

interface IgnoredPlan {
  kept: IgnoredFile[];
  skipped: number;
  keptBytes: number;
  limitBytes: number;
}

const NO_WORKTREE_IGNORED: IgnoredCustody = {
  kept: 0,
  skipped: 0,
  refused: 0,
  kept_bytes: 0,
  limit_bytes: null,
  kept_paths: [],
  kept_paths_truncated: false,
  ref: null,
  oid: null,
};

/**
 * Decide, before anything is removed, which ignored files trash must keep.
 * Refuses the whole removal when the unique ignored bytes exceed the limit or
 * cannot be stored in Git, so the worktree stays untouched.
 */
async function planIgnored(repoRoot: string, worktreePath: string): Promise<IgnoredPlan> {
  const policyResult = readIgnoredPolicy(repoRoot);
  if (!policyResult.ok) {
    throw new TrashServiceError(
      `invalid [trash.ignored] config in ${policyResult.source}: ${policyResult.error}`,
      "invalid_repo_config",
      409,
      { source: policyResult.source },
    );
  }
  const { policy } = policyResult;
  const status = await git(worktreePath, [
    "status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=normal",
    "--ignore-submodules=none",
  ]);
  const classification = classifyIgnored(worktreePath, ignoredStatusPaths(status), policy);
  const overLimit = classification.keptBytes > policy.maxPreservedBytes;
  if (overLimit || classification.unpreservable.length > 0) {
    const largest = [...classification.kept].sort((left, right) => right.bytes - left.bytes);
    const refused = classification.kept.length + classification.unpreservable.length;
    const reasons = [
      ...(overLimit
        ? [`${classification.kept.length} ignored files total ${classification.keptBytes} bytes, over the ${policy.maxPreservedBytes}-byte limit`]
        : []),
      ...(classification.unpreservable.length > 0
        ? [`${classification.unpreservable.length} ignored entries cannot be stored in Git`]
        : []),
    ];
    throw new TrashServiceError(
      `refusing to remove worktree with unpreserved ignored files: ${reasons.join("; ")}. Nothing was removed.`,
      "ignored_files_refused",
      409,
      {
        outcome: { worktree_removed: false, branch_removed: false, worktree_path: worktreePath },
        ignored: {
          kept: 0,
          skipped: classification.skipped,
          refused,
          total_bytes: classification.keptBytes,
          limit_bytes: policy.maxPreservedBytes,
          files: largest.slice(0, IGNORED_PATH_REPORT_LIMIT)
            .map((file) => ({ path: file.path, bytes: file.bytes })),
          files_truncated: largest.length > IGNORED_PATH_REPORT_LIMIT,
          unpreservable: classification.unpreservable.slice(0, IGNORED_PATH_REPORT_LIMIT),
          config_source: policyResult.source,
        },
      },
    );
  }
  return {
    kept: classification.kept,
    skipped: classification.skipped,
    keptBytes: classification.keptBytes,
    limitBytes: policy.maxPreservedBytes,
  };
}

async function captureIgnored(worktreePath: string, kept: readonly IgnoredFile[], entryId: string): Promise<string | null> {
  if (kept.length === 0) return null;
  const oids = (await git(worktreePath, ["hash-object", "-w", "--no-filters", "--stdin-paths"], {
    input: `${kept.map((file) => file.path).join("\n")}\n`,
  })).split("\n");
  if (oids.length !== kept.length) {
    throw new TrashServiceError("git hash-object returned an unexpected object count", "git_failed", 500);
  }
  const indexPath = path.join(os.tmpdir(), `mandible-trash-ignored-index-${entryId}`);
  const env = { GIT_INDEX_FILE: indexPath };
  try {
    const records = kept.map((file, index) => `${file.executable ? "100755" : "100644"} ${oids[index]}\t${file.path}\0`);
    await git(worktreePath, ["update-index", "--add", "-z", "--index-info"], { env, input: records.join("") });
    const tree = await git(worktreePath, ["write-tree"], { env });
    return await git(worktreePath, ["commit-tree", tree], {
      env: TRASH_IDENTITY,
      input: "Mandible trash ignored files\n",
    });
  } finally {
    fs.rmSync(indexPath, { force: true });
    fs.rmSync(`${indexPath}.lock`, { force: true });
  }
}

function ignoredCustody(plan: IgnoredPlan, ref: string | null, oid: string | null): IgnoredCustody {
  return {
    kept: plan.kept.length,
    skipped: plan.skipped,
    refused: 0,
    kept_bytes: plan.keptBytes,
    limit_bytes: plan.limitBytes,
    kept_paths: plan.kept.slice(0, IGNORED_PATH_REPORT_LIMIT).map((file) => file.path),
    kept_paths_truncated: plan.kept.length > IGNORED_PATH_REPORT_LIMIT,
    ref,
    oid,
  };
}

interface RecordedIgnoredCustody {
  ref: string;
  oid: string;
}

function recordedIgnoredCustody(entry: TrashEntry): RecordedIgnoredCustody | null {
  const ignored = entry.outcome.ignored;
  if (!ignored || typeof ignored !== "object") return null;
  const { ref, oid } = ignored as Partial<IgnoredCustody>;
  return typeof ref === "string" && typeof oid === "string" ? { ref, oid } : null;
}

async function readBlobs(repoRoot: string, oids: readonly string[]): Promise<Buffer[]> {
  if (oids.length === 0) return [];
  const result = await runGit(repoRoot, ["cat-file", "--batch"], { input: `${oids.join("\n")}\n` });
  if (result.error || result.status !== 0) {
    throw new TrashServiceError(
      `cannot read ignored-file custody: ${result.error?.message ?? result.stderr.trim()}`,
      "ignored_custody_unreadable",
      409,
    );
  }
  const output = result.stdout;
  const blobs: Buffer[] = [];
  let offset = 0;
  for (const oid of oids) {
    const headerEnd = output.indexOf(0x0a, offset);
    const header = output.subarray(offset, headerEnd).toString("utf8").split(" ");
    if (header[0] !== oid || header[1] !== "blob") {
      throw new TrashServiceError(`ignored-file custody object is missing: ${oid}`, "ignored_custody_unreadable", 409);
    }
    const size = Number(header[2]);
    blobs.push(output.subarray(headerEnd + 1, headerEnd + 1 + size));
    offset = headerEnd + 1 + size + 1;
  }
  return blobs;
}

/**
 * Write kept ignored files back into a worktree as untracked files, byte for
 * byte, without touching its index. A path that already exists is left alone
 * and counted, so a partially removed worktree can be refilled.
 */
async function materializeIgnored(
  repoRoot: string,
  custody: RecordedIgnoredCustody,
  worktreePath: string,
): Promise<{ restored: number; present: number }> {
  const probe = await probeExactRef(repoRoot, custody.ref);
  if (probe.status !== "present" || probe.oid !== custody.oid) {
    throw new TrashServiceError(
      "ignored-file custody ref is missing or no longer matches its record",
      "ignored_custody_mismatch",
      409,
      { ref: custody.ref },
    );
  }
  const realWorktree = fs.realpathSync(worktreePath);
  const files = (await git(repoRoot, ["ls-tree", "-r", "-z", custody.oid])).split("\0").filter(Boolean)
    .map((record) => {
      const match = record.match(/^(\d+) blob ([0-9a-f]+)\t([\s\S]+)$/);
      if (!match) {
        throw new TrashServiceError("ignored-file custody holds a non-file entry", "ignored_custody_unreadable", 409);
      }
      return { mode: match[1], oid: match[2], path: match[3] };
    });
  const missing = files.filter((file) => {
    try {
      fs.lstatSync(path.join(realWorktree, file.path));
      return false;
    } catch {
      return true;
    }
  });
  const blobs = await readBlobs(repoRoot, missing.map((file) => file.oid));
  missing.forEach((file, index) => {
    const target = path.join(realWorktree, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const realParent = fs.realpathSync(path.dirname(target));
    if (realParent !== realWorktree && !isInside(realWorktree, realParent)) {
      throw new TrashServiceError(
        `ignored file would be written outside the worktree: ${file.path}`,
        "invalid_worktree_path",
        409,
      );
    }
    fs.writeFileSync(target, blobs[index], { flag: "wx", mode: file.mode === "100755" ? 0o755 : 0o644 });
  });
  return { restored: missing.length, present: files.length - missing.length };
}

async function deleteIgnoredRef(repoRoot: string, entryId: string): Promise<void> {
  const ref = ignoredCustodyRef(entryId);
  const probe = await probeExactRef(repoRoot, ref);
  if (probe.status === "unknown") {
    throw new TrashServiceError(`cannot inspect ignored-file custody ref: ${probe.error}`, "snapshot_probe_unknown", 409);
  }
  if (probe.status === "present") await git(repoRoot, ["update-ref", "-d", ref, probe.oid]);
}

function linkedIssueRefs(db: Db, projectId: string, branch: string, explicit: string[]): string[] {
  const rows = db.prepare(
    `SELECT DISTINCT COALESCE(NULLIF(i.short_id, ''), i.id) AS issue_ref
       FROM ledger_issues i
       LEFT JOIN issue_branches b ON b.issue_id = i.id
       LEFT JOIN work_units w ON w.ledger_issue_id = i.id
      WHERE i.project_id = ? AND (b.branch = ? OR w.branch = ?)
      ORDER BY issue_ref`,
  ).all(projectId, branch, branch) as Array<{ issue_ref: string }>;
  return [...new Set([...explicit.map((value) => value.trim()).filter(Boolean), ...rows.map((row) => row.issue_ref)])]
    .sort();
}


/**
 * Issue 75ae810 — a superseded or abandoned trash is the explicit proof the
 * work-unit reconciler lacks while the trashing agent is the unit's live
 * holder: abandon the project's open and committed units on the removed
 * branch. Request-bound units belong to the request lifecycle and are left alone.
 */
function abandonBranchUnits(
  db: Db,
  projectId: string,
  branch: string,
  reason: TrashReason,
  description: string,
): AbandonedUnit[] {
  if (!LANE_CLOSING_REASONS.has(reason)) return [];
  const rows = db.prepare(
    `SELECT id, state, repo_id FROM work_units
      WHERE branch = ? AND state IN ('open', 'committed') AND request_id IS NULL
      ORDER BY id`,
  ).all(branch) as Array<{ id: string; state: AbandonedUnit["prior_state"]; repo_id: string }>;
  const abandon = db.prepare(
    "UPDATE work_units SET state = 'abandoned' WHERE id = ? AND state = ? AND request_id IS NULL",
  );
  const abandoned: AbandonedUnit[] = [];
  for (const row of rows) {
    const owner = resolveProjectRef(db, row.repo_id);
    if (!owner.ok || owner.project.id !== projectId) continue;
    const changed = mutateWorkUnit(db, row.id, () => abandon.run(row.id, row.state), null, { reason: description });
    if (changed.changes > 0) abandoned.push({ id: row.id, prior_state: row.state });
  }
  return abandoned;
}

/** Put back each unit the entry's trash abandoned, if nothing has moved it since. */
function reinstateAbandonedUnits(db: Db, entry: TrashEntry, actor: string): string[] {
  const recorded = (entry.outcome.abandoned_units ?? []) as AbandonedUnit[];
  const reinstate = db.prepare("UPDATE work_units SET state = ? WHERE id = ? AND state = 'abandoned'");
  return recorded.filter((unit) => mutateWorkUnit(db, unit.id, () => reinstate.run(unit.prior_state, unit.id), null,
    { reason: `restored from trash entry ${entry.id} by ${actor}` }).changes > 0).map((unit) => unit.id);
}

function mapRow(row: TrashRow): TrashEntry {
  const { issue_refs_json: issueRefsJson, outcome_json: outcomeJson, ...entry } = row;
  return {
    ...entry,
    issue_refs: JSON.parse(issueRefsJson) as string[],
    outcome: parseJsonObject(outcomeJson),
  };
}

const SELECT_ENTRY = `SELECT t.*, p.project_key
  FROM trash_entries t
  JOIN ledger_projects p ON p.id = t.project_id`;

function getEntry(db: Db, id: string): TrashEntry {
  const row = db.prepare(`${SELECT_ENTRY} WHERE t.id = ?`).get(id) as TrashRow | undefined;
  if (!row) throw new TrashServiceError(`trash entry not found: ${id}`, "trash_not_found", 404);
  return mapRow(row);
}

export async function listTrashEntries(
  db: Db,
  filters: { project?: string; state?: TrashState } = {},
): Promise<TrashEntry[]> {
  const where: string[] = [];
  const values: unknown[] = [];
  if (filters.project) {
    where.push("t.project_id = ?");
    values.push((await resolveProject(db, filters.project)).id);
  }
  if (filters.state) {
    where.push("t.state = ?");
    values.push(filters.state);
  }
  const sql = `${SELECT_ENTRY}${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
    ORDER BY t.created_at DESC, t.id`;
  return (db.prepare(sql).all(...values) as TrashRow[]).map(mapRow);
}

export type MergeEvidence = "merged" | "tree-equivalent";

/**
 * What one removal did. A branch proven merged into `merged_into` whose
 * worktree holds no unique bytes is removed outright, with no entry or refs;
 * anything else is kept in reversible trash custody.
 */
export type TrashRemoval =
  | { result: "trashed"; entry: TrashEntry; outcome: TrashCreateOutcome }
  | { result: "removed"; entry: null; outcome: TrashCreateOutcome };

async function isAncestor(repoRoot: string, ancestor: string, descendant: string): Promise<boolean> {
  const result = await runGit(repoRoot, ["merge-base", "--is-ancestor", ancestor, descendant]);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new TrashServiceError(
    (result.stderr || result.error?.message || "git merge-base failed").trim(),
    "git_failed",
    409,
  );
}

const BRANCH_CREATION_SUBJECT = "branch: Created from ";

/**
 * Whether `branch`, at `tip`, has commits of its own: commits its tip reaches
 * that the commit it was created from does not. Git records that commit in the
 * oldest entry of the branch's reflog. A branch with no creation entry (made by
 * a fetch, or older than the reflog's expiry) is taken to have commits of its
 * own, so that ancestry alone judges it.
 */
export async function branchHasOwnCommits(repoRoot: string, branch: string, tip = `refs/heads/${branch}`): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  const logged = await runGit(repoRoot, ["reflog", "exists", ref]);
  if (logged.status === 1) return true;
  if (logged.status !== 0) throw new TrashServiceError((logged.stderr || logged.error?.message || "git reflog failed").trim(), "git_failed", 409);
  const oldest = (await git(repoRoot, ["reflog", "show", "--format=%H %gs", ref, "--"])).split("\n").filter(Boolean).at(-1);
  if (!oldest?.slice(oldest.indexOf(" ") + 1).startsWith(BRANCH_CREATION_SUBJECT)) return true;
  return !await isAncestor(repoRoot, tip, oldest.slice(0, oldest.indexOf(" ")));
}

/**
 * Prove the branch's own commits contribute no bytes to `target`: it has
 * commits of its own or is a registered delivery into `target`, and either its tip is an ancestor of the target or a
 * synthetic merge reproduces the target's exact tree. A branch with no commits
 * of its own merged nothing, wherever its tip is. `git cherry` is not enough
 * because it ignores merge-resolution tree changes.
 */
export async function proveMergedInto(repoRoot: string, branch: string, branchTip: string, target: string, delivered = false): Promise<MergeEvidence> {
  const targetOid = await branchOid(repoRoot, target);
  if (!targetOid) throw new TrashServiceError(`merge target not found: ${target}`, "target_not_found", 404);
  if (!delivered && !await branchHasOwnCommits(repoRoot, branch, branchTip)) {
    throw new TrashServiceError(`${branch} has no commits of its own to merge into ${target}`, "branch_not_merged", 409, { target });
  }
  if (await isAncestor(repoRoot, branchTip, targetOid)) return "merged";
  const targetTree = await git(repoRoot, ["rev-parse", "--verify", `${targetOid}^{tree}`]);
  const mergeTree = (await git(repoRoot, ["merge-tree", "--write-tree", targetOid, branchTip], { allowFailure: true }))
    .split("\n")[0];
  if (mergeTree === targetTree) return "tree-equivalent";
  throw new TrashServiceError(
    `git cannot prove merged or patch-equivalent to ${target}`,
    "branch_not_merged",
    409,
    { target },
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function gitCommonDir(repoRoot: string): Promise<string> {
  return git(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
}

function refused(worktreePath: string, cause: string, outcome: TrashCreateOutcome): TrashServiceError {
  return new TrashServiceError(
    `cannot remove worktree ${worktreePath}: ${cause}. Nothing was removed.`,
    "removal_refused",
    409,
    { outcome },
  );
}

/** Start or join the background deletion of what earlier removals in this checkout staged. */
async function sweepRemoving(repoRoot: string): Promise<void> {
  sweepStaged(await gitCommonDir(repoRoot), "trash");
}

function onDisk(worktree: GitWorktree | null): GitWorktree | null {
  return worktree && fs.lstatSync(worktree.path, { throwIfNoEntry: false }) ? worktree : null;
}

/**
 * Remove the branch and its worktree. Renaming the worktree out of its path is
 * the commit point: until it succeeds nothing has changed, and a refusal before
 * the admin entry is gone puts the directory back. Git then removes only the
 * admin entry, since the path is missing, so no process writing into the tree
 * can leave it half removed. A registered worktree whose path is already
 * missing has only its admin entry left to remove.
 */
async function removeLocalBranch(
  repoRoot: string,
  worktree: GitWorktree | null,
  branch: string,
  originalOid: string,
  outcome: TrashCreateOutcome,
): Promise<void> {
  const present = onDisk(worktree);
  if (!present) {
    if (worktree) {
      const removed = await runGit(repoRoot, ["worktree", "remove", "--force", worktree.path]);
      if (removed.error || removed.status !== 0) {
        throw refused(worktree.path, (removed.stderr || removed.error?.message || `git exited ${removed.status}`).trim(), outcome);
      }
      outcome.worktree_removed = true;
    }
    await git(repoRoot, ["update-ref", "-d", `refs/heads/${branch}`, originalOid]);
    outcome.branch_removed = true;
    return;
  }
  await withStagedRemoval(await gitCommonDir(repoRoot), "trash", async (staged) => {
    try {
      fs.mkdirSync(path.dirname(staged), { recursive: true });
      fs.renameSync(present.path, staged);
    } catch (error) {
      throw refused(present.path, errorText(error), outcome);
    }
    const removed = await runGit(repoRoot, ["worktree", "remove", "--force", present.path]);
    if (removed.error || removed.status !== 0) {
      const cause = (removed.stderr || removed.error?.message || `git exited ${removed.status}`).trim();
      try {
        fs.renameSync(staged, present.path);
      } catch (error) {
        throw new Error(`cannot move worktree ${present.path} back from ${staged}: ${errorText(error)}; git worktree remove failed: ${cause}`);
      }
      throw refused(present.path, cause, outcome);
    }
    outcome.worktree_removed = true;
    await git(repoRoot, ["update-ref", "-d", `refs/heads/${branch}`, originalOid]);
    outcome.branch_removed = true;
  });
}

export async function trashBranch(
  db: Db,
  input: TrashCreateInput,
  now = Date.now(),
): Promise<TrashRemoval> {
  if (!input.project?.trim()) throw new TrashServiceError("project is required", "missing_project");
  if (!input.branch?.trim()) throw new TrashServiceError("branch is required", "missing_branch");
  const project = await resolveProject(db, input.project);
  return serializedInProject(project.id, () => trashBranchNow(db, input, now, project));
}

/** Discard the branch's preview, or refuse the removal with what is in its way. */
async function releaseBranchPreview(db: Db, branch: string, checkout: string, inferred: boolean): Promise<void> {
  if (!fs.lstatSync(previewPaths(branch).root, { throwIfNoEntry: false })) return;
  let outcome;
  try { outcome = await discardBranchPreview(branch, checkout, inferred ? db.name : null); }
  catch (error) {
    throw new TrashServiceError(`the discard of its preview did not finish: ${errorText(error)}`, "preview_unsettled", 409);
  }
  if (outcome.action === "keep") throw new TrashServiceError(`its preview is kept: ${outcome.reason}`, "preview_in_use", 409);
  if (outcome.action !== "absent" && outcome.action !== "discard") {
    throw new TrashServiceError(`its preview was not discarded (${outcome.action}): ${outcome.reason}`, "preview_unsettled", 409);
  }
}

async function trashBranchNow(db: Db, input: TrashCreateInput, now: number, project: RegistryProject): Promise<TrashRemoval> {
  if (!["superseded", "merged", "abandoned", "manual"].includes(input.reason)) {
    throw new TrashServiceError("invalid trash reason", "invalid_reason");
  }
  const retentionDays = input.retention_days ?? DEFAULT_TRASH_RETENTION_DAYS;
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
    throw new TrashServiceError("retention_days must be an integer between 1 and 3650", "invalid_retention");
  }

  const branch = input.branch.trim();
  const unfinishedIn = new Set(unfinishedEntries(db, project.id, branch, input.checkout_root)
    .map((entry) => entryCheckout(project, entry).id));
  const checkout = await chooseCheckout(project, branch, input.checkout_root, unfinishedIn);
  return withRepoMaintenancePaused(checkout.root, () => trashInCheckout(db, input, now, retentionDays, project, checkout));
}

/**
 * The entries of removals of `branch` that were recorded but not finished, in
 * `checkoutRoot` when given. Every removal inserts its entry as `remove_failed`
 * before anything is removed and makes it `active` when the removal completes,
 * so at most one exists per branch and checkout.
 */
function unfinishedEntries(db: Db, projectId: string, branch: string, checkoutRoot?: string): TrashEntry[] {
  const rows = db.prepare(
    `${SELECT_ENTRY}
      WHERE t.project_id = ? AND t.branch = ? AND t.state = 'remove_failed'
      ORDER BY t.created_at, t.id`,
  ).all(projectId, branch) as TrashRow[];
  return rows.map(mapRow)
    .filter((entry) => !checkoutRoot || path.resolve(entry.repo_root) === path.resolve(checkoutRoot));
}

function unfinishedEntry(db: Db, projectId: string, branch: string, checkoutRoot: string): TrashEntry | null {
  return unfinishedEntries(db, projectId, branch, checkoutRoot)[0] ?? null;
}

function entryCheckout(project: RegistryProject, entry: TrashEntry): RegistryCheckout {
  const checkout = project.checkouts.find((candidate) => candidate.id === entry.checkout_id);
  if (!checkout || path.resolve(checkout.root) !== path.resolve(entry.repo_root)) {
    throw new TrashServiceError("canonical checkout is missing or changed", "checkout_mismatch", 409, { id: entry.id });
  }
  return checkout;
}

/**
 * Run `operation` with the branch's preview released and its lifecycle lock
 * held, so no preview of the branch runs while its worktree is removed.
 */
async function withBranchReleased<T>(
  db: Db,
  branch: string,
  checkoutRoot: string,
  inferred: boolean,
  operation: () => Promise<T>,
): Promise<T> {
  await releaseBranchPreview(db, branch, checkoutRoot, inferred);
  let entered = false;
  try {
    return await withPreviewLifecycle(branch, async () => {
      entered = true;
      if (previewServesBranch(peekPreview(previewPaths(branch).root), branch, checkoutRoot)) {
        throw new TrashServiceError("a preview of the branch was launched during its removal", "preview_unsettled", 409);
      }
      return operation();
    });
  } catch (error) {
    if (entered) throw error;
    throw new TrashServiceError(`the lock of its preview could not be taken: ${errorText(error)}`, "preview_unsettled", 409);
  }
}

async function trashInCheckout(
  db: Db,
  input: TrashCreateInput,
  now: number,
  retentionDays: number,
  project: RegistryProject,
  checkout: RegistryCheckout,
): Promise<TrashRemoval> {
  await sweepRemoving(checkout.root);
  const branch = input.branch.trim();
  if (!unfinishedEntry(db, project.id, branch, checkout.root)) await planRemoval(db, input, project, checkout);
  const actor = input.actor?.trim() || "mandible";
  return withBranchReleased(db, branch, checkout.root, input.inferred === true, async () => {
    const unfinished = unfinishedEntry(db, project.id, branch, checkout.root);
    if (unfinished) {
      const resumed = await resumeEntry(db, unfinished, now, actor);
      if (resumed.result === "finished") return { result: "trashed", entry: resumed.entry, outcome: resumed.outcome };
    }
    return removePlanned(db, input, now, retentionDays, project, checkout, await planRemoval(db, input, project, checkout));
  });
}

type RemovalPlan = { branch: string; originalOid: string; evidence: TrashCreateOutcome["merge_evidence"]; worktree: GitWorktree | null };

/** What the removal will act on. Every refusal that can be known without changing anything is made here. */
async function planRemoval(db: Db, input: TrashCreateInput, project: RegistryProject, checkout: RegistryCheckout): Promise<RemovalPlan> {
  const branch = await validateBranch(checkout.root, input.branch);
  if (branch === checkout.default_branch || protectedBranchNames(db, project.id).has(branch)) {
    throw new TrashServiceError(`refusing to trash protected/default branch: ${branch}`, "protected_branch", 409);
  }
  const originalOid = await branchOid(checkout.root, branch);
  if (!originalOid) throw new TrashServiceError(`branch not found: ${branch}`, "branch_not_found", 404);
  const mergedInto = input.merged_into?.trim() || null;
  if (mergedInto === branch) {
    throw new TrashServiceError("merged_into must name a different branch", "invalid_merge_target");
  }
  const evidence = mergedInto ? await proveMergedInto(checkout.root, branch, originalOid, mergedInto, input.delivered === true) : null;
  const worktree = (await parseWorktrees(checkout.root)).find((entry) => entry.branch === branch) ?? null;
  if (worktree && path.resolve(worktree.path) === path.resolve(checkout.root)) {
    throw new TrashServiceError("refusing to remove the registered root worktree", "current_worktree", 409);
  }
  if (worktree && isPreservedAppWorktreePath(worktree.path)) {
    throw new TrashServiceError(
      `refusing to trash app-managed worktree: ${worktree.path}`,
      "app_managed_worktree",
      409,
    );
  }
  const live = db.prepare(
    `SELECT id FROM trash_entries
      WHERE project_id = ? AND branch = ?
        AND state IN ('active','restore_failed','gc_failed')
      LIMIT 1`,
  ).get(project.id, branch) as { id: string } | undefined;
  if (live) {
    throw new TrashServiceError("branch already has a live trash entry", "trash_exists", 409, {
      id: live.id,
    });
  }
  return { branch, originalOid, evidence, worktree };
}

/**
 * Record a completed removal: the units it abandons, its outcome, `active`, and
 * an expiry counted from now, when the bytes went.
 */
function finishEntry(db: Db, entry: Pick<TrashEntry, "id" | "project_id" | "branch" | "reason" | "actor" | "retention_days">, outcome: TrashCreateOutcome, now: number): void {
  db.transaction(() => {
    outcome.abandoned_units = abandonBranchUnits(
      db, entry.project_id, entry.branch, entry.reason, `trash entry ${entry.id} (${entry.reason}) by ${entry.actor}`,
    );
    db.prepare(
      `UPDATE trash_entries
          SET state = 'active', last_error = NULL, outcome_json = ?, expires_at = ?
        WHERE id = ? AND state = 'remove_failed'`,
    ).run(JSON.stringify(outcome), now + entry.retention_days * 86_400_000, entry.id);
  })();
}

async function removePlanned(
  db: Db,
  input: TrashCreateInput,
  now: number,
  retentionDays: number,
  project: RegistryProject,
  checkout: RegistryCheckout,
  { branch, originalOid, evidence, worktree }: RemovalPlan,
): Promise<TrashRemoval> {
  const id = randomUUID();
  const present = onDisk(worktree);
  const ignoredPlan = present ? await planIgnored(checkout.root, present.path) : null;
  const captured = present ? await captureWorktreeTree(present.path, originalOid, id) : null;
  const outcome: TrashCreateOutcome = {
    worktree_removed: false,
    branch_removed: false,
    worktree_path: worktree?.path ?? null,
    merge_evidence: evidence,
    ignored: ignoredPlan ? ignoredCustody(ignoredPlan, null, null) : NO_WORKTREE_IGNORED,
    abandoned_units: [],
  };
  const actor = input.actor?.trim() || "mandible";

  if (evidence && !captured?.dirty && (ignoredPlan?.kept.length ?? 0) === 0) {
    try {
      await removeLocalBranch(checkout.root, worktree, branch, originalOid, outcome);
    } catch (error) {
      if (error instanceof TrashServiceError && error.code === "removal_refused") throw error;
      throw new TrashServiceError(`local removal failed: ${errorText(error)}`, "remove_failed", 409, {
        error: errorText(error),
        outcome,
      });
    }
    outcome.abandoned_units = db.transaction(() => abandonBranchUnits(
      db, project.id, branch, input.reason, `trash ${input.reason} removal of ${branch} by ${actor}`,
    ))();
    return { result: "removed", entry: null, outcome };
  }

  const snapshotRef = `refs/mandible/trash/${id}`;
  const snapshotOid = present && captured?.dirty
    ? await git(present.path, ["commit-tree", captured.tree, "-p", originalOid], {
      env: TRASH_IDENTITY,
      input: `Mandible trash snapshot for ${branch}\n`,
    })
    : originalOid;
  const ignoredOid = present && ignoredPlan ? await captureIgnored(present.path, ignoredPlan.kept, id) : null;
  const ignoredRef = ignoredOid ? ignoredCustodyRef(id) : null;
  if (ignoredPlan) outcome.ignored = ignoredCustody(ignoredPlan, ignoredRef, ignoredOid);
  await git(checkout.root, ["update-ref", snapshotRef, snapshotOid, "0".repeat(40)]);
  const releaseRefs = async () => {
    await git(checkout.root, ["update-ref", "-d", snapshotRef, snapshotOid], { allowFailure: true });
    if (ignoredRef && ignoredOid) {
      await git(checkout.root, ["update-ref", "-d", ignoredRef, ignoredOid], { allowFailure: true });
    }
  };
  if (ignoredRef && ignoredOid) {
    try {
      await git(checkout.root, ["update-ref", ignoredRef, ignoredOid, "0".repeat(40)]);
    } catch (error) {
      await releaseRefs();
      throw error;
    }
  }
  const issueRefs = linkedIssueRefs(db, project.id, branch, input.issue_refs ?? []);
  try {
    db.prepare(
      `INSERT INTO trash_entries (
         id, project_id, checkout_id, repo_root, branch, issue_refs_json,
         reason, actor, snapshot_ref, snapshot_oid, original_oid,
         retention_policy, retention_days, state, created_at, expires_at, outcome_json
       ) VALUES (
         @id, @project_id, @checkout_id, @repo_root, @branch, @issue_refs_json,
         @reason, @actor, @snapshot_ref, @snapshot_oid, @original_oid,
         @retention_policy, @retention_days, 'remove_failed', @created_at, @expires_at, @outcome_json
       )`,
    ).run({
      id,
      project_id: project.id,
      checkout_id: checkout.id,
      repo_root: checkout.root,
      branch,
      issue_refs_json: JSON.stringify(issueRefs),
      reason: input.reason,
      actor,
      snapshot_ref: snapshotRef,
      snapshot_oid: snapshotOid,
      original_oid: originalOid,
      retention_policy: TRASH_RETENTION_POLICY,
      retention_days: retentionDays,
      created_at: now,
      expires_at: now + retentionDays * 86_400_000,
      outcome_json: JSON.stringify(outcome),
    });
  } catch (error) {
    await releaseRefs();
    throw error;
  }

  try {
    await removeLocalBranch(checkout.root, worktree, branch, originalOid, outcome);
    finishEntry(db, { id, project_id: project.id, branch, reason: input.reason, actor, retention_days: retentionDays }, outcome, now);
  } catch (error) {
    if (error instanceof TrashServiceError && error.code === "removal_refused") {
      db.prepare("DELETE FROM trash_entries WHERE id = ?").run(id);
      await releaseRefs();
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    let recordingError: string | null = null;
    try {
      db.prepare(
        "UPDATE trash_entries SET state = 'remove_failed', last_error = ?, outcome_json = ? WHERE id = ?",
      ).run(message, JSON.stringify(outcome), id);
    } catch (recordError) {
      // Removal finality comes from the completed Git operations, not from the
      // database write. Preserve it in the error response even when recording
      // the repair state also fails, so callers never continue in a path that
      // has already been removed.
      recordingError = recordError instanceof Error ? recordError.message : String(recordError);
    }
    throw new TrashServiceError(`snapshot is safe but local removal failed: ${message}`, "remove_failed", 409, {
      id,
      snapshot_ref: snapshotRef,
      error: message,
      outcome,
      ...(recordingError ? { recording_error: recordingError } : {}),
    });
  }

  return { result: "trashed", entry: getEntry(db, id), outcome };
}

/** How resuming an unfinished removal ended. */
export type TrashResume =
  | { result: "finished"; entry: TrashEntry; outcome: TrashCreateOutcome }
  | { result: "cancelled"; entry: TrashEntry; cause: TrashCancelCause };

/** Why an unfinished removal was cancelled rather than finished: something its snapshot lacks would be removed. */
export type TrashCancelCause = "branch_moved" | "worktree_changed" | "worktree_unsnapshottable";

/** Refusals of a capture: the worktree holds work that no snapshot can keep, or the entry's ignored custody is gone. */
const UNSNAPSHOTTABLE = new Set(["embedded_repository", "dirty_submodule", "advanced_gitlink", "ignored_files_refused", "ignored_custody_mismatch"]);

/** Work in a worktree that the entry's snapshot and ignored custody do not hold. */
interface UncustodiedWork {
  tracked: string[];
  ignored: string[];
}

function diffPaths(raw: string): Array<{ status: string; path: string }> {
  const fields = raw.split("\0");
  const records: Array<{ status: string; path: string }> = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    if (fields[index]) records.push({ status: fields[index], path: fields[index + 1] });
  }
  return records;
}

async function ignoredCustodyFiles(entry: TrashEntry): Promise<Map<string, { mode: string; oid: string }>> {
  const custody = recordedIgnoredCustody(entry);
  if (!custody) return new Map();
  const probe = await probeExactRef(entry.repo_root, custody.ref);
  if (probe.status !== "present" || probe.oid !== custody.oid) {
    throw new TrashServiceError(
      "ignored-file custody ref is missing or no longer matches its record",
      "ignored_custody_mismatch",
      409,
      { ref: custody.ref },
    );
  }
  const files = new Map<string, { mode: string; oid: string }>();
  for (const record of (await git(entry.repo_root, ["ls-tree", "-r", "-z", custody.oid])).split("\0").filter(Boolean)) {
    const match = record.match(/^(\d+) blob ([0-9a-f]+)\t([\s\S]+)$/);
    if (match) files.set(match[3], { mode: match[1], oid: match[2] });
  }
  return files;
}

/**
 * What a worktree holds that the entry's custody does not: a path added or
 * changed relative to the snapshot, or a kept ignored file whose bytes or mode
 * are not in the ignored custody. Paths only missing are what an interrupted
 * delete leaves, and are not work.
 */
async function uncustodiedWork(entry: TrashEntry, worktreePath: string): Promise<UncustodiedWork> {
  const captured = await captureWorktreeTree(worktreePath, entry.original_oid, `${entry.id}-resume`);
  const snapshotTree = await git(entry.repo_root, ["rev-parse", `${entry.snapshot_oid}^{tree}`]);
  const tracked = captured.tree === snapshotTree
    ? []
    : diffPaths(await git(entry.repo_root, ["diff-tree", "-r", "-z", "--no-renames", "--name-status", snapshotTree, captured.tree]))
      .filter((record) => record.status !== "D").map((record) => record.path);
  const { kept } = await planIgnored(entry.repo_root, worktreePath);
  const custody = await ignoredCustodyFiles(entry);
  const oids = kept.length === 0 ? [] : (await git(worktreePath, ["hash-object", "--no-filters", "--stdin-paths"], {
    input: `${kept.map((file) => file.path).join("\n")}\n`,
  })).split("\n");
  const ignored = kept.filter((file, index) => {
    const held = custody.get(file.path);
    return !held || held.oid !== oids[index] || held.mode !== (file.executable ? "100755" : "100644");
  }).map((file) => file.path);
  return { tracked, ignored };
}

function cancelEntry(db: Db, entry: TrashEntry, now: number, actor: string, cause: TrashCancelCause, detail: Record<string, unknown>): TrashResume {
  db.prepare(
    `UPDATE trash_entries
        SET state = 'restored', restored_at = ?, last_error = NULL, outcome_json = ?
      WHERE id = ? AND state = 'remove_failed'`,
  ).run(now, JSON.stringify({ ...entry.outcome, cancelled: { cause, by: actor, ...detail } }), entry.id);
  return { result: "cancelled", entry: getEntry(db, entry.id), cause };
}

/**
 * Finish or cancel an unfinished removal from what Git shows now. The branch
 * ref is deleted only at the recorded commit, and a worktree is removed only
 * when everything in it is held by the entry's snapshot or ignored custody, or
 * is ignored and rebuildable. Otherwise the entry is cancelled: it becomes
 * `restored` and its refs stay until it expires. So is one whose worktree no
 * snapshot can capture. Any other failure leaves it unfinished with `last_error`.
 */
async function resumeEntry(db: Db, entry: TrashEntry, now: number, actor: string): Promise<TrashResume> {
  const recorded = entry.outcome as Partial<TrashCreateOutcome>;
  const outcome: TrashCreateOutcome = {
    worktree_removed: false,
    branch_removed: false,
    worktree_path: recorded.worktree_path ?? null,
    merge_evidence: recorded.merge_evidence ?? null,
    ignored: recorded.ignored ?? NO_WORKTREE_IGNORED,
    abandoned_units: [],
  };
  try {
    if (!fs.existsSync(entry.repo_root)) {
      throw new TrashServiceError("registered checkout is missing", "checkout_missing", 404);
    }
    const liveOid = await branchOid(entry.repo_root, entry.branch);
    const worktree = (await parseWorktrees(entry.repo_root)).find((candidate) => candidate.branch === entry.branch) ?? null;
    if (liveOid && liveOid !== entry.original_oid) {
      return cancelEntry(db, entry, now, actor, "branch_moved", { branch_oid: liveOid });
    }
    if (liveOid) {
      const present = onDisk(worktree);
      if (present) {
        const work = await uncustodiedWork(entry, present.path).catch((error: unknown) => {
          if (error instanceof TrashServiceError && UNSNAPSHOTTABLE.has(error.code)) return error;
          throw error;
        });
        if (work instanceof TrashServiceError) {
          return cancelEntry(db, entry, now, actor, "worktree_unsnapshottable", {
            worktree_path: present.path,
            refusal: work.code,
            message: work.message,
          });
        }
        if (work.tracked.length > 0 || work.ignored.length > 0) {
          return cancelEntry(db, entry, now, actor, "worktree_changed", {
            worktree_path: present.path,
            tracked: work.tracked.slice(0, IGNORED_PATH_REPORT_LIMIT),
            ignored: work.ignored.slice(0, IGNORED_PATH_REPORT_LIMIT),
          });
        }
      }
      await removeLocalBranch(entry.repo_root, worktree, entry.branch, entry.original_oid, outcome);
      outcome.worktree_removed ||= outcome.worktree_path !== null;
    } else {
      outcome.branch_removed = true;
      outcome.worktree_removed = worktree === null && outcome.worktree_path !== null;
    }
    finishEntry(db, { ...entry, actor }, outcome, now);
    return { result: "finished", entry: getEntry(db, entry.id), outcome };
  } catch (error) {
    db.prepare("UPDATE trash_entries SET last_error = ? WHERE id = ? AND state = 'remove_failed'").run(errorText(error), entry.id);
    throw error;
  }
}

/**
 * Resume one unfinished removal as an inferred removal: a preview in use on
 * the branch holds it. A cancel leaves the branch and worktree as they are.
 */
async function resumeUnfinished(db: Db, entry: TrashEntry, now: number, actor: string): Promise<TrashResume | null> {
  return serializedInProject(entry.project_id, () => withRepoMaintenancePaused(
    entry.repo_root,
    () => withBranchReleased(db, entry.branch, entry.repo_root, true, async () => {
      const current = getEntry(db, entry.id);
      return current.state === "remove_failed" ? resumeEntry(db, current, now, actor) : null;
    }),
  ));
}

export type TrashRestoreResult = { entry: TrashEntry; branch: string; worktree_path: string | null };

export async function restoreTrashEntry(
  db: Db,
  id: string,
  input: TrashRestoreInput = {},
  now = Date.now(),
): Promise<TrashRestoreResult> {
  const entry = getEntry(db, id);
  return serializedInProject(entry.project_id, () => withRepoMaintenancePaused(entry.repo_root, () => restoreTrashEntryNow(db, id, input, now)));
}

/** Record the entry restored and reinstate the units its trash abandoned, in one transaction. */
function markRestored(
  db: Db,
  entry: TrashEntry,
  now: number,
  actorInput: string | undefined,
  outcome: Record<string, unknown>,
): void {
  const actor = actorInput?.trim() || "mandible";
  db.transaction(() => {
    const reinstated = reinstateAbandonedUnits(db, entry, actor);
    db.prepare(
      `UPDATE trash_entries
          SET state = 'restored', restored_at = ?, last_error = NULL,
              outcome_json = ?
        WHERE id = ?`,
    ).run(now, JSON.stringify({
      restored_by: actor, ...outcome, abandoned_units: entry.outcome.abandoned_units ?? [], units_reinstated: reinstated,
    }), entry.id);
  })();
}

async function restoreTrashEntryNow(
  db: Db,
  id: string,
  input: TrashRestoreInput,
  now: number,
): Promise<TrashRestoreResult> {
  const entry = getEntry(db, id);
  if (!(["active", "remove_failed", "restore_failed"] as TrashState[]).includes(entry.state)) {
    throw new TrashServiceError(`trash entry cannot be restored from state ${entry.state}`, "invalid_state", 409);
  }
  if (entry.expires_at <= now) {
    throw new TrashServiceError("trash entry is past its retention window", "retention_expired", 409);
  }
  const checkout = db.prepare(
    "SELECT id, project_id, root FROM ledger_project_checkouts WHERE id = ? AND project_id = ?",
  ).get(entry.checkout_id, entry.project_id) as { id: string; project_id: string; root: string } | undefined;
  if (!checkout || path.resolve(checkout.root) !== path.resolve(entry.repo_root)) {
    throw new TrashServiceError("canonical checkout is missing or changed", "checkout_mismatch", 409);
  }
  if (!fs.existsSync(entry.repo_root)) {
    throw new TrashServiceError("registered checkout is missing", "checkout_missing", 404);
  }
  const liveSnapshot = await git(entry.repo_root, ["rev-parse", "--verify", `${entry.snapshot_ref}^{commit}`], {
    allowFailure: true,
  });
  if (!liveSnapshot) {
    throw new TrashServiceError("trash snapshot ref is missing", "snapshot_missing", 404);
  }
  if (liveSnapshot !== entry.snapshot_oid) {
    throw new TrashServiceError("trash snapshot ref no longer matches its record", "snapshot_mismatch", 409);
  }
  const liveBranchOid = await branchOid(entry.repo_root, entry.branch);
  const existingWorktree = (await parseWorktrees(entry.repo_root))
    .find((candidate) => candidate.branch === entry.branch) ?? null;
  const ignoredCustodyOf = recordedIgnoredCustody(entry);
  const requestedValue = input.worktree_path?.trim() || "";
  const requestedPath = requestedValue ? path.resolve(requestedValue) : null;

  if (entry.state === "remove_failed" && existingWorktree) {
    if (requestedPath && path.resolve(existingWorktree.path) !== requestedPath) {
      throw new TrashServiceError(
        "remove_failed entry still has a worktree at a different path",
        "remove_failed_collision",
        409,
        { worktree_path: existingWorktree.path, branch_oid: liveBranchOid },
      );
    }
    if (liveBranchOid !== entry.original_oid && liveBranchOid !== entry.snapshot_oid) {
      throw new TrashServiceError(
        "remove_failed branch moved after custody was recorded",
        "branch_collision",
        409,
        { branch_oid: liveBranchOid },
      );
    }
    const captured = await captureWorktreeTree(
      existingWorktree.path,
      liveBranchOid ?? entry.original_oid,
      `${entry.id}-restore-check`,
    );
    const snapshotTree = await git(entry.repo_root, ["rev-parse", `${entry.snapshot_oid}^{tree}`]);
    if (captured.tree !== snapshotTree) {
      throw new TrashServiceError(
        "remove_failed worktree no longer matches its immutable snapshot",
        "remove_failed_collision",
        409,
        { worktree_path: existingWorktree.path },
      );
    }
    const refilled = ignoredCustodyOf
      ? await materializeIgnored(entry.repo_root, ignoredCustodyOf, existingWorktree.path)
      : { restored: 0, present: 0 };
    markRestored(db, entry, now, input.actor, {
      worktree_path: existingWorktree.path,
      repaired_remove_failed: true,
      ignored: entry.outcome.ignored ?? null,
      ignored_restored: refilled.restored,
      ignored_present: refilled.present,
    });
    return { entry: getEntry(db, id), branch: entry.branch, worktree_path: existingWorktree.path };
  }

  const validatedRequestedPath = requestedValue
    ? validateNewWorktreePath(entry.repo_root, requestedValue)
    : null;
  if (entry.state !== "remove_failed" && liveBranchOid) {
    throw new TrashServiceError(`branch already exists: ${entry.branch}`, "branch_collision", 409);
  }
  if (entry.state === "remove_failed" && liveBranchOid
      && liveBranchOid !== entry.original_oid && liveBranchOid !== entry.snapshot_oid) {
    throw new TrashServiceError(
      "remove_failed branch moved after custody was recorded",
      "branch_collision",
      409,
      { branch_oid: liveBranchOid },
    );
  }

  let branchCreated = false;
  let branchRepointed = false;
  try {
    if (!liveBranchOid) {
      await git(entry.repo_root, ["update-ref", `refs/heads/${entry.branch}`, entry.snapshot_oid, "0".repeat(40)]);
      branchCreated = true;
    } else if (liveBranchOid === entry.original_oid && liveBranchOid !== entry.snapshot_oid) {
      await git(entry.repo_root, [
        "update-ref", `refs/heads/${entry.branch}`, entry.snapshot_oid, entry.original_oid,
      ]);
      branchRepointed = true;
    }
    let materialized = { restored: 0, present: 0 };
    if (validatedRequestedPath) {
      await git(entry.repo_root, ["worktree", "add", validatedRequestedPath, entry.branch]);
      if (ignoredCustodyOf) {
        materialized = await materializeIgnored(entry.repo_root, ignoredCustodyOf, validatedRequestedPath);
      }
    }
    markRestored(db, entry, now, input.actor, {
      worktree_path: validatedRequestedPath,
      repaired_remove_failed: entry.state === "remove_failed",
      ignored: entry.outcome.ignored ?? null,
      ignored_restored: materialized.restored,
      ignored_present: materialized.present,
    });
  } catch (error) {
    if (validatedRequestedPath) {
      await git(entry.repo_root, ["worktree", "remove", "--force", validatedRequestedPath], {
        allowFailure: true,
      });
    }
    if (branchCreated) {
      await git(entry.repo_root, ["update-ref", "-d", `refs/heads/${entry.branch}`, entry.snapshot_oid], {
        allowFailure: true,
      });
    }
    if (branchRepointed) {
      await git(entry.repo_root, [
        "update-ref", `refs/heads/${entry.branch}`, entry.original_oid, entry.snapshot_oid,
      ], { allowFailure: true });
    }
    const message = error instanceof Error ? error.message : String(error);
    db.prepare("UPDATE trash_entries SET state = 'restore_failed', last_error = ? WHERE id = ?")
      .run(message, id);
    throw error;
  }
  return { entry: getEntry(db, id), branch: entry.branch, worktree_path: validatedRequestedPath };
}

export interface TrashGcOutcome {
  id: string;
  status: "expired" | "failed";
  error?: string;
}

export interface TrashResumeOutcome {
  id: string;
  status: TrashResume["result"] | "failed";
  error?: string;
}

type ExactRefProbe =
  | { status: "present"; oid: string }
  | { status: "absent" }
  | { status: "unknown"; error: string };

async function probeExactRef(repoRoot: string, ref: string): Promise<ExactRefProbe> {
  const result = await runGit(repoRoot, ["for-each-ref", "--format=%(refname)%00%(objectname)", ref]);
  if (result.error) return { status: "unknown", error: result.error.message };
  const stdout = result.stdout.toString("utf8");
  if (result.status !== 0) {
    return {
      status: "unknown",
      error: (result.stderr || stdout || `git for-each-ref exited ${result.status}`).trim(),
    };
  }
  const exact = stdout.split("\n").map((line) => line.trim()).find((line) => {
    const separator = line.indexOf("\0");
    return separator >= 0 && line.slice(0, separator) === ref;
  });
  if (!exact) return { status: "absent" };
  const oid = exact.slice(exact.indexOf("\0") + 1);
  return oid
    ? { status: "present", oid }
    : { status: "unknown", error: "exact ref probe returned no object id" };
}

type TrashGcResult = { resumed: TrashResumeOutcome[]; outcomes: TrashGcOutcome[]; expired: number; failed: number };

let gcInFlight: Promise<TrashGcResult> | null = null;

/**
 * Resume every unfinished removal, then expire due trash entries. An
 * unfinished entry is never expired. Git runs off the event loop, so the
 * hourly timer never blocks the daemon; a call while a pass runs joins that
 * pass. An entry whose state changes while its Git reads run is left for the
 * next pass.
 */
export function gcTrashEntries(
  db: Db,
  options: { now?: number; limit?: number; actor?: string } = {},
): Promise<TrashGcResult> {
  gcInFlight ??= expireDueTrashEntries(db, options).finally(() => {
    gcInFlight = null;
  });
  return gcInFlight;
}

async function expireDueTrashEntries(
  db: Db,
  options: { now?: number; limit?: number; actor?: string },
): Promise<TrashGcResult> {
  for (const project of listProjects(db)) {
    for (const checkout of project.checkouts) {
      if (!fs.existsSync(checkout.root)) continue;
      try {
        await sweepRemoving(checkout.root);
      } catch (error) {
        getDaemonLogger()("warn", "staged_sweep_failed", { subsystem: "trash", checkout: checkout.root, error: errorText(error) });
      }
    }
  }
  const now = options.now ?? Date.now();
  const actor = options.actor?.trim() || "mandible";
  const resumed: TrashResumeOutcome[] = [];
  const unfinished = (db.prepare(`${SELECT_ENTRY} WHERE t.state = 'remove_failed' ORDER BY t.created_at, t.id`).all() as TrashRow[]).map(mapRow);
  for (const entry of unfinished) {
    try {
      const resume = await resumeUnfinished(db, entry, now, actor);
      if (resume) resumed.push({ id: entry.id, status: resume.result });
    } catch (error) {
      resumed.push({ id: entry.id, status: "failed", error: errorText(error) });
      getDaemonLogger()("warn", "trash_resume_failed", { subsystem: "trash", id: entry.id, branch: entry.branch, error: errorText(error) });
    }
  }
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 1000);
  const rows = db.prepare(
    `${SELECT_ENTRY}
      WHERE t.expires_at <= ?
        AND t.state IN ('active','restored','restore_failed','gc_pending','gc_failed')
      ORDER BY t.expires_at, t.id
      LIMIT ?`,
  ).all(now, limit) as TrashRow[];
  const outcomes: TrashGcOutcome[] = [];
  for (const row of rows) {
    const entry = mapRow(row);
    const outcome = await serializedInProject(entry.project_id, () => expireEntry(db, entry, now, options));
    if (outcome) outcomes.push(outcome);
  }
  const expired = outcomes.filter((outcome) => outcome.status === "expired").length;
  return { resumed, outcomes, expired, failed: outcomes.length - expired };
}

/** Expire one due entry; null when its state changed while its Git reads ran. */
async function expireEntry(
  db: Db,
  entry: TrashEntry,
  now: number,
  options: { actor?: string },
): Promise<TrashGcOutcome | null> {
  let refDeleted = false;
  let pendingRecorded = entry.state === "gc_pending";
  try {
    if (!fs.existsSync(entry.repo_root)) {
      throw new TrashServiceError("registered checkout is missing", "checkout_missing", 404);
    }
    const probe = await probeExactRef(entry.repo_root, entry.snapshot_ref);
    const current = db.prepare("SELECT state FROM trash_entries WHERE id = ?").get(entry.id) as { state: string } | undefined;
    if (current?.state !== entry.state) return null;
    if (probe.status === "unknown") {
      throw new TrashServiceError(
        `cannot inspect trash snapshot ref: ${probe.error}`,
        "snapshot_probe_unknown",
        409,
      );
    }
    if (probe.status === "absent") {
      await deleteIgnoredRef(entry.repo_root, entry.id);
      db.prepare(
        `UPDATE trash_entries
            SET state = 'expired', expired_at = ?, last_error = NULL, outcome_json = ?
          WHERE id = ? AND state = ?`,
      ).run(now, JSON.stringify({
        gc_actor: options.actor?.trim() || "mandible",
        ...(entry.state === "gc_pending" ? { replayed_pending: true } : { snapshot_missing: true }),
      }), entry.id, entry.state);
      return { id: entry.id, status: "expired" };
    }
    if (probe.oid !== entry.snapshot_oid) {
      throw new TrashServiceError("trash snapshot ref no longer matches its record", "snapshot_mismatch", 409);
    }
    if (entry.state !== "gc_pending") {
      db.prepare(
        "UPDATE trash_entries SET state = 'gc_pending', last_error = NULL WHERE id = ?",
      ).run(entry.id);
      pendingRecorded = true;
    }
    await deleteIgnoredRef(entry.repo_root, entry.id);
    await git(entry.repo_root, ["update-ref", "-d", entry.snapshot_ref, entry.snapshot_oid]);
    refDeleted = true;
    db.prepare(
      `UPDATE trash_entries
          SET state = 'expired', expired_at = ?, last_error = NULL, outcome_json = ?
        WHERE id = ? AND state = 'gc_pending'`,
    ).run(now, JSON.stringify({ gc_actor: options.actor?.trim() || "mandible" }), entry.id);
    return { id: entry.id, status: "expired" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (pendingRecorded) {
      try {
        db.prepare("UPDATE trash_entries SET last_error = ? WHERE id = ? AND state = 'gc_pending'")
          .run(message, entry.id);
      } catch {
        // The durable pending transition remains authoritative even if the
        // diagnostic write also fails; a later GC pass can replay it.
      }
    } else if (!refDeleted) {
      db.prepare("UPDATE trash_entries SET state = 'gc_failed', last_error = ? WHERE id = ?")
        .run(message, entry.id);
    }
    return { id: entry.id, status: "failed", error: message };
  }
}

let trashGcTimer: ReturnType<typeof setInterval> | null = null;
let trashGcStartupTimer: ReturnType<typeof setTimeout> | null = null;

export function startTrashGcScheduler(
  db: Db,
  log: (level: "info" | "warn", event: string, fields: Record<string, unknown>) => void,
  options: { intervalMs?: number; startupDelayMs?: number } = {},
): void {
  stopTrashGcScheduler();
  const run = async () => {
    try {
      const result = await gcTrashEntries(db, { actor: "mandible-daemon" });
      if (result.outcomes.length > 0 || result.resumed.length > 0) {
        log(result.failed > 0 ? "warn" : "info", "trash_gc_completed", {
          subsystem: "trash",
          resumed: result.resumed,
          expired: result.expired,
          failed: result.failed,
          failures: result.outcomes.filter((outcome) => outcome.status === "failed"),
        });
      }
    } catch (error) {
      log("warn", "trash_gc_failed", {
        subsystem: "trash",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  trashGcStartupTimer = setTimeout(attribute("timer:trash_gc", () => void run()), options.startupDelayMs ?? 10_000);
  trashGcTimer = setInterval(attribute("timer:trash_gc", () => void run()), options.intervalMs ?? 60 * 60 * 1_000);
  trashGcStartupTimer.unref?.();
  trashGcTimer.unref?.();
}

export function stopTrashGcScheduler(): void {
  if (trashGcStartupTimer) clearTimeout(trashGcStartupTimer);
  if (trashGcTimer) clearInterval(trashGcTimer);
  trashGcStartupTimer = null;
  trashGcTimer = null;
}
