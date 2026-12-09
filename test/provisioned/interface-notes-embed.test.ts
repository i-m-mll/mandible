// @provisioned chromium
/**
 * The interface-notes embed on another app's React page records the React
 * components of the element a note is made on. Agentation does so only in a
 * development build on a page it detects as React, so a package bump that
 * breaks either condition shows here as a note without components. The Send
 * menu, in the embed's shadow root, is the toolbar's own interface: a click in
 * it acts on the menu and never reaches Agentation as a click on the page.
 * The toolbar and the menu stay above whatever the host page opens over itself:
 * a modal dialog, a fixed overlay at the highest z-index, a later popover.
 * Nothing done in the toolbar, its note editor or the Send menu reaches the
 * page as a press, a key or a loss of focus, so the page's open menus, dialogs
 * and focus traps stay open while the owner annotates them.
 * The host can remove the embed and show it again.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchTestBrowser } from '../helpers/chromium';
import { bundleFixture } from '../helpers/fixture-bundle';
import { testRuntimeRoot } from '../helpers/runtime-isolation';
// @ts-expect-error The build module is plain JavaScript.
import { embedBuildOptions } from '../../ui/embed-build.mjs';

const directory = mkdtempSync(join(testRuntimeRoot, 'notes-embed-'));
const servers: Server[] = [];
let browser: Browser;
let hostUrl: string;
afterAll(async () => {
  await browser?.close();
  for (const server of servers) server.close();
  rmSync(directory, { recursive: true, force: true });
});

/** A daemon origin that serves the embed and a bridge answering with a fixed identity and recording created notes. */
const BRIDGE = `<!doctype html><script>
const created = [];
addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.kind !== 'mandible-interface-notes') return;
  const reply = (message) => event.source.postMessage({ kind: 'mandible-interface-notes', ...message }, event.origin);
  if (data.type === 'hello') return reply({ type: 'identity', access: { kind: 'granted', identity: { app: 'studio:web', project: { id: 'prj_studio', key: 'studio', name: 'Studio' } } } });
  if (data.type !== 'call') return;
  if (data.operation === 'create') {
    const input = data.args[0];
    const note = { ...input, app: 'studio:web', comment_id: null, issue_id: null, issue_ref: null, created_at: 1, updated_at: 1 };
    created.push(note);
    parent.postMessage({ kind: 'test-created', note }, '*');
    return reply({ type: 'result', id: data.id, ok: true, value: note });
  }
  if (data.operation === 'file') {
    const filed = data.args[0].note_ids;
    created.splice(0, created.length, ...created.filter((note) => !filed.includes(note.id)));
    parent.postMessage({ kind: 'test-filed', filed }, '*');
    return reply({ type: 'result', id: data.id, ok: true, value: { issue_id: 'iss_1', issue_short_id: 'i1', comment_id: 'c1', comment_ordinal: 1, filed } });
  }
  const value = data.operation === 'listUnfiled' ? created : data.operation === 'destinations' ? { project: 'studio', issues: [] } : null;
  reply({ type: 'result', id: data.id, ok: true, value });
});
</script>`;

async function listen(server: Server, host: string): Promise<number> {
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, host, done));
  return (server.address() as AddressInfo).port;
}

beforeAll(async () => {
  await build({ ...embedBuildOptions({ outdir: directory }), logLevel: 'silent', minify: false });
  const embed = readFileSync(join(directory, 'interface-notes-embed.js'));
  const daemonPort = await listen(createServer((req, res) => {
    if (req.url === '/embed/notes.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript', 'Access-Control-Allow-Origin': '*' }).end(embed);
    } else if (req.url === '/embed/bridge') {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(BRIDGE);
    } else res.writeHead(404).end();
  }), '127.0.0.1');

  const { js: host } = await bundleFixture({
    entryPoints: [resolve('test/provisioned/fixtures/interface-notes-react-host.tsx')], define: { 'process.env.NODE_ENV': '"development"' },
  });
  const page = `<!doctype html><body><div id="root"></div><script src="/host.js"></script>`
    + `<script type="module" src="http://127.0.0.1:${daemonPort}/embed/notes.js"></script></body>`;
  const hostPort = await listen(createServer((req, res) => {
    if (req.url === '/host.js') res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(host);
    else res.writeHead(200, { 'Content-Type': 'text/html' }).end(page);
  }), '127.0.0.1');
  hostUrl = `http://localhost:${hostPort}/`;
  browser = await launchTestBrowser(chromium);
});

/**
 * Keeps `window.testListeners`, the number of listeners the page holds on its long-lived targets (the window, the
 * document and its root element and body); listeners on elements an unmount removes leave with them.
 */
function countListeners(): void {
  const page = window as unknown as { testListeners: number };
  page.testListeners = 0;
  const live = new Map<EventTarget, Set<unknown>>();
  const ids = new WeakMap<object, number>();
  let next = 0;
  const id = (type: string, listener: object, options?: boolean | AddEventListenerOptions) => {
    if (!ids.has(listener)) ids.set(listener, next++);
    return `${type}|${typeof options === 'boolean' ? options : Boolean(options?.capture)}|${ids.get(listener)}`;
  };
  const tracked = (target: EventTarget) => target === window || target === document
    || target === document.documentElement || target === document.body;
  const { addEventListener: add, removeEventListener: remove } = EventTarget.prototype;
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    const selfRemoving = typeof options === 'object' && (options.once || options.signal);
    if (listener && !selfRemoving && tracked(this)) {
      const set = live.get(this) ?? live.set(this, new Set()).get(this)!;
      const key = id(type, listener, options);
      if (!set.has(key)) { set.add(key); page.testListeners++; }
    }
    return add.call(this, type, listener, options);
  };
  EventTarget.prototype.removeEventListener = function (type, listener, options) {
    if (listener && live.get(this)?.delete(id(type, listener, options))) page.testListeners--;
    return remove.call(this, type, listener, options);
  };
}

type CreatedNote = { text: string; target: Record<string, unknown> & { react_components?: string | null } };

/** The host page, and the notes the bridge records from it in order. */
async function openHost(): Promise<{ tab: Page; created: CreatedNote[] }> {
  const tab = await browser.newPage();
  tab.setDefaultTimeout(5000);
  const created: CreatedNote[] = [];
  await tab.exposeFunction('testCreated', (note: CreatedNote) => { created.push(note); });
  await tab.addInitScript(() => addEventListener('message', (event) => {
    if (event.data?.kind === 'test-created') (window as unknown as { testCreated(note: unknown): void }).testCreated(event.data.note);
  }));
  await tab.addInitScript(countListeners);
  await tab.goto(hostUrl);
  await tab.locator(LAUNCHER).waitFor();
  return { tab, created };
}

const LAUNCHER = '[aria-label="Start feedback mode"]';

/** Makes a note on `target` through the toolbar, then opens Send's New issue title field. */
async function noteAndSend(tab: Page, created: CreatedNote[], target: string, text: string): Promise<CreatedNote> {
  await tab.locator(LAUNCHER).click();
  await tab.locator(target).click();
  await tab.getByPlaceholder('What should change?').fill(text);
  await tab.keyboard.press('Enter');
  await expect.poll(() => created.find((note) => note.text === text)).toBeTruthy();
  await tab.locator('[aria-label="Send Annotations"]').click();
  await tab.getByRole('menuitem', { name: 'New issue' }).click();
  await expect.poll(() => tab.getByLabel('New issue title').isVisible()).toBe(true);
  return created.find((note) => note.text === text)!;
}

it('records the React components of the element a note is made on, and keeps Send menu clicks off the page', async () => {
  const { tab, created } = await openHost();
  // Feedback mode stays on; the menu opens over the page, and one click on New issue opens its title field.
  const note = await noteAndSend(tab, created, '#panel-title', 'Make this bolder');
  expect(note.target.react_components).toContain('StudioPanel');
  expect(await tab.locator('[data-annotation-popup]').count()).toBe(0);
  await tab.close();
});

it('takes Source and the error log record id from the nearest stamped ancestor of an element React gives no source for', async () => {
  const { tab, created } = await openHost();
  await tab.locator(LAUNCHER).click();
  await tab.locator('#error-text').click();
  await tab.getByPlaceholder('What should change?').fill('Where is this from?');
  await tab.keyboard.press('Enter');
  await expect.poll(() => created.find((note) => note.text === 'Where is this from?')).toBeTruthy();
  expect(created.find((note) => note.text === 'Where is this from?')!.target)
    .toMatchObject({ source_file: 'studio/ErrorBox.tsx:42', error_id: 'error-7' });
  await tab.close();
});

it('removes everything it added when the host unmounts it, and works again once mounted again', async () => {
  const { tab, created } = await openHost();
  const added = () => tab.evaluate(() => ['mandible-interface-notes', '[data-agentation-portal]', 'iframe']
    .map((selector) => document.querySelectorAll(selector).length));
  const listeners = () => tab.evaluate(() => (window as unknown as { testListeners: number }).testListeners);
  const mountedListeners = await listeners();
  // The mount the script made when it loaded.
  expect(await tab.evaluate(() => (window as unknown as Record<string, { loaded: Promise<unknown> }>).mandibleInterfaceNotes.loaded))
    .toEqual({ kind: 'mounted' });
  const control = (call: 'mount' | 'unmount') => tab.evaluate((name) =>
    (window as unknown as Record<string, Record<string, () => Promise<void>>>).mandibleInterfaceNotes[name](), call);
  await control('unmount');
  expect(await added()).toEqual([0, 0, 0]);
  // A second unmount, and a mount made while an unmount is still running, act in order.
  await control('unmount');
  expect(await tab.evaluate(() => {
    const embed = (window as unknown as Record<string, Record<string, () => Promise<unknown>>>).mandibleInterfaceNotes;
    void embed.mount();
    void embed.unmount();
    return embed.mount();
  })).toEqual({ kind: 'mounted' });
  expect(await added()).toEqual([1, 1, 1]);
  expect(await listeners()).toBe(mountedListeners);
  await noteAndSend(tab, created, '#panel-title', 'After a remount');
  await tab.close();
});

/** Covers the viewport with an element of the given kind, holding a heading `#cover-title`. */
function cover(kind: 'modal' | 'overlay' | 'popover'): void {
  const element = document.createElement(kind === 'modal' ? 'dialog' : 'div');
  element.id = 'cover';
  element.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;max-width:none;max-height:none;margin:0;'
    + 'padding:0;border:0;background:white;z-index:2147483647';
  element.innerHTML = '<h2 id="cover-title">Run settings</h2>';
  if (kind === 'popover') element.setAttribute('popover', 'manual');
  document.body.appendChild(element);
  if (element instanceof HTMLDialogElement) element.showModal();
  else if (kind === 'popover') element.showPopover();
}

it.each(['modal', 'overlay', 'popover'] as const)('keeps the toolbar and the Send menu above a host %s', async (kind) => {
  const { tab, created } = await openHost();
  await tab.evaluate(cover, kind);
  const note = await noteAndSend(tab, created, '#cover-title', `Note under ${kind}`);
  expect(JSON.stringify(note.target)).toContain('Run settings');
  if (kind === 'modal') {
    // Once the dialog closes, the toolbar is back on the page and still takes clicks.
    await tab.evaluate(() => (document.getElementById('cover') as HTMLDialogElement).close());
    await tab.locator('[aria-label="Exit"]').click();
    await tab.locator(LAUNCHER).click();
    expect(await tab.evaluate(() => document.querySelector('[data-agentation-portal]')?.parentElement === document.body)).toBe(true);
  }
  await tab.close();
});

it.each(['a document Escape listener', 'its native cancel'] as const)('keeps Escape typed in a note from closing a host dialog through %s', async (closer) => {
  const { tab, created } = await openHost();
  await tab.evaluate(cover, 'modal');
  if (closer === 'a document Escape listener') {
    await tab.evaluate(() => {
      const dialog = document.getElementById('cover') as HTMLDialogElement;
      dialog.addEventListener('cancel', (event) => event.preventDefault());
      document.addEventListener('keydown', (event) => { if (event.key === 'Escape') dialog.close(); });
    });
  }
  await tab.locator(LAUNCHER).click();
  await tab.locator('#cover-title').click();
  const field = tab.getByPlaceholder('What should change?');
  await field.fill('Draft');
  await field.press('Escape');
  await expect.poll(() => field.count()).toBe(0);
  const open = () => tab.evaluate(() => (document.getElementById('cover') as HTMLDialogElement).open);
  expect(await open()).toBe(true);

  // Nor does Escape typed in the Send menu's title field.
  await tab.locator('[aria-label="Exit"]').click();
  await noteAndSend(tab, created, '#cover-title', `Note under ${closer}`);
  await tab.getByLabel('New issue title').press('Escape');
  await expect.poll(() => tab.getByLabel('New issue title').count()).toBe(0);
  expect(await open()).toBe(true);

  // Escape on the page itself still reaches the host, once the menu and feedback mode have taken theirs.
  await tab.locator('[aria-label="Exit"]').click();
  await tab.locator('#cover-title').click();
  await tab.keyboard.press('Escape');
  await expect.poll(open).toBe(false);
  await tab.close();
});

/**
 * A page that watches for everything a dismissal reacts to. `#trap`, the element being annotated, holds the focused
 * `#page-input` and is the
 * container of a focus trap that refocuses it on outside `focusin` and cancels outside clicks; overlays close on a
 * press outside (document capture `pointerdown`, `mousedown`, `click`), on `#page-input` losing focus to something
 * outside `#trap`, and on a document capture Escape. `window.testClosed` names what closed; `window.testSeen`
 * records every shielded event the page's document (capture and bubble) and window (bubble) receive.
 */
function watchPage(): void {
  const page = window as unknown as { testClosed: string[]; testSeen: Array<{ type: string; at: string; target: string; related: string; layer: boolean }> };
  page.testClosed = [];
  page.testSeen = [];
  const trap = document.createElement('div');
  trap.id = 'trap';
  trap.innerHTML = '<h3 id="trap-title">Run settings</h3><p id="trap-text">Learning rate</p><input id="page-input" aria-label="Page input">';
  const other = document.createElement('input');
  other.id = 'other-input';
  other.setAttribute('aria-label', 'Other input');
  document.body.prepend(trap, other);
  const close = (name: string) => { if (!page.testClosed.includes(name)) page.testClosed.push(name); };
  for (const type of ['pointerdown', 'mousedown', 'click']) {
    document.addEventListener(type, (event) => { if (!trap.contains(event.target as Node)) close(type); }, true);
  }
  document.getElementById('page-input')!.addEventListener('focusout', (event) => {
    if (!trap.contains(event.relatedTarget as Node | null)) close('focusout');
  });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') close('escape'); }, true);
  document.addEventListener('focusin', (event) => {
    if (trap.contains(event.target as Node)) return;
    close('trap-focusin');
    document.getElementById('page-input')!.focus();
  }, true);
  document.addEventListener('click', (event) => {
    if (trap.contains(event.target as Node)) return;
    close('trap-click');
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  const layers = 'agentation-toolbar, mandible-interface-notes, [data-agentation-portal]';
  const name = (node: EventTarget | null) => node instanceof Element ? node.id || node.localName : node === null ? 'null' : String(node);
  const inLayer = (node: EventTarget | null) => node instanceof Element && node.closest(layers) !== null;
  const types = ['pointerdown', 'mousedown', 'click', 'focusin', 'focusout', 'focus', 'blur', 'keydown', 'keyup', 'keypress'];
  for (const [target, at, capture] of [[document, 'document capture', true], [document, 'document', false], [window, 'window', false]] as const) {
    for (const type of types) {
      target.addEventListener(type, (event) => {
        const related = (event as FocusEvent).relatedTarget ?? null;
        page.testSeen.push({ type, at, target: name(event.target), related: name(related), layer: inLayer(event.target) || inLayer(related) });
      }, capture);
    }
  }
  document.getElementById('page-input')!.focus();
}

const seen = (tab: Page) => tab.evaluate(() => (window as unknown as { testSeen: Array<{ type: string; at: string; target: string; related: string; layer: boolean }> }).testSeen);
const closed = (tab: Page) => tab.evaluate(() => (window as unknown as { testClosed: string[] }).testClosed);

it('keeps everything done in the notes toolbar from the page, whose menus and focus trap stay open until the page itself dismisses them', async () => {
  const { tab, created } = await openHost();
  await tab.evaluate(watchPage);

  await tab.locator(LAUNCHER).click();
  await tab.locator('#trap-title').click();
  await tab.getByPlaceholder('What should change?').fill('Make this bolder');
  await tab.keyboard.press('Enter');
  await expect.poll(() => created.length).toBe(1);
  await tab.locator('#trap-text').click();
  await tab.getByPlaceholder('What should change?').fill('Draft');
  await tab.getByPlaceholder('What should change?').press('Escape');
  await expect.poll(() => tab.getByPlaceholder('What should change?').count()).toBe(0);

  // A settings checkbox changes state once per click.
  await tab.locator('[aria-label="Settings"]').click();
  const reactComponents = tab.getByLabel('React Components');
  const before = await reactComponents.isChecked();
  await reactComponents.click();
  await expect.poll(() => reactComponents.isChecked()).toBe(!before);
  await reactComponents.click();
  await expect.poll(() => reactComponents.isChecked()).toBe(before);
  await tab.locator('[aria-label="Settings"]').click();

  await tab.locator('[aria-label="Send Annotations"]').click();
  await tab.getByRole('menuitem', { name: 'New issue' }).click();
  await tab.getByLabel('New issue title').fill('Bolder');
  await tab.getByLabel('New issue title').press('Escape');
  await expect.poll(() => tab.getByRole('menuitem', { name: 'New issue' }).isVisible()).toBe(true);
  await tab.keyboard.press('Escape');
  await expect.poll(() => tab.getByRole('menu').count()).toBe(0);

  expect((await seen(tab)).filter((event) => event.layer)).toEqual([]);
  expect((await seen(tab)).filter((event) => event.target === 'page-input' && /blur|focusout/.test(event.type))).toEqual([]);
  expect(await closed(tab)).toEqual([]);

  // The page's own press, focus move and Escape still dismiss.
  await tab.locator('[aria-label="Exit"]').click();
  await tab.getByText('Training curves').click();
  expect(await closed(tab)).toEqual(['pointerdown', 'mousedown', 'click', 'trap-click']);
  await tab.locator('#other-input').focus();
  // The trap then takes focus back, so only the first loss of focus is the one withheld from the flow.
  const left = (await seen(tab)).filter((event) => event.target === 'page-input' && /blur|focusout/.test(event.type) && event.at === 'document capture');
  expect(left.slice(0, 2)).toEqual([
    { type: 'blur', at: 'document capture', target: 'page-input', related: 'other-input', layer: false },
    { type: 'focusout', at: 'document capture', target: 'page-input', related: 'other-input', layer: false },
  ]);
  expect(await closed(tab)).toEqual(expect.arrayContaining(['focusout', 'trap-focusin']));
  await tab.keyboard.press('Escape');
  expect(await closed(tab)).toContain('escape');
  expect((await seen(tab)).filter((event) => event.layer)).toEqual([]);
  await tab.close();
});

it('still drags, copies, sends, and closes the Send menu on a press in the toolbar', async () => {
  const { tab, created } = await openHost();
  await tab.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(hostUrl).origin });

  // A drag from the launcher ends on release.
  const toolbar = tab.locator('[data-agentation-toolbar]');
  const start = (await tab.locator(LAUNCHER).boundingBox())!;
  await tab.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await tab.mouse.down();
  await tab.mouse.move(start.x - 200, start.y - 200, { steps: 5 });
  await tab.mouse.up();
  const dropped = (await toolbar.boundingBox())!;
  expect(dropped.x).toBeLessThan(start.x - 100);
  await tab.mouse.move(start.x - 300, start.y - 300, { steps: 5 });
  expect((await toolbar.boundingBox())!.x).toBe(dropped.x);

  // A press on the toolbar closes the Send menu; that press, on Copy, copies the notes.
  await noteAndSend(tab, created, '#panel-title', 'Make this bolder');
  await tab.getByLabel('New issue title').press('Escape');
  await tab.locator('[aria-label="Copy feedback"]').click();
  await expect.poll(() => tab.getByRole('menu').count()).toBe(0);
  await expect.poll(() => tab.evaluate(() => navigator.clipboard.readText())).toContain('Make this bolder');

  // Enter in the title field files the notes.
  const filed: string[][] = [];
  await tab.exposeFunction('testFiled', (ids: string[]) => { filed.push(ids); });
  await tab.evaluate(() => addEventListener('message', (event) => {
    if (event.data?.kind === 'test-filed') (window as unknown as { testFiled(ids: string[]): void }).testFiled(event.data.filed);
  }));
  await tab.locator('[aria-label="Send Annotations"]').click();
  await tab.getByRole('menuitem', { name: 'New issue' }).click();
  await tab.getByLabel('New issue title').press('Enter');
  await expect.poll(() => filed.length).toBe(1);
  await expect.poll(() => tab.getByRole('menu').count()).toBe(0);
  await tab.close();
});
