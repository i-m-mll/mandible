// @provisioned chromium
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { chromium, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchTestBrowser } from '../helpers/chromium';
import { bundleShellTokens } from '../helpers/shell-tokens';

const root = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

function bundle(): { js: string; css: string } {
  const built = buildSync({
    entryPoints: [root('test/provisioned/fixtures/sidebar-item-row-fixture.tsx')],
    bundle: true, write: false, outdir: '/fixture', format: 'iife', platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
  });
  const text = (extension: string) => built.outputFiles.find(file => file.path.endsWith(extension))?.text ?? '';
  return { js: text('.js'), css: text('.css') };
}

type Box = [number, number, number, number];

function labelWidth(page: Page, row: string): Promise<number> {
  return page.evaluate((name) => document.querySelector(`[data-row="${name}"] .sidebar-item-row__label`)!.getBoundingClientRect().width, row);
}

function badgeBox(page: Page): Promise<Box> {
  return page.evaluate(() => {
    const rect = document.querySelector('[data-row="badged"] .sidebar-item-row__badge')!.getBoundingClientRect();
    return [rect.x, rect.y, rect.width, rect.height] as Box;
  });
}

/** Elements from the badge up to its row that fade it: a mask, or opacity below one. */
function badgeFades(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const fades: string[] = [];
    let element: Element | null = document.querySelector('[data-row="badged"] .sidebar-item-row__badge');
    while (element && element.getAttribute('data-row') !== 'badged') {
      const style = getComputedStyle(element);
      if (style.maskImage !== 'none' || Number(style.opacity) < 1) fades.push(element.className);
      element = element.parentElement;
    }
    return fades;
  });
}

describe('sidebar item row', () => {
  let browser: Awaited<ReturnType<typeof launchTestBrowser>>;
  let page: Page;

  beforeAll(async () => {
    const { js, css } = bundle();
    const styles = [
      bundleShellTokens(),
      ...['base', 'contextual-action', 'sidebar-list', 'sidebar-item-row'].map(name => readFileSync(root(`ui/src/styles/${name}.css`), 'utf8')),
      css,
    ].join('\n');
    browser = await launchTestBrowser(chromium);
    page = await browser.newPage({ viewport: { width: 800, height: 400 } });
    const html = `<!doctype html><html><head><style>${styles}</style></head><body><div id="host"></div><script>${js.replace(/<\/script/g, '<\\/script')}</script></body></html>`;
    await page.route('http://fixture.test/', route => route.fulfill({ contentType: 'text/html', body: html }));
    await page.goto('http://fixture.test/');
    await page.mouse.move(700, 350);
  });

  afterAll(async () => { await browser?.close(); });

  it('gives an unhovered title the same width whether or not the row has a provider', async () => {
    expect(await labelWidth(page, 'provider')).toBe(await labelWidth(page, 'plain'));
  });

  it('keeps a badge in place and unfaded while hover content opens, and after a click', async () => {
    const resting = await badgeBox(page);
    const restingTitle = await labelWidth(page, 'badged');
    expect(await badgeFades(page)).toEqual([]);

    await page.hover('[data-row="badged"] .sidebar-item-row__label');
    expect(await labelWidth(page, 'badged')).toBeLessThan(restingTitle);
    expect(await badgeBox(page)).toEqual(resting);

    await page.click('[data-row="badged"] .sidebar-item-row__label');
    await page.mouse.move(700, 350);
    expect(await page.evaluate(() => document.querySelector('[data-row="badged"] .sidebar-item-row--selected') !== null)).toBe(true);
    expect(await labelWidth(page, 'badged')).toBe(restingTitle);
    expect(await badgeBox(page)).toEqual(resting);
    expect(await badgeFades(page)).toEqual([]);
  });
});
