import type { Db } from "./db.js";
import type { ProtectedBaseAudit } from "./contracts.js";
import { loadProtectedBaseAudit } from "./protected-base-audit.js";
import { resolveProjectRef } from "./ledger/project-registry.js";
import { branchCoverage, type BranchCoverage } from "./protection-anchors.js";
import { mergeBaseBranches } from "./request-context.js";

/** What decides where a merge lands: its repository and branch. */
export type MergeTarget = {
  repo?: string | null;
  cwd?: string | null;
  target_repo_root?: string | null;
  execution_mode?: string | null;
  base_branch?: string | null;
};

export function mergeTargetCoverage(db: Db, target: MergeTarget): BranchCoverage {
  const root = target.target_repo_root ?? target.cwd;
  if (!root) return { kind: "not_confirmed", reason: "unreadable" };
  return target.base_branch ? branchCoverage(db, root, target.base_branch) : { kind: "unprotected" };
}

/**
 * Whether a merge waits for approval: asked for, or its target branch is
 * protected in the repository the merge runs in (issue 60e5e03): a rule's
 * anchor is in the branch's history. No checkout registration, project or
 * execution mode enters the decision. A merge with no local repository, or
 * one whose repository cannot show its branch unprotected, waits.
 */
export function mergeGated(target: MergeTarget, asked: boolean, coverage: () => BranchCoverage): boolean {
  if (asked || !target.base_branch) return true;
  return coverage().kind !== "unprotected";
}

/** Coverage for many requests read at once: one read per distinct repository and branch. */
export function mergeCoverageReader(db: Db): (target: MergeTarget) => BranchCoverage {
  const read = new Map<string, BranchCoverage>();
  return (target) => {
    const key = `${target.target_repo_root ?? target.cwd ?? ""}\0${target.base_branch ?? ""}`;
    let coverage = read.get(key);
    if (!coverage) read.set(key, coverage = mergeTargetCoverage(db, target));
    return coverage;
  };
}

/**
 * Issue 117ba80 — the request's latest protected-base audit, or null when
 * none has run or the target is not protected now (issue 45570ad).
 */
export function protectedBaseAuditFor(db: Db, request: MergeTarget & { id: string }, coverage: (target: MergeTarget) => BranchCoverage): ProtectedBaseAudit | null {
  const audit = loadProtectedBaseAudit(db, request.id);
  return audit && mergeGated(request, false, () => coverage(request)) ? audit : null;
}

/**
 * Why a merge's `repo` does not name its target: a project other than its
 * registered target checkout's (issues 45570ad, 60e5e03); null when it does.
 * A name that resolves to no project is the submission route's refusal
 * (validateRequestProject).
 */
export function repoTargetMismatch(db: Db, target: MergeTarget): string | null {
  if (!target.repo) return null;
  const root = target.target_repo_root ?? target.cwd;
  const checkout = root ? mergeBaseBranches(db, root) : null;
  if (!checkout) return null;
  const named = resolveProjectRef(db, target.repo);
  if (!named.ok || named.project.id === checkout.projectId) return null;
  return `Request project '${target.repo}' is not the project of the repository at ${root}.`;
}
