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
    entryPoints: [root('test/provisioned/fixtures/document-comment-overlay-fixture.tsx')],
    bundle: true, write: false, outdir: '/fixture', format: 'iife', platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
  });
  const text = (extension: string) => built.outputFiles.find(file => file.path.endsWith(extension))?.text ?? '';
  return { js: text('.js'), css: text('.css') };
}

/** Scrolls the pane so `anchor` sits `offset` px below the pane's top edge, and waits for the overlays to settle. */
async function place(page: Page, anchor: string, offset: number): Promise<void> {
  await page.evaluate(({ anchor, offset }) => new Promise<void>(resolve => {
    const pane = document.querySelector('.detail-pane-shell__body')!;
    pane.scrollTop += document.querySelector(anchor)!.getBoundingClientRect().top - pane.getBoundingClientRect().top - offset;
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }), { anchor, offset });
}

/** How far `overlay` moves relative to `anchor` when the pane scrolls, read synchronously and on the next frame. */
function drift(page: Page, overlay: string, anchor: string): Promise<number[]> {
  return page.evaluate(({ overlay, anchor }) => new Promise<number[]>(resolve => {
    const pane = document.querySelector('.detail-pane-shell__body')!;
    const offset = () => {
      const from = document.querySelector(overlay)!.getBoundingClientRect();
      const to = document.querySelector(anchor)!.getBoundingClientRect();
      return [from.top - to.top, from.left - to.left];
    };
    const before = offset();
    pane.scrollTop += 37;
    const now = offset();
    requestAnimationFrame(() => {
      const next = offset();
      resolve([...now, ...next].map((value, index) => value - before[index % 2]));
    });
  }), { overlay, anchor });
}

describe('document comment overlays', () => {
  let browser: Awaited<ReturnType<typeof launchTestBrowser>>;
  let page: Page;

  beforeAll(async () => {
    const { js, css } = bundle();
    const styles = [
      bundleShellTokens(),
      ...['base', 'contextual-action', 'sidebar-search-filter'].map(name => readFileSync(root(`ui/src/styles/${name}.css`), 'utf8')),
      css,
    ].join('\n');
    browser = await launchTestBrowser(chromium);
    page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    const html = `<!doctype html><html><head><style>${styles}</style></head><body><div id="host"></div><script>${js.replace(/<\/script/g, '<\\/script')}</script></body></html>`;
    await page.route(/^http:\/\/fixture\.test\//, route => route.fulfill({ contentType: 'text/html', body: html }));
    await page.goto('http://fixture.test/');
  });

  afterAll(async () => { await browser?.close(); });

  it('keeps the selection toolbar, composer and thread popover fixed to the text while it scrolls', async () => {
    const toolbar = page.getByRole('toolbar', { name: 'Selection actions' });
    await place(page, '#selection-anchor', 160);
    await toolbar.waitFor();
    expect(await drift(page, '.document-comments__rail', '#selection-anchor')).toEqual([0, 0, 0, 0]);

    await toolbar.getByRole('button', { name: 'Comment', exact: true }).click();
    await page.getByRole('textbox', { name: 'Add a comment…' }).waitFor();
    await place(page, '#selection-anchor', 160);
    expect(await drift(page, '.document-comments__composer', '#selection-anchor')).toEqual([0, 0, 0, 0]);
    await page.keyboard.press('Escape');

    await place(page, '#thread-anchor', 120);
    await page.getByRole('button', { name: 'Open comment' }).focus();
    await page.keyboard.press('Enter');
    await page.locator('.document-comments__thread-popover').waitFor();
    expect(await drift(page, '.document-comments__thread-popover', '#thread-anchor')).toEqual([0, 0, 0, 0]);
  });

  it('flips the toolbar below the selection at the pane top and keeps it inside the pane', async () => {
    await page.keyboard.press('Escape');
    await place(page, '#selection-anchor', 4);
    const geometry = () => page.evaluate(() => {
      const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const pane = document.querySelector('.detail-pane-shell__body')!;
      const bounds = pane.getBoundingClientRect();
      return { rail: rect('.document-comments__rail').toJSON() as DOMRect, anchor: rect('#selection-anchor').toJSON() as DOMRect,
        left: bounds.left + pane.clientLeft, right: bounds.left + pane.clientLeft + pane.clientWidth };
    });
    await waitUntil(async () => {
      const { rail, anchor } = await geometry();
      return rail.top >= anchor.bottom;
    }, 'toolbar below the selection');
    const { rail, left, right } = await geometry();
    expect(rail.left).toBeGreaterThanOrEqual(left);
    expect(rail.right).toBeLessThanOrEqual(right);
  });

  it('stacks the composer with the margin cards on the same line without covering them', async () => {
    await page.setViewportSize({ width: 1400, height: 700 });
    await page.goto('http://fixture.test/?layout=margin');
    const card = page.locator('[data-thread="thread"] > .document-comment');
    await card.waitFor();
    await page.getByRole('toolbar', { name: 'Selection actions' }).getByRole('button', { name: 'Comment', exact: true }).click();
    await page.getByRole('textbox', { name: 'Add a comment…' }).waitFor();
    // Boxes may meet at a sub-pixel edge.
    await waitUntil(async () => {
      const [composer, thread] = await Promise.all([page.locator('.document-comments__composer').boundingBox(), card.boundingBox()]);
      return Boolean(composer && thread
        && (composer.y + composer.height <= thread.y + 0.5 || thread.y + thread.height <= composer.y + 0.5));
    }, 'the composer and the card apart');
    const composer = (await page.locator('.document-comments__composer').boundingBox())!;
    const text = (await page.locator('.document-comment-surface__text').boundingBox())!;
    expect(composer.x).toBeGreaterThanOrEqual(text.x + text.width);
  });

  it('returns focus to the edited thread\'s highlight once it comes back under a new id, and to the card on cancel', async () => {
    await page.setViewportSize({ width: 900, height: 700 });
    await page.goto('http://fixture.test/?layout=edit');
    const focused = () => page.evaluate(() => {
      const element = document.activeElement as HTMLElement | null;
      return { id: element?.dataset.markdownRangeId ?? null, card: element?.matches('.document-comment') ?? false };
    });
    const open = async () => {
      await page.getByRole('button', { name: 'Open comment' }).focus();
      await page.keyboard.press('Enter');
      await waitUntil(async () => (await focused()).card, 'focus on the card');
    };

    // The hover action is pressed directly: the card's hover styles are not part of this fixture.
    const edit = () => page.locator('.document-comments__thread-popover').getByRole('button', { name: 'Edit' })
      .evaluate(button => (button as HTMLButtonElement).click());
    await open();
    await edit();
    await page.keyboard.press('Escape');
    await waitUntil(async () => (await focused()).card, 'focus back on the card after a cancelled edit');

    await edit();
    await page.getByRole('textbox', { name: 'Add a comment…' }).fill('An edited draft.');
    await page.keyboard.press('Enter');
    await waitUntil(async () => (await focused()).id === 'draft-2', 'focus on the edited thread\'s highlight');
  });
});
