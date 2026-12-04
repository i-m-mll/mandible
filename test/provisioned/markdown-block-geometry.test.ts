// @provisioned chromium
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { launchTestBrowser } from '../helpers/chromium';
import { bundleAppStyles, bundleFixture } from '../helpers/fixture-bundle';
import type {} from './fixtures/markdown-block-geometry-fixture';

const root = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

type Geometry = {
  error?: string;
  rows: { kind: string; text: string; drawn: number; recorded: number | null }[];
  bullets: { text: string; hit: string | null }[];
  kinds: Record<string, number>;
};

// CodeMirror places the pointer by its recorded block heights. A margin outside a
// block's box is drawn but not recorded, so every block below it is hit too high.
it('draws every Markdown block where the editor records it, so pointing hits the text under the pointer', async () => {
  const { js, css } = await bundleFixture({
    entryPoints: [root('test/provisioned/fixtures/markdown-block-geometry-fixture.tsx')], define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.woff2': 'empty', '.woff': 'empty', '.ttf': 'empty' },
  });
  const browser = await launchTestBrowser(chromium);
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 3000 } });
    const html = `<!doctype html><html data-theme="codex"><head><style>${bundleAppStyles()}${css}</style></head><body><div id="root"></div><script>${js.replace(/<\/script/g, '<\\/script')}</script></body></html>`;
    await page.route('http://fixture.test/', route => route.fulfill({ contentType: 'text/html', body: html }));
    await page.goto('http://fixture.test/');
    await page.waitForFunction(() => window.blockGeometry !== undefined);
    const geometry = await page.evaluate(() => window.blockGeometry) as Geometry;
    expect(geometry.error).toBeUndefined();
    for (const [kind, count] of Object.entries(geometry.kinds)) expect(count, kind).toBeGreaterThan(0);
    const drift = geometry.rows.filter(row => row.recorded === null || Math.abs(row.drawn - row.recorded) > 1)
      .map(row => `${row.kind} "${row.text}": drawn ${row.drawn}, recorded ${row.recorded}`);
    expect(drift).toEqual([]);
    expect(geometry.bullets.length).toBe(5);
    for (const bullet of geometry.bullets) expect(bullet.hit, bullet.text).toContain(bullet.text.replace(/^\W+/, ''));
  } finally { await browser.close(); }
});
