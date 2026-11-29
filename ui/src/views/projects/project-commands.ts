import { canPerformOperation, type InstanceInfo } from '../../api';
import type { MandibleCommand } from '../../commands';
import { repoTitle, unavailableReason, type Repo } from './projects-model';
import type { ProjectsActions } from './projects-state';

/** What can be done to a project, wherever it is offered: its sidebar heading and its overview header. */
export type ProjectCommands = Record<'push' | 'rename' | 'exclude' | 'rescan' | 'remove', MandibleCommand>;

/** A project's commands; Rename and Remove run the caller's dialog or confirmation. */
export function projectCommands({ repo, instance, actions, rename, remove }: {
  repo: Repo;
  instance: InstanceInfo | null;
  actions: ProjectsActions;
  rename(): void;
  remove(): void;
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
      run: rename,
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
      run: remove,
    },
  };
}
