import type { RepoCompareRequest } from '../../api';
import type { CompareBase } from './projects-state';

/** What the changes column shows: everything the branch adds, or one commit, named by hash or by branch for its tip. */
export type ChangesTarget = { kind: 'all' } | { kind: 'commit'; rev: string };

/** The selection's target: the named commit, else the newest commit on the default branch, else all changes. */
export function changesTarget(commit: string | null, branch: string, isDefault: boolean): ChangesTarget {
  if (commit !== null) return { kind: 'commit', rev: commit };
  return isDefault ? { kind: 'commit', rev: branch } : { kind: 'all' };
}

/**
 * The comparison a target asks for. All changes run from the branch point against the base, or the default branch
 * without one; a commit is diffed against the base as a plain range, or against its first parent without one.
 */
export function compareRequest(target: ChangesTarget, { branch, defaultBranch, base }: {
  branch: string;
  defaultBranch: string;
  base: CompareBase | null;
}): RepoCompareRequest {
  if (target.kind === 'all') return { mode: 'merge-base', from: base?.rev ?? defaultBranch, to: branch };
  return base ? { mode: 'pair', from: base.rev, to: target.rev } : { mode: 'commit', to: target.rev };
}
