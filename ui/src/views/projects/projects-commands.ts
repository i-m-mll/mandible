import { canPerformOperation, type InstanceInfo } from '../../api';
import type { MandibleCommand } from '../../commands';
import { repoTitle, unavailableReason, type Repo, type RepoBranch } from './projects-model';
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

/** The project dialogs that Rename, Protected branches and Remove open. */
export type ProjectDialogKind = 'rename' | 'protect' | 'remove';

/** What can be done to a project, wherever it is offered: its sidebar heading and its overview header. */
export type ProjectCommands = Record<'push' | 'rename' | 'protect' | 'exclude' | 'rescan' | 'remove', MandibleCommand>;

/** A project's commands; Rename, Protected branches and Remove open the caller's dialog. */
export function projectCommands({ repo, instance, actions, openDialog }: {
  repo: Repo;
  instance: InstanceInfo | null;
  actions: ProjectsActions;
  openDialog(dialog: ProjectDialogKind): void;
}): ProjectCommands {
  const title = repoTitle(repo);
  const path = `/api/repos/${encodeURIComponent(repo.id)}`;
  const state = (method: string, route: string, body?: unknown) => {
    const reason = unavailableReason(instance, canPerformOperation(instance, method, route, body));
    return reason ? { enabled: false as const, reason } : { enabled: true as const };
  };
  const include = repo.excluded ? 'Include' : 'Exclude';
  return {
    push: {
      id: `projects.push:${repo.id}`, title: 'Push', label: `Push ${title}`,
      ...state('POST', `${path}/push`, { scope: 'current' }),
      run: () => { void actions.pushRepo(repo.id); },
    },
    rename: {
      id: `projects.rename:${repo.id}`, title: 'Rename', label: `Rename ${title}`,
      ...state('PUT', path, { name: title }),
      run: () => openDialog('rename'),
    },
    protect: {
      id: `projects.protect:${repo.id}`, title: 'Protected branches', label: `Protected branches of ${title}`,
      ...state('PUT', `/api/projects/${encodeURIComponent(repo.id)}/protected-branches`, { branches: [] }),
      run: () => openDialog('protect'),
    },
    exclude: {
      id: `projects.exclude:${repo.id}`, title: include, label: `${include} ${title}`,
      ...state('PUT', path, { excluded: !repo.excluded }),
      run: () => { void actions.updateRepo(repo.id, { excluded: !repo.excluded }); },
    },
    rescan: {
      id: `projects.rescan:${repo.id}`, title: 'Rescan', label: 'Rescan projects',
      ...state('POST', '/api/repos/scan'),
      run: () => { void actions.rescan(); },
    },
    remove: {
      id: `projects.remove:${repo.id}`, title: 'Remove', label: `Remove ${title}`,
      ...state('DELETE', path),
      run: () => openDialog('remove'),
    },
  };
}
