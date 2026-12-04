// @provisioned chromium
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { chromium, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchTestBrowser } from '../helpers/chromium';
import { bundleShellTokens } from '../helpers/shell-tokens';
import { waitUntil } from '../helpers/wait-until';

const root = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

function bundle(): { js: string; css: string } {
  const built = buildSync({
    entryPoints: [root('test/provisioned/fixtures/document-comment-card-fixture.tsx')],
    bundle: true, write: false, outdir: '/fixture', format: 'iife', platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
  });
  const text = (extension: string) => built.outputFiles.find(file => file.path.endsWith(extension))?.text ?? '';
  return { js: text('.js'), css: text('.css') };
}

type Box = { name: string; left: number; top: number; right: number; bottom: number };

/** Boxes of each message's avatar, time and body, and of the visible action buttons, in the card at `width`. */
function boxes(page: Page, width: number): Promise<Box[]> {
  return page.evaluate((rem) => {
    const card = document.querySelector(`[data-width="${rem}"] .document-comment`)!;
    const box = (name: string, element: Element): Box => {
      const { left, top, right, bottom } = element.getBoundingClientRect();
      return { name, left, top, right, bottom };
    };
    const found: Box[] = [];
    card.querySelectorAll('.document-comment__meta').forEach((meta, index) => {
      found.push(box(`avatar ${index}`, meta.querySelector('.document-comment__author')!));
      found.push(box(`time ${index}`, meta.querySelector('time')!));
      found.push(box(`body ${index}`, meta.nextElementSibling!));
    });
    card.querySelectorAll('.contextual-action').forEach((action, index) => {
      if (Number(getComputedStyle(action.closest('.contextual-action-group')!).opacity) > 0) found.push(box(`action ${index}`, action));
    });
    return found.filter(entry => entry.right > entry.left && entry.bottom > entry.top);
  }, width);
}

function overlaps(found: Box[]): string[] {
  const pairs: string[] = [];
  for (const [index, first] of found.entries()) {
    for (const second of found.slice(index + 1)) {
      if (first.left < second.right && second.left < first.right && first.top < second.bottom && second.top < first.bottom) {
        pairs.push(`${first.name} / ${second.name}`);
      }
    }
  }
  return pairs;
}

function lines(found: Box[]): void {
  for (const index of [0, 1]) {
    const [avatar, time, body] = ['avatar', 'time', 'body'].map(name => found.find(entry => entry.name === `${name} ${index}`)!);
    expect(time.top).toBeLessThan(avatar.bottom);
    expect(avatar.top).toBeLessThan(time.bottom);
    expect(body.top).toBeGreaterThanOrEqual(Math.max(avatar.bottom, time.bottom));
  }
}

describe('document comment card', () => {
  let browser: Awaited<ReturnType<typeof launchTestBrowser>>;
  let page: Page;

  beforeAll(async () => {
    const { js, css } = bundle();
    const styles = [
      bundleShellTokens(),
      ...['base', 'contextual-action'].map(name => readFileSync(root(`ui/src/styles/${name}.css`), 'utf8')),
      css,
    ].join('\n');
    browser = await launchTestBrowser(chromium);
    page = await browser.newPage({ viewport: { width: 800, height: 800 } });
    const html = `<!doctype html><html><head><style>${styles}</style></head><body><div id="host"></div><script>${js.replace(/<\/script/g, '<\\/script')}</script></body></html>`;
    await page.route('http://fixture.test/', route => route.fulfill({ contentType: 'text/html', body: html }));
    await page.goto('http://fixture.test/');
    await page.mouse.move(790, 790);
    await waitUntil(() => page.evaluate(() => document.querySelectorAll('.document-comment').length === 2), 'both cards rendered');
  });

  afterAll(async () => { await browser?.close(); });

  for (const width of [16, 12]) {
    it(`keeps meta, body and actions apart at rest and hovered, ${width}rem wide`, async () => {
      await page.mouse.move(790, 790);
      const resting = await boxes(page, width);
      expect(resting.filter(entry => entry.name.startsWith('action'))).toEqual([]);
      lines(resting);
      expect(overlaps(resting)).toEqual([]);

      await page.hover(`[data-width="${width}"] .document-comment__body`);
      await waitUntil(async () => (await boxes(page, width)).filter(entry => entry.name.startsWith('action')).length === 3, 'three actions revealed');
      const hovered = await boxes(page, width);
      lines(hovered);
      expect(overlaps(hovered)).toEqual([]);
      expect(hovered.filter(entry => entry.name.startsWith('body')))
        .toEqual(resting.filter(entry => entry.name.startsWith('body')));
    });
  }
});
