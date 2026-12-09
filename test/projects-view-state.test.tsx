// @vitest-environment jsdom
import { bindTestInstanceCatalog } from './helpers/instance-operation-fixtures';
import { operationCatalogFixture } from './helpers/operation-catalog-fixture';
import { bindOperationCatalog } from '../ui/src/api';
import { render, mainInstance } from './helpers/ui-workspace-fixture';
import { screen, fireEvent, waitFor, act, within } from './helpers/dom.js';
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

  function renderOverview(branches: string[]): void {
    render(createElement(ProjectsView, {
      instance: mainInstance,
      repos: [repoFixture('r1', 'Repo One')],
      branchesByRepo: { r1: branches.map((branch) => branchFixture(branch)) },
      onRescan: () => undefined,
      params: { repo: 'r1' },
    }));
  }

  const trashButton = (branch: string) => screen.findByRole('button', { name: `Move ${branch} to the trash` });

  it('enables trash for a safe branch, and disables it with its reason for one with unique commits', async () => {
    const mockFetch = stubAuditFetch([
      auditEntry('feature/safe', 'safe_candidate'),
      auditEntry('feature/unique', 'unique_commits', { reason: 'Has 2 commits not on main.' }),
    ]);
    renderOverview(['feature/safe', 'feature/unique']);
    expect((await screen.findByRole('region', { name: 'Safe to remove' })).textContent).toContain('feature/safe');
    const safe = await trashButton('feature/safe');
    const unique = await trashButton('feature/unique');
    expect(safe.getAttribute('aria-disabled')).toBeNull();
    expect(unique.getAttribute('aria-disabled')).toBe('true');
    expect(unique.getAttribute('data-app-tip')).toContain('Has 2 commits not on main.');
    fireEvent.click(unique);
    expect(mockFetch.mock.calls.some(([input]) => String(input) === '/api/v1/trash')).toBe(false);
  });

  it('trashes a branch at once, then restores the entry the trash returned', async () => {
    let trashed = false;
    const mockFetch = stubAuditFetch(() => trashed ? [] : [auditEntry('feature/safe', 'safe_candidate')], {
      status: 201,
      body: { entry: { id: 'trash-1' }, outcome: { worktree_removed: true, branch_removed: true, worktree_path: '/repo/one/worktrees/feature__safe' } },
    });
    renderOverview(['feature/safe', 'other']);
    const search = screen.getByRole('combobox', { name: 'Search branches' }) as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'feature' } });
    const button = await trashButton('feature/safe');
    trashed = true;
    fireEvent.click(button);
    const restore = await screen.findByRole('button', { name: 'Restore feature/safe' });
    const trashCall = mockFetch.mock.calls.find(([input]) => String(input) === '/api/v1/trash');
    expect(JSON.parse(String((trashCall?.[1] as RequestInit).body))).toMatchObject({ branch: 'feature/safe', reason: 'manual' });
    expect(search.value).toBe('feature');
    fireEvent.click(restore);
    await waitFor(() => expect(mockFetch.mock.calls.some(([input, init]) => (
      String(input) === '/api/v1/trash/trash-1/restore' && (init as RequestInit | undefined)?.method === 'POST'
    ))).toBe(true));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Restore feature/safe' })).toBeNull());
  });

  it('reports a partial removal, worktree removed and branch kept, as an error', async () => {
    stubAuditFetch([auditEntry('feature/safe', 'safe_candidate')], {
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
    renderOverview(['feature/safe']);
    fireEvent.click(await trashButton('feature/safe'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('/repo/one/worktrees/feature__safe');
    expect(alert.textContent).toContain('feature/safe was not removed');
    expect(screen.queryByRole('button', { name: 'Restore feature/safe' })).toBeNull();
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
    repo_id: 'r1', branch: 'feature/linked', requests: [], sessions: [],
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

it('saves protected branches through a signed request, keeping the dialog open on a refusal', async () => {
  const catalog = operationCatalogFixture(mainInstance) as { routes: Array<{ method: string; path: string; effects: string[] | null }> };
  const route = { method: 'PUT', path: '/api/projects/:ref/protected-branches', effects: ['ledger:write'] };
  if (!catalog.routes.some((entry) => entry.method === route.method && entry.path === route.path)) {
    expect(bindOperationCatalog(mainInstance, { ...catalog, routes: [...catalog.routes, route] })).toBe(true);
  }
  const repos = [repoFixture('r1', 'Repo One')];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const signatures: Array<(response: Response) => void> = [];
  const puts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/projects/r1/protected-branches' && init?.method === 'PUT') {
      puts.push(JSON.parse(String(init.body)));
      return new Promise<Response>((resolve) => signatures.push(resolve));
    }
    if (url === '/api/projects/r1/protected-branches?repository=%2Frepo%2Fr1') return json({ branches: ['main', 'release'], not_in_effect: ['main'], unheld: ['release'] });
    if (/\/compare\?|\/commits/.test(url)) return json({}, 404);
    return json(url === '/api/repos' ? repos : []);
  }));
  window.history.replaceState(null, '', '/projects?repo=r1');
  render(createElement(RoutedProjectsView, {
    repos, branchesByRepo: { r1: [branchFixture('main'), branchFixture('develop')] }, instance: mainInstance, onRescan: () => undefined,
  }));
  fireEvent.click(screen.getByRole('button', { name: 'Project actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: /Protected branches/ }));
  const dialog = await screen.findByRole('dialog');
  const release = await within(dialog).findByRole('checkbox', { name: 'release' });
  // A listed branch not protected in this repository is protected again with one signed change of the unchanged set.
  fireEvent.click(within(dialog).getByRole('button', { name: 'Protect main' }));
  await waitFor(() => expect(signatures).toHaveLength(1));
  expect(puts[0]).toEqual({ branches: ['main', 'release'], repository: '/repo/r1' });
  await act(async () => signatures[0](json({ error: 'The operator declined.', code: 'operator_signature_declined' }, 409)));
  await waitFor(() => expect(dialog.textContent).toContain('The operator declined.'));
  // A listed branch no checkout holds shows the notice with nothing to act on.
  expect(within(release.closest('.reference-row') as HTMLElement).queryByRole('button', { name: 'Protect release' })).toBeNull();
  expect(release.closest('.reference-row')!.textContent).toContain('Not in effect');
  fireEvent.change(within(dialog).getByRole('combobox', { name: 'Branch to protect' }), { target: { value: 'develop' } });
  fireEvent.keyDown(within(dialog).getByRole('combobox', { name: 'Branch to protect' }), { key: 'Enter' });
  const save = within(dialog).getByRole('button', { name: /Save/ });
  fireEvent.click(save);

  await waitFor(() => expect(signatures).toHaveLength(2));
  expect(puts[1]).toEqual({ branches: ['develop', 'main', 'release'], repository: '/repo/r1' });
  expect((within(dialog).getByRole('checkbox', { name: 'main' }) as HTMLInputElement).disabled).toBe(true);
  expect((within(dialog).getAllByRole('button').find((button) => button.getAttribute('type') === 'submit') as HTMLButtonElement).disabled).toBe(true);
  await act(async () => signatures[1](json({ error: 'The operator declined.', code: 'operator_signature_declined' }, 409)));
  await waitFor(() => expect(dialog.textContent).toContain('The operator declined.'));
  expect(screen.getByRole('dialog')).toBe(dialog);

  fireEvent.click(within(dialog).getByRole('button', { name: /Save/ }));
  await waitFor(() => expect(signatures).toHaveLength(3));
  expect(puts[2]).toEqual({ branches: ['develop', 'main', 'release'], repository: '/repo/r1' });
  await act(async () => signatures[2](json({ branches: ['develop', 'main', 'release'] })));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

// Issue 60e5e03 — the branch row shows the branch's protection in its repository, read from the daemon.
it('shows Not in effect with Protect Branch on the row of a listed branch not protected here, and no mark on an unprotected main', async () => {
  const catalog = operationCatalogFixture(mainInstance) as { routes: Array<{ method: string; path: string; effects: string[] | null }> };
  const routes = [
    { method: 'PUT', path: '/api/projects/:ref/protected-branches', effects: ['ledger:write'] },
    { method: 'GET', path: '/api/repos/:id/protection', effects: ['ledger:read'] },
  ].filter((route) => !catalog.routes.some((entry) => entry.method === route.method && entry.path === route.path));
  if (routes.length) expect(bindOperationCatalog(mainInstance, { ...catalog, routes: [...catalog.routes, ...routes] })).toBe(true);
  const repos = [repoFixture('r1', 'Repo One')];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const protection: Array<Record<string, string>> = [{ develop: 'not_confirmed', release: 'protected' }, { develop: 'protected', release: 'protected' }];
  let reads = 0;
  const puts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/repos/r1/protection') return json({ branches: protection[Math.min(reads++, 1)] });
    if (url === '/api/projects/r1/protected-branches' && init?.method === 'PUT') {
      puts.push(JSON.parse(String(init.body)));
      return json({ branches: ['develop', 'release'], changed: true });
    }
    if (url === '/api/projects/r1/protected-branches?repository=%2Frepo%2Fr1') return json({ branches: ['develop', 'release'], not_in_effect: ['develop'], unheld: [] });
    if (/\/compare\?|\/commits/.test(url)) return json({}, 404);
    return json(url === '/api/repos' ? repos : []);
  }));
  window.history.replaceState(null, '', '/projects?repo=r1');
  render(createElement(RoutedProjectsView, {
    repos, branchesByRepo: { r1: [branchFixture('main'), branchFixture('develop'), branchFixture('release')] }, instance: mainInstance, onRescan: () => undefined,
  }));
  const row = (branch: string) => screen.getByRole('button', { name: `Select branch ${branch}` }).closest('.reference-row') as HTMLElement;
  const protect = await within(row('develop')).findByRole('button', { name: 'Protect develop' });
  expect(row('develop').textContent).toContain('Not in effect');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(within(row('release')).getByLabelText('Protected')).toBeTruthy();
  expect(within(row('main')).queryByLabelText('Protected')).toBeNull();
  expect(row('main').textContent).not.toContain('Not in effect');

  fireEvent.click(protect);
  await waitFor(() => expect(puts).toEqual([{ branches: ['develop', 'release'], repository: '/repo/r1' }]));
  await waitFor(() => expect(within(row('develop')).queryByRole('button', { name: 'Protect develop' })).toBeNull());
  expect(within(row('develop')).getByLabelText('Protected')).toBeTruthy();
});

// Issue 60e5e03 — the view asks for protection only in repositories whose project lists a protected branch.
it('reads no protection for a repository whose project lists no protected branch', async () => {
  const catalog = operationCatalogFixture(mainInstance) as { routes: Array<{ method: string; path: string; effects: string[] | null }> };
  const route = { method: 'GET', path: '/api/repos/:id/protection', effects: ['ledger:read'] };
  if (!catalog.routes.some((entry) => entry.method === route.method && entry.path === route.path)) {
    expect(bindOperationCatalog(mainInstance, { ...catalog, routes: [...catalog.routes, route] })).toBe(true);
  }
  const repos = ['r1', 'r2', 'r3', 'r4'].map((id, index) => repoFixture(id, `Repo ${id}`, { lists_protected_branches: index < 1 }));
  const asked: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const read = /^\/api\/repos\/(\w+)\/protection$/.exec(url);
    if (read) {
      asked.push(read[1]!);
      return json({ branches: { main: 'protected' } });
    }
    if (/\/compare\?|\/commits/.test(url)) return json({}, 404);
    return json(url === '/api/repos' ? repos : []);
  }));
  window.history.replaceState(null, '', '/projects');
  render(createElement(RoutedProjectsView, {
    repos, branchesByRepo: Object.fromEntries(repos.map((repo) => [repo.id, [branchFixture('main')]])), instance: mainInstance, onRescan: () => undefined,
  }));
  // One effect asks for every shown repository at once.
  await waitFor(() => expect(asked).toEqual(['r1']));
});
