#!/usr/bin/env bun
/**
 * Release-tier proof that an installed app survives a change of `st_dev`, as after a reboot.
 * The fixture app lives on its own APFS disk image; detaching and reattaching the image, with a
 * spacer image mounted between, makes the kernel assign the volume a new device number while
 * the app's inode and bytes are unchanged. The real native helper and `start` must admit it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildBundleService } from './prepare-bundle-services.mjs';
import { assembleServiceHelperFixture } from './service-helper-fixture.mjs';
import { applicationIdentity, installedApplicationVerification } from './installed-release.mjs';
import { serviceInstallationContext } from './service-definitions.mjs';
import { bundleRuntimeCommand, readBundleOwner } from './bundle-services.mjs';

if (process.platform !== 'darwin') throw new Error('This proof requires macOS disk images.');
const started = Date.now();
const phases = {};
const phase = (name, operation) => { const at = Date.now(); const value = operation(); phases[name] = Date.now() - at; return value; };
const run = (program, args) => {
  const result = spawnSync(program, args, { encoding: 'utf8', timeout: 30_000 });
  if (result.error || result.status !== 0) throw new Error(`${path.basename(program)} ${args[0]} failed: ${result.stderr || result.error?.message}`);
  return result.stdout;
};
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mandible-durable-identity-')));
const volume = path.join(root, 'volume');
const spacer = path.join(root, 'spacer');
const images = { volume: path.join(root, 'volume.dmg'), spacer: path.join(root, 'spacer.dmg') };
const attach = (image, mountpoint) => run('/usr/bin/hdiutil', ['attach', '-nobrowse', '-quiet', '-mountpoint', mountpoint, image]);
const detach = mountpoint => run('/usr/bin/hdiutil', ['detach', '-quiet', mountpoint]);
const mounted = new Set();
try {
  const helper = phase('build_helper', () => buildBundleService(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
    { ...process.env, CARGO_TARGET_DIR: path.join(root, 'cargo') }));
  phase('create_images', () => {
    for (const [name, image] of Object.entries(images)) run('/usr/bin/hdiutil', ['create', '-quiet', '-size', '32m', '-fs', 'APFS', '-volname', `Mandible ${name}`, image]);
  });
  phase('attach', () => { attach(images.volume, volume); mounted.add(volume); });
  const app = path.join(volume, 'Mandible.app');
  const accountHome = path.join(root, 'account');
  const fixture = assembleServiceHelperFixture({ app, helper, accountHome });
  const home = path.join(accountHome, '.mandible');
  const context = serviceInstallationContext({ home, accountHome, bundleRoot: app, bundleIdentifier: fixture.identifier });
  fs.mkdirSync(path.join(home, 'config/client-auth'), { recursive: true });
  fs.writeFileSync(path.join(home, 'config/client-auth/authority-id'), 'proof-authority');
  const events = [];
  const inspect = async () => ({ status: { state: 'stopped', healthy: false }, trusted: { error: 'no trust' }, backendPortOpen: false, backendJob: { loaded: false } });
  const start = verifyInstallation => bundleRuntimeCommand('start', { context, release: { provenance: { commit: 'a'.repeat(40), source_digest: 'b'.repeat(64) } },
    launchMode: 'manual', session: () => 'proof', initialize: async () => {}, verifyInstallation, inspect, waitReady: inspect, previewCount: () => 0,
    reloadGateway: () => {}, configureGateway: () => ({ adminRestartRequired: false }), restartGateway: () => {}, readProcess: () => null,
    startService: async (_, role) => { events.push(role); return { ok: true }; }, observe: () => ({ ok: true, observations: [] }),
    control: () => ({ status: 'not_registered' }) });
  await start(target => installedApplicationVerification(target, applicationIdentity(target)));
  const recorded = readBundleOwner(context).verification.identity;
  const before = fixture.foreground();
  if (!before.dispatched) throw new Error(`The helper refused its fresh receipt: ${fixture.stderr()}`);
  phase('remount', () => {
    detach(volume); mounted.delete(volume);
    attach(images.spacer, spacer); mounted.add(spacer);
    attach(images.volume, volume); mounted.add(volume);
  });
  const remounted = fs.lstatSync(app);
  if (remounted.dev === recorded.dev) throw new Error('Reattaching the image did not change st_dev; the proof did not exercise its phenomenon.');
  if (remounted.ino !== recorded.ino) throw new Error('Reattaching the image changed the app inode.');
  const after = fixture.foreground();
  if (!after.dispatched) throw new Error(`The helper refused the receipt after st_dev changed: ${fixture.stderr()}`);
  events.length = 0;
  await start(() => { throw new Error('start re-verified a bundle whose receipt still matched.'); });
  if (events.join() !== 'backend') throw new Error(`start did not register the backend after st_dev changed: ${events.join()}`);
  process.stdout.write(`${JSON.stringify({ passed: true, recordedDev: recorded.dev, remountedDev: remounted.dev, ino: remounted.ino,
    elapsedMs: Date.now() - started, phases })}\n`);
} finally {
  for (const mountpoint of mounted) detach(mountpoint);
  fs.rmSync(root, { recursive: true, force: true });
}
