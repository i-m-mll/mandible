// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, screen } from './helpers/dom';
import type { Annotation } from 'agentation';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Db } from '../src/db';
import { configureDaemonLogger, flushDaemonLogger, getDaemonLogger, stopDaemonLogger } from '../src/daemon-log';
import { openOperationalLogStore } from '../src/operational-log-db';
import { registerSystemRoutes } from '../src/routes/system';
import type { RequestLike, ResponseLike, RouteHandler, RouteRegistrar } from '../src/server';
import { agentationAttachment } from '../ui/src/annotation/agentationAdapter';
import { __resetBrowserSessionForTests, ensureClientAccess } from '../ui/src/client-auth-token';
import { DetailPaneNotice } from '../ui/src/components/shared/DetailPaneNotice';
import { __resetUiNoticeLogForTests } from '../ui/src/ui-notice-log';
import { migratedFileDb } from './helpers/ledger-fixtures';
import { render } from './helpers/notice-test-render';
import { testRuntimeRoot } from './helpers/runtime-isolation';
import { waitUntil } from './helpers/wait-until';

vi.unmock('../ui/src/ui-notice-log');

let tempDir = '';
let ledgerDb: Db;
let logDb: Db;
let posts: RouteHandler;

function fixtureDaemon(): typeof fetch {
  const handlers = new Map<string, RouteHandler>();
  const register = (method: string) => (routePath: string, handler: RouteHandler) => { handlers.set(`${method} ${routePath}`, handler); };
  const routes: RouteRegistrar = { get: register('GET'), post: register('POST'), put: register('PUT'), patch: register('PATCH'), delete: register('DELETE') };
  registerSystemRoutes(routes, { getRepos: () => [] } as never, ledgerDb);
  posts = handlers.get('POST /api/ui/notices')!;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), window.location.origin);
    if (url.pathname === '/api/client-auth/whoami') {
      return Response.json({ authenticated: true, session: { csrf_token: 'csrf' } });
    }
    let status = 200;
    let payload: unknown;
    const res = { status(code: number) { status = code; return this; }, json(body: unknown) { payload = body; } } as ResponseLike;
    const req: RequestLike = { method: 'POST', url: url.pathname, params: {}, query: {}, body: JSON.parse(String(init?.body)) };
    await posts(req, res);
    return Response.json(payload, { status });
  }) as typeof fetch;
}

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(testRuntimeRoot, 'ui-notice-'));
  vi.stubEnv('MANDIBLE_STDERR_LOG_PATH', path.join(tempDir, 'stderr.log'));
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  ledgerDb = migratedFileDb(path.join(tempDir, 'mandible.db'));
  logDb = openOperationalLogStore(path.join(tempDir, 'mandible.db'))!.db;
  configureDaemonLogger(logDb, { settingsDb: ledgerDb });
  const daemon = fixtureDaemon();
  vi.stubGlobal('fetch', daemon);
  __resetBrowserSessionForTests();
  await ensureClientAccess(daemon);
});

afterEach(() => {
  cleanup();
  __resetUiNoticeLogForTests();
  stopDaemonLogger();
  logDb.close();
  ledgerDb.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function storedNotice(id: string): Promise<Record<string, unknown> | undefined> {
  await waitUntil(() => { flushDaemonLogger(); return logDb.prepare('SELECT 1 FROM daemon_log WHERE id = ?').get(id); }, `the log holds notice ${id}`);
  const row = logDb.prepare('SELECT event, level, fields_json FROM daemon_log WHERE id = ?').get(id) as { event: string; level: string; fields_json: string };
  return { event: row.event, level: row.level, ...JSON.parse(row.fields_json) };
}

const annotation = (id: string): Annotation => ({ id, comment: 'Why did this fail?', elementPath: 'p', timestamp: 1, x: 1, y: 1, element: 'p' });

it('a note made on an error notice carries the id of the log record that holds what the notice showed', async () => {
  render(<DetailPaneNotice severity="error" title="Backup run failed" source="backup-run"><p>Disk is full.</p></DetailPaneNotice>);
  const target = screen.getByText('Disk is full.');
  const notice = target.closest<HTMLElement>('[data-error-id]')!;
  const id = notice.getAttribute('data-error-id')!;

  const note = agentationAttachment(annotation('n1'), 1, '/settings', { width: 800, height: 600 }, target);
  expect(note.target.error_id).toBe(id);
  expect(await storedNotice(id)).toMatchObject({ event: 'ui_notice', level: 'error', subsystem: 'ui', title: 'Backup run failed', text: 'Disk is full.', source: 'backup-run' });
});

it('records a notice once per text it shows, and a changed text under a new id', async () => {
  const view = (text: string) => <DetailPaneNotice severity="warning">{text}</DetailPaneNotice>;
  const { rerender } = render(view('Retrying.'));
  const element = () => screen.getByRole('status');
  const first = element().getAttribute('data-error-id')!;
  rerender(view('Retrying.'));
  expect(element().getAttribute('data-error-id')).toBe(first);
  await act(async () => { rerender(view('Gave up.')); });
  const second = element().getAttribute('data-error-id')!;
  expect(second).not.toBe(first);
  expect(await storedNotice(first)).toMatchObject({ level: 'warn', text: 'Retrying.' });
  expect(await storedNotice(second)).toMatchObject({ level: 'warn', text: 'Gave up.' });
  expect((logDb.prepare("SELECT COUNT(*) AS n FROM daemon_log WHERE event = 'ui_notice'").get() as { n: number }).n).toBe(2);
});

it('a resent record whose id the log already holds does not cost the other records in its flush', async () => {

  const id = crypto.randomUUID();
  const log = getDaemonLogger();
  log('warn', 'ui_notice', { subsystem: 'ui', text: 'first' }, id);
  flushDaemonLogger();
  log('warn', 'ui_notice', { subsystem: 'ui', text: 'resent' }, id);
  log('warn', 'ui_notice', { subsystem: 'ui', text: 'other' });
  flushDaemonLogger();
  const texts = (logDb.prepare("SELECT id, fields_json FROM daemon_log WHERE event = 'ui_notice'").all() as Array<{ id: string; fields_json: string }>)
    .map((row) => [row.id === id, JSON.parse(row.fields_json).text]);
  expect(texts).toEqual(expect.arrayContaining([[true, 'first'], [false, 'other']]));
  expect(texts).toHaveLength(2);
});
