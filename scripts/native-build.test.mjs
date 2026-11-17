import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { nativeCandidate, verifyNativeBundle, verifyNativeSelection, stageNativeBuild, runNativeBuildPhase } from './native-build.mjs';
import { trackedSourceDigest } from './build-revision.mjs';
import { checkedWindowShell, stageWindowShell, WINDOW_SHELL } from './window-shell-source.mjs';
import { createOwnedRun, saveOwnedMetadata, processIdentity } from './owned-run.mjs';
import { nativeProcessGroupMembers } from './native-process-group.mjs';
import { stopNativePreview, cleanupNativePreview, failNativePreviewAttempt } from './native-preview.mjs';
import { acquirePreviewConsumer, reacquirePreviewConsumer, publishPreviewConsumer, verifyPreviewConsumerStopped } from './preview-custody.mjs';

function fixture() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'native-build-contract-')));
  const runId = randomUUID();
  const root = path.join(base, `native-${runId}`); fs.mkdirSync(root);
  const profile = path.join(root, 'profile'); fs.mkdirSync(profile);
  const file = path.join(root, 'metadata.json');
  const ownership = createOwnedRun({ root, runId, instanceId: 'fixture', project: 'fixture', workUnit: 'fixture',
    outputs: [{ path: 'profile', kind: 'interactive' }, { path: 'build', kind: 'generated' }, { path: 'build.log', kind: 'generated' }] });
  const receipt = { schema: 'mandible-native-preview@1', attemptId: randomUUID(), ownership, receipt: file, profile, executable: path.join(root, 'app/native') };
  const save = () => saveOwnedMetadata(file, receipt); save();
  return { base, root, file, receipt, save, dispose: () => fs.rmSync(base, { recursive: true, force: true }) };
}

function git(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
}

test('stages the pinned window shell and refuses a modified or absent checkout', () => {
  const f = fixture();
  try {
    const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const pin = checkedWindowShell(repo);
    assert.ok(pin);
    git(f.root, 'init', '-q');
    git(f.root, 'update-index', '--add', '--cacheinfo', `160000,${pin.commit},${WINDOW_SHELL}`);
    assert.throws(() => checkedWindowShell(f.root), /Initialize the pinned/);
    const shell = path.join(f.root, WINDOW_SHELL);
    fs.mkdirSync(path.dirname(shell), { recursive: true });
    git(f.root, 'clone', '-q', pin.directory, shell);
    git(shell, 'checkout', '--detach', pin.commit);
    const staged = path.join(f.root, 'staged');
    stageWindowShell(f.root, staged);
    const crate = 'native-geometry/src/lib.rs';
    assert.deepEqual(fs.readFileSync(path.join(staged, WINDOW_SHELL, crate)),
      fs.readFileSync(path.join(pin.directory, crate)));
    const before = trackedSourceDigest(f.root);
    fs.writeFileSync(path.join(shell, 'untracked'), 'uncommitted');
    assert.throws(() => trackedSourceDigest(f.root), /clean and match/);
    fs.unlinkSync(path.join(shell, 'untracked'));
    assert.equal(trackedSourceDigest(f.root), before);
  } finally { f.dispose(); }
});

test('native bundle must match current selected backend source bytes and exact commit', () => {
  const f = fixture();
  try {
    git(f.root, 'init', '-q');
    fs.writeFileSync(path.join(f.root, 'package.json'), '{}');
    git(f.root, 'add', 'package.json');
    git(f.root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
    const candidate = { commit: git(f.root, 'rev-parse', 'HEAD'), source_digest: trackedSourceDigest(f.root) };
    fs.mkdirSync(path.join(f.root, 'dist')); fs.writeFileSync(path.join(f.root, 'dist/build-revision.json'), JSON.stringify(candidate));
    assert.deepEqual(nativeCandidate(f.root), candidate);
    assert.throws(() => verifyNativeSelection({ instanceEnv: { MANDIBLE_BACKEND_GENERATION: candidate.commit },
      ownership: { source: { ...candidate, source_digest: 'f'.repeat(64) } } }, candidate), /generation.source identity/);
    const bundle = path.join(f.root, 'fixture.app'); fs.mkdirSync(path.join(bundle, 'Contents/Resources'), { recursive: true });
    const marker = path.join(bundle, 'Contents/Resources/release.json');
    const release = { schema: 'mandible-installed-release@1', version: 'fixture', target: `${process.platform}-${process.arch}`,
      layout: { kind: 'macos-app', roots: { resources: '.' } }, entrypoints: {}, native: {}, files: {}, provenance: candidate };
    fs.writeFileSync(marker, JSON.stringify({ ...release, provenance: { ...candidate, commit: 'a'.repeat(40) } }));
    assert.throws(() => verifyNativeBundle(bundle, candidate), /differs/);
    fs.writeFileSync(marker, JSON.stringify(release));
    assert.deepEqual(verifyNativeBundle(bundle, candidate), candidate);
    fs.writeFileSync(path.join(f.root, 'package.json'), '{"changed":true}');
    assert.throws(() => nativeCandidate(f.root), /sources differ/);
  } finally { f.dispose(); }
});

test('failed build has exact owned residue, retry succeeds, and repeated cleanup preserves borrowed paths', async () => {
  const f = fixture();
  try {
    const borrowed = path.join(f.base, 'borrowed-cache'); fs.mkdirSync(borrowed); fs.writeFileSync(path.join(borrowed, 'archive'), 'keep');
    const phase = args => runNativeBuildPhase({ command: '/bin/sh', args: ['-c', args], cwd: f.root, env: process.env,
      log: path.join(f.root, 'build.log'), budgetMs: 5000, receipt: f.receipt, save: f.save, identity: processIdentity });
    await assert.rejects(phase('mkdir -p build; echo failed > build/partial; exit 7'), /failed \(7\)/);
    assert.equal(processIdentity(f.receipt.buildProcess.pid), null);
    await phase('echo retry > build/complete');
    assert.equal(fs.readFileSync(path.join(f.root, 'build/complete'), 'utf8'), 'retry\n');
    await stopNativePreview(f.file);
    const result = await cleanupNativePreview(f.file, { disposition: 'discard' });
    assert.equal(fs.existsSync(f.root), false);
    await stopNativePreview(f.file); await cleanupNativePreview(f.file, { disposition: 'discard' });
    assert.equal(JSON.parse(fs.readFileSync(result.receipt)).cleanup, 'completed');
    assert.equal(fs.readFileSync(path.join(borrowed, 'archive'), 'utf8'), 'keep');
    fs.mkdirSync(f.root); fs.writeFileSync(path.join(f.root, 'foreign'), 'replacement');
    await assert.rejects(cleanupNativePreview(f.file, { disposition: 'discard' }), /identity changed/);
    assert.equal(fs.readFileSync(path.join(f.root, 'foreign'), 'utf8'), 'replacement');
  } finally { f.dispose(); }
});

test('failed build diagnostics survive normal cleanup with bounded output and a usable retained receipt', async () => {
  const f = fixture();
  try {
    let failure;
    try {
      await runNativeBuildPhase({ command: process.execPath,
        args: ['-e', 'process.stdout.write("discarded prefix\\n" + "x".repeat(20000)); process.stderr.write("\\nerror[E0308]: mismatched types\\n  --> src/main.rs:42:7\\n"); process.exit(7)'],
        cwd: f.root, env: process.env, log: path.join(f.root, 'build.log'), budgetMs: 5000,
        receipt: f.receipt, save: f.save, identity: processIdentity });
    } catch (error) { failure = error; }
    assert.ok(failure);
    const retainedFile = path.join(f.base, '.receipts', `${f.receipt.ownership.runId}.json`);
    await assert.rejects(failNativePreviewAttempt({ receiptFile: f.file, resumed: false,
      attemptId: f.receipt.attemptId, error: failure }), error => {
      assert.match(error.message, /error\[E0308\]: mismatched types/);
      assert.ok(error.message.endsWith(`native receipt: ${retainedFile}`));
      return true;
    });
    assert.equal(fs.existsSync(f.root), false);
    const retained = JSON.parse(fs.readFileSync(retainedFile, 'utf8'));
    assert.equal(retained.cleanup, 'completed');
    const diagnostics = retained.nativePreview.buildProcess.failure;
    assert.equal(diagnostics.truncated, true);
    assert.ok(Buffer.byteLength(diagnostics.output) <= 16 * 1024);
    assert.match(diagnostics.output, /error\[E0308\]: mismatched types\n  --> src\/main.rs:42:7/);
    assert.doesNotMatch(diagnostics.output, /discarded prefix/);
    assert.match(retained.summary, /error\[E0308\]: mismatched types/);
  } finally { f.dispose(); }
});

test('build deadline stops its real child group and leaves a reclaimable failure receipt', async () => {
  const f = fixture();
  try {
    await assert.rejects(runNativeBuildPhase({ command: '/bin/sh', args: ['-c', 'mkdir -p build; sleep 120 & echo $! > build/descendant.pid; wait'], cwd: f.root, env: process.env,
      log: path.join(f.root, 'build.log'), budgetMs: 500, receipt: f.receipt, save: f.save, identity: processIdentity }), /exceeded/);
    assert.equal(processIdentity(f.receipt.buildProcess.pid), null);
    assert.ok(Number(fs.readFileSync(path.join(f.root, 'build/descendant.pid'), 'utf8')) > 1);
    assert.deepEqual(nativeProcessGroupMembers(f.receipt.buildProcess.pid), []);
    await cleanupNativePreview(f.file, { disposition: 'discard' });
    assert.equal(fs.existsSync(f.root), false);
  } finally { f.dispose(); }
});

test('pending native build is retained through stop and blocks attachment after teardown begins', async () => {
  const f = fixture();
  try {
    const parentRoot = path.join(f.base, 'backend'); fs.mkdirSync(parentRoot);
    const ownership = createOwnedRun({ root: parentRoot, instanceId: 'fixture', project: 'fixture', workUnit: 'fixture', outputs: [] });
    ownership.state = 'active'; ownership.lifecycle = { phase: 'ready' }; ownership.source = { commit: 'a'.repeat(40), source_digest: 'b'.repeat(64) };
    const parent = { root: parentRoot, runId: ownership.runId };
    const metadata = { ownership, instanceEnv: { MANDIBLE_BACKEND_GENERATION: ownership.source.commit } };
    const parentFile = path.join(parentRoot, 'metadata.json'); saveOwnedMetadata(parentFile, metadata);
    f.receipt.parent = parent; f.save();
    const reservation = await acquirePreviewConsumer(parent, { consumerId: f.receipt.ownership.runId, runId: f.receipt.ownership.runId,
      root: f.root, rootIdentity: f.receipt.ownership.rootIdentity, metadataFile: f.file, borrowedBackend: true, attemptId: f.receipt.attemptId,
      expectedGeneration: ownership.source.commit, expectedSource: ownership.source });
    f.receipt.reservation = reservation; f.save();
    await stopNativePreview(f.file);
    const stopped = JSON.parse(fs.readFileSync(parentFile));
    assert.equal(stopped.ownership.consumers[0].state, 'pending');
    stopped.ownership.lifecycle.teardown = true; saveOwnedMetadata(parentFile, stopped);
    await assert.rejects(publishPreviewConsumer(reservation, {}), /reservation or generation changed/);
    await cleanupNativePreview(f.file, { disposition: 'discard' });
    assert.equal(JSON.parse(fs.readFileSync(parentFile)).ownership.consumers[0].state, 'released');
    assert.equal(fs.existsSync(parentRoot), true);
  } finally { f.dispose(); }
});


test('stopped native run blocks remaining descendants then reacquires with profile and warm target preserved', async () => {
  const f = fixture();
  let descendant;
  try {
    const parentRoot = path.join(f.base, 'backend'); fs.mkdirSync(parentRoot);
    const ownership = createOwnedRun({ root: parentRoot, instanceId: 'fixture', project: 'fixture', workUnit: 'fixture', outputs: [] });
    ownership.state = 'active'; ownership.lifecycle = { phase: 'ready' }; ownership.source = { commit: 'a'.repeat(40), source_digest: 'b'.repeat(64) };
    const original = { ...ownership.source };
    const parent = { root: parentRoot, runId: ownership.runId };
    const metadata = { ownership, instanceEnv: { MANDIBLE_BACKEND_GENERATION: original.commit } };
    const parentFile = path.join(parentRoot, 'metadata.json'); saveOwnedMetadata(parentFile, metadata);
    const child = { consumerId: f.receipt.ownership.runId, runId: f.receipt.ownership.runId, root: f.root,
      rootIdentity: f.receipt.ownership.rootIdentity, metadataFile: f.file, borrowedBackend: true, attemptId: f.receipt.attemptId,
      expectedGeneration: original.commit, expectedSource: original };
    const reservation = await acquirePreviewConsumer(parent, child);
    f.receipt.parent = parent; f.receipt.build = original; f.receipt.status = 'stopped'; f.save();
    await publishPreviewConsumer(reservation, { build: original });
    const worktree = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const staged = stageNativeBuild({ worktree, root: f.root, candidate: original });
    const agents = path.join(staged.env.MANDIBLE_DESKTOP_PAYLOAD_CONTENTS, 'Library/LaunchAgents');
    fs.mkdirSync(agents, { recursive: true });
    fs.writeFileSync(path.join(agents, 'fixture.plist'), 'generated agent');
    const stagedConfig = JSON.parse(fs.readFileSync(staged.configFile, 'utf8'));
    const bundledAgents = path.resolve(staged.crate, stagedConfig.bundle.macOS.files['Library/LaunchAgents']);
    assert.equal(fs.readFileSync(path.join(bundledAgents, 'fixture.plist'), 'utf8'), 'generated agent');
    fs.mkdirSync(staged.env.CARGO_TARGET_DIR, { recursive: true });
    const warm = path.join(staged.env.CARGO_TARGET_DIR, 'warm'); fs.writeFileSync(warm, 'compiled dependency');
    const stale = path.join(staged.crate, 'removed-source.rs'); fs.writeFileSync(stale, 'stale');
    const profileFile = path.join(f.receipt.profile, 'cookies'); fs.writeFileSync(profileFile, 'keep user state');
    const executable = path.join(staged.env.CARGO_TARGET_DIR, 'native-descendant'); fs.copyFileSync('/bin/sleep', executable);
    descendant = spawn(executable, ['120'], { stdio: 'ignore' });
    await new Promise((resolve, reject) => { descendant.once('spawn', resolve); descendant.once('error', reject); });
    const leader = spawn('/usr/bin/true', [], { stdio: 'ignore' });
    await new Promise(resolve => leader.once('exit', resolve));
    const identity = processIdentity(descendant.pid);
    f.receipt.buildProcess = { pid: leader.pid, remaining: [{ pid: descendant.pid, identity, birth: identity.slice(0, 24) }] };
    f.save();
    assert.throws(() => verifyPreviewConsumerStopped(reservation), /live.*descendant/);
    await assert.rejects(cleanupNativePreview(f.file, { disposition: 'discard' }), /Stop the native build/);
    await stopNativePreview(f.file);
    assert.equal(processIdentity(descendant.pid), null);
    const refreshed = JSON.parse(fs.readFileSync(parentFile));
    const candidate = { commit: 'c'.repeat(40), source_digest: 'd'.repeat(64) };
    refreshed.ownership.source = candidate; refreshed.instanceEnv.MANDIBLE_BACKEND_GENERATION = candidate.commit;
    saveOwnedMetadata(parentFile, refreshed);
    const request = { ...child, expectedGeneration: candidate.commit, expectedSource: candidate,
      expectedPriorGeneration: original.commit, expectedPriorSource: original, attemptId: randomUUID(), expectedPriorAttemptId: child.attemptId };
    f.receipt.pid = process.pid; f.save();
    await assert.rejects(reacquirePreviewConsumer(parent, request), /live process/);
    delete f.receipt.pid; f.save();
    const reacquired = await reacquirePreviewConsumer(parent, request);
    assert.equal(reacquired.state, 'pending');
    stageNativeBuild({ worktree, root: f.root, candidate });
    assert.equal(fs.existsSync(stale), false);
    assert.equal(fs.readFileSync(warm, 'utf8'), 'compiled dependency');
    assert.equal(fs.readFileSync(profileFile, 'utf8'), 'keep user state');
    f.receipt.reservation = reacquired; f.receipt.attemptId = reacquired.attemptId; f.save();
    await cleanupNativePreview(f.file, { disposition: 'discard' });
    assert.equal(JSON.parse(fs.readFileSync(parentFile)).ownership.consumers[0].state, 'released');
  } finally {
    if (descendant && descendant.exitCode === null && descendant.signalCode === null) descendant.kill();
    f.dispose();
  }
});


test('failed inner command cannot leave descendants after its group leader exits', async () => {
  const f = fixture();
  try {
    await assert.rejects(runNativeBuildPhase({ command: '/bin/sh', args: ['-c', 'mkdir -p build; sleep 120 & echo $! > build/descendant.pid; exit 7'],
      cwd: f.root, env: process.env, log: path.join(f.root, 'build.log'), budgetMs: 5000, receipt: f.receipt, save: f.save, identity: processIdentity }), /failed/);
    assert.ok(Number(fs.readFileSync(path.join(f.root, 'build/descendant.pid'), 'utf8')) > 1);
    assert.deepEqual(nativeProcessGroupMembers(f.receipt.buildProcess.pid), []);
    await cleanupNativePreview(f.file, { disposition: 'discard' });
    assert.equal(fs.existsSync(f.root), false);
  } finally { f.dispose(); }
});


test('rejected reacquisition and stale failure cannot alter or stop the successful native attempt', async () => {
  const f = fixture();
  let app;
  try {
    const parentRoot = path.join(f.base, 'backend'); fs.mkdirSync(parentRoot);
    const ownership = createOwnedRun({ root: parentRoot, instanceId: 'fixture', project: 'fixture', workUnit: 'fixture', outputs: [] });
    ownership.state = 'active'; ownership.lifecycle = { phase: 'ready' }; ownership.source = { commit: 'a'.repeat(40), source_digest: 'b'.repeat(64) };
    const parent = { root: parentRoot, runId: ownership.runId };
    const parentFile = path.join(parentRoot, 'metadata.json');
    saveOwnedMetadata(parentFile, { ownership, instanceEnv: { MANDIBLE_BACKEND_GENERATION: ownership.source.commit } });
    const first = { consumerId: f.receipt.ownership.runId, runId: f.receipt.ownership.runId, root: f.root,
      rootIdentity: f.receipt.ownership.rootIdentity, metadataFile: f.file, borrowedBackend: true,
      attemptId: f.receipt.attemptId, expectedGeneration: ownership.source.commit, expectedSource: ownership.source };
    const original = await acquirePreviewConsumer(parent, first);
    f.receipt.parent = parent; f.receipt.build = ownership.source; f.receipt.status = 'stopped'; f.save();
    await publishPreviewConsumer(original, { build: ownership.source });
    const attemptA = randomUUID();
    const request = { ...first, attemptId: attemptA, expectedPriorAttemptId: first.attemptId,
      expectedPriorGeneration: first.expectedGeneration, expectedPriorSource: first.expectedSource };
    const winner = await reacquirePreviewConsumer(parent, request);
    fs.mkdirSync(path.join(f.root, 'build'));
    const executable = path.join(f.root, 'build/native-sleep'); fs.copyFileSync('/bin/sleep', executable);
    app = spawn(executable, ['120'], { stdio: 'ignore' });
    await new Promise((resolve, reject) => { app.once('spawn', resolve); app.once('error', reject); });
    const current = JSON.parse(fs.readFileSync(f.file));
    Object.assign(current, { attemptId: attemptA, status: 'visible', pid: app.pid, processIdentity: processIdentity(app.pid), executable, reservation: winner });
    saveOwnedMetadata(f.file, current);
    await publishPreviewConsumer(winner, { build: ownership.source });
    const unchanged = fs.readFileSync(f.file, 'utf8');
    const attemptB = randomUUID();
    let refused;
    try { await reacquirePreviewConsumer(parent, { ...request, attemptId: attemptB }); }
    catch (error) { refused = error; }
    assert.ok(refused);
    await assert.rejects(failNativePreviewAttempt({ receiptFile: f.file, resumed: true, attemptId: attemptB, error: refused }), error => error === refused);
    assert.equal(fs.readFileSync(f.file, 'utf8'), unchanged);
    assert.equal(processIdentity(app.pid), current.processIdentity);
    await assert.rejects(failNativePreviewAttempt({ receiptFile: f.file, resumed: true, reservation: original,
      attemptId: first.attemptId, error: new Error('stale failed launch') }), /attempt changed/);
    assert.equal(fs.readFileSync(f.file, 'utf8'), unchanged);
    assert.equal(processIdentity(app.pid), current.processIdentity);
    await stopNativePreview(f.file);
    await cleanupNativePreview(f.file, { disposition: 'discard' });
    assert.equal(fs.existsSync(f.root), false);
  } finally {
    if (app && app.exitCode === null && app.signalCode === null) app.kill();
    f.dispose();
  }
});
