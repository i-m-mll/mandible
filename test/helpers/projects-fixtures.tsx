import { useEffect, useState, type ComponentProps } from 'react';

import { subscribeRouteChanges } from '../../ui/src/routing';
import { ProjectsView } from '../../ui/src/views/projects/ProjectsView';
import type { Repo, RepoBranch } from '../../ui/src/views/projects/projects-model';

export function repoFixture(id: string, name: string, overrides: Partial<Repo> = {}): Repo {
  return {
    id, name, root: `/repo/${id}`, exists: true, default_branch: 'main', excluded: false, user_modified: false,
    last_scanned_at: null, ...overrides,
  };
}

export function branchFixture(name: string, overrides: Partial<RepoBranch> = {}): RepoBranch {
  return {
    repo_root: '/repo', branch: name, is_current: false, is_worktree: false, worktree_path: null, is_dirty: false,
    ahead: 0, behind: 0, has_upstream: false, ahead_default: 0, behind_default: 0, default_branch: 'main',
    last_commit: null, diff_stat: null, ...overrides,
  };
}

/** The view as the app mounts it: its params follow the URL. */
export function RoutedProjectsView(props: Omit<ComponentProps<typeof ProjectsView>, 'params'>): JSX.Element {
  const [search, setSearch] = useState(() => window.location.search);
  useEffect(() => subscribeRouteChanges(() => setSearch(window.location.search)), []);
  return <ProjectsView {...props} params={Object.fromEntries(new URLSearchParams(search))} />;
}
