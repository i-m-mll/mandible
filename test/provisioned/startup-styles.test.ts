// @provisioned chromium
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, webkit, type Route } from 'playwright-core';
import { beforeAll, expect, it } from 'vitest';
import { injectStartupFrame } from '../../src/startup-frame';
import { launchTestBrowser } from '../helpers/chromium';
import { bundleFixture, type FixtureBundle } from '../helpers/fixture-bundle';

const ORIGIN = 'http://localhost';
const page = injectStartupFrame(readFileSync(resolve('ui/index.html'), 'utf8'));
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
  '/api/dashboard/badges': { auth: 0, notifications: 0, work: 0, briefing: 0, incidents: 0, tasks: 0 },
};

function serve(route: Route, cssHeld: Promise<void>): Promise<void> {
  const { pathname } = new URL(route.request().url());
  if (pathname === '/' || pathname === '/issues') return route.fulfill({ contentType: 'text/html', body: page });
  if (pathname === '/dist/app.css') return cssHeld.then(() => route.fulfill({ contentType: 'text/css', body: app.css }));
  const file = app.files.find(output => output.path === pathname);
  if (file) return route.fulfill({ contentType: pathname.endsWith('.js') ? 'text/javascript' : 'application/octet-stream', body: Buffer.from(file.contents) });
  if (pathname === '/api/events' || pathname.startsWith('/api/sse')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
  if (pathname.startsWith('/api/')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify(api[pathname] ?? {}) });
  // The stylesheet's remote font import: its failure would make the link fire error, not load.
  if (pathname === '/css2') return route.fulfill({ contentType: 'text/css', body: '' });
  return route.fulfill({ status: 404, body: '' });
}

type Reveal = { transitions: string[]; color: string };

it.each([chromium, webkit].map(engine => ({ name: engine.name(), engine })))('reveals the app in its final styles when the stylesheet loses the race in $name', async ({ engine }) => {
  const browser = await launchTestBrowser(engine);
  try {
    // Dark: the root theme is applied by an effect after the first render, so light appearance
    // still transitions from the dark tokens at reveal (issue 7090ede, pending a design decision).
    const tab = await browser.newPage({ colorScheme: 'dark' });
    tab.setDefaultTimeout(10_000);
    // The stylesheet is held until the module script has run, the order a cold cache produces.
    const parsed = new Promise<void>(release => tab.once('domcontentloaded', () => release()));
    await tab.route('**/*', route => serve(route, parsed));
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
  } finally {
    await browser.close();
  }
});
