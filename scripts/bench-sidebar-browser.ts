/**
 * Benchmarks the shared sidebar as the Issues view builds it, over the scale fixture, in headless Chromium.
 *
 *   bun run bench:sidebar-browser [--rows 2000,6727,10000] [--ref <git-ref> [--patch <file>]] [--scroll-step <px>] [--observe]
 *
 * `--ref` benchmarks the sidebar code of another commit, with this checkout's page and fixture; `--patch` applies a
 * diff to that commit's tree first. Without `--observe`, a run that exceeds a budget of issue 910744b exits 1.
 */
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

import { openCdpPage } from '../test/helpers/cdp-page.ts';
import { sidebarScaleFixture } from '../test/helpers/sidebar-scale-fixture.ts';

const repoRoot = path.resolve(import.meta.dirname, '..');
const { values: options } = parseArgs({
  options: {
    rows: { type: 'string', default: '10000' },
    ref: { type: 'string' },
    patch: { type: 'string' },
    'scroll-step': { type: 'string', default: '600' },
    observe: { type: 'boolean', default: false },
  },
});
if (options.patch && !options.ref) throw new Error('--patch applies to a --ref tree; pass --ref too.');
const rowCounts = options.rows.split(',').map(Number);
if (rowCounts.some((count) => !Number.isSafeInteger(count) || count <= 0)) throw new Error(`Invalid --rows: ${options.rows}`);
const scrollStep = Number(options['scroll-step']);

const VIEWPORT = { width: 320, height: 600 };
const MOUNT_DEADLINE_MS = 45_000;
const BUDGETS = { rowsToFirstPaintMs: 100, interactionMs: 50, scrollLongTaskMs: 50, arrangeMs: 10 };
/** The rows of the viewport plus twice an overscan of a viewport, at the narrowest row height (24 px). */
const MOUNTED_ROW_BOUND = Math.ceil((VIEWPORT.height * 3) / 24);

const PAGE_FILES = ['scripts/sidebar-bench/page.tsx', 'test/helpers/sidebar-scale-fixture.ts'];

async function sourceRoot(temporary: string): Promise<string> {
  if (!options.ref) return repoRoot;
  const root = path.join(temporary, 'source');
  await mkdir(root);
  const archive = execFileSync('git', ['-C', repoRoot, 'archive', options.ref, 'ui', 'src'], { maxBuffer: 1 << 30 });
  execFileSync('tar', ['-x', '-C', root], { input: archive });
  for (const file of PAGE_FILES) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await copyFile(path.join(repoRoot, file), path.join(root, file));
  }
  const pin = (tree: string) => execFileSync('git', ['-C', repoRoot, 'rev-parse', `${tree}:vendor/window-shell`], { encoding: 'utf8' }).trim();
  if (pin(options.ref) !== pin('HEAD')) throw new Error(`${options.ref} pins another vendor/window-shell than HEAD; benchmark it from a checkout of ${options.ref}.`);
  await symlink(path.join(repoRoot, 'node_modules'), path.join(root, 'node_modules'));
  await mkdir(path.join(root, 'vendor'));
  await symlink(path.join(repoRoot, 'vendor/window-shell'), path.join(root, 'vendor/window-shell'));
  if (options.patch) execFileSync('git', ['apply', '--directory=.', path.resolve(options.patch)], { cwd: root, stdio: 'inherit' });
  return root;
}

const html = `<!doctype html>
<html data-theme="dark">
  <head><meta charset="utf-8"><link rel="stylesheet" href="/page.css"></head>
  <body style="margin:0">
    <aside class="view-sidebar" style="width:${VIEWPORT.width}px;height:${VIEWPORT.height}px;display:flex;flex-direction:column">
      <div id="sidebar" class="view-sidebar__body" style="flex:1;min-height:0;overflow-y:auto"></div>
    </aside>
    <script type="module" src="/page.js"></script>
  </body>
</html>`;

const CONTENT_TYPES: Record<string, string> = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf' };

type Run = Record<string, unknown> & { rows: number; failures: string[] };

/** `capped` is the Issues view as it opens; `search` matches every row, so every section shows all its rows. */
const LAYOUTS = ['capped', 'search'] as const;
type Layout = (typeof LAYOUTS)[number];

async function benchmark(baseUrl: string, rows: number, layout: Layout): Promise<Run> {
  const page = await openCdpPage(`${baseUrl}/?n=${rows}&layout=${layout}`, ['--window-size=1280,800']);
  const run: Run = { rows, layout, failures: [] };
  const step = async <T>(name: string, expression: string, timeoutMs = 20_000): Promise<T | null> => {
    try {
      const value = await page.evaluate<T>(expression, timeoutMs);
      run[name] = value;
      return value;
    } catch (error) {
      run[name] = { error: (error as Error).message };
      run.failures.push(`${name}: ${(error as Error).message}`);
      return null;
    }
  };
  try {
    for (let k = 0; ; k += 1) {
      if (await page.evaluate<boolean>('typeof window.sidebarBench === "object"').catch(() => false)) break;
      if (k > 200) throw new Error('The benchmark page did not load.');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const mount = await step<{ rowsToFirstPaintMs: number; mountedRows: number }>('mount', 'window.sidebarBench.mount()', MOUNT_DEADLINE_MS);
    if (!mount) return run;
    await step('fold', 'window.sidebarBench.fold()');
    await step('motion', 'window.sidebarBench.motion()');
    await step('select', 'window.sidebarBench.select()');
    await step('scroll', `window.sidebarBench.scroll(${scrollStep})`, 50_000);
    await step('keystroke', 'window.sidebarBench.keystroke()');
    await step('arrange', 'window.sidebarBench.arrange(15)');
    return run;
  } finally {
    await page.close();
  }
}

type Timed = { ms: number };
type Motion = { frames: number; worstFrameMs: number; mostMounted: number; longTasks: number[] };

function budgetFailures(run: Run): string[] {
  const failures: string[] = [];
  const over = (label: string, value: number | undefined, budget: number) => {
    if (value !== undefined && value > budget) failures.push(`${label} ${value} > ${budget}`);
  };
  const mount = run.mount as { rowsToFirstPaintMs?: number; mountedRows?: number } | undefined;
  over('mounted rows', mount?.mountedRows, MOUNTED_ROW_BOUND);
  over('rows to first paint ms', mount?.rowsToFirstPaintMs, BUDGETS.rowsToFirstPaintMs);
  const fold = run.fold as { collapse?: Timed; expand?: Timed } | undefined;
  over('fold ms', fold?.collapse?.ms, BUDGETS.interactionMs);
  over('unfold ms', fold?.expand?.ms, BUDGETS.interactionMs);
  const select = run.select as { first?: Timed; second?: Timed } | undefined;
  over('selection ms', select?.second?.ms, BUDGETS.interactionMs);
  over('filter keystroke ms', (run.keystroke as Timed | undefined)?.ms, BUDGETS.interactionMs);
  over('scroll longest task ms', (run.scroll as { longestTaskMs?: number } | undefined)?.longestTaskMs, BUDGETS.scrollLongTaskMs);
  over('arrange + flatten ms', (run.arrange as { totalMs?: number } | undefined)?.totalMs, BUDGETS.arrangeMs);
  const motion = run.motion as Record<string, Motion> | undefined;
  for (const [phase, sample] of Object.entries(motion ?? {})) {
    if (typeof sample !== 'object' || Array.isArray(sample)) continue;
    if (sample.frames < 2) failures.push(`${phase} did not animate`);
    over(`${phase} mounted rows`, sample.mostMounted, MOUNTED_ROW_BOUND);
    over(`${phase} frame ms`, sample.worstFrameMs, BUDGETS.scrollLongTaskMs);
    over(`${phase} longest task ms`, Math.max(0, ...sample.longTasks), BUDGETS.scrollLongTaskMs);
  }
  return failures;
}

const temporary = await mkdtemp(path.join(os.tmpdir(), 'mandible-sidebar-bench-'));
let server: http.Server | undefined;
try {
  const root = await sourceRoot(temporary);
  const outdir = path.join(temporary, 'dist');
  await build({
    entryPoints: { page: path.join(root, 'scripts/sidebar-bench/page.tsx') },
    absWorkingDir: root,
    bundle: true,
    outdir,
    format: 'esm',
    target: 'es2020',
    jsx: 'automatic',
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.css': 'css', '.woff2': 'file', '.woff': 'file', '.ttf': 'file', '.svg': 'file', '.png': 'file' },
    logLevel: 'error',
  });
  await writeFile(path.join(outdir, 'index.html'), html);

  let sidebarOrder = sidebarScaleFixture(1).sidebarOrder;
  server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname === '/api/client-auth/whoami') {
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ authenticated: true, session: { csrf_token: 'sidebar-bench' } }));
      return;
    }
    if (url.pathname === '/api/host-preferences/sidebar-order') {
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ version: 1, key: 'sidebar_order', revision: 1, value: sidebarOrder }));
      return;
    }
    const file = path.join(outdir, url.pathname === '/' ? 'index.html' : url.pathname);
    if (path.relative(outdir, file).startsWith('..') || !existsSync(file)) {
      response.writeHead(404).end();
      return;
    }
    response.setHeader('content-type', CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream');
    createReadStream(file).pipe(response);
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to allocate the benchmark port.');

  const source = options.ref ? `${options.ref}${options.patch ? ` + ${path.basename(options.patch)}` : ''}` : 'working tree';
  let failed = false;
  for (const rows of rowCounts) {
    sidebarOrder = sidebarScaleFixture(rows).sidebarOrder;
    for (const layout of LAYOUTS) {
      const run = await benchmark(`http://127.0.0.1:${address.port}`, rows, layout);
      const failures = [...run.failures, ...budgetFailures(run)];
      console.log(JSON.stringify({ source, ...run, failures }, null, 2));
      failed ||= failures.length > 0;
    }
  }
  if (failed && !options.observe) process.exitCode = 1;
} finally {
  if (server) await new Promise((resolve) => server!.close(resolve));
  await rm(temporary, { recursive: true, force: true });
}
