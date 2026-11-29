import type { RepoCompareRequest } from '../../api';
import type { RepoBranch } from './projects-model';
import type { BranchFocus, CompareBase } from './projects-state';

/** What the changes column shows: everything the branch adds, one commit (by hash, or by branch for its tip), or the worktree's uncommitted changes. */
export type ChangesTarget = { kind: 'all' } | BranchFocus;

/** Whether the branch has a worktree with uncommitted changes to show. */
export function hasUncommittedChanges(branch: Pick<RepoBranch, 'is_dirty' | 'worktree_path'>): boolean {
  return branch.is_dirty && branch.worktree_path !== null;
}

/** The focus the branch can show: uncommitted changes fall back to the default selection once the worktree has none. */
export function shownFocus(focus: BranchFocus | null, uncommitted: boolean): BranchFocus | null {
  return focus?.kind === 'uncommitted' && !uncommitted ? null : focus;
}

/** The focus's target: itself, else the newest commit on the default branch, else all changes. */
export function changesTarget(focus: BranchFocus | null, branch: string, isDefault: boolean): ChangesTarget {
  if (focus !== null) return focus;
  return isDefault ? { kind: 'commit', rev: branch } : { kind: 'all' };
}

/**
 * The comparison a target asks for. All changes run from the branch point against the base, or the default branch
 * without one; a commit is diffed against the base as a plain range, or against its first parent without one;
 * uncommitted changes are the worktree against its HEAD, whatever the base.
 */
export function compareRequest(target: ChangesTarget, { branch, defaultBranch, base }: {
  branch: string;
  defaultBranch: string;
  base: CompareBase | null;
}): RepoCompareRequest {
  if (target.kind === 'uncommitted') return { mode: 'worktree', to: branch };
  if (target.kind === 'all') return { mode: 'merge-base', from: base?.rev ?? defaultBranch, to: branch };
  return base ? { mode: 'pair', from: base.rev, to: target.rev } : { mode: 'commit', to: target.rev };
}
