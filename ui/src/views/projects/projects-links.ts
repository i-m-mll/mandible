import { useEffect, useRef, useState } from 'react';

import { canPerformOperation, getRepoLinks, type InstanceInfo, type RepoBranchLinks } from '../../api';

/** The issues, approval requests and sessions a branch's work units belong to, each newest first. */
export type BranchLinks = RepoBranchLinks;

/** Links by repository id, then by branch name; a branch without work units is absent. */
export type ProjectsLinks = ReadonlyMap<string, ReadonlyMap<string, BranchLinks>>;

const NONE: ProjectsLinks = new Map();

export function indexLinks(links: readonly BranchLinks[]): ProjectsLinks {
  const byRepo = new Map<string, Map<string, BranchLinks>>();
  for (const entry of links) {
    const branches = byRepo.get(entry.repo_id) ?? new Map<string, BranchLinks>();
    branches.set(entry.branch, entry);
    byRepo.set(entry.repo_id, branches);
  }
  return byRepo;
}

/**
 * Every branch's links, read while the view is active and again after each scan. The previous links stay shown
 * while a read is in flight or after it fails.
 */
export function useProjectsLinks({ instance, active, scanGeneration }: {
  instance: InstanceInfo | null;
  active: boolean;
  scanGeneration: number;
}): { links: ProjectsLinks; error: string | null } {
  const [links, setLinks] = useState<ProjectsLinks>(NONE);
  const [error, setError] = useState<string | null>(null);
  const readGeneration = useRef<number | null>(null);
  const allowed = canPerformOperation(instance, 'GET', '/api/repos/links');
  useEffect(() => {
    if (!active || !allowed || readGeneration.current === scanGeneration) return undefined;
    readGeneration.current = scanGeneration;
    let current = true;
    let settled = false;
    getRepoLinks().then(indexLinks).then(
      (indexed) => {
        settled = true;
        if (!current) return;
        setLinks(indexed);
        setError(null);
      },
      (failure: unknown) => {
        settled = true;
        if (!current) return;
        readGeneration.current = null;
        setError(failure instanceof Error ? failure.message : String(failure));
      },
    );
    return () => {
      current = false;
      // A read abandoned in flight did not read this generation.
      if (!settled) readGeneration.current = null;
    };
  }, [active, allowed, scanGeneration]);
  return { links, error };
}
