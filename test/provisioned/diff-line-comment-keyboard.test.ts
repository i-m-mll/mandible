// @provisioned chromium
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchTestBrowser } from '../helpers/chromium';
import { bundleShellTokens } from '../helpers/shell-tokens';
import { waitUntil } from '../helpers/wait-until';

const root = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const origin = 'http://fixture.test';

async function bundle(): Promise<{ js: string; css: string }> {
  const built = await build({
    entryPoints: [root('test/provisioned/fixtures/diff-line-comment-fixture.tsx')],
    bundle: true, write: false, outdir: '/fixture', format: 'esm', platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
    // The app's bundler serves `?url` imports as asset URLs; the test serves the diff worker at one.
    plugins: [{ name: 'asset-url', setup(build) {
      build.onResolve({ filter: /\?url$/ }, args => ({ path: args.path, namespace: 'asset-url' }));
      build.onLoad({ filter: /.*/, namespace: 'asset-url' }, () => ({ contents: `export default "${origin}/worker.js";`, loader: 'js' }));
    } }],
  });
  const text = (extension: string) => built.outputFiles.find(file => file.path.endsWith(extension))?.text ?? '';
  return { js: text('.js'), css: text('.css') };
}

/** The element focused inside the diff's shadow root, or the document's. */
const focused = (page: Page) => page.evaluate(() => {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  return element ? { tag: element.tagName, id: (element as HTMLElement).dataset.markdownRangeId ?? null,
    card: Boolean(element.closest('.document-comment')), text: element.textContent ?? '' } : null;
});

describe('diff line comments', () => {
  let browser: Awaited<ReturnType<typeof launchTestBrowser>>;
  let page: Page;

  beforeAll(async () => {
    const { js, css } = await bundle();
    const styles = [
      bundleShellTokens(),
      ...['base', 'contextual-action', 'sidebar-search-filter'].map(name => readFileSync(root(`ui/src/styles/${name}.css`), 'utf8')),
      css,
    ].join('\n');
    const worker = readFileSync(root('node_modules/@pierre/diffs/dist/worker/worker-portable.js'), 'utf8');
    browser = await launchTestBrowser(chromium);
    page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    const html = `<!doctype html><html><head><style>${styles}</style></head><body><div id="host"></div><script type="module">${js.replace(/<\/script/g, '<\\/script')}</script></body></html>`;
    await page.route(`${origin}/worker.js`, route => route.fulfill({ contentType: 'text/javascript', body: worker }));
    await page.route(`${origin}/`, route => route.fulfill({ contentType: 'text/html', body: html }));
    await page.goto(`${origin}/`);
  });

  afterAll(async () => { await browser?.close(); });

  it('makes a thread\'s first line its keyboard control, opening and closing the thread', async () => {
    await waitUntil(() => page.evaluate(() => {
      const host = [...document.querySelectorAll('*')].find(element => element.shadowRoot);
      return host?.shadowRoot?.querySelectorAll('[data-markdown-range-id="thread"][tabindex="0"][role="button"]').length === 1;
    }), 'one control for the thread in the diff');

    for (let step = 0; step < 4 && (await focused(page))?.id !== 'thread'; step += 1) await page.keyboard.press('Tab');
    expect(await focused(page)).toMatchObject({ id: 'thread' });
    await page.keyboard.press('Enter');
    await waitUntil(async () => (await focused(page))?.card, 'focus on the thread card');
    expect((await focused(page))?.text).toContain('A line comment.');

    await page.keyboard.press('Escape');
    await waitUntil(async () => (await focused(page))?.id === 'thread', 'focus back on the line');
  });
});
