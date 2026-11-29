// @vitest-environment jsdom
import { render } from './helpers/notice-test-render';
import { establishTestClientAccess } from './helpers/local-client-access';
import { bindTestInstanceCatalog } from './helpers/instance-operation-fixtures';
import { cleanup, fireEvent, screen, waitFor } from './helpers/dom.js';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';

import { __resetBrowserSessionForTests } from '../ui/src/client-auth-token';
import type { InstanceInfo } from '../ui/src/api';
import { RoutedProjectsView, branchFixture, repoFixture } from './helpers/projects-fixtures';

const copiedPreview: InstanceInfo = {
  role: 'preview',
  instance_id: 'preview-projects',
  installation_id: 'test-installation',
  public_origin: 'http://localhost:19421',
  backend_generation: 'preview-generation',
  allowed_effects: ['ledger:read', 'ledger:write', 'files:preview'],
  writable_roots: ['/tmp/mandible-preview'],
  db_path: '/tmp/mandible-preview/db.sqlite',
  db_path_source: 'test',
};

beforeEach(async () => {
  await establishTestClientAccess();
  bindTestInstanceCatalog(copiedPreview);
});

afterEach(() => {
  cleanup();
  __resetBrowserSessionForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('keeps copied project metadata writable while gating host Git operations', async () => {
  const requests: Array<{ path: string; method: string }> = [];
  const copiedRepo = repoFixture('copied-repo', 'Copied repo', { root: '/tmp/mandible-preview/repo' });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), window.location.origin);
    const method = (init.method ?? 'GET').toUpperCase();
    requests.push({ path: url.pathname, method });
    if (url.pathname === '/api/client-auth/whoami') {
      return new Response(JSON.stringify({ authenticated: true, session: { csrf_token: 'test-csrf' } }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname === '/api/repos/add' && method === 'POST') {
      return new Response(JSON.stringify({ error: 'effect_not_allowed: process:external' }), {
        status: 403, headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname === '/api/repos/links') {
      return new Response('[]', { headers: { 'content-type': 'application/json' } });
    }
    if (url.pathname === '/api/repos') {
      return new Response(JSON.stringify([copiedRepo]), { headers: { 'content-type': 'application/json' } });
    }
    if (url.pathname === '/api/repos/copied-repo' && method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { name?: string };
      return new Response(JSON.stringify({ ...copiedRepo, name: body.name ?? copiedRepo.name }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname === '/api/repos/copied-repo' && method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    return new Response('{}', { headers: { 'content-type': 'application/json' } });
  }));

  const onRescan = vi.fn();
  const props = {
    repos: [copiedRepo],
    branchesByRepo: {
      'copied-repo': [branchFixture('feature/copied')],
    },
    onRescan,
    instance: copiedPreview,
  };
  window.history.replaceState(null, '', '/projects?repo=copied-repo&branch=feature/copied&compare=base..feature');
  const view = render(createElement(RoutedProjectsView, props));

  const addProject = screen.getByRole('button', { name: 'Add project' }) as HTMLButtonElement;
  const pushAll = screen.getByRole('button', { name: 'Push all' }) as HTMLButtonElement;
  // Dynamic route hints admit the attempt; the daemon owns exact effect permission.
  expect(addProject.getAttribute('aria-disabled')).toBeNull();
  expect(pushAll.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(addProject);
  await screen.findByText('effect_not_allowed: process:external');
  expect(requests).toContainEqual({ path: '/api/repos/add', method: 'POST' });
  expect(onRescan).not.toHaveBeenCalled();
  fireEvent.click(pushAll);

  view.rerender(createElement(RoutedProjectsView, { ...props, sidebarHidden: true }));
  expect(screen.queryByRole('complementary', { name: 'Projects' })).toBeNull();
  view.rerender(createElement(RoutedProjectsView, props));
  const projectMenu = () => fireEvent.click(screen.getByRole('button', { name: 'Project actions for Copied repo' }));
  projectMenu();
  expect(screen.getByRole('menuitem', { name: 'Push Copied repo' }).getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(screen.getByRole('menuitem', { name: 'Rename Copied repo' }));
  fireEvent.change(await screen.findByRole('textbox', { name: 'Project name' }), { target: { value: 'Renamed copied repo' } });
  fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
  await waitFor(() => expect(requests).toContainEqual({ path: '/api/repos/copied-repo', method: 'PUT' }));

  await screen.findByRole('button', { name: 'Project actions for Renamed copied repo' });
  fireEvent.click(screen.getByRole('button', { name: 'Project actions for Renamed copied repo' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Remove Renamed copied repo' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
  await waitFor(() => expect(requests).toContainEqual({ path: '/api/repos/copied-repo', method: 'DELETE' }));

  window.dispatchEvent(new Event('focus'));
  expect(onRescan).not.toHaveBeenCalled();
  expect(requests.filter(({ path }) =>
    /\/audit$|\/commits$|\/compare$/.test(path)
    || ['/api/repos/scan', '/api/repos/push', '/api/system/open-path'].includes(path),
  )).toEqual([]);
});
