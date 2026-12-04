// @provisioned chromium
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { launchTestBrowser } from '../helpers/chromium';
import { bundleAppStyles, bundleFixture } from '../helpers/fixture-bundle';

it('keeps a numeric setting field in place while it is typed through invalid values and saved', async () => {
  const { js } = await bundleFixture({ entryPoints: [resolve('test/provisioned/fixtures/settings-number-field-fixture.tsx')] });
  const browser = await launchTestBrowser(chromium);
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 850 } });
    const html = `<!doctype html><html data-theme="codex"><style>${bundleAppStyles()}
      html,body,#root{height:100%;margin:0}#root{display:flex;flex-direction:column}.settings-view{height:100%;overflow:auto}
    </style><body><div id="root"></div><script>${js.replaceAll('</script', '<\\/script')}</script></body></html>`;
    // localhost is a secure context, which the Settings view's crypto.randomUUID needs.
    await page.route('http://localhost/', route => route.fulfill({ contentType: 'text/html', body: html }));
    await page.goto('http://localhost/');
    const field = page.getByRole('spinbutton', { name: 'Log retention' });
    await field.scrollIntoViewIfNeeded();
    const box = () => field.evaluate(element => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    });
    const initial = await box();
    const seen: Record<string, unknown> = {};
    for (const text of ['1', '12', '', 'x']) {
      await field.fill('');
      if (text) await field.pressSequentially(text);
      seen[text] = await box();
      expect(await field.getAttribute('aria-invalid')).toBe(String(text === '' || text === 'x'));
    }
    await field.fill('12');
    await field.press('Enter');
    await expect.poll(() => page.evaluate(() => (window as unknown as { settingsSaves: string[] }).settingsSaves)).toEqual(['log_retention_days=12']);
    seen.saved = await box();
    expect(await field.inputValue()).toBe('12');
    expect(seen).toEqual({ 1: initial, 12: initial, '': initial, x: initial, saved: initial });
  } finally { await browser.close(); }
});
