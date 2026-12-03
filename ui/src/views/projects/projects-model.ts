import type { BranchData, RepoInfo } from '../../../../src/repo-scanner';

/** A registered repository, as `/api/repos` lists it. */
export type Repo = RepoInfo;

/** One local branch of a repository, as `/api/repos/:id/branches` lists it. */
export type RepoBranch = BranchData;

const PROTECTED_BRANCHES: ReadonlySet<string> = new Set(['main', 'develop']);

export function repoTitle(repo: Repo): string {
  return repo.name || repo.root.split(/[\\/]/).filter(Boolean).pop() || repo.id;
}

export function isProtectedBranch(branch: RepoBranch): boolean {
  return PROTECTED_BRANCHES.has(branch.branch);
}

export function isDefaultBranch(repo: Repo, branch: RepoBranch): boolean {
  return branch.branch === (repo.default_branch || branch.default_branch);
}

/** Milliseconds since the epoch of the branch's last commit, or 0 when unknown. */
export function branchActivity(branch: RepoBranch): number {
  const value = branch.last_commit?.date ?? branch.last_commit_date;
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** How far a branch is from being integrated, most urgent first; the sidebar's Status field. */
export const BRANCH_STATUSES = ['uncommitted', 'unpushed', 'ahead', 'even'] as const;
export type BranchStatus = (typeof BRANCH_STATUSES)[number];

export function branchStatus(branch: RepoBranch): BranchStatus {
  if (branch.is_dirty) return 'uncommitted';
  if (unpushedCount(branch) > 0) return 'unpushed';
  if (branch.ahead_default > 0) return 'ahead';
  return 'even';
}

/** Commits the branch has that its upstream lacks; 0 without an upstream. */
export function unpushedCount(branch: RepoBranch): number {
  return branch.has_upstream ? branch.ahead : 0;
}

export type RepoPushProgress = 'pushing' | 'done' | 'error';

/** Push activity across the view: the running push-all, if any, and each repository's last push. */
export type RepoPushState = {
  active: boolean;
  requestPending: boolean;
  /** The outcome of the last single-repository push, in words. */
  message: string | null;
  repoCount: number | null;
  completedCount: number;
  repoProgress: ReadonlyMap<string, RepoPushProgress>;
};

export const IDLE_PUSH: RepoPushState = {
  active: false, requestPending: false, message: null, repoCount: null, completedCount: 0, repoProgress: new Map(),
};

/** The outcome of a view action that can fail; the view also shows a failure in its notice. */
export type ProjectsActionResult = { ok: true } | { ok: false; error: string };

/** Why an operation the instance does not permit is unavailable, as a disabled control's tip; null when permitted. */
export function unavailableReason(instance: { role: string } | null, allowed: boolean): string | null {
  if (allowed) return null;
  if (!instance) return 'Waiting for instance capabilities.';
  return instance.role === 'preview' ? 'Unavailable in this copied preview.' : 'Unavailable in this instance.';
}
