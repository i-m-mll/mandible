// @vitest-environment jsdom
import { bindTestInstanceCatalog } from './helpers/instance-operation-fixtures';
import { render, mainInstance } from './helpers/ui-workspace-fixture';
import { screen, fireEvent, waitFor, act } from './helpers/dom.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';

import { ProjectsView } from '../ui/src/views/projects/ProjectsView';
import { RoutedProjectsView, branchFixture, repoFixture } from './helpers/projects-fixtures';

beforeEach(() => {
  bindTestInstanceCatalog(mainInstance);
  window.localStorage.clear();
});

describe('ProjectsView', () => {

  function auditEntry(
    branch: string | null,
    classification: 'safe_candidate' | 'unique_commits' | 'dirty_worktree' | 'protected' | 'current' | 'app_managed' | 'unknown',
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const safe = classification === 'safe_candidate';
    const worktreePath = branch ? `/repo/one/worktrees/${branch.replaceAll('/', '__')}` : '/repo/one/.codex/worktrees/detached';
    return {
      kind: branch ? 'branch' : 'detached_worktree',
      branch,
      classification,
      preserve_by_default: !safe,
      reason: safe ? 'Reachable from main with a clean worktree.' : `${classification} must be preserved.`,
      blockers: safe ? [] : [`blocked:${classification}`],
      proof: { kind: safe ? 'reachable' : 'unknown', default_branch: 'main', merged: safe ? true : null },
      ahead_default: safe ? 0 : 2,
      behind_default: safe ? 1 : 0,
      default_branch: 'main',
      dirty: classification === 'dirty_worktree',
      status_known: classification !== 'unknown',
      canonical_project: classification !== 'unknown',
      canonical_project_id: classification !== 'unknown' ? 'mandible' : null,
      ambiguous_project: classification === 'unknown',
      worktree_path: worktreePath,
      trash_request: safe ? {
        project: 'mandible',
        checkout_root: '/repo/one',
        branch,
        reason: 'manual',
        issue_refs: [],
      } : null,
      trash_command: safe ? `mandible trash create --project mandible --branch ${branch}` : null,
      ...overrides,
    };
  }

  function stubAuditFetch(
    entries: Record<string, unknown>[] | (() => Record<string, unknown>[]),
    trash?: { status: number; body: Record<string, unknown> },
  ): ReturnType<typeof vi.fn> {
    const mock = vi.fn(async (input: RequestInfo) => {
      const url = String(input);
      if (url.includes('/audit')) {
        return new Response(JSON.stringify({
          repo: { id: 'r1', name: 'Repo One', root: '/repo/one', default_branch: 'main' },
          maintenance_issue_ref: null,
          maintenance_issue_note: 'No maintenance issue is configured.',
          worktree_inventory_known: true,
          entries: typeof entries === 'function' ? entries() : entries,
        }), { headers: { 'content-type': 'application/json' } });
      }
      if (url === '/api/v1/trash' && trash) {
        return new Response(JSON.stringify(trash.body), {
          status: trash.status,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/commits')) {
        return new Response(JSON.stringify({
          repo_root: '/repo/one', branch: 'feature/safe', default_branch: 'main', merge_base: null,
          commits: [], total: 0, limit: 50, offset: 0,
        }), { headers: { 'content-type': 'application/json' } });
      }
      if (url === '/api/repos') {
        return new Response(JSON.stringify([repoFixture('r1', 'Repo One')]), { headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify([]), { headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', mock);
    return mock;
  }

  it('confirms one branch and announces a truthful branch-only result without resetting view state', async () => {
    const safe = auditEntry('feature/safe', 'safe_candidate', { worktree_path: null });
    let rescanResolved = false;
    let resolveRescan!: () => void;
    const rescanPromise = new Promise<void>((resolve) => {
      resolveRescan = () => {
        rescanResolved = true;
        resolve();
      };
    });
    const mockFetch = stubAuditFetch(() => rescanResolved ? [] : [safe], {
      status: 201,
      body: { entry: { id: 'trash-1' }, outcome: { worktree_removed: false, branch_removed: true, worktree_path: null } },
    });
    const onRescan = vi.fn(() => rescanPromise);
    render(createElement(ProjectsView, {
      instance: mainInstance,
      repos: [repoFixture('r1', 'Repo One')],
      branchesByRepo: { r1: [branchFixture('feature/safe'), branchFixture('other')] },
      onRescan,
      params: { repo: 'r1' },
    }));

    await screen.findByText('Safe candidates');
    const search = screen.getByRole('combobox', { name: 'Search branches' }) as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'feature' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run audit' }));
    await waitFor(() => expect(mockFetch.mock.calls.filter(([input]) => String(input).includes('/audit')).length).toBe(2));
    expect(screen.getByRole('tabpanel', { name: 'Branch audit' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Review trash action' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm trash feature/safe' }));
    expect((await screen.findByText(/Branch ref feature\/safe was removed/)).textContent).toContain('feature/safe');
    expect(search.value).toBe('feature');
    expect(screen.getByRole('tabpanel', { name: 'Branch audit' })).toBeTruthy();
    await waitFor(() => expect(onRescan).toHaveBeenCalledTimes(1));
    expect(mockFetch.mock.calls.filter(([input]) => String(input).includes('/audit')).length).toBe(2);
    act(() => resolveRescan());
    await waitFor(() => expect(mockFetch.mock.calls.filter(([input]) => String(input).includes('/audit')).length).toBe(3));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Review trash action' })).toBeNull());
    const trashCall = mockFetch.mock.calls.find(([input]) => String(input) === '/api/v1/trash');
    expect(JSON.parse(String((trashCall?.[1] as RequestInit).body))).toMatchObject({ branch: 'feature/safe', reason: 'manual' });
  });

  it('treats partial removal as an error while announcing completed removal facts', async () => {
    const safe = auditEntry('feature/safe', 'safe_candidate');
    stubAuditFetch([safe], {
      status: 409,
      body: {
        error: 'snapshot is safe but local removal failed',
        code: 'remove_failed',
        detail: { outcome: {
          worktree_removed: true,
          branch_removed: false,
          worktree_path: '/repo/one/worktrees/feature__safe',
        } },
      },
    });
    render(createElement(ProjectsView, {
      instance: mainInstance,
      repos: [repoFixture('r1', 'Repo One')],
      branchesByRepo: { r1: [branchFixture('feature/safe')] },
      onRescan: () => undefined,
      params: { repo: 'r1' },
    }));
    await screen.findByText('Safe candidates');
    fireEvent.click(screen.getByRole('button', { name: 'Review trash action' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm trash feature/safe' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('/repo/one/worktrees/feature__safe');
    expect(alert.textContent).toContain('feature/safe');
  });
});

it('keeps cold and failed project discovery distinct from successful empty results', async () => {
  let phase: 'pending' | 'ready' | 'failed' | 'empty' = 'pending';
  const projects = [repoFixture('r1', 'One'), repoFixture('r2', 'Two')];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    if (!String(input).includes('/api/repos')) return new Response('{}');
    if (phase === 'pending' || phase === 'failed') return new Response(JSON.stringify({ code: `repo_discovery_${phase}` }), { status: 503, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(phase === 'ready' ? projects : []), { headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  window.history.replaceState(null, '', '/projects');
  const repoFetchCount = () => fetchMock.mock.calls.filter(([input]) => String(input) === '/api/repos').length;
  const heading = (name: string) => screen.getByRole('button', { name });
  render(createElement(RoutedProjectsView, { instance: mainInstance, repos: [], branchesByRepo: {}, onRescan: () => undefined }));
  await waitFor(() => expect(repoFetchCount()).toBe(1));
  expect(screen.queryByRole('button', { name: 'One' })).toBeNull();
  phase = 'ready';
  await act(() => window.dispatchEvent(new CustomEvent('repos:scan:completed')));
  await screen.findByRole('button', { name: 'Two' });
  expect(heading('One').getAttribute('aria-current')).toBe('page');
  await act(() => fireEvent.click(screen.getByRole('button', { name: 'Open Two' })));
  await waitFor(() => expect(heading('Two').getAttribute('aria-current')).toBe('page'));
  phase = 'failed';
  await act(() => window.dispatchEvent(new CustomEvent('repos:scan:completed')));
  await waitFor(() => expect(repoFetchCount()).toBe(3));
  expect(heading('Two').getAttribute('aria-current')).toBe('page');
  expect(heading('One')).toBeTruthy();
  phase = 'empty';
  await act(() => window.dispatchEvent(new CustomEvent('repos:scan:completed')));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Two' })).toBeNull());
  expect(repoFetchCount()).toBe(4);
});

it('writes only its own parameters, reads legacy compare links, and leaves other views\' URLs alone', async () => {
  const repos = [repoFixture('r1', 'Repo One'), repoFixture('r2', 'Repo Two')];
  const branchesByRepo = { r1: [branchFixture('main')], r2: [branchFixture('other')] };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (/\/compare|\/commits\//.test(String(input))
    ? new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
    : new Response(JSON.stringify(String(input) === '/api/repos' ? repos : []), { headers: { 'content-type': 'application/json' } }))));
  window.history.replaceState(null, '', '/projects?repo=r1&branch=main&compare=old..new&mode=range&sidebar=hidden&agent_session=bound&sentinel=a%26b%2Bc');
  const props = { repos, branchesByRepo, instance: mainInstance, onRescan: () => undefined };
  const view = render(createElement(RoutedProjectsView, props));
  expect(screen.getByRole('button', { name: 'Select branch main of Repo One' }).getAttribute('aria-current')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Select branch other of Repo Two' }));
  await waitFor(() => expect(new URLSearchParams(window.location.search).get('repo')).toBe('r2'));
  const context = new URLSearchParams(window.location.search);
  expect(context.get('branch')).toBe('other');
  expect([context.get('commit'), context.get('base'), context.get('compare'), context.get('mode')]).toEqual([null, null, null, null]);
  expect(context.get('sidebar')).toBe('hidden');
  expect(context.get('agent_session')).toBe('bound');
  expect(context.get('sentinel')).toBe('a&b+c');
  fireEvent.click(screen.getByRole('button', { name: 'Select branch main of Repo One' }));
  await waitFor(() => expect(new URLSearchParams(window.location.search).get('base')).toBe('old'));
  view.unmount();
  window.history.replaceState(null, '', '/tasks?sentinel=retained');
  render(createElement(ProjectsView, { ...props, params: {} }));
  fireEvent.click(screen.getByRole('button', { name: 'Select branch other of Repo Two' }));
  expect(`${window.location.pathname}${window.location.search}`).toBe('/tasks?sentinel=retained');
});

it('joins each branch to its linked issue, and finds the branch by that issue', async () => {
  const repos = [repoFixture('r1', 'Repo One')];
  const links = [{
    repo_id: 'r1', branch: 'feature/linked', auth_requests: [], sessions: [],
    issues: [{ id: 'abc1234def', display_id: 'abc1234', project_ref: 'one', title: 'Keyring inventory', status: 'open', resolution: null, claimed: true, children: null }],
  }];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const body = url === '/api/repos' ? repos : url === '/api/repos/links' ? links : [];
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  }));
  window.history.replaceState(null, '', '/projects?repo=r1');
  render(createElement(RoutedProjectsView, {
    repos, branchesByRepo: { r1: [branchFixture('main'), branchFixture('feature/linked')] }, instance: mainInstance, onRescan: () => undefined,
  }));
  const linked = await screen.findByRole('button', { name: 'Select branch feature/linked of Repo One' });
  await waitFor(() => expect(linked.textContent).toContain('abc1234'));
  expect(screen.getByRole('button', { name: 'Select branch main of Repo One' }).textContent).not.toContain('abc1234');
  fireEvent.change(screen.getByRole('combobox', { name: 'Search branches' }), { target: { value: 'keyring' } });
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Select branch main of Repo One' })).toBeNull());
  expect(screen.getByRole('button', { name: 'Select branch feature/linked of Repo One' })).toBeTruthy();
});

it('renames the project from its overview dialog, and opens a branch from its overview row', async () => {
  const repos = [repoFixture('r1', 'Repo One')];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/repos/r1' && init?.method === 'PUT') {
      return new Response(JSON.stringify({ ...repos[0], name: 'Renamed' }), { headers: { 'content-type': 'application/json' } });
    }
    if (/\/compare\?|\/commits\//.test(url)) return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(url === '/api/repos' ? repos : []), { headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  window.history.replaceState(null, '', '/projects?repo=r1');
  render(createElement(RoutedProjectsView, {
    repos, branchesByRepo: { r1: [branchFixture('main'), branchFixture('feature/dirty', { is_dirty: true })] }, instance: mainInstance, onRescan: () => undefined,
  }));
  expect(screen.getByRole('region', { name: 'Uncommitted' }).textContent).toContain('feature/dirty');
  fireEvent.click(screen.getByRole('button', { name: 'Project actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: /Rename/ }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Project name' }), { target: { value: 'Renamed' } });
  fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
  expect(JSON.parse(String(put?.[1]?.body))).toEqual({ name: 'Renamed' });
  fireEvent.click(screen.getByRole('button', { name: 'Select branch feature/dirty' }));
  await waitFor(() => expect(new URLSearchParams(window.location.search).get('branch')).toBe('feature/dirty'));
});

it('opens the remove dialog on the overview from the sidebar heading menu', async () => {
  const repos = [repoFixture('r1', 'Repo One')];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/repos/r1' && init?.method === 'DELETE') return new Response('{}', { headers: { 'content-type': 'application/json' } });
    if (/\/compare\?|\/commits/.test(url)) return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(url === '/api/repos' ? repos : []), { headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  window.history.replaceState(null, '', '/projects?repo=r1&branch=main');
  render(createElement(RoutedProjectsView, {
    repos, branchesByRepo: { r1: [branchFixture('main')] }, instance: mainInstance, onRescan: () => undefined,
  }));
  fireEvent.click(await screen.findByRole('button', { name: 'Project actions for Repo One' }));
  fireEvent.click(screen.getByRole('menuitem', { name: /Remove/ }));
  await waitFor(() => expect(new URLSearchParams(window.location.search).get('branch')).toBeNull());
  fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
  await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/repos/r1' && init?.method === 'DELETE')).toBe(true));
});
