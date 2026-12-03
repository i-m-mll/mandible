// @provisioned chromium
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, webkit, type Route } from 'playwright-core';
import { beforeAll, expect, it } from 'vitest';
import type { HostAppTheme } from '../../src/host-user-preferences';
import { injectStartupFrame, stampThemeMode } from '../../src/startup-frame';
import { launchTestBrowser } from '../helpers/chromium';
import { bundleFixture, type FixtureBundle } from '../helpers/fixture-bundle';

const ORIGIN = 'http://localhost';
const framed = injectStartupFrame(readFileSync(resolve('ui/index.html'), 'utf8'));
let app: FixtureBundle;

beforeAll(async () => {
  app = await bundleFixture({
    entryPoints: ['ui/src/app.tsx'], entryNames: 'app', assetNames: 'assets/[name]-[hash]',
    format: 'esm', outdir: '/dist', loader: { '.woff2': 'file', '.woff': 'file', '.ttf': 'file' },
  });
});

const api: Record<string, unknown> = {
  '/api/client-auth/whoami': { authenticated: true, session: { family_id: 'startup', audience: 'production', csrf_token: 'startup-csrf', effect_ceiling: ['ledger:read', 'ledger:write'] } },
  '/api/health': { status: 'ok', ready: true, startup_commit: { hash: 'test', summary: 'test', date: '' }, instance: null },
  '/api/issues': { repos: [] },
  '/api/dashboard/badges': { request: 0, notifications: 0, projects: 0, briefing: 0, incidents: 0, tasks: 0 },
};

function serve(route: Route, page: string, cssHeld: Promise<void>): Promise<void> {
  const { pathname } = new URL(route.request().url());
  if (pathname === '/' || pathname === '/issues') return route.fulfill({ contentType: 'text/html', body: page });
  if (pathname === '/dist/app.css') return cssHeld.then(() => route.fulfill({ contentType: 'text/css', body: app.css }));
  const file = app.files.find(output => output.path === pathname);
  if (file) return route.fulfill({ contentType: pathname.endsWith('.js') ? 'text/javascript' : 'application/octet-stream', body: Buffer.from(file.contents) });
  if (pathname === '/api/events' || pathname.startsWith('/api/sse')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
  if (pathname.startsWith('/api/')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify(api[pathname] ?? {}) });
  return route.fulfill({ status: 404, body: '' });
}

type Reveal = { transitions: string[]; color: string };

const engines = [chromium, webkit];
const themes: Array<{ scheme: 'light' | 'dark'; mode: HostAppTheme }> = [
  { scheme: 'light', mode: 'system' },
  { scheme: 'dark', mode: 'system' },
  { scheme: 'dark', mode: 'light' },
];
const cases = engines.flatMap(engine => themes.map(theme => ({ name: engine.name(), engine, ...theme })));

it.each(cases)('reveals the app in its final styles when the stylesheet loses the race in $name, $scheme scheme, $mode mode', async ({ engine, scheme, mode }) => {
  const browser = await launchTestBrowser(engine);
  try {
    const tab = await browser.newPage({ colorScheme: scheme });
    tab.setDefaultTimeout(10_000);
    // The stylesheet is held until the module script has run, the order a cold cache produces.
    const parsed = new Promise<void>(release => tab.once('domcontentloaded', () => release()));
    const page = stampThemeMode(framed, mode);
    const remote: string[] = [];
    await tab.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.hostname !== 'localhost') remote.push(url.href);
      return serve(route, page, parsed);
    });
    await tab.addInitScript(() => {
      const record = () => {
        const frame = document.getElementById('mandible-startup-frame');
        if (!frame) return false;
        new MutationObserver(() => {
          if (!frame.hidden || 'startupReveal' in window) return;
          const item = document.querySelector('.app-rail__item');
          const transitions = document.getAnimations()
            .filter(animation => animation instanceof CSSTransition)
            .map(animation => `${((animation.effect as KeyframeEffect).target as Element).className} ${(animation as CSSTransition).transitionProperty}`);
          Object.assign(window, { startupReveal: { transitions, color: item ? getComputedStyle(item).color : 'no rail item' } });
        }).observe(frame, { attributes: true, attributeFilter: ['hidden'] });
        return true;
      };
      if (!record()) new MutationObserver((_, observer) => { if (record()) observer.disconnect(); }).observe(document, { childList: true, subtree: true });
    });
    await tab.goto(`${ORIGIN}/issues`);
    const reveal = await (await tab.waitForFunction(() => (window as { startupReveal?: unknown }).startupReveal)).jsonValue() as Reveal;
    await tab.waitForFunction(() => !document.getAnimations().some(animation => animation instanceof CSSTransition));
    const settled = await tab.locator('.app-rail__item').first().evaluate(item => getComputedStyle(item).color);
    expect(reveal).toEqual({ transitions: [], color: settled });
    expect(remote).toEqual([]);
  } finally {
    await browser.close();
  }
});
