// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { admitRuntimeHandoff, armRuntimeHandoff, bindingDigest, handoffDirectory, withRuntimeObservation } from '../scripts/runtime-handoff.mjs';
import { generatedStorage } from '../scripts/generated-storage.mjs';
import { fixture, launch, admissionScenario } from './helpers/runtime-handoff-admission.js';
import { deadOwner, retainedRelease } from './helpers/accepted-release-fixture.js';
import { createMigratedDb } from './helpers/ledger-fixtures.js';

it('serializes single-lease admission, resumes pre-bootstrap publication, and refuses fenced resurrection', () => admissionScenario(2));

it.each(['preparation', 'owner'] as const)('refuses drain after %s failure and does not publish an unowned recovery write', async fault => {
  const f = await fixture(); const producer = launch('producer', f.file); await producer.event('bootstrap');
  producer.send('continue'); await producer.event('waiting');
  const worker = launch('worker', f.file); await worker.event('preparing');
  if (fault === 'preparation') {
    worker.send('fail'); await worker.event('done');
    expect(f.read()).toMatchObject({ phase: 'failed', acknowledgedAt: null, attempt: { state: 'failed' } });
  } else {
    worker.send('continue'); await worker.event('draining'); await producer.event('done');
    const owner = JSON.parse(fs.readFileSync(path.join(f.home, 'config/local-sessions/.gateway.lock/owner.json'), 'utf8'));
    const ownedState = fs.readFileSync(f.file, 'utf8');
    process.kill(owner.guardPid, 'SIGKILL');
    expect(await worker.event('error')).toMatchObject({ code: 'observer_lost' });
    expect(fs.readFileSync(f.file, 'utf8')).toBe(ownedState);
  }
  f.predecessor.send('check'); expect((await f.predecessor.event('drain')).identity).toBeNull();
  expect(worker.events.some(event => event.event === 'effect')).toBe(false);
});

it('rejects another journal scope and an uncoordinated write inside the current epoch', async () => {
  const f = await fixture();
  await withRuntimeObservation(f.journal, async () => {
    const other = { ...f.journal, binding: { ...f.journal.binding, executionId: 'another-execution' } };
    await expect(withRuntimeObservation(other, async () => {})).rejects.toMatchObject({ code: 'observer_lost' });
    fs.writeFileSync(f.file, JSON.stringify({ ...f.read(), foreignWrite: true }));
    const active = { journal: f.file, bindingDigest: f.journal.bindingDigest };
    fs.writeFileSync(f.active, JSON.stringify(active));
    const changed = fs.readFileSync(f.file, 'utf8');
    await expect(admitRuntimeHandoff(f.read(), { verifyPublication: async () => {} })).rejects.toMatchObject({ code: 'observer_busy' });
    expect(fs.readFileSync(f.file, 'utf8')).toBe(changed);
  });
});

it('refuses a fresh source-runner admission before publication or package effects', async () => {
  const f = await fixture();
  const binding = { ...f.journal.binding, bundleOwner: null, priorBackend: { definition: { ProgramArguments: ['/legacy/runner'] } } };
  const journal = { ...f.journal, binding, bindingDigest: bindingDigest(binding) };
  fs.writeFileSync(f.file, JSON.stringify(journal));
  let effects = 0;
  await expect(admitRuntimeHandoff(journal, { verifyPublication: async () => { effects++; }, prepare: async () => { effects++; }, bootstrap: async () => { effects++; } })).rejects.toThrow('currently owned native application');
  expect(effects).toBe(0);
  expect(fs.existsSync(f.active)).toBe(false);
  expect(f.read()).toEqual(journal);
});

it('leaves no claim on any release when arming throws after building its binding and before its journal', async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mandible-arming-')));
  const database = path.join(home, 'mandible.db'); const db = createMigratedDb({ path: database });
  const root = path.join(home, 'source');
  try {
    const producer = await deadOwner();
    const frozen = await retainedRelease(home, db, 'frozen', 'withdrawn', producer, { bun: 'bin/bun', sqlite: 'lib/sqlite', helper: 'handoff/helper.mjs' });
    const unrelated = await retainedRelease(home, db, 'unrelated', 'withdrawn', producer);
    db.prepare("INSERT INTO request_hook_executions (id, request_id, hook_id, command, command_digest, state, attempts, max_attempts, attempt_history, started_at, created_at, updated_at) VALUES ('6fa459ea-ee8a-4ca4-894e-db77e160355e', 'frozen', 'builtin-mandible-rebuild', 'rebuild', ?, 'running', 1, 1, '[]', ?, 1, 1)").run('f'.repeat(64), Date.now());
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/sqlite.ts'), `export { default } from ${JSON.stringify(pathToFileURL(path.resolve('src/sqlite.ts')).href)};\n`);
    fs.writeFileSync(path.join(root, 'src/runtime-handoff-proof.ts'), `export async function freezeRuntimeHandoffPublication() { return { acceptedRelease: { reference: ${JSON.stringify(frozen.reference)} } }; }\n`);
    // A predecessor without an owned native application fails admission once the binding is built.
    vi.doMock('../scripts/local-runtime.mjs', () => ({ createHandoffContext: () => ({ accountHome: home }), captureRuntimeHandoff: async () => ({ home }) }));
    for (const [key, value] of Object.entries({ MANDIBLE_HOME: home, MANDIBLE_DB: database, MANDIBLE_REQUEST_ID: '1b4e28ba-2fa1-41d2-883f-0016d3cca427', MANDIBLE_HOOK_EXECUTION_ID: '6fa459ea-ee8a-4ca4-894e-db77e160355e',
      MANDIBLE_HOOK_ID: 'builtin-mandible-rebuild', MANDIBLE_HOOK_COMMAND_DIGEST: 'f'.repeat(64), MANDIBLE_HOOK_STARTED_AT: String(Date.now()) })) vi.stubEnv(key, value);
    db.prepare("UPDATE request_hook_executions SET request_id = '1b4e28ba-2fa1-41d2-883f-0016d3cca427'").run();
    await expect(armRuntimeHandoff(root)).rejects.toThrow('currently owned native application');
    const directory = handoffDirectory(home, '1b4e28ba-2fa1-41d2-883f-0016d3cca427', '6fa459ea-ee8a-4ca4-894e-db77e160355e');
    expect(fs.existsSync(directory)).toBe(true);
    await generatedStorage({ home, cache: path.join(home, 'cache'), db, apply: true });
    expect(fs.existsSync(directory)).toBe(false);
    expect(fs.existsSync(unrelated.root)).toBe(false);
  } finally {
    vi.doUnmock('../scripts/local-runtime.mjs'); vi.unstubAllEnvs();
    db.close(); fs.rmSync(home, { recursive: true, force: true });
  }
});
