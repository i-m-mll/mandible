// @provisioned chromium
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchTestBrowser } from '../helpers/chromium';
import { bundleFixture } from '../helpers/fixture-bundle';
import { bundleShellTokens } from '../helpers/shell-tokens';

const root = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));


type Visibility = { fit: string; clipped: string[] };

/** Which tab summaries and controls are not wholly inside the footer and their own tab, with the footer's fit. */
function visibility(page: Page): Promise<Visibility> {
  return page.evaluate(() => {
    const footer = document.querySelector<HTMLElement>('.detail-pane-footer')!;
    const box = footer.getBoundingClientRect();
    const tabs = footer.querySelector<HTMLElement>('.tab-line__tabs')!.getBoundingClientRect();
    const inside = (rect: DOMRect, bounds: DOMRect) => rect.left >= bounds.left - 0.5 && rect.right <= bounds.right + 0.5 && rect.width > 0;
    const clipped: string[] = [];
    for (const summary of footer.querySelectorAll<HTMLElement>('.tab-line__summary')) {
      if (!inside(summary.getBoundingClientRect(), tabs)) clipped.push(`summary of ${summary.closest('[role=tab]')!.getAttribute('aria-label')}`);
    }
    for (const control of footer.querySelectorAll<HTMLElement>('button:not([role=tab])')) {
      if (!inside(control.getBoundingClientRect(), box)) clipped.push(control.getAttribute('aria-label') ?? control.textContent ?? '');
    }
    return { fit: footer.querySelector<HTMLElement>('.tab-line')!.dataset.fit!, clipped };
  });
}

describe('detail pane footer', () => {
  let browser: Awaited<ReturnType<typeof launchTestBrowser>>;
  let page: Page;

  beforeAll(async () => {
    const { js, css } = await bundleFixture({
      entryPoints: [root('test/provisioned/fixtures/detail-pane-footer-fixture.tsx')], define: { 'process.env.NODE_ENV': '"production"' },
    });
    const styles = [bundleShellTokens(), readFileSync(root('ui/src/styles/base.css'), 'utf8'), readFileSync(root('ui/src/styles/shared.css'), 'utf8'), readFileSync(root('ui/src/styles/detail-pane-shell.css'), 'utf8'), css].join('\n');
    browser = await launchTestBrowser(chromium);
    page = await browser.newPage({ viewport: { width: 1440, height: 600 } });
    const html = `<!doctype html><html><head><style>${styles}</style></head><body><div id="host"></div><script>${js.replace(/<\/script/g, '<\\/script')}</script></body></html>`;
    await page.route('http://fixture.test/', route => route.fulfill({ contentType: 'text/html', body: html }));
    await page.goto('http://fixture.test/');
  });

  afterAll(async () => { await browser?.close(); });

  it('narrows from full labels to icons and widens back through the same fits, keeping every summary and control whole', async () => {
    await page.evaluate(() => { localStorage.clear(); window.footerFixture.mount(1090); });
    const widths = [1090, 700, 535, 400, 320];
    const fitAt = async (width: number) => {
      await page.evaluate((next) => window.footerFixture.resize(next), width);
      await page.waitForFunction(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
      const seen = await visibility(page);
      expect(seen.clipped, `at ${width}px (${seen.fit})`).toEqual([]);
      return seen.fit;
    };
    const narrowing: string[] = [];
    for (const width of widths) narrowing.push(await fitAt(width));
    const widening: string[] = [];
    for (const width of [...widths].reverse()) widening.unshift(await fitAt(width));
    const order = ['labels', 'active-label', 'controls-above', 'icons'];
    expect(narrowing.map(fit => order.indexOf(fit))).toEqual([...narrowing.map(fit => order.indexOf(fit))].sort());
    expect(new Set(narrowing)).toEqual(new Set(order));
    expect(widening).toEqual(narrowing);
    await page.evaluate(() => window.footerFixture.unmount());
  });

  it('keeps its fold and active tab across a remount without adding history, and unfolds to a chosen tab', async () => {
    await page.evaluate(() => { localStorage.clear(); window.footerFixture.mount(1090); });
    const before = await page.evaluate(() => history.length);
    await page.getByRole('button', { name: 'Fold footer' }).click();
    expect(await page.getByRole('tabpanel').count()).toBe(0);
    await page.evaluate(() => { window.footerFixture.unmount(); window.footerFixture.mount(1090); });
    expect(await page.getByRole('tabpanel').count()).toBe(0);
    await page.getByRole('tab', { name: 'Prerequisites' }).click();
    expect(await page.getByRole('tabpanel').getAttribute('aria-label')).toBe('Prerequisites');
    await page.evaluate(() => { window.footerFixture.unmount(); window.footerFixture.mount(1090); });
    expect(await page.getByRole('tabpanel').getAttribute('aria-label')).toBe('Prerequisites');
    expect(await page.evaluate(() => history.length)).toBe(before);
    await page.evaluate(() => window.footerFixture.unmount());
  });

  it('shows the first tab with content while the chosen one is empty, and returns to the choice once it has content', async () => {
    await page.evaluate(() => { localStorage.clear(); window.footerFixture.mount(1090); });
    await page.getByRole('tab', { name: 'Prerequisites' }).click();
    await page.evaluate(() => { window.footerFixture.unmount(); window.footerFixture.mount(1090, ['prerequisites']); });
    expect(await page.getByRole('tabpanel').getAttribute('aria-label')).toBe('Acceptance');
    await page.getByRole('tab', { name: 'Prerequisites' }).click({ force: true });
    expect(await page.getByRole('tabpanel').getAttribute('aria-label')).toBe('Acceptance');
    await page.evaluate(() => { window.footerFixture.unmount(); window.footerFixture.mount(1090); });
    expect(await page.getByRole('tabpanel').getAttribute('aria-label')).toBe('Prerequisites');
    await page.evaluate(() => { window.footerFixture.unmount(); window.footerFixture.mount(1090, ['acceptance', 'actions', 'prerequisites']); });
    expect(await page.getByRole('tabpanel').count()).toBe(0);
    expect(await page.getByRole('button', { name: /fold footer/i }).count()).toBe(0);
    await page.evaluate(() => window.footerFixture.unmount());
  });
});
