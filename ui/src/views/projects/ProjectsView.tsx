import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { canPerformOperation, chooseAndAddRepo, pushRepo, pushRepos, type InstanceInfo } from '../../api';
import { useViewActive } from '../../app-shell';
import { browserSessionFetch } from '../../client-auth-token';
import { useEntityQuery } from '../../components/shared/EntityFilterMenu';
import { DetailPaneNotice } from '../../components/shared/DetailPaneNotice';
import { matchesEntityFilter } from '../../query/entity-filter';
import { BRANCH_DECLARATION, type BranchRow } from '../../types/entity-metadata';
import { BranchPane } from './BranchPane';
import { ProjectOverview } from './ProjectOverview';
import { ProjectsSidebar, branchRowId } from './ProjectsSidebar';
import type { ProjectDialogKind } from './projects-commands';
import { useProjectsLinks, type BranchLinks } from './projects-links';
import {
  IDLE_PUSH,
  branchActivity,
  branchStatus,
  repoTitle,
  unavailableReason,
  type ProjectsActionResult,
  type Repo,
  type RepoBranch,
  type RepoPushState,
} from './projects-model';
import { baseOf, moveTo, useProjectsNavigation, type CompareBase, type ProjectsActions, type RepoPatch } from './projects-state';
import { useRepoProtection } from './useRepoProtection';

type ProjectsViewProps = {
  repos: Repo[];
  branchesByRepo: Record<string, RepoBranch[]>;
  onRescan: () => void | Promise<void>;
  instance?: InstanceInfo | null;
  params?: Record<string, string>;
  sidebarHidden?: boolean;
};

type RepoLoadState = 'pending' | 'ready' | 'error';

type PushRepoResult = {
  branches_pushed: number | string[];
  refs_pushed: number | string[];
  skipped: boolean;
  error?: string;
};

type PushEvent = { type: string; data: Record<string, unknown> };

const REPOS_RESCAN_INTERVAL_MS = 60_000;
const QUERY_DEBOUNCE_MS = 300;
const NO_BRANCH_LINKS: ReadonlyMap<string, BranchLinks> = new Map();
const NO_PARAMS: Record<string, string> = {};

function countPushed(value: number | string[] | undefined): number {
  return Array.isArray(value) ? value.length : value ?? 0;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function useDebounced(value: string, delayMs: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const handle = setTimeout(() => setDebounced(value.trim()), delayMs);
    return () => clearTimeout(handle);
  }, [value, delayMs]);
  return debounced;
}

/** Push activity from the daemon's push events, which the app forwards as `repos:push` window events. */
function pushReducer(state: RepoPushState, { type, data }: PushEvent): RepoPushState {
  const progress = (repoId: unknown, value: 'pushing' | 'done' | 'error') => new Map(state.repoProgress).set(String(repoId), value);
  switch (type) {
    case 'push:started':
      return {
        ...state, active: true, requestPending: false, repoCount: typeof data.repo_count === 'number' ? data.repo_count : null,
        completedCount: 0, repoProgress: new Map(),
      };
    case 'push:repo:progress':
      return { ...state, repoProgress: progress(data.repo_id, 'pushing') };
    case 'push:repo:complete':
      return { ...state, completedCount: state.completedCount + 1, repoProgress: progress(data.repoId, data.error ? 'error' : 'done') };
    case 'push:complete':
    case 'push:error':
      return { ...state, active: false, requestPending: false };
    case 'push:auth:pending':
      return { ...state, requestPending: true };
    case 'push:auth:complete':
      return { ...state, requestPending: false };
    default:
      return state;
  }
}

export function ProjectsView({
  repos: initialRepos,
  branchesByRepo,
  onRescan,
  instance = null,
  params = NO_PARAMS,
  sidebarHidden = false,
}: ProjectsViewProps): JSX.Element {
  const viewActive = useViewActive();
  const [repos, setRepos] = useState<Repo[]>(initialRepos);
  const [repoLoadState, setRepoLoadState] = useState<RepoLoadState>(initialRepos.length > 0 ? 'ready' : 'pending');
  const [push, setPush] = useState<RepoPushState>(IDLE_PUSH);
  const [notice, setNotice] = useState<string | null>(null);
  const [addingProject, setAddingProject] = useState(false);
  const [projectDialog, setProjectDialog] = useState<{ repo: string; kind: ProjectDialogKind } | null>(null);
  // Each repos:scan:completed advances the generation; data read under an older one is stale.
  const [scanGeneration, setScanGeneration] = useState(0);
  const onRescanRef = useRef(onRescan);
  onRescanRef.current = onRescan;

  const { links, error: linksError } = useProjectsLinks({ instance, active: viewActive, scanGeneration });
  const protection = useRepoProtection(repos, branchesByRepo);
  const [queryText, setQueryText] = useState('');
  const query = useDebounced(queryText, QUERY_DEBOUNCE_MS);

  const rows = useMemo(() => repos.flatMap((repo): BranchRow[] => {
    const title = repoTitle(repo);
    return (branchesByRepo[repo.id] ?? []).map((branch) => {
      const branchLinks = links.get(repo.id)?.get(branch.branch);
      const linked = branchLinks?.issues ?? [];
      return {
        id: branchRowId(repo.id, branch.branch),
        repoId: repo.id,
        repoTitle: title,
        repoPath: repo.root,
        branch: branch.branch,
        excluded: repo.excluded,
        status: branchStatus(branch),
        issueState: linked.length === 0 ? 'none' : linked.some((issue) => issue.status !== 'closed') ? 'open' : 'closed',
        issues: linked.map((issue) => ({ id: issue.display_id, title: issue.title })),
        activity: branchActivity(branch),
        ahead: branch.ahead_default,
      };
    });
  }), [branchesByRepo, links, repos]);
  const repoQuery = useEntityQuery(BRANCH_DECLARATION, query, rows);
  const filteredRows = useMemo(
    () => rows.filter((row) => matchesEntityFilter(repoQuery.model, repoQuery.filter, row)),
    [repoQuery.filter, repoQuery.model, rows],
  );
  const showExcluded = (repoQuery.filter.values.excluded?.[0] ?? 'no') !== 'no';

  const repoIds = useMemo(() => repos.map((repo) => repo.id), [repos]);
  const navigation = useProjectsNavigation(params, repoIds);
  const { location, memory, navigate } = navigation;

  const fetchRepos = useCallback(async (withExcluded: boolean) => {
    try {
      const res = await browserSessionFetch(withExcluded ? '/api/repos?include_excluded=true' : '/api/repos');
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { code?: string };
        setRepoLoadState(body.code === 'repo_discovery_pending' ? 'pending' : 'error');
        return;
      }
      const data = await res.json() as unknown;
      if (!Array.isArray(data)) {
        setRepoLoadState('error');
        return;
      }
      setRepos(data as Repo[]);
      setRepoLoadState('ready');
    } catch {
      setRepoLoadState('error');
    }
  }, []);

  useEffect(() => {
    if (initialRepos.length === 0) return;
    setRepos(initialRepos);
    setRepoLoadState('ready');
  }, [initialRepos]);

  useEffect(() => {
    void fetchRepos(showExcluded);
  }, [fetchRepos, showExcluded]);

  useEffect(() => {
    const advance = () => setScanGeneration((generation) => generation + 1);
    window.addEventListener('repos:scan:completed', advance);
    return () => window.removeEventListener('repos:scan:completed', advance);
  }, []);

  const reposGeneration = useRef(0);
  useEffect(() => {
    if (!viewActive || reposGeneration.current === scanGeneration) return;
    reposGeneration.current = scanGeneration;
    void fetchRepos(showExcluded);
  }, [fetchRepos, viewActive, scanGeneration, showExcluded]);

  const canRunScan = canPerformOperation(instance, 'POST', '/api/repos/scan');
  useEffect(() => {
    if (!viewActive || !canRunScan) return undefined;
    const interval = window.setInterval(() => { void onRescanRef.current(); }, REPOS_RESCAN_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, [viewActive, canRunScan]);

  useEffect(() => {
    const handler = (event: Event) => setPush((state) => pushReducer(state, (event as CustomEvent<PushEvent>).detail));
    window.addEventListener('repos:push', handler);
    return () => window.removeEventListener('repos:push', handler);
  }, []);

  const repoById = useMemo(() => new Map(repos.map((repo) => [repo.id, repo])), [repos]);

  const repoRequest = useCallback(async (
    repoId: string,
    method: 'PUT' | 'DELETE',
    body?: RepoPatch,
  ): Promise<ProjectsActionResult & { response?: Response }> => {
    const path = `/api/repos/${encodeURIComponent(repoId)}`;
    const allowed = canPerformOperation(instance, method, path, body);
    if (!allowed) return { ok: false, error: unavailableReason(instance, allowed)! };
    try {
      const response = await browserSessionFetch(path, {
        method,
        ...body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({})) as { error?: string };
        return { ok: false, error: payload.error ?? `${method} ${path} failed with ${response.status}` };
      }
      return { ok: true, response };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  }, [instance]);

  const reported = useCallback((result: ProjectsActionResult): ProjectsActionResult => {
    if (!result.ok) setNotice(result.error);
    return result;
  }, []);

  const actions = useMemo((): ProjectsActions => {
    const setBase = (repoId: string, base: CompareBase | null) => {
      if (location.selection.kind !== 'none' && location.selection.repo === repoId) navigate({ ...location, base });
      else navigation.setRememberedBase(repoId, base);
    };
    return {
      selectOverview: (repo) => navigate(moveTo(location, memory, { kind: 'overview', repo })),
      selectBranch: (repo, branch, focus = null) => navigate(moveTo(location, memory, { kind: 'branch', repo, branch, focus })),
      selectFocus: (focus) => {
        if (location.selection.kind === 'branch') navigate({ ...location, selection: { ...location.selection, focus } });
      },
      setBase: (repo, base) => setBase(repo, base),
      clearBase: (repo) => setBase(repo, null),
      pushRepo: async (repoId) => {
        const title = repoById.has(repoId) ? repoTitle(repoById.get(repoId)!) : repoId;
        const allowed = canPerformOperation(instance, 'POST', `/api/repos/${encodeURIComponent(repoId)}/push`, { scope: 'current' });
        if (!allowed) return reported({ ok: false, error: unavailableReason(instance, allowed)! });
        setPush((state) => ({ ...state, message: null, repoProgress: new Map(state.repoProgress).set(repoId, 'pushing') }));
        try {
          const result = await pushRepo(repoId, 'current') as PushRepoResult;
          const branchCount = countPushed(result.branches_pushed);
          const refCount = countPushed(result.refs_pushed);
          const message = result.error
            ? null
            : result.skipped
              ? `Nothing to push for ${title}.`
              : `Pushed ${title}: ${branchCount} branch${branchCount === 1 ? '' : 'es'}, ${refCount} ref${refCount === 1 ? '' : 's'}.`;
          setPush((state) => ({
            ...state, message, repoProgress: new Map(state.repoProgress).set(repoId, result.error ? 'error' : 'done'),
          }));
          return reported(result.error ? { ok: false, error: `Push failed for ${title}: ${result.error}` } : { ok: true });
        } catch (error) {
          setPush((state) => ({ ...state, repoProgress: new Map(state.repoProgress).set(repoId, 'error') }));
          return reported({ ok: false, error: `Push failed for ${title}: ${errorText(error)}` });
        }
      },
      updateRepo: async (repoId, patch) => {
        const result = await repoRequest(repoId, 'PUT', patch);
        if (!result.ok) return reported(result);
        const updated = await result.response!.json() as Repo;
        setRepos((current) => current.map((repo) => (repo.id === repoId ? updated : repo)));
        return { ok: true };
      },
      removeRepo: async (repoId) => {
        const result = await repoRequest(repoId, 'DELETE');
        if (!result.ok) return reported(result);
        setRepos((current) => current.filter((repo) => repo.id !== repoId));
        return { ok: true };
      },
      rescan: async () => { await onRescanRef.current(); },
    };
  }, [instance, location, memory, navigate, navigation, repoById, repoRequest, reported]);

  const addProject = async () => {
    setAddingProject(true);
    try {
      const added = await chooseAndAddRepo();
      if (added) {
        setRepos((current) => (current.some((repo) => repo.id === added.id) ? current : [...current, added]));
        setRepoLoadState('ready');
      }
    } catch (error) {
      setNotice(errorText(error));
    } finally {
      setAddingProject(false);
    }
  };

  const pushingAll = push.active || push.requestPending;
  const pushProgress = push.requestPending
    ? 'Authenticating...'
    : push.active ? `Pushing... (${push.completedCount}/${push.repoCount ?? '?'})` : null;

  const copy = (text: string) => {
    navigator.clipboard.writeText(text).catch((error: unknown) => setNotice(`Copy failed: ${errorText(error)}`));
  };

  const { selection } = location;
  const overviewRepo = selection.kind === 'overview' ? selection.repo : null;
  useEffect(() => {
    setProjectDialog((current) => (current && current.repo !== overviewRepo ? null : current));
  }, [overviewRepo]);
  const selectedRepo = selection.kind === 'none' ? null : repoById.get(selection.repo) ?? null;
  const selectedBranches = selection.kind === 'none' ? undefined : branchesByRepo[selection.repo];
  const repoLinks = selectedRepo ? links.get(selectedRepo.id) ?? NO_BRANCH_LINKS : NO_BRANCH_LINKS;

  const openProjectDialog = (repo: string, kind: ProjectDialogKind) => {
    actions.selectOverview(repo);
    setProjectDialog({ repo, kind });
  };

  const main = (() => {
    if (selection.kind === 'none') return null;
    if (!selectedRepo) {
      return repoLoadState === 'ready'
        ? <DetailPaneNotice severity="info" placement="inline" title="Project unavailable">{selection.repo}</DetailPaneNotice>
        : null;
    }
    if (selection.kind === 'overview') {
      return (
        <ProjectOverview
          key={selectedRepo.id}
          repo={selectedRepo}
          branches={selectedBranches ?? []}
          links={repoLinks}
          protection={protection}
          push={push}
          actions={actions}
          instance={instance}
          scanGeneration={scanGeneration}
          titleShared={repos.some((repo) => repo.id !== selectedRepo.id && repoTitle(repo) === repoTitle(selectedRepo))}
          dialog={projectDialog?.repo === selectedRepo.id ? projectDialog.kind : null}
          onDialog={(kind) => setProjectDialog(kind ? { repo: selectedRepo.id, kind } : null)}
        />
      );
    }
    if (selectedBranches === undefined) return null;
    const branch = selectedBranches.find((candidate) => candidate.branch === selection.branch);
    if (!branch) {
      return <DetailPaneNotice severity="info" placement="inline" title="Branch unavailable">{selection.branch}</DetailPaneNotice>;
    }
    return (
      <BranchPane
        key={selectedRepo.id}
        repo={selectedRepo}
        branch={branch}
        branches={selectedBranches}
        push={push}
        onProjectDialog={(kind) => openProjectDialog(selectedRepo.id, kind)}
        links={repoLinks.get(branch.branch) ?? null}
        selection={selection}
        base={location.base}
        actions={actions}
        instance={instance}
        scanGeneration={scanGeneration}
      />
    );
  })();

  return (
    <div className="view projects-view">
      {repoLoadState === 'error' ? (
        <DetailPaneNotice
          severity="error"
          source="projects:repos"
          title="Projects could not be refreshed"
          actions={<button type="button" onClick={() => { void fetchRepos(showExcluded); }}>Retry</button>}
        >
          Could not load projects.
        </DetailPaneNotice>
      ) : null}
      {linksError ? (
        <DetailPaneNotice severity="error" source="projects:links" title="Branch links could not be loaded">{linksError}</DetailPaneNotice>
      ) : null}
      {push.requestPending ? (
        <DetailPaneNotice severity="info" source="projects:push-auth">Push is waiting for authentication</DetailPaneNotice>
      ) : null}
      {push.message ? (
        <DetailPaneNotice severity="success" source="projects:push" density="compact">{push.message}</DetailPaneNotice>
      ) : null}
      {notice ? (
        <DetailPaneNotice
          severity="error"
          density="compact"
          title="Project action failed"
          actions={<button type="button" onClick={() => setNotice(null)}>Dismiss</button>}
        >
          {notice}
        </DetailPaneNotice>
      ) : null}
      <div className={`projects-shell${sidebarHidden ? ' projects-shell--sidebar-hidden' : ''}`}>
        <ProjectsSidebar
          hidden={sidebarHidden}
          instance={instance}
          repos={repos}
          branchesByRepo={branchesByRepo}
          protection={protection}
          rows={filteredRows}
          query={repoQuery}
          queryText={queryText}
          onQueryChange={setQueryText}
          links={links}
          selection={selection}
          baseOf={(repo) => baseOf(location, memory, repo)}
          actions={actions}
          pushingAll={pushingAll}
          pushProgress={pushProgress}
          addingProject={addingProject}
          onAddProject={() => { void addProject(); }}
          onPushAll={() => {
            pushRepos('all_ahead').catch((error: unknown) => setNotice(`Push all failed: ${errorText(error)}`));
          }}
          unavailable={(allowed) => unavailableReason(instance, allowed)}
          onCopy={copy}
          onProjectDialog={openProjectDialog}
        />
        <section className="projects-detail" data-app-surface="main" aria-label="Project details">
          {main}
        </section>
      </div>
    </div>
  );
}
