// @vitest-environment jsdom
import { bindTestInstanceCatalog } from './helpers/instance-operation-fixtures';
import { render, mainInstance } from './helpers/ui-workspace-fixture';
import { fireEvent, screen, waitFor } from './helpers/dom.js';
import { beforeEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';

import { RoutedProjectsView, branchFixture, repoFixture } from './helpers/projects-fixtures';

beforeEach(() => {
  bindTestInstanceCatalog(mainInstance);
  window.localStorage.clear();
});

const repos = [repoFixture('r1', 'Repo One')];
const branchesByRepo = { r1: [branchFixture('main'), branchFixture('feature/x', { ahead_default: 1 }), branchFixture('other'), branchFixture('wip', { is_dirty: true, worktree_path: '/repo/r1/worktrees/wip' })] };
const commit = (hash: string) => ({
  hash, short_hash: hash.slice(0, 7), message: `Commit ${hash}`, author: 'A', date: '2026-01-01T00:00:00Z', parents: [], body: '',
});

// main's first-parent chain is tip, merge, base; the merge brought in topic, and topic's own merge brought in nested.
const history: Record<string, { hash: string; parents: string[] }[]> = {
  chain: [{ hash: 'f1'.repeat(20), parents: ['e1'.repeat(20)] }, { hash: 'e1'.repeat(20), parents: ['b1'.repeat(20), 'c1'.repeat(20)] }, { hash: 'b1'.repeat(20), parents: [] }],
  ['e1'.repeat(20)]: [{ hash: 'c1'.repeat(20), parents: ['b1'.repeat(20), 'd1'.repeat(20)] }],
  ['c1'.repeat(20)]: [{ hash: 'd1'.repeat(20), parents: ['b1'.repeat(20)] }],
};

function stubDaemon(links: unknown[] = []) {
  const compares: Record<string, string>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost');
    let body: unknown = [];
    if (url.pathname.endsWith('/merges')) {
      body = { merges: url.pathname.includes('d1d1d1') ? ['e1'.repeat(20), 'c1'.repeat(20)] : [] };
    } else if (url.pathname.endsWith('/branches/main/commits')) {
      const page = history[url.searchParams.get('merge') ?? 'chain']!.map((entry) => ({ ...commit(entry.hash), parents: entry.parents, classification: 'unique' }));
      body = { repo_root: '/repo/r1', branch: 'main', default_branch: 'main', merge_base: null, commits: page, total: page.length, limit: 50, offset: 0 };
    } else
    if (url.pathname === '/api/repos') body = repos;
    else if (url.pathname === '/api/repos/links') body = links;
    else if (url.pathname.endsWith('/compare')) {
      compares.push(Object.fromEntries(url.searchParams));
      body = {
        repo_root: '/repo/r1', mode: url.searchParams.get('mode'), from: 'a'.repeat(40), to: 'b'.repeat(40), files: [],
        comparison: { base_sha: 'a'.repeat(40), head_sha: 'b'.repeat(40), merge_base_sha: 'a'.repeat(40) },
      };
    } else if (url.pathname.includes('/commits/')) body = commit(decodeURIComponent(url.pathname.split('/').pop()!));
    else if (url.pathname.endsWith('/commits')) {
      body = { repo_root: '/repo/r1', branch: 'feature/x', default_branch: 'main', merge_base: null, commits: [], total: 0, limit: 50, offset: 0 };
    }
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  }));
  return compares;
}

function show(search: string) {
  window.history.replaceState(null, '', `/projects?${search}`);
  return render(createElement(RoutedProjectsView, { repos, branchesByRepo, instance: mainInstance, onRescan: () => undefined }));
}

it.each([
  ['all changes without a base', 'repo=r1&branch=feature/x', { mode: 'merge-base', from: 'main', to: 'feature/x' }],
  ['a commit without a base', 'repo=r1&branch=feature/x&commit=c0ffee1', { mode: 'commit', to: 'c0ffee1' }],
  ['the newest commit of the default branch', 'repo=r1&branch=main', { mode: 'commit', to: 'main' }],
  ['all changes against a base from another branch', 'repo=r1&branch=feature/x&base=dead001&base_branch=other', { mode: 'merge-base', from: 'dead001', to: 'feature/x' }],
  ['a commit against a base', 'repo=r1&branch=feature/x&commit=c0ffee1&base=dead001&base_branch=other', { mode: 'pair', from: 'dead001', to: 'c0ffee1' }],
  ['a dirty worktree against its HEAD, whatever the base', 'repo=r1&branch=wip&changes=uncommitted&base=dead001&base_branch=other', { mode: 'worktree', to: 'wip' }],
  ['all changes once the worktree has no uncommitted changes', 'repo=r1&branch=feature/x&changes=uncommitted', { mode: 'merge-base', from: 'main', to: 'feature/x' }],
])('diffs %s', async (_case, search, expected) => {
  const compares = stubDaemon();
  show(search);
  await waitFor(() => expect(compares).toHaveLength(1));
  expect(compares[0]).toEqual(expected);
});

it('shows the references footer only for a branch with work units', async () => {
  stubDaemon([{
    repo_id: 'r1', branch: 'feature/x', auth_requests: [], sessions: [],
    issues: [{ id: 'abc1234def', display_id: 'abc1234', project_ref: 'one', title: 'Linked issue', status: 'open', resolution: null, claimed: true, children: null }],
  }]);
  const linked = show('repo=r1&branch=feature/x');
  await screen.findByText('Linked issue');
  linked.unmount();
  show('repo=r1&branch=other');
  await screen.findByRole('button', { name: 'Select all changes' });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Select branch feature/x of Repo One' }).textContent).toContain('abc1234'));
  expect(screen.queryByLabelText('Branch footer')).toBeNull();
});

it('offers uncommitted changes only for a dirty worktree, and selects them from that row', async () => {
  stubDaemon();
  const view = show('repo=r1&branch=feature/x');
  expect(screen.queryByRole('button', { name: 'Select uncommitted changes' })).toBeNull();
  view.unmount();
  show('repo=r1&branch=wip');
  fireEvent.click(await screen.findByRole('button', { name: 'Select uncommitted changes' }));
  await waitFor(() => expect(new URLSearchParams(window.location.search).get('changes')).toBe('uncommitted'));
});

it('folds the commits a merge brought in under it, and unfolds the merges that hold a selected commit', async () => {
  stubDaemon();
  const view = show('repo=r1&branch=main');
  const rows = async () => [...(await screen.findByLabelText('main commits')).querySelectorAll('[data-sidebar-item]')]
    .map((row) => row.getAttribute('data-sidebar-item')!.slice(0, 2));
  await waitFor(async () => expect(await rows()).toEqual(['f1', 'e1', 'b1']));
  fireEvent.click(screen.getByRole('button', { name: 'Expand merged commits of e1e1e1e' }));
  await waitFor(async () => expect(await rows()).toEqual(['f1', 'e1', 'c1', 'b1']));
  view.unmount();

  const scrolled: Element[] = [];
  Element.prototype.scrollIntoView = vi.fn(function (this: Element) { scrolled.push(this); });
  show(`repo=r1&branch=main&commit=${'d1'.repeat(20)}`);
  await waitFor(async () => expect(await rows()).toEqual(['f1', 'e1', 'c1', 'd1', 'b1']));
  await waitFor(() => expect(scrolled.map((row) => row.getAttribute('data-sidebar-item'))).toEqual(['d1'.repeat(20)]));
});
