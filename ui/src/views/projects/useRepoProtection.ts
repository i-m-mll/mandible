import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { getRepoProtection, type BranchProtection } from '../../api';
import type { Repo, RepoBranch } from './projects-model';

/** What the protection of a repository's branches was read against: its branch names and their tips. */
function readKey(branches: readonly RepoBranch[]): string {
  return branches.map((branch) => `${branch.branch} ${branch.last_commit?.hash ?? ''}`).sort().join('\n');
}

export type RepoProtection = {
  /** The branch's protection in the repository, once read; undefined while unread or when it is not protected. */
  of(repoId: string, branch: string): BranchProtection | undefined;
  /** Read the repository's protection again, after a change to it. */
  refresh(repoId: string): void;
};

/**
 * Issue 60e5e03 — each shown repository's branch protection, read from the daemon when its branches are loaded and
 * again when a branch's tip moves or the repository's protection changes.
 */
export function useRepoProtection(repos: readonly Repo[], branchesByRepo: Readonly<Record<string, readonly RepoBranch[]>>): RepoProtection {
  const [read, setRead] = useState<ReadonlyMap<string, { key: string; branches: Record<string, BranchProtection> }>>(new Map());
  const [generation, setGeneration] = useState<ReadonlyMap<string, number>>(new Map());
  // A repository whose project lists no protected branch has none, until a change to its protection says otherwise.
  const wanted = useMemo(() => repos.flatMap((repo) => {
    const branches = branchesByRepo[repo.id];
    const changed = generation.get(repo.id);
    if (!branches || (repo.lists_protected_branches === false && changed === undefined)) return [];
    return [{ repoId: repo.id, key: `${changed ?? 0}\n${readKey(branches)}` }];
  }), [branchesByRepo, generation, repos]);

  // The key each repository was last asked for, so a read already under way is not asked for again.
  const asked = useRef(new Map<string, string>());
  useEffect(() => {
    for (const { repoId, key } of wanted) {
      if (asked.current.get(repoId) === key) continue;
      asked.current.set(repoId, key);
      const settle = (branches: Record<string, BranchProtection>) => {
        if (asked.current.get(repoId) === key) setRead((current) => new Map(current).set(repoId, { key, branches }));
      };
      getRepoProtection(repoId).then(settle, () => settle({}));
    }
  }, [wanted]);

  const refresh = useCallback((repoId: string) => {
    setGeneration((current) => new Map(current).set(repoId, (current.get(repoId) ?? 0) + 1));
  }, []);
  const of = useCallback((repoId: string, branch: string) => read.get(repoId)?.branches[branch], [read]);
  return useMemo(() => ({ of, refresh }), [of, refresh]);
}
