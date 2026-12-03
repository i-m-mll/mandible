// @provisioned chromium
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { spawnChromium } from '../helpers/chromium';
import { bundleFixture } from '../helpers/fixture-bundle';
import { bundleShellTokens } from '../helpers/shell-tokens';

it('keeps real browser traversal, reload, Request origin state and shared chrome interactions coherent', async () => {
  const bundle = (await bundleFixture({ entryPoints: [resolve('test/provisioned/fixtures/app-chrome-history-fixture.tsx')], loader: { '.css': 'empty' } })).js;
  const styles = [
    bundleShellTokens(),
    ...['ui/src/styles/base.css', 'vendor/window-shell/browser/titlebar.css', 'ui/src/styles/app-frame.css'].map(path => readFileSync(resolve(path), 'utf8')),
  ].join('\n');
  const page = `<!doctype html><style>${styles}html,body,#root{margin:0;width:600px;height:400px}.app-shell{height:100%;--app-rail-width:46px}.app-frame__main-header button{margin-left:auto}.proof-main{padding:20px}</style><div id="root"></div><script>${bundle.replaceAll('</script', '<\\/script')}</script>`;
  const logo = readFileSync(resolve('ui/header-logo.svg'));
  const server = createServer((request, response) => {
    if (request.url === '/header-logo.svg') {
      response.writeHead(200, { 'content-type': 'image/svg+xml' });
      response.end(logo);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(page);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  try {
    const { port } = server.address() as AddressInfo;
    const browser = spawnChromium(['--run-all-compositor-stages-before-draw', '--virtual-time-budget=10000', '--dump-dom', '--window-size=600,500', `http://127.0.0.1:${port}/a`]);
    let stdout = ''; let stderr = '';
    browser.stdout!.on('data', chunk => { stdout += chunk; });
    browser.stderr!.on('data', chunk => { stderr += chunk; });
    const status = await new Promise<number | null>(done => browser.on('close', done));
    expect(status, stderr).toBe(0);
    const title = /<title>([^<]+)<\/title>/.exec(stdout)?.[1];
    if (title?.startsWith('proof-error:')) throw new Error(Buffer.from(title.slice(12), 'base64').toString());
    expect(title, stdout.slice(-1500)).toBeTruthy();
    expect(JSON.parse(Buffer.from(title!, 'base64').toString())).toMatchObject({ ok: true, reload: true, titleBar: 'shared geometry' });
  } finally { server.close(); }
});
