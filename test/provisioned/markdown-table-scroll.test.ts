// @provisioned chromium
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { launchTestBrowser } from '../helpers/chromium';
import { bundleFixture } from '../helpers/fixture-bundle';

const root = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

it('scrolls a wide Markdown table with edge fades instead of squashing it, and fits a wide image', async () => {
  const { js, css } = await bundleFixture({
    entryPoints: [root('test/provisioned/fixtures/markdown-table-fixture.tsx')], define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.woff2': 'file', '.woff': 'file', '.ttf': 'file' },
  });
  const browser = await launchTestBrowser(chromium);
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 900 } });
    const html = `<!doctype html><html data-theme="codex"><head><style>${css}</style></head><body><div id="root"></div><script>${js.replace(/<\/script/g, '<\\/script')}</script></body></html>`;
    await page.route('http://fixture.test/', route => route.fulfill({ contentType: 'text/html', body: html }));
    await page.goto('http://fixture.test/');
    const box = page.locator('.md-table-scroll');
    const edges = () => box.evaluate(element => ({
      start: element.classList.contains('overflow-fade--above'), end: element.classList.contains('overflow-fade--below'),
    }));
    const geometry = await page.evaluate(() => {
      const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      return { box: rect('.md-table-scroll').width, table: rect('.md-table-scroll table'), image: rect('img').width };
    });
    expect(geometry.box).toBe(320);
    expect(geometry.table.width).toBeGreaterThan(1.5 * geometry.box);
    expect(geometry.table.height).toBeLessThan(400);
    expect(geometry.image).toBeLessThanOrEqual(320);
    await expect.poll(edges).toEqual({ start: false, end: true });
    await box.locator('.overflow-fade__scroll').evaluate(scroller => { scroller.scrollLeft = scroller.scrollWidth; });
    await expect.poll(edges).toEqual({ start: true, end: false });
  } finally { await browser.close(); }
});
