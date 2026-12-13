import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";

import { previewPaths } from "../scripts/preview-custody.mjs";

import type { Db } from "./db.js";
import type { BranchKeptReason, BranchRemovalOutput } from "./notices/contract.js";
import { trashBranch, TrashServiceError } from "./trash-service.js";

/** One landed branch's removal record, as stored in the merge finalizer state. */
export type BranchRemoval = BranchRemovalOutput["branches"][number];

/** Where a merge landed and what it closed: the inputs every removal of its branches shares. */
export interface MergeLanding {
  checkoutRoot: string;
  target: string;
  issueRefs: readonly string[];
}

const execFileAsync = promisify(execFile);

const KEPT_BY_TRASH_CODE: Readonly<Record<string, BranchKeptReason>> = {
  branch_not_merged: "not_merged",
  protected_branch: "protected",
  invalid_merge_target: "protected",
  current_worktree: "protected",
  app_managed_worktree: "app_managed",
  preview_in_use: "preview_in_use",
};

/** Kept branches whose blocker can clear without their owner; the daemon retries them. */
export const RETRIED_KEPT_REASONS = ["preview_in_use", "trash_refused"] as const satisfies readonly BranchKeptReason[];

export function isRetriedKeptBranch(entry: BranchRemoval): boolean {
  return entry.result === "kept" && RETRIED_KEPT_REASONS.some(reason => reason === entry.reason);
}

/** A branch kept for its preview is retried once that preview's root is gone. */
export function awaitsPreviewDiscard(entry: BranchRemoval): boolean {
  return entry.reason === "preview_in_use" && existsSync(previewPaths(entry.branch).root);
}

async function gitLines(cwd: string, args: string[]): Promise<string[]> {
  const { stdout } = await execFileAsync("git", args, { cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, maxBuffer: 64 * 1024 * 1024 });
  return stdout.split("\n").filter(Boolean);
}

/** The top level of the checkout a merge ran in. Throws when Git cannot name it. */
export async function checkoutTopLevel(cwd: string): Promise<string> {
  const [root] = await gitLines(cwd, ["rev-parse", "--show-toplevel"]);
  if (!root) throw new Error(`git cannot name the checkout of ${cwd}`);
  return root;
}

async function worktreesByBranch(root: string): Promise<Map<string, string>> {
  const byBranch = new Map<string, string>();
  let worktree: string | null = null;
  for (const line of await gitLines(root, ["worktree", "list", "--porcelain"])) {
    if (line.startsWith("worktree ")) worktree = line.slice("worktree ".length);
    else if (line.startsWith("branch refs/heads/") && worktree) byBranch.set(line.slice("branch refs/heads/".length), worktree);
  }
  return byBranch;
}

/**
 * The local branches a merge delivered, by registration: the head, then the
 * branches of the resolved work units registered beneath it. A branch that an
 * open or committed work unit still holds is kept, never removed. Names absent
 * from the checkout are not candidates.
 */
export async function listLandedBranches(
  root: string,
  head: string | null,
  lanes: readonly string[],
  held: ReadonlySet<string>,
): Promise<BranchRemoval[]> {
  const present = new Set(await gitLines(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"]));
  const ordered = [...(head ? [head] : []), ...[...lanes].sort()];
  const worktrees = await worktreesByBranch(root);
  return [...new Set(ordered)].filter(branch => present.has(branch)).map(branch => held.has(branch)
    ? { branch, result: "kept", reason: "work_unit_open", worktree_path: worktrees.get(branch) ?? null }
    : { branch, result: "pending", reason: null, worktree_path: worktrees.get(branch) ?? null });
}

/** Whether a worktree holds uncommitted or untracked changes; ignored files do not count. */
async function worktreeHasChanges(worktree: string): Promise<boolean> {
  return (await gitLines(worktree, ["status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none"])).length > 0;
}

export async function branchExists(root: string, branch: string): Promise<boolean> {
  try {
    await gitLines(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

/**
 * Remove one landed branch and its worktree through the trash service, and
 * return its new record. A branch already gone from the checkout is removed;
 * one whose worktree has changes of its owner's is kept for that owner.
 * Every refusal becomes a kept reason; `error` carries the refusal's message
 * when it was not one the trash service names.
 */
export async function removeLandedBranch(
  db: Db,
  landing: MergeLanding,
  entry: BranchRemoval,
): Promise<{ entry: BranchRemoval; error: string | null }> {
  const { detail: _stale, ...base } = entry;
  try {
    if (!await branchExists(landing.checkoutRoot, entry.branch)) {
      return { entry: { ...base, result: "removed", reason: null }, error: null };
    }
    const worktree = (await worktreesByBranch(landing.checkoutRoot)).get(entry.branch);
    if (worktree && existsSync(worktree) && await worktreeHasChanges(worktree)) {
      return { entry: { ...base, result: "kept", reason: "uncommitted_changes", worktree_path: worktree }, error: null };
    }
    const removal = await trashBranch(db, {
      project: landing.checkoutRoot,
      checkout_root: landing.checkoutRoot,
      branch: entry.branch,
      reason: "merged",
      actor: "merge-finalizer",
      merged_into: landing.target,
      delivered: true,
      inferred: true,
      issue_refs: [...landing.issueRefs],
    });
    return {
      entry: { ...base, result: removal.result, reason: null, worktree_path: removal.outcome.worktree_path ?? entry.worktree_path },
      error: null,
    };
  } catch (error) {
    const named = error instanceof TrashServiceError ? KEPT_BY_TRASH_CODE[error.code] : undefined;
    if (named) return { entry: { ...base, result: "kept", reason: named }, error: null };
    const message = error instanceof Error ? error.message : String(error);
    return { entry: { ...base, result: "kept", reason: "trash_refused", detail: message }, error: message };
  }
}
