// @provisioned chromium
import { chromium, type Browser } from 'playwright-core';
import { expect, it } from 'vitest';
import { migrate, setDb } from '../../src/db';
import SqliteDatabase from '../../src/sqlite';
import { createSpace } from '../../src/ledger/spaces';
import { getSpaceDocument, saveSpaceDocument } from '../../src/spaces/document-store';
import { documentFromBlocks, parseSpaceSource, type SpaceBlockRecord } from '../../src/spaces/document-source';
import { registerSpacesRoutes } from '../../src/routes/spaces';
import { Router } from '../../src/server';
import { launchTestBrowser } from '../helpers/chromium';
import { bundleFixture } from '../helpers/fixture-bundle';
import type {} from './fixtures/spaces-frame-editing-fixture';

it('recovers a legacy draft and saves caret edits, pasted addresses and orphaned children in a Space', async () => {
  const db = new SqliteDatabase(':memory:');
  migrate(db);
  const space = createSpace(db, { title: 'Frame editing', default_renderer: 'document' });
  const frame = (id: string, parent_id: string | null, sort_key: string, markdown: string): SpaceBlockRecord => ({
    id, space_id: space.id, parent_id, block_type: 'paragraph', item_id: null, item_snapshot: null,
    sort_key, markdown, metadata: { original: true }, created_at: 3, updated_at: 9,
  });
  const parentText = 'Alpha';
  const childText = 'Recovered child 😀\r\nkeeps its lines';
  expect(saveSpaceDocument(db, space.id, getSpaceDocument(db, space.id).generation, documentFromBlocks([
    frame('parent', null, 'a', parentText),
    frame('child', 'parent', 'b', 'Child 😀\r\nkeeps its lines'),
  ])).ok).toBe(true);
  setDb(db);
  const instance = {
    role: 'test' as const, instance_id: 'space-frames', backend_generation: 'fixture',
    installation_id: 'private', public_origin: 'http://127.0.0.1',
    allowed_effects: ['ledger:read', 'ledger:write'] as const, writable_roots: [], db_path: null, db_path_source: null,
  };
  const router = new Router({ instance: { ...instance, allowed_effects: [...instance.allowed_effects] } });
  registerSpacesRoutes(router);
  const fixture = { instance, spaceId: space.id, operations: router.operationCatalog('test') };
  const script = await bundleFixture({ entryPoints: ['test/provisioned/fixtures/spaces-frame-editing-fixture.tsx'], format: 'esm' });
  const documentPath = `/api/spaces/${space.id}/document`;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/') return new Response(
      `<!doctype html><style>html,body,#root{height:100%;margin:0}${script.css}</style><div id="root"></div><script>window.spaceFixture=${JSON.stringify(fixture)}</script><script type="module" src="/fixture.js"></script>`,
      { headers: { 'content-type': 'text/html' } },
    );
    if (pathname === '/fixture.js') return new Response(script.js,
      { headers: { 'content-type': 'text/javascript' } });
    if (pathname === '/api/client-auth/whoami') return Response.json({ authenticated: true, session: { csrf_token: 'test' } });
    const body = request.method === 'PATCH' ? await request.json() : undefined;
    const result = await router.invoke({ method: request.method, url: pathname, body });
    return Response.json(result.body, { status: result.status });
  } });
  let browser: Browser | undefined;
  try {
    browser = await launchTestBrowser(chromium);
    const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const legacyKey = `mandible.spaces.blockEditor:_:${space.id}`;
    await page.addInitScript(({ key, markdown }) => {
      localStorage.setItem(key, JSON.stringify({ editingId: 'child', drafts: { child: markdown } }));
    }, { key: legacyKey, markdown: childText });
    const saved = (fullEdit?: string) => page.waitForResponse(response => response.request().method() === 'PATCH'
      && response.url().endsWith(documentPath) && (!fullEdit || response.request().postDataJSON().source.includes(fullEdit)));
    const read = () => {
      const document = getSpaceDocument(db, space.id);
      return parseSpaceSource(space.id, document.source, document.generation).map(span => span.block);
    };
    const recoverySaved = saved(childText);
    await page.goto(server.url.href);
    const editor = page.getByRole('textbox', { name: 'Space document' });
    await editor.getByText('Recovered child 😀', { exact: true }).waitFor();
    expect((await recoverySaved).ok()).toBe(true);
    expect(read()[1]).toMatchObject({ id: 'child', parent_id: 'parent', markdown: childText });
    await page.waitForFunction(key => localStorage.getItem(key) === null, legacyKey);

    const editedParent = '!A\n:::\n!l!p!h!a!';
    const editsSaved = saved(editedParent);
    for (let offset = parentText.length; offset >= 0; offset--) {
      await page.evaluate(offset => window.selectSpaceFrame('parent', offset), offset);
      expect(await editor.innerText()).not.toContain('state="');
      await page.keyboard.insertText('!');
    }
    await page.evaluate(() => window.selectSpaceFrame('parent', 2));
    await page.keyboard.press('Enter');
    await page.keyboard.insertText(':::');
    await page.keyboard.press('Enter');
    expect((await editsSaved).ok()).toBe(true);
    expect(read()[0]).toMatchObject({ id: 'parent', markdown: editedParent, metadata: { original: true } });

    const prefix = await page.evaluate(() => /Mac/.test(navigator.platform) ? 'Meta' : 'Control');
    await page.evaluate(() => window.selectSpaceFrame('parent'));
    await page.keyboard.press(prefix + '+c');
    await page.evaluate(offset => window.selectSpaceFrame('child', offset), childText.length);
    const pasteSaved = saved();
    await page.keyboard.press(prefix + '+v');
    expect((await pasteSaved).ok()).toBe(true);
    const [parent, child, copy] = read();
    expect([parent.id, child.id]).toEqual(['parent', 'child']);
    expect(copy.id).not.toBe(parent.id);
    expect(copy.markdown).toBe(parent.markdown);
    expect(copy.metadata).toEqual(parent.metadata);

    await page.evaluate(() => window.selectSpaceFrame('parent'));
    const deletionSaved = saved();
    await page.keyboard.press('Backspace');
    expect((await deletionSaved).ok()).toBe(true);
    expect(read().map(({ id, parent_id, markdown }) => ({ id, parent_id, markdown }))).toEqual([
      { id: 'child', parent_id: null, markdown: childText },
      { id: copy.id, parent_id: null, markdown: copy.markdown },
    ]);
  } finally {
    await browser?.close();
    server.stop(true);
    db.close();
  }
});
