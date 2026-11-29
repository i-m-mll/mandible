import type { MandibleCommand } from '../../commands';
import type { RepoBranch } from './projects-model';
import { isBranchBase, type CompareBase, type ProjectsActions } from './projects-state';

/** A branch's commands, for its sidebar row's overflow and its pane's ellipsis. */
export function branchCommands({ repoId, branch, base, actions, copy }: {
  repoId: string;
  branch: RepoBranch;
  base: CompareBase | null;
  actions: Pick<ProjectsActions, 'setBase' | 'clearBase'>;
  copy(text: string): void;
}): MandibleCommand[] {
  const name = branch.branch;
  const id = `${repoId}:${name}`;
  const pinnedHere = base !== null && isBranchBase(base) && base.rev === name;
  const baseTitle = pinnedHere ? 'Clear compare base' : 'Set as compare base';
  return [
    {
      id: `projects.base:${id}`, title: baseTitle, label: `${baseTitle} ${name}`, enabled: true,
      run: () => (pinnedHere ? actions.clearBase(repoId) : actions.setBase(repoId, { rev: name, branch: name })),
    },
    {
      id: `projects.copyBranch:${id}`, title: 'Copy branch name', label: `Copy branch name ${name}`, enabled: true,
      run: () => copy(name),
    },
    ...branch.worktree_path ? [{
      id: `projects.copyWorktree:${id}`, title: 'Copy worktree path', label: `Copy worktree path of ${name}`, enabled: true as const,
      run: () => copy(branch.worktree_path!),
    }] : [],
  ];
}
