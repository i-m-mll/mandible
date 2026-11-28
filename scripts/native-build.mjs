import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { nativeProcessGroupMembers } from './native-process-group.mjs';
import { trackedSourceDigest } from './build-revision.mjs';
import { stageWindowShell } from './window-shell-source.mjs';
import { verifyInstalledRelease } from './installed-release.mjs';
import { finalizeAppPayload } from './finalize-app-payload.mjs';
import { resolveAppSigning, openAppSigner } from './app-signing.mjs';
import { tauriCompileArguments, tauriBundleArguments } from './tauri-build-commands.mjs';

function command(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 10_000 });
  if (result.error || result.status !== 0) throw new Error(`${command}: ${result.error?.message ?? result.stderr}`);
  return result.stdout.trim();
}

export function nativeCandidate(worktree) {
  const marker = JSON.parse(fs.readFileSync(path.join(worktree, 'dist/build-revision.json'), 'utf8'));
  const candidate = { commit: command('git', ['rev-parse', 'HEAD'], worktree), source_digest: trackedSourceDigest(worktree) };
  if (marker.commit !== candidate.commit || marker.source_digest !== candidate.source_digest) {
    throw new Error('Native candidate sources differ from the selected backend build; refresh the preview first');
  }
  return candidate;
}

export function verifyNativeSelection(selected, candidate) {
  if (!selected.ownership?.source?.source_digest) throw new Error('Refresh the selected backend to establish its exact source identity before native acquisition');
  if (selected.instanceEnv?.MANDIBLE_BACKEND_GENERATION !== candidate.commit
    || selected.ownership?.source?.commit !== candidate.commit
    || selected.ownership?.source?.source_digest !== candidate.source_digest) {
    throw new Error('Native candidate differs from the selected backend generation/source identity');
  }
}

export function verifyNativeBundle(bundle, candidate) {
  const marker = verifyInstalledRelease(path.join(bundle, 'Contents/Resources')).provenance;
  if (marker.commit !== candidate.commit || marker.source_digest !== candidate.source_digest) {
    throw new Error('Native bundle build identity differs from the selected backend candidate');
  }
  return marker;
}

export function nativeToolchain(worktree) {
  const bun = command('/bin/sh', [path.join(worktree, 'scripts/bun-runtime.sh')], worktree);
  const cargoHome = process.env.CARGO_HOME ?? path.join(process.env.HOME, '.cargo');
  const cargoConfiguration = ['config', 'config.toml'].flatMap(name => {
    const file = path.join(cargoHome, name);
    return fs.existsSync(file) ? [[name, createHash('sha256').update(fs.readFileSync(file)).digest('hex')]] : [];
  });
  return { cargo: command('cargo', ['--version'], worktree), rustc: command('rustc', ['-vV'], worktree),
    bun: command(bun, ['--version'], worktree), tauri: command(bun, [path.join(worktree, 'node_modules/@tauri-apps/cli/tauri.js'), '--version'], worktree),
    cargoConfiguration, environment: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(RUST|CARGO_|SDKROOT$|MACOSX_DEPLOYMENT_TARGET$|DEVELOPER_DIR$|CC$|CXX$)/.test(key)
        && !['CARGO_TARGET_DIR', 'CARGO_BUILD_BUILD_DIR', 'CARGO_PROFILE_DEV_DEBUG'].includes(key))) };
}

export function stageNativeBuild({ worktree, root, candidate }) {
  const buildRoot = path.join(root, 'build');
  const source = path.join(buildRoot, 'source');
  const crate = path.join(source, 'src-tauri');
  fs.rmSync(source, { recursive: true, force: true });
  fs.mkdirSync(crate, { recursive: true });
  const files = command('git', ['ls-files', '--', 'src-tauri', 'src/security/isolated-preview-effects.json'], worktree).split('\n').filter(Boolean);
  for (const file of files) {
    const destination = path.join(source, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(worktree, file), destination);
  }
  stageWindowShell(worktree, source);
  const configFile = path.join(crate, 'tauri.conf.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const generated = path.join(buildRoot, 'generated');
  const bootstrap = path.join(generated, 'bootstrap');
  const payload = path.join(generated, 'app-payload/Contents');
  const binaries = path.join(generated, 'binaries');
  const sqliteLibrary = path.join(generated, 'libsqlite3.dylib');
  const resources = { [path.join(payload, 'Resources') + '/']: './' };
  config.build = { ...config.build, beforeBuildCommand: null, beforeDevCommand: null, beforeBundleCommand: null, frontendDist: bootstrap };
  config.bundle = { ...config.bundle, resources, targets: ['app'],
    externalBin: config.bundle.externalBin.map(file => path.join(binaries, path.basename(file))),
    macOS: { ...config.bundle.macOS, signingIdentity: '-', frameworks: [sqliteLibrary],
      files: { ...config.bundle.macOS.files, 'Library/LaunchAgents': path.join(payload, 'Library/LaunchAgents'),
        'Helpers/MandibleApproval.app': path.join(payload, 'Helpers/MandibleApproval.app'),
        'Helpers/MandibleProjectFolder.app': path.join(payload, 'Helpers/MandibleProjectFolder.app') } } };
  fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`);
  const bun = command('/bin/sh', [path.join(worktree, 'scripts/bun-runtime.sh')], worktree);
  const temporary = path.join(buildRoot, 'tmp'); fs.mkdirSync(temporary, { recursive: true });
  const env = { ...process.env, PATH: `${path.dirname(bun)}:${process.env.PATH}`,
    CARGO_TARGET_DIR: path.join(buildRoot, 'target'), CARGO_BUILD_BUILD_DIR: path.join(buildRoot, 'intermediates'),
    TMPDIR: temporary, TMP: temporary, TEMP: temporary, MANDIBLE_DESKTOP_SWIFT_CACHE: path.join(buildRoot, 'swift-cache'),
    CARGO_PROFILE_DEV_DEBUG: '0', MANDIBLE_DESKTOP_BOOTSTRAP_DIR: bootstrap,
    MANDIBLE_DESKTOP_PAYLOAD_CONTENTS: payload, MANDIBLE_DESKTOP_BINARIES_DIR: binaries,
    MANDIBLE_DESKTOP_SQLITE_LIBRARY: sqliteLibrary, MANDIBLE_DESKTOP_TRUST_HELPER: path.join(generated, 'local-ca-trust-helper'),
    MANDIBLE_DESKTOP_APPROVAL_HELPER: path.join(generated, 'MandibleApproval.app'),
    MANDIBLE_DESKTOP_PROJECT_FOLDER_HELPER: path.join(generated, 'MandibleProjectFolder.app') };
  const toolchain = nativeToolchain(worktree);
  const fingerprint = createHash('sha256').update(JSON.stringify({ candidate, config, toolchain,
    profile: 'dev-debug-0', cargoBuildDir: env.CARGO_BUILD_BUILD_DIR, cargoTargetDir: env.CARGO_TARGET_DIR })).digest('hex');
  return { buildRoot, source, crate, configFile, bun, env, candidate, toolchain, fingerprint,
    bundle: path.join(buildRoot, 'target/debug/bundle/macos', `${config.productName}.app`) };
}

export async function runNativeBuildPhase({ command, args, cwd, env, log, budgetMs, receipt, save, identity }) {
  const fd = fs.openSync(log, 'a', 0o600);
  let child;
  const started = Date.now();
  try {
    const supervisor = fileURLToPath(new URL('./native-build-supervisor.mjs', import.meta.url));
    child = spawn(process.execPath, [supervisor, JSON.stringify({ command, args })], { cwd, env, detached: true, stdio: ['ignore', fd, fd] });
  } finally { fs.closeSync(fd); }
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  receipt.buildProcess = { pid: child.pid, identity: identity(child.pid), command, startedAt: new Date(started).toISOString(), budgetMs };
  receipt.buildProcess.birth = receipt.buildProcess.identity?.slice(0, 24);
  let timer;
  try {
    save();
    const result = await Promise.race([exited, new Promise(resolve => { timer = setTimeout(() => resolve(null), budgetMs); })]);
    if (result === null) {
      if (identity(child.pid)?.slice(0, 24) !== receipt.buildProcess.birth) throw new Error('Build process identity changed; refusing signal');
      process.kill(-child.pid, 'SIGKILL');
      await exited;
      throw new Error(`Native build phase exceeded ${budgetMs}ms; inspect ${log}`);
    }
    if (result.code !== 0) throw new Error(`Native build phase failed (${result.code ?? result.signal}); inspect ${log}`);
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null && identity(child.pid)?.slice(0, 24) === receipt.buildProcess.birth) {
      process.kill(-child.pid, 'SIGKILL');
      await exited;
    }
    const diagnostics = failedBuildOutput(log);
    receipt.buildProcess.failure = { message: error.message, ...diagnostics };
    throw new Error(`${error.message}\n${diagnostics.truncated ? 'Build output (last 16384 bytes):' : 'Build output:'}\n${diagnostics.output}`, { cause: error });
  } finally {
    clearTimeout(timer);
    const deadline = Date.now() + 5000;
    while (nativeProcessGroupMembers(child.pid).length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    const remaining = nativeProcessGroupMembers(child.pid);
    if (remaining.length) {
      receipt.buildProcess.remaining = remaining.map(pid => { const value = identity(pid); return { pid, identity: value, birth: value?.slice(0, 24) }; });
      receipt.buildProcess.cleanupPending = 'Native build descendants remain active after phase exit';
      save();
      throw new Error('Native build group remains active; cleanup pending');
    }
    receipt.buildProcess.remaining = [];
    receipt.buildProcess.finishedAt = new Date().toISOString();
    receipt.buildProcess.elapsedMs = Date.now() - started;
    save();
  }
  return Date.now() - started;
}

function failedBuildOutput(log) {
  let fd;
  try {
    fd = fs.openSync(log, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('Build log is not a regular file');
    const limit = 16 * 1024;
    const buffer = Buffer.alloc(Math.min(stat.size, limit));
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, Math.max(0, stat.size - limit));
    return { output: buffer.subarray(0, bytes).toString('utf8'), truncated: stat.size > limit };
  } catch (error) {
    return { output: `Build output could not be captured: ${error.message}`, truncated: false };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export async function buildNativePreview({ worktree, root, candidate, receipt, save, identity }) {
  const staged = stageNativeBuild({ worktree, root, candidate });
  receipt.nativeBuild = { root: staged.buildRoot, candidate, fingerprint: staged.fingerprint, toolchain: staged.toolchain,
    target: staged.env.CARGO_TARGET_DIR, intermediates: staged.env.CARGO_BUILD_BUILD_DIR, status: 'preparing', phases: {} };
  save();
  const phase = (name, command, args, cwd, budgetMs) => runNativeBuildPhase({ command, args, cwd, env: staged.env,
    log: path.join(root, 'build.log'), budgetMs, receipt, save, identity }).then(ms => { receipt.nativeBuild.phases[name] = ms; save(); });
  await phase('prepare', '/bin/sh', [path.join(worktree, 'scripts/make-dist.sh')], worktree, 60_000);
  receipt.nativeBuild.status = 'compiling'; save();
  const cli = path.join(worktree, 'node_modules/@tauri-apps/cli/tauri.js');
  const options = ['--debug', '--ci'];
  await phase('compile', staged.bun, [cli, ...tauriCompileArguments(options, ['--', '--locked',
    '--config', `build.build-dir=${JSON.stringify(staged.env.CARGO_BUILD_BUILD_DIR)}`])], staged.source, 600_000);
  await phase('prepare-package', '/bin/sh', [path.join(worktree, 'scripts/stage-desktop-package.sh')], worktree, 60_000);
  await phase('bundle', staged.bun, [cli, ...tauriBundleArguments(options)], staged.source, 60_000);
  if (JSON.stringify(nativeCandidate(worktree)) !== JSON.stringify(candidate)) throw new Error('Native candidate sources changed during compilation');
  const signer = openAppSigner(resolveAppSigning(staged.source, [], {}));
  try { finalizeAppPayload(staged.bundle, signer); } finally { signer.close(); }
  verifyNativeBundle(staged.bundle, candidate);
  receipt.nativeBuild.status = 'built'; receipt.nativeBuild.bundle = staged.bundle; save();
  return staged.bundle;
}
