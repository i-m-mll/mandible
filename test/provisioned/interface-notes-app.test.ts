// @provisioned chromium
/**
 * On Mandible's own page the notes toolbar is in the top layer above the app's
 * menus, which are manual popovers: a note made on an item of an open menu has
 * its editor and its pin drawn above that menu, and the menu stays open. The
 * Send menu, opened from the toolbar, is drawn above the toolbar.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, type Browser, type Page, type Route } from 'playwright-core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { injectStartupFrame } from '../../src/startup-frame';
import type { LedgerIssueDetailProjection } from '../../ui/src/api';
import { launchTestBrowser } from '../helpers/chromium';
import { bundleFixture, type FixtureBundle } from '../helpers/fixture-bundle';

const page = injectStartupFrame(readFileSync(resolve('ui/index.html'), 'utf8'));
let app: FixtureBundle;
let browser: Browser;

beforeAll(async () => {
  app = await bundleFixture({
    entryPoints: ['ui/src/app.tsx'], entryNames: 'app', assetNames: 'assets/[name]-[hash]',
    format: 'esm', outdir: '/dist', loader: { '.woff2': 'file', '.woff': 'file', '.ttf': 'file' },
  });
  browser = await launchTestBrowser(chromium);
});
afterAll(async () => { await browser?.close(); });

const author = { id: null, type: 'external_adapter', display: 'agent', legacy_display: 'agent', attribution: null } as const;
const detail: LedgerIssueDetailProjection = {
  associated_artifacts: [], detail_stage: 'full', work_notes: '', work_notes_revision: null, worker_status: 'none',
  issue_branches: [], dependencies: [], dependency_warning: false, timeline_partial: false,
  id: 'aaa1111', display_id: 'aaa1111',
  project: { work_repo_id: null, project_key: 'mandible', id: 'project-1', display_name: 'Mandible', remote_identity: '', upstream_identity: '',
    repo_id: 'mandible', repo_name: 'mandible', repo_root: null, default_branch: 'main' },
  title: 'Broken sidebar', body: 'The sidebar is broken.', status: 'open', resolution: null, kind: 'bug', priority: 'normal', source: 'mandible',
  author, created_at: 1, updated_at: 1, closed_at: null, aliases: [], tags: [], comments: [], checkpoints: [],
  timeline: [{ id: 'aaa1111:body', kind: 'body', ordinal: 0, body: 'The sidebar is broken.', author, source: 'mandible', created_at: 1, updated_at: 1 }],
  relationships: [], work_units: [], sessions: [], requests: [],
};

const api: Record<string, unknown> = {
  '/api/issues/mandible/aaa1111/ledger-detail': detail,
  '/api/client-auth/whoami': { authenticated: true, session: { family_id: 'notes', audience: 'production', csrf_token: 'notes-csrf', effect_ceiling: ['ledger:read', 'ledger:write'] } },
  '/api/health': { status: 'ok', ready: true, startup_commit: { hash: 'test', summary: 'test', date: '' }, instance: null },
  '/api/issues': { repos: [{
    repo_id: 'mandible', repo_name: 'mandible', repo_root: '/work/mandible', open_count: 1, delivered_count: 0, closed_count: 0,
    issues: [{ id: 'aaa1111', repo_id: 'mandible', repo_name: 'mandible', title: 'Broken sidebar', status: 'open', kind: 'bug', tags: [],
      author: 'agent', created_at: '2026-05-30T12:00:00.000Z', description: '' }],
  }] },
  '/api/interface-notes/destinations': { project: 'mandible', issues: [] },
  '/api/dashboard/badges': { request: 0, notifications: 0, projects: 0, briefing: 0, incidents: 0, tasks: 0 },
};

/** Answers the app's requests; interface notes are kept as the daemon would, in `notes`. */
function serve(route: Route, notes: unknown[]): Promise<void> {
  const request = route.request();
  const { pathname } = new URL(request.url());
  if (!pathname.startsWith('/api/') && !pathname.startsWith('/dist/')) return route.fulfill({ contentType: 'text/html', body: page });
  if (pathname === '/dist/app.css') return route.fulfill({ contentType: 'text/css', body: app.css });
  const file = app.files.find(output => output.path === pathname);
  if (file) return route.fulfill({ contentType: pathname.endsWith('.js') ? 'text/javascript' : 'application/octet-stream', body: Buffer.from(file.contents) });
  if (pathname === '/api/interface-notes' && request.method() === 'POST') {
    const note = { ...request.postDataJSON(), comment_id: null, issue_id: null, issue_ref: null, created_at: 1, updated_at: 1 };
    notes.push(note);
    return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify(note) });
  }
  if (pathname === '/api/interface-notes') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ notes }) });
  if (pathname.startsWith('/api/')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify(api[pathname] ?? {}) });
  return route.fulfill({ status: 404, body: '' });
}

async function openApp() {
  const tab = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  tab.setDefaultTimeout(5000);
  const notes: unknown[] = [];
  await tab.route('**/*', (route) => serve(route, notes));
  await tab.addInitScript(() => localStorage.setItem('mandible.agentation.visible:v1', 'true'));
  await tab.goto('http://localhost/issues');
  await tab.locator(LAUNCHER).waitFor();
  return { tab, notes };
}

const LAUNCHER = '[aria-label="Start feedback mode"]';

/** Whether the element drawn at the centre of `selector`'s first match is inside `inside`. */
function drawnInside(tab: Page, selector: string, inside: string): Promise<boolean> {
  return tab.locator(selector).first().evaluate((element, within) => {
    const box = element.getBoundingClientRect();
    return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest(within) != null;
  }, inside);
}

it.each([
  { menu: 'the filter panel', open: 'Advanced issue filters', panel: '[aria-label="Issue filter controls"]' },
  { menu: 'the detail pane menu', open: 'More', panel: '[role="menu"]' },
])('draws a note made in $menu above it, and keeps it open', async ({ open, panel }) => {
  const { tab, notes } = await openApp();
  await tab.getByRole('button', { name: open, exact: true }).click();
  const opened = tab.locator(panel);
  await opened.waitFor();
  await tab.locator(LAUNCHER).click();
  await opened.locator('button').first().click();
  const editor = tab.getByPlaceholder('What should change?');
  await editor.waitFor();
  expect(await drawnInside(tab, '[data-annotation-popup]', 'agentation-toolbar')).toBe(true);
  await editor.fill(`Note in ${open}`);
  await editor.press('Enter');
  await expect.poll(() => notes.length).toBe(1);
  await tab.locator('[data-annotation-marker]').waitFor();
  expect(await drawnInside(tab, '[data-annotation-marker]', 'agentation-toolbar')).toBe(true);
  expect(await opened.isVisible()).toBe(true);
  await tab.close();
});

it('draws the Send menu above the toolbar', async () => {
  const { tab, notes } = await openApp();
  await tab.locator(LAUNCHER).click();
  await tab.getByRole('button', { name: 'Broken sidebar', exact: true }).click();
  await tab.getByPlaceholder('What should change?').fill('Fix the sidebar');
  await tab.keyboard.press('Enter');
  await expect.poll(() => notes.length).toBe(1);
  await tab.locator('[aria-label="Send Annotations"]').click();
  await tab.getByRole('menuitem', { name: 'New issue' }).waitFor();
  expect(await drawnInside(tab, '.interface-notes-menu', '.interface-notes-menu')).toBe(true);
  await tab.close();
});
