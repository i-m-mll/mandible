import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import SqliteDatabase from '../src/sqlite.ts';
import { createOwnedRun, saveOwnedMetadata, finalizeOwnedRun, cleanupOwnedRun, processIdentity, recoverLifecycleLock, withOwnedRunLock } from './owned-run.mjs';
import { acquirePreviewConsumer, publishPreviewConsumer, releasePreviewConsumer } from './preview-custody.mjs';
import { observeProcess, withInstallationGatewayLock } from './lifecycle-lock.mjs';
import { reconcileBranchPreview, reconcilePreview } from './preview-retention.mjs';
import { reconcilePreviewRegistration, discardPreviewRegistration, claimPreviewRegistration } from './preview-registration.mjs';
import { main, refreshPreview, previewStatus } from './iab-preview.mjs';
import { discardPreview, inspectPreview, withPreview, previewInstanceId, previewOutsidePaths, stopPreviewProcess } from './preview-discard.mjs';
import { trackedSourceDigest } from './build-revision.mjs';
import { readLastInteraction } from '../src/preview-interaction.ts';
import { REQUEST_RENAME_SCHEMA_VERSION } from './ledger-request-names.mjs';

const idle = { inspect: () => ({ idle: true }) };
const temporary = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mandible-preview-lifecycle-')));
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function owned(root, extra = {}) {
  fs.mkdirSync(root);
  const ownership = createOwnedRun({ root, project: 'fixture', workUnit: 'fixture-unit', instanceId: previewInstanceId(root),
    outputs: [{ path: 'ledger.db', kind: 'interactive' }], ...extra });
  ownership.state = 'active'; ownership.lifecycle = { phase: 'ready' };
  ownership.source = { commit: 'a'.repeat(40), source_digest: 'b'.repeat(64) };
  ownership.consumers = [];
  const metadata = { previewRoot: root, branch: 'fixture', worktree: root, ownership,
    instanceEnv: { MANDIBLE_BACKEND_GENERATION: 'a'.repeat(40) } };
  const file = path.join(root, 'metadata.json');
  fs.writeFileSync(path.join(root, 'ledger.db'), 'interactive fixture');
  saveOwnedMetadata(file, metadata);
  return { file, metadata, handle: { root, runId: ownership.runId } };
}

test('pending native acquisition excludes another and generation drift refuses publication; terminal cleanup releases custody', async () => {
  const base = temporary();
  try {
    const parent = owned(path.join(base, 'parent'));
    const native = owned(path.join(base, 'native'), { disposable: true });
    native.metadata.parent = parent.handle; native.metadata.attemptId = 'fixture-attempt'; saveOwnedMetadata(native.file, native.metadata);
    const reserve = { consumerId: native.handle.runId, runId: native.handle.runId, root: native.handle.root,
      metadataFile: native.file, rootIdentity: native.metadata.ownership.rootIdentity,
      attemptId: 'fixture-attempt',
      expectedGeneration: 'a'.repeat(40), expectedSource: parent.metadata.ownership.source, borrowedBackend: true };
    const reservation = await acquirePreviewConsumer(parent.handle, reserve);
    await assert.rejects(acquirePreviewConsumer(parent.handle, { ...reserve, consumerId: 'another', runId: 'another' }), /already has/);
    const changed = read(parent.file); changed.instanceEnv.MANDIBLE_BACKEND_GENERATION = 'c'.repeat(40); saveOwnedMetadata(parent.file, changed);
    await assert.rejects(publishPreviewConsumer(reservation, {}), /reservation or generation/);
    await assert.rejects(acquirePreviewConsumer(parent.handle, reserve), /generation changed/);
    await assert.rejects(releasePreviewConsumer(reservation), /cleanup is not completed/);
    finalizeOwnedRun(native.file, { expectedRevision: 1, outcome: 'failed', summary: 'Acquisition cancelled' }, idle);
    cleanupOwnedRun(native.file, { apply: true, ...idle });
    await releasePreviewConsumer(reservation);
    assert.equal(read(parent.file).ownership.consumers[0].state, 'released');
    assert.equal(fs.readFileSync(path.join(parent.handle.root, 'ledger.db'), 'utf8'), 'interactive fixture');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('registration discard retries a failed gateway reload and preserves serving unrelated rows', async () => {
  const home = temporary();
  const authority = path.join(home, 'config', 'local-sessions');
  fs.mkdirSync(authority, { recursive: true }); fs.mkdirSync(path.join(home, 'config', 'client-auth'));
  fs.writeFileSync(path.join(home, 'config', 'client-auth', 'authority-id'), 'fixture-installation');
  const db = new SqliteDatabase(path.join(authority, 'sessions.db'));
  db.exec(`CREATE TABLE instance_registrations (instance_id TEXT PRIMARY KEY, installation_id TEXT, role TEXT,
    public_origin TEXT, backend_origin TEXT, backend_generation TEXT, effect_ceiling_json TEXT, writable_roots_json TEXT, updated_at INTEGER)`);
  const row = { instance_id: 'preview-1111111111111111', installation_id: 'fixture-installation', role: 'preview', public_origin: 'https://fixture',
    backend_origin: 'http://127.0.0.1:12345', backend_generation: 'a'.repeat(40), effect_ceiling_json: '[]', writable_roots_json: '[]' };
  const insert = candidate => db.prepare(`INSERT INTO instance_registrations VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`).run(...Object.values(candidate));
  const main = { ...row, instance_id: 'production', role: 'main', public_origin: 'https://main', backend_origin: 'http://127.0.0.1:12346' };
  const survivor = { ...row, instance_id: 'preview-2222222222222222', public_origin: 'https://survivor', backend_origin: 'http://127.0.0.1:12347' };
  insert(main); insert(survivor);
  let routes = new Set();
  const gateway = http.createServer((req, res) => { res.statusCode = routes.has(req.url) ? 200 : 404; res.end('fixture'); });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${gateway.address().port}`;
  const reload = async () => { routes = new Set(db.prepare('SELECT instance_id FROM instance_registrations').all().map(row => `/${row.instance_id}`)); };
  const request = (expected, desired, reconcile = reload) => reconcilePreviewRegistration({ home, runId: 'fixture-run', expected, desired, reload: reconcile });
  try {
    await request(null, row);
    assert.equal((await fetch(`${origin}/${row.instance_id}`)).status, 200);
    const discard = (reconcile = reload, instanceId = row.instance_id) => withInstallationGatewayLock(home,
      token => discardPreviewRegistration({ home, instanceId, reload: reconcile, token }));
    await assert.rejects(discard(reload, 'production'), /production/);
    await assert.rejects(discard(async () => { throw new Error('gateway unavailable'); }), /unavailable/);
    assert.equal((await fetch(`${origin}/${row.instance_id}`)).status, 200);
    await discard();
    assert.equal(fs.existsSync(path.join(authority, 'preview-bindings', `${row.instance_id}.json`)), false);
    assert.equal((await fetch(`${origin}/${row.instance_id}`)).status, 404);
    assert.equal((await fetch(`${origin}/${survivor.instance_id}`)).status, 200);
    assert.equal((await fetch(`${origin}/production`)).status, 200);
    assert.deepEqual(db.prepare('SELECT * FROM instance_registrations WHERE instance_id = ?').get('production'), { ...main, updated_at: 1 });
    await request(null, row);
    db.prepare('UPDATE instance_registrations SET backend_generation = ? WHERE instance_id = ?').run('foreign', row.instance_id);
    await assert.rejects(request(row, null), /identity changed/);
    assert.equal(db.prepare('SELECT backend_generation FROM instance_registrations WHERE instance_id = ?').get(row.instance_id).backend_generation, 'foreign');
  } finally { await new Promise(resolve => gateway.close(resolve)); db.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

/** A private cache and Mandible home, so a discard can only reach fixture state. */
async function withCache(operation) {
  const base = temporary(); const home = path.join(base, 'home'); const cache = path.join(base, 'cache'); fs.mkdirSync(cache);
  const previous = [['MANDIBLE_HOME', process.env.MANDIBLE_HOME], ['MANDIBLE_PREVIEW_BASE_DIR', process.env.MANDIBLE_PREVIEW_BASE_DIR]];
  process.env.MANDIBLE_HOME = home; process.env.MANDIBLE_PREVIEW_BASE_DIR = cache;
  try { await operation({ base, home, cache }); }
  finally {
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(base, { recursive: true, force: true });
  }
}

test('discard refuses a wrong root or run, then removes the whole root without following links', () => withCache(async ({ base, cache }) => {
  const run = owned(path.join(cache, 'run'));
  const outside = path.join(base, 'kept'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'file'), 'kept');
  fs.mkdirSync(path.join(run.handle.root, 'backups')); fs.writeFileSync(path.join(run.handle.root, 'backups', 'undeclared.db'), 'undeclared');
  fs.symlinkSync(outside, path.join(run.handle.root, 'backups', 'link'));
  fs.symlinkSync(outside, path.join(cache, 'linked-root'));
  for (const root of [outside, cache, path.join(run.handle.root, 'backups'), path.join(cache, '.receipts')]) {
    await assert.rejects(discardPreview({ root, runId: run.handle.runId }), /Not a preview root/);
  }
  await assert.rejects(discardPreview({ ...run.handle, runId: 'another-run' }), /identity changed/);
  await assert.rejects(discardPreview({ root: path.join(cache, 'linked-root'), runId: run.handle.runId }), /identity changed/);
  const moved = path.join(cache, 'moved'); fs.renameSync(run.handle.root, moved); fs.cpSync(moved, run.handle.root, { recursive: true, verbatimSymlinks: true });
  await assert.rejects(discardPreview(run.handle), /identity changed/);
  assert.equal(inspectPreview(run.handle.root).state, 'debris');
  assert.equal(fs.existsSync(path.join(run.handle.root, 'backups', 'undeclared.db')), true);
  fs.rmSync(run.handle.root, { recursive: true }); fs.renameSync(moved, run.handle.root);

  assert.equal((await discardPreview(run.handle)).status, 'discarded');
  assert.equal((await discardPreview(run.handle)).status, 'absent');
  assert.equal(fs.readFileSync(path.join(outside, 'file'), 'utf8'), 'kept');
  const replacement = owned(run.handle.root);
  await assert.rejects(discardPreview(run.handle), /identity changed/);
  assert.equal((await withPreview(replacement.handle.root, preview => preview.state)), 'stopped');
}));

test('a lock whose holder was killed is free, a held one is busy, and an absent root keeps no lock files', () => withCache(async ({ cache }) => {
  const root = path.join(cache, 'run'); fs.mkdirSync(root); fs.writeFileSync(path.join(root, 'leftover'), '');
  const holder = spawn(process.execPath, ['-e', `import { withPreview } from ${JSON.stringify(path.join(import.meta.dirname, 'preview-discard.mjs'))};
    await withPreview(process.argv.at(-1), () => new Promise(() => { console.log('held'); setInterval(() => {}, 1000); }));`, root],
  { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise((resolve, reject) => { holder.stdout.once('data', resolve); holder.once('exit', code => reject(new Error(`holder exited ${code}`))); });
    await assert.rejects(withPreview(root, () => assert.fail('a held lock was taken')), { code: 'PROCESS_LOCK_BUSY' });
    const exited = new Promise(resolve => holder.once('exit', resolve));
    holder.kill('SIGKILL'); await exited;
    await withPreview(root, async preview => { assert.equal(preview.state, 'debris'); await preview.discard(); });
    assert.deepEqual(await reconcileBranchPreview({ branch: 'feature/never-previewed', checkout: cache }), { action: 'absent' });
    assert.deepEqual(fs.readdirSync(cache).filter(name => !name.startsWith('.lock-namespace')), []);
  } finally { holder.kill('SIGKILL'); }
}));

test('stale PID files cannot signal a live unrelated process; exact launch stops after identity verification', async () => {
  const base = temporary(); fs.mkdirSync(path.join(base, 'src'));
  fs.writeFileSync(path.join(base, 'src', 'index.ts'), 'setInterval(() => {}, 1000);');
  const child = spawn(process.execPath, ['src/index.ts'], { cwd: base, stdio: 'ignore' });
  const survivor = spawn('/bin/sleep', ['120'], { stdio: 'ignore' });
  try {
    await Promise.all([child, survivor].map(child => new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); })));
    const pidFile = path.join(base, 'mandible.pid'); fs.writeFileSync(pidFile, String(survivor.pid));
    const metadata = { pidFile, ownership: { lifecycle: { launch: { pid: child.pid, startedAt: observeProcess(child.pid).startedAt, runtime: process.execPath, runScript: path.join(base, 'run.sh'), worktree: base } } } };
    const recycled = structuredClone(metadata); recycled.ownership.lifecycle.launch.startedAt = '1970-01-01T00:00:00.000Z';
    assert.equal((await stopPreviewProcess(recycled)).outcome, 'already-stopped');
    assert.ok(processIdentity(child.pid));
    await stopPreviewProcess(metadata);
    assert.equal(processIdentity(child.pid), null); assert.ok(processIdentity(survivor.pid));
  } finally {
    for (const process of [child, survivor]) if (process.exitCode === null && process.signalCode === null) process.kill();
    await Promise.all([child, survivor].map(child => child.exitCode !== null || child.signalCode !== null ? undefined : new Promise(resolve => child.once('exit', resolve))));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('lifecycle lock recovery verifies the recorded owner rather than its age', async () => {
  const base = temporary(); const root = path.join(base, 'run');
  try {
    await withOwnedRunLock(root, async () => assert.rejects(recoverLifecycleLock(root), /already in progress|live or uncertain/));
    fs.mkdirSync(path.join(base, '.run.lock'));
    fs.writeFileSync(path.join(base, '.run.lock', 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: new Date(0).toISOString() }));
    await recoverLifecycleLock(root);
    await withOwnedRunLock(root, async () => {});
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

/** A fixture repository, gateway authority, gateway and launch fakes for in-process launches; `restore` undoes all of it. */
async function launchFixture() {
  const base = temporary(); const repository = path.join(base, 'repo'); fs.mkdirSync(repository);
  const oldCwd = process.cwd(); const oldHome = process.env.MANDIBLE_HOME; const oldBase = process.env.MANDIBLE_PREVIEW_BASE_DIR;
  const oldRuntime = process.env.MANDIBLE_RUNTIME;
  const sourceRoot = path.resolve(import.meta.dirname, '..');
  const home = path.join(base, 'home'); const cache = path.join(base, 'previews');
  const authority = path.join(home, 'config', 'local-sessions');
  fs.mkdirSync(authority, { recursive: true }); fs.mkdirSync(path.join(home, 'config', 'client-auth'));
  fs.writeFileSync(path.join(home, 'config', 'client-auth', 'authority-id'), 'fixture-installation');
  fs.writeFileSync(path.join(authority, 'Caddyfile'), 'fixture gateway configuration');
  const caddy = path.join(home, 'runtime', 'caddy', '2.11.3', 'caddy'); fs.mkdirSync(path.dirname(caddy), { recursive: true }); fs.writeFileSync(caddy, 'borrowed gateway fixture');
  const db = new SqliteDatabase(path.join(authority, 'sessions.db'));
  db.exec(`CREATE TABLE instance_registrations (instance_id TEXT PRIMARY KEY, installation_id TEXT, role TEXT,
    public_origin TEXT, backend_origin TEXT, backend_generation TEXT, effect_ceiling_json TEXT, writable_roots_json TEXT, updated_at INTEGER)`);
  fs.mkdirSync(path.join(repository, 'scripts')); fs.mkdirSync(path.join(repository, 'src'));
  for (const name of ['bun-runtime.sh', 'bun-runtime-lock.tsv', 'sqlite-runtime-install.mjs', 'installed-release.mjs', 'durable-identity.mjs']) fs.copyFileSync(path.join(sourceRoot, 'scripts', name), path.join(repository, 'scripts', name));
  fs.copyFileSync(path.join(sourceRoot, 'src/sqlite-runtime.ts'), path.join(repository, 'src/sqlite-runtime.ts'));
  fs.copyFileSync(path.join(sourceRoot, '.bun-version'), path.join(repository, '.bun-version'));
  fs.writeFileSync(path.join(repository, 'package.json'), '{}');
  fs.writeFileSync(path.join(repository, 'src', 'index.ts'), `import fs from 'node:fs';
    const e = process.env;
    fs.writeFileSync(e.MANDIBLE_PID_FILE, String(process.pid));
    Bun.serve({ hostname:'127.0.0.1', port:Number(e.MANDIBLE_PORT), fetch(request) {
      if (new URL(request.url).pathname === '/api/health') return Response.json({ready:true,warm:true,
        startup_commit:{hash:e.MANDIBLE_BACKEND_GENERATION},file_rpc_dir:e.MANDIBLE_FILE_RPC_DIR,
        instance:{role:'preview',instance_id:e.MANDIBLE_INSTANCE_ID,installation_id:e.MANDIBLE_INSTALLATION_ID,
          backend_generation:e.MANDIBLE_BACKEND_GENERATION,public_origin:e.MANDIBLE_PUBLIC_ORIGIN,
          db_path:e.MANDIBLE_DB,db_path_source:'iab-preview-copy',source_db_path:e.MANDIBLE_INSTANCE_SOURCE_DB,
          allowed_effects:JSON.parse(e.MANDIBLE_ALLOWED_EFFECTS)}});
      if(new URL(request.url).pathname === '/app.js') return new Response('window.fixture=true', {headers:{'content-type':'application/javascript'}});
      if(new URL(request.url).pathname === '/app.css') return new Response('body{}', {headers:{'content-type':'text/css'}});
      return new Response('<html><link rel="stylesheet" href="/app.css"><script id="mandible-bootstrap" type="application/json">{}</script><script src="/app.js"></script></html>',{headers:{'content-type':'text/html'}});
    }});`);
  const git = args => {
    const result = spawnSync('git', args, { cwd: repository, encoding: 'utf8', timeout: 5000 });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  git(['init', '-b', 'main']); git(['config', 'user.name', 'Fixture']); git(['config', 'user.email', 'fixture@example.invalid']); git(['config', 'commit.gpgsign', 'false']);
  git(['add', '.']); git(['commit', '-m', 'fixture']); git(['checkout', '-b', 'feature/owned-fixture']);
  const sourceDb = path.join(base, 'source.db'); const source = new SqliteDatabase(sourceDb); source.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)'); source.close();
  const ledger = new SqliteDatabase(path.join(home, 'mandible.db'));
  ledger.exec(`CREATE TABLE requests(id TEXT, type TEXT, status TEXT, head_branch TEXT, target_repo_root TEXT, cwd TEXT);
    CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('schema_version', '${REQUEST_RENAME_SCHEMA_VERSION}');`);
  let routes = new Map();
  const gateway = http.createServer(async (req, res) => {
    const [, id, ...parts] = req.url.split('/'); const backend = routes.get(id);
    if (!backend) { res.writeHead(404); res.end(); return; }
    try { const upstream = await fetch(`${backend}/${parts.join('/')}`); res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') }); res.end(await upstream.text()); }
    catch { res.writeHead(502); res.end(); }
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const publicRoot = `http://127.0.0.1:${gateway.address().port}`;
  const fixture = { snapshots: 0, failReload: 0 };
  const nativeBase = path.join(base, 'native-previews'); fs.mkdirSync(nativeBase);
  const effects = {
    nativeBase, resolveOwner: () => ({ project: 'fixture', workUnit: 'fixture-unit' }),
    build: async worktree => {
      await new Promise(resolve => setImmediate(resolve));
      fs.mkdirSync(path.join(worktree, 'dist'), { recursive: true });
      saveOwnedMetadata(path.join(worktree, 'dist/build-revision.json'), { commit: git(['rev-parse', 'HEAD']), source_digest: trackedSourceDigest(worktree) });
    },
    projectSnapshot: async ({ sourceDb, dbCopy }) => { await new Promise(resolve => setImmediate(resolve)); fixture.snapshots++; fs.copyFileSync(sourceDb, dbCopy); return { fixture: true }; },
    reloadGateway: async () => {
      if (fixture.failReload) { fixture.failReload--; throw new Error('Interrupted gateway refresh'); }
      routes = new Map(db.prepare('SELECT instance_id, backend_origin FROM instance_registrations').all().map(row => [row.instance_id, row.backend_origin]));
    },
    verifyPublic: async metadata => {
      const route = `${publicRoot}/${metadata.instanceEnv.MANDIBLE_INSTANCE_ID}`;
      const response = await fetch(`${route}/api/health`); assert.equal(response.status, 200);
      const health = await response.json(); assert.equal(health.startup_commit.hash, metadata.instanceEnv.MANDIBLE_BACKEND_GENERATION);
      assert.equal(health.instance.instance_id, metadata.ownership.instanceId);
      assert.match(await fetch(`${route}/`).then(response => response.text()), /mandible-bootstrap/);
      assert.equal((await fetch(`${route}/app.js`)).status, 200);
    },
  };
  process.env.MANDIBLE_HOME = home; process.env.MANDIBLE_PREVIEW_BASE_DIR = cache; delete process.env.MANDIBLE_RUNTIME; process.chdir(repository);
  const restore = async () => {
    process.chdir(oldCwd);
    for (const [key, value] of [['MANDIBLE_HOME', oldHome], ['MANDIBLE_PREVIEW_BASE_DIR', oldBase], ['MANDIBLE_RUNTIME', oldRuntime]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await new Promise(resolve => gateway.close(resolve)); db.close(); ledger.close(); fs.rmSync(base, { recursive: true, force: true });
  };
  const options = { db: sourceDb, ownerProject: 'fixture', ownerWorkUnit: 'fixture-unit', effects };
  return Object.assign(fixture, { base, repository, sourceRoot, home, authority, db, ledger, git, nativeBase, publicRoot, effects, options, restore });
}

test('owned setup reuses its run, refresh holds the lock and preserves private edits, and discard removes everything outside its worktree', async () => {
  const fixture = await launchFixture();
  const { home, repository, sourceRoot, authority, db, git, publicRoot, effects, options } = fixture;
  let last; let original;
  try {
    const idleSince = Math.floor(Date.now() / 1000) - 3600;
    const makeIdle = () => fs.utimesSync(path.join(original.previewRoot, 'last-interaction'), idleSince, idleSince);
    const assertInteraction = () => assert.ok(readLastInteraction(original.previewRoot).at > idleSince * 1000);
    last = await main(options);
    original = last;
    assertInteraction();
    makeIdle();
    assert.equal((await previewStatus(original.handle)).lastInteraction.at, new Date(idleSince * 1000).toISOString());
    const staleRefresh = spawnSync(process.execPath, [path.join(sourceRoot, 'scripts/iab-preview.mjs'), 'refresh', '--root', last.previewRoot,
      '--run-id', last.ownership.runId, '--revision', '-1', '--json'], { cwd: repository, encoding: 'utf8', timeout: 5000 });
    assert.equal(staleRefresh.status, 1); assert.match(JSON.parse(staleRefresh.stdout).error, /revision changed/);
    fs.mkdirSync(path.join(last.previewRoot, 'settings', 'users'), { recursive: true });
    const preference = path.join(last.previewRoot, 'settings', 'users', 'fixture.json'); fs.writeFileSync(preference, 'private preference');
    const privateDb = new SqliteDatabase(last.db); privateDb.prepare('INSERT INTO settings VALUES (?, ?)').run('private-edit', 'keep'); privateDb.close();
    assert.equal(readLastInteraction(original.previewRoot).at, idleSince * 1000);
    const reused = await main(options); assertInteraction(); makeIdle(); assert.equal(reused.status, 'already-running'); assert.equal(reused.ownership.runId, original.ownership.runId);
    const metadataFile = path.join(original.previewRoot, 'metadata.json');
    const staleReporting = read(metadataFile);
    staleReporting.message = 'Refreshed historical-source to historical-target';
    staleReporting.previousStartupCommit = { hash: 'historical-source' };
    staleReporting.refreshedAt = '2000-01-01T00:00:00.000Z';
    staleReporting.status = 'refreshed'; staleReporting.ok = true;
    saveOwnedMetadata(metadataFile, staleReporting);
    fs.writeFileSync(path.join(repository, 'src', 'candidate.txt'), 'candidate');
    fs.appendFileSync(path.join(repository, 'src', 'index.ts'), '\n// candidate edit\n');
    await assert.rejects(main(options), /commit these changes in .* first: src\/index\.ts, src\/candidate\.txt$/);
    git(['add', '.']); git(['commit', '-m', 'next candidate']);
    await assert.rejects(main({ ...options, effects: { ...effects, build: async () => { throw new Error('Fixture build failed'); } } }), /Fixture build failed$/);
    assert.equal((await previewStatus(original.handle)).status, 'running');
    assert.equal(read(metadataFile).ownership.lifecycle.phase, 'ready');
    const contended = { ...effects, verifyPublic: async metadata => {
      await assert.rejects(withPreview(original.previewRoot, () => assert.fail('refresh released its lock')), { code: 'PROCESS_LOCK_BUSY' });
      await effects.verifyPublic(metadata);
    } };
    last = await refreshPreview({ ...original.handle, revision: read(metadataFile).ownership.revision, effects: contended });
    assertInteraction();
    const assertCurrentRefresh = result => {
      assert.equal(result.status, 'refreshed'); assert.equal(result.ok, true);
      assert.equal(result.ownership.lifecycle.phase, 'ready');
      assert.equal(result.ownership.source.commit, git(['rev-parse', 'HEAD']));
      assert.equal(result.health.startup_commit.hash, result.ownership.source.commit);
      assert.equal(result.instanceEnv.MANDIBLE_BACKEND_GENERATION, result.ownership.source.commit);
      assert.notEqual(result.refreshedAt, staleReporting.refreshedAt);
      assert.ok(Number.isFinite(Date.parse(result.refreshedAt)));
      for (const key of ['message', 'previousStartupCommit']) assert.equal(Object.hasOwn(result, key), false);
    };
    assertCurrentRefresh(last); assertCurrentRefresh(read(metadataFile));
    const priorSource = last.ownership.source.commit;
    fs.writeFileSync(path.join(repository, 'src', 'candidate.txt'), 'consecutive candidate'); git(['add', '.']); git(['commit', '-m', 'consecutive candidate']);
    last = await refreshPreview({ ...original.handle, revision: last.ownership.revision, effects });
    assertCurrentRefresh(last); assertCurrentRefresh(read(metadataFile));
    assert.notEqual(last.ownership.source.commit, priorSource);
    assert.equal(last.status, 'refreshed'); assert.equal(last.db, original.db); assert.equal(last.port, original.port);
    assert.equal(last.ownership.runId, original.ownership.runId); assert.equal(fixture.snapshots, 1);
    assert.equal(fs.readFileSync(preference, 'utf8'), 'private preference');
    const retained = new SqliteDatabase(last.db); assert.equal(retained.prepare('SELECT value FROM settings WHERE key = ?').get('private-edit').value, 'keep'); retained.close();
    const route = `${publicRoot}/${last.ownership.instanceId}/api/health`;
    fs.mkdirSync(path.join(last.previewRoot, 'chat-attachments', 'attachment-1'), { recursive: true });
    fs.writeFileSync(path.join(last.previewRoot, 'chat-attachments', 'attachment-1', 'note.txt'), 'staged to a Chat in the preview');
    const outside = previewOutsidePaths({ root: last.previewRoot, home });
    assert.equal(last.instanceEnv.MANDIBLE_CLIENT_AUTH_DIR, path.join(outside.authority, 'client-auth'));
    assert.equal(last.instanceEnv.MANDIBLE_SOCKET, outside.socket);
    for (const directory of [last.instanceEnv.MANDIBLE_CLIENT_AUTH_DIR, outside.outbox]) fs.mkdirSync(directory, { recursive: true });
    const { pid } = read(metadataFile).ownership.lifecycle.launch;
    assert.equal((await discardPreview({ ...last.handle, effects })).status, 'discarded');
    assert.equal((await fetch(route)).status, 404);
    assert.equal(processIdentity(pid), null);
    for (const target of [last.previewRoot, outside.authority, outside.outbox, path.join(authority, 'preview-bindings', `${last.ownership.instanceId}.json`)]) {
      assert.equal(fs.existsSync(target), false, target);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM instance_registrations').get().count, 0);
    assert.deepEqual(fs.readdirSync(path.dirname(last.previewRoot)).filter(name => !name.startsWith('.lock-namespace')), []);
    assert.equal((await discardPreview({ ...last.handle, effects })).status, 'absent');
    assert.equal(fs.existsSync(repository), true);
  } finally {
    await stopLaunches(fixture); await fixture.restore();
  }
});

function registrationAuthority() {
  const home = temporary();
  const authority = path.join(home, 'config', 'local-sessions');
  fs.mkdirSync(authority, { recursive: true }); fs.mkdirSync(path.join(home, 'config', 'client-auth'));
  fs.writeFileSync(path.join(home, 'config', 'client-auth', 'authority-id'), 'fixture-installation');
  const db = new SqliteDatabase(path.join(authority, 'sessions.db'));
  db.exec(`CREATE TABLE instance_registrations (instance_id TEXT PRIMARY KEY, installation_id TEXT, role TEXT,
    public_origin TEXT, backend_origin TEXT, backend_generation TEXT, effect_ceiling_json TEXT, writable_roots_json TEXT, updated_at INTEGER)`);
  const rows = () => db.prepare('SELECT * FROM instance_registrations ORDER BY instance_id').all();
  return { home, db, rows, dispose: () => { db.close(); fs.rmSync(home, { recursive: true, force: true }); } };
}

const fixtureRegistration = (instance, port) => ({ instance_id: `preview-${instance}`, installation_id: 'fixture-installation', role: 'preview',
  public_origin: `https://preview-${instance}.fixture`, backend_origin: `http://127.0.0.1:${port}`, backend_generation: 'a'.repeat(40),
  effect_ceiling_json: '[]', writable_roots_json: '[]' });

async function closedPorts(count) {
  const servers = await Promise.all(Array.from({ length: count }, () => new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => resolve(server)); })));
  const ports = servers.map(server => server.address().port);
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  return ports;
}

test('registration claims skip registered and listening ports and refuse a backend port held by another instance', async () => {
  const authority = registrationAuthority();
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  try {
    const [registeredPort, freePort] = await closedPorts(2);
    const holder = fixtureRegistration('1111111111111111', registeredPort);
    await reconcilePreviewRegistration({ home: authority.home, runId: 'holder-run', expected: null, desired: holder, reload: async () => {} });
    const before = authority.rows();
    await assert.rejects(reconcilePreviewRegistration({ home: authority.home, runId: 'other-run', expected: null,
      desired: fixtureRegistration('2222222222222222', registeredPort), reload: async () => {} }), /registered to preview-1111111111111111/);
    assert.deepEqual(authority.rows(), before);
    const claim = await claimPreviewRegistration({ home: authority.home, runId: 'claim-run', ports: [registeredPort, listener.address().port, freePort],
      intend: port => fixtureRegistration('3333333333333333', port), reload: async () => {} });
    assert.equal(claim.port, freePort);
    assert.deepEqual(authority.rows().map(row => row.backend_origin).sort(), [holder.backend_origin, `http://127.0.0.1:${freePort}`].sort());
  } finally { await new Promise(resolve => listener.close(resolve)); authority.dispose(); }
});

test('the gateway lock serializes registration claims made by separate processes', async () => {
  const authority = registrationAuthority();
  try {
    const ports = await closedPorts(3);
    const script = `import { claimPreviewRegistration } from ${JSON.stringify(path.join(import.meta.dirname, 'preview-registration.mjs'))};
      const [home, instance, ports] = process.argv.slice(-3);
      const claim = await claimPreviewRegistration({ home, runId: 'run-' + instance, ports: JSON.parse(ports),
        intend: async port => { await new Promise(resolve => setTimeout(resolve, 300)); return {
          instance_id: 'preview-' + instance, installation_id: 'fixture-installation', role: 'preview', public_origin: 'https://' + instance,
          backend_origin: 'http://127.0.0.1:' + port, backend_generation: 'g', effect_ceiling_json: '[]', writable_roots_json: '[]' }; },
        reload: async () => {} });
      console.log(claim.port);`;
    const claims = await Promise.all(['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb'].map(instance => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script, authority.home, instance, JSON.stringify(ports)], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
      child.once('exit', code => code === 0 ? resolve(Number(stdout.trim())) : reject(new Error(stderr)));
    })));
    assert.deepEqual(claims.sort(), ports.slice(0, 2).sort());
    assert.equal(authority.rows().length, 2);
  } finally { authority.dispose(); }
});

function addLane(fixture, name) {
  const worktree = path.join(fixture.base, 'lanes', name);
  fixture.git(['worktree', 'add', '-b', `feature/${name}`, worktree]);
  return worktree;
}

async function stopLaunches(fixture) {
  const cache = process.env.MANDIBLE_PREVIEW_BASE_DIR;
  for (const entry of fs.existsSync(cache) ? fs.readdirSync(cache) : []) {
    const metadata = path.join(cache, entry, 'metadata.json');
    if (fs.existsSync(metadata)) await stopPreviewProcess(read(metadata));
  }
}

test('concurrent launches claim distinct backend ports and registrations', async () => {
  const fixture = await launchFixture();
  try {
    const lanes = Array.from({ length: 8 }, (_, index) => addLane(fixture, `lane-${index}`));
    const launched = await Promise.all(lanes.map(cwd => main({ ...fixture.options, cwd })));
    const ports = launched.map(result => result.port);
    assert.equal(new Set(ports).size, lanes.length);
    const rows = fixture.db.prepare("SELECT instance_id, backend_origin FROM instance_registrations").all();
    assert.equal(rows.length, lanes.length);
    assert.deepEqual(rows.map(row => Number(new URL(row.backend_origin).port)).sort(), [...ports].sort());
  } finally { await stopLaunches(fixture); await fixture.restore(); }
});

async function launchWithDeadDaemon(fixture, name) {
  const launched = await main({ ...fixture.options, cwd: addLane(fixture, name) });
  const pid = launched.ownership.lifecycle.launch.pid;
  process.kill(pid, 'SIGKILL');
  while (processIdentity(pid) !== null) await new Promise(resolve => setTimeout(resolve, 20));
  return launched;
}

function healthListener(port, instanceId) {
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ instance: { instance_id: instanceId } })); });
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(server)); });
}

test('discard of a dead run whose port another instance serves completes; a listener of the run itself blocks it', async () => {
  const fixture = await launchFixture();
  const listeners = [];
  try {
    const wedged = await launchWithDeadDaemon(fixture, 'wedged');
    const foreign = await healthListener(wedged.port, 'preview-ffffffffffffffff'); listeners.push(foreign);
    const discard = run => discardPreview({ ...run.handle, effects: fixture.effects });
    assert.equal((await discard(wedged)).status, 'discarded');
    assert.equal(fs.existsSync(wedged.previewRoot), false);
    const relaunched = await main({ ...fixture.options, cwd: wedged.worktree });
    assert.equal(relaunched.status, 'started'); assert.notEqual(relaunched.port, wedged.port);
    assert.equal(JSON.parse(await fetch(`http://127.0.0.1:${wedged.port}/api/health`).then(response => response.text())).instance.instance_id, 'preview-ffffffffffffffff');

    const protectedRun = await launchWithDeadDaemon(fixture, 'protected');
    listeners.push(await healthListener(protectedRun.port, protectedRun.ownership.instanceId));
    await assert.rejects(discard(protectedRun), /still served by this run/);
    assert.equal(fs.existsSync(protectedRun.db), true);
    assert.equal(fixture.db.prepare('SELECT COUNT(*) AS count FROM instance_registrations WHERE instance_id = ?').get(protectedRun.ownership.instanceId).count, 0);
  } finally {
    await Promise.all(listeners.map(server => new Promise(resolve => server.close(resolve))));
    await stopLaunches(fixture); await fixture.restore();
  }
});

test('a launch that never becomes ready removes its root and registration, and the next launch succeeds', async () => {
  const fixture = await launchFixture();
  try {
    const cwd = addLane(fixture, 'unready');
    const verifyPublic = fixture.effects.verifyPublic;
    const effects = { ...fixture.effects, verifyPublic: async () => { throw new Error('Fixture preview never became ready'); } };
    await assert.rejects(main({ ...fixture.options, cwd, effects }), /never became ready/);
    const root = path.join(process.env.MANDIBLE_PREVIEW_BASE_DIR, 'feature-unready');
    assert.equal(fs.existsSync(root), false);
    assert.equal(fixture.db.prepare('SELECT COUNT(*) AS count FROM instance_registrations').get().count, 0);
    const launched = await main({ ...fixture.options, cwd, effects: { ...fixture.effects, verifyPublic } });
    assert.equal(launched.status, 'started'); assert.equal(launched.previewRoot, root);
  } finally { await stopLaunches(fixture); await fixture.restore(); }
});

test('a failed refresh discards the preview, and a launch replaces one whose launcher was killed', async () => {
  const fixture = await launchFixture();
  try {
    const cwd = addLane(fixture, 'interrupted');
    const refreshed = await main({ ...fixture.options, cwd });
    fixture.failReload = 1;
    fs.appendFileSync(path.join(cwd, 'src', 'index.ts'), '\n// next\n'); fixture.git(['-C', cwd, 'commit', '-am', 'next']);
    const build = async worktree => saveOwnedMetadata(path.join(worktree, 'dist/build-revision.json'),
      { commit: fixture.git(['-C', worktree, 'rev-parse', 'HEAD']), source_digest: trackedSourceDigest(worktree) });
    const effects = { ...fixture.effects, build };
    await assert.rejects(main({ ...fixture.options, cwd, effects }), /The preview was discarded/);
    assert.equal(inspectPreview(refreshed.previewRoot).state, 'absent');
    assert.equal(fixture.db.prepare('SELECT COUNT(*) AS count FROM instance_registrations').get().count, 0);

    const first = await main({ ...fixture.options, cwd, effects });
    const file = path.join(first.previewRoot, 'metadata.json');
    const interrupted = read(file); interrupted.ownership.lifecycle.phase = 'registering'; saveOwnedMetadata(file, interrupted);
    assert.equal(inspectPreview(first.previewRoot).state, 'stopped');
    const before = fs.readFileSync(file, 'utf8');
    await withInstallationGatewayLock(fixture.home, () => assert.rejects(main({ ...fixture.options, cwd, effects: { ...effects, gatewayWaitMs: 0 } }),
      { code: 'PROCESS_LOCK_BUSY', message: /^Gateway lock: / }));
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.ok(processIdentity(first.ownership.lifecycle.launch.pid));
    const second = await main({ ...fixture.options, cwd, effects });
    assert.equal(second.status, 'started'); assert.notEqual(second.ownership.runId, first.ownership.runId);
    assert.equal(processIdentity(first.ownership.lifecycle.launch.pid), null);
  } finally { await stopLaunches(fixture); await fixture.restore(); }
});

test('a launched preview is running, and kept for its request, whatever the locale and time zone of its reader', async () => {
  const fixture = await launchFixture();
  const locale = Object.fromEntries(['LC_ALL', 'LANG', 'TZ'].map(name => [name, process.env[name]]));
  try {
    const cwd = addLane(fixture, 'read');
    delete process.env.LC_ALL; delete process.env.TZ; process.env.LANG = 'en_CA.UTF-8';
    const launched = await main({ ...fixture.options, cwd });
    const idle = new Date(Date.now() - 3 * 60 * 60 * 1000);
    fs.utimesSync(path.join(launched.previewRoot, 'last-interaction'), idle, idle);
    fixture.ledger.prepare("INSERT INTO requests VALUES ('request', 'merge', 'pending', ?, ?, ?)").run(launched.branch, cwd, cwd);
    const script = `const [root, ledger, discard, retention, sqlite] = process.argv.slice(-5);
      const { inspectPreview } = await import(discard); const { retainPreview } = await import(retention); const { default: Database } = await import(sqlite);
      const preview = inspectPreview(root); const { keep, rule } = retainPreview(preview, new Database(ledger, { readonly: true }));
      console.log(JSON.stringify([preview.state, keep, rule]));`;
    const modules = ['./preview-discard.mjs', './preview-retention.mjs', '../src/sqlite.ts'].map(name => path.join(import.meta.dirname, name));
    const isolated = Object.fromEntries(['PATH', 'HOME', 'MANDIBLE_HOME', 'MANDIBLE_PREVIEW_BASE_DIR'].map(name => [name, process.env[name]]));
    for (const reader of [{}, { TZ: 'Asia/Kathmandu' }, { LC_ALL: 'de_DE.UTF-8' }]) {
      const result = spawnSync(process.execPath, ['-e', script, '--', launched.previewRoot, path.join(fixture.home, 'mandible.db'), ...modules],
        { encoding: 'utf8', env: { ...isolated, ...reader }, timeout: 20_000 });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), ['running', true, 3], JSON.stringify(reader));
    }
  } finally {
    await stopLaunches(fixture); await fixture.restore();
    for (const [name, value] of Object.entries(locale)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});
