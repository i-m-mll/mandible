import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { admitBundleOwner, bundleLaunchAllowed, bundleRuntimeCommand, readBundleOwner } from '../scripts/bundle-services.mjs';
import { serviceInstallationContext } from '../scripts/service-definitions.mjs';
import { RuntimeObservationError } from '../scripts/runtime-observation.mjs';
import { applicationIdentity, assertInstalledApplicationVerification, installedApplicationVerification } from '../scripts/installed-release.mjs';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const release = { provenance: { commit: 'a'.repeat(40), source_digest: 'b'.repeat(64) } };
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-contract-')));
  roots.push(root);
  const context = serviceInstallationContext({ home: path.join(root, 'state'), accountHome: root, bundleRoot: path.join(root, 'Mandible.app'), bundleIdentifier: 'bio.mll.mandible' });
  const resources = path.join(context.bundleRoot!, 'Contents/Resources');
  fs.mkdirSync(resources, { recursive: true });
  const manifest = path.join(resources, 'release.json');
  fs.writeFileSync(manifest, '{}');
  fs.mkdirSync(path.join(context.home, 'config/client-auth'), { recursive: true });
  fs.writeFileSync(path.join(context.home, 'config/client-auth/authority-id'), 'original-authority');
  fs.writeFileSync(path.join(context.home, 'mandible.db-wal'), 'durable-existing-writes');
  const events: string[] = [];
  const inspect = async () => ({ status: { state: 'stopped', healthy: false }, trusted: { error: 'no trust' }, backendPortOpen: false, backendJob: { loaded: false } });
  const options = { context, release, launchMode: 'manual', session: () => 'login-1',
    initialize: async () => { events.push('initialize'); },
    verifyInstallation: (app: string) => installedApplicationVerification(app, applicationIdentity(app)),
    inspect, waitReady: inspect, previewCount: () => 0, reloadGateway: () => { events.push('reload-gateway'); },
    configureGateway: () => { events.push('gateway-config'); return { adminRestartRequired: false }; },
    restartGateway: () => { events.push('restart-gateway'); },
    readProcess: () => null,
    startService: async (_: unknown, role: string) => { events.push(`register:${role}`); return { ok: true }; },
    observe: () => ({ ok: true, observations: [] }),
    control: (_: unknown, operation: string, role: string) => { if (operation !== 'status') events.push(`${operation}:${role}`); return { status: 'not_registered' }; },
  };
  return { context, options, events, manifest };
}

it('starts from existing mutable state, refuses duplicate/replacement ownership before effects, and removes registration while preserving data', async () => {
  const { context, options, events } = fixture();
  const configFile = path.join(context.runtimeDir, 'service-config.json');
  fs.mkdirSync(context.runtimeDir, { recursive: true });
  const configuration = JSON.stringify({ environment: { MANDIBLE_DB: path.join(context.home, 'custom.db') }, toolDirectories: ['/private/tools'] });
  fs.writeFileSync(configFile, configuration);
  await bundleRuntimeCommand('start', options);
  expect(events).toEqual(['initialize', 'register:backend']);
  expect(readBundleOwner(context)).toMatchObject({ installationId: 'original-authority', bundleRoot: context.bundleRoot });
  expect(fs.readFileSync(configFile, 'utf8')).toBe(configuration);
  events.length = 0;
  await expect(bundleRuntimeCommand('start', { ...options, control: undefined })).rejects.toThrow('Isolated instances');
  await expect(bundleRuntimeCommand('start', { ...options, context: { ...context, bundleRoot: `${context.bundleRoot}.copy` } })).rejects.toThrow('Another app location');
  await expect(bundleRuntimeCommand('start', { ...options, release: { provenance: { ...release.provenance, commit: 'c'.repeat(40) } } })).rejects.toThrow('accepted-package handoff');
  expect(events).toEqual([]);
  expect(admitBundleOwner({ ...context, bundleRoot: `${context.bundleRoot}.moved` }, release, { relocation: true }).ok).toBe(false);
  fs.rmSync(context.bundleRoot!, { recursive: true });
  expect(admitBundleOwner({ ...context, bundleRoot: `${context.bundleRoot}.moved` }, release, { relocation: true }).ok).toBe(true);
  await bundleRuntimeCommand('remove', options);
  expect(events).toEqual(['unregister:gateway', 'unregister:backend']);
  expect(readBundleOwner(context)).toBeNull();
  expect(fs.readFileSync(path.join(context.home, 'mandible.db-wal'), 'utf8')).toBe('durable-existing-writes');
  expect(fs.readFileSync(configFile, 'utf8')).toBe(configuration);
});

it('admits a receipt across a reboot, re-proves a byte-identical copy, and refuses changed bytes without touching the owner', async () => {
  const { context, options, events, manifest } = fixture();
  const app = context.bundleRoot!;
  const resources = path.join(app, 'Contents/Resources');
  const ownerFile = path.join(context.runtimeDir, 'bundle-owner.json');
  const noReverification = { ...options, verifyInstallation: () => { throw new Error('Unexpected package re-verification'); } };
  await bundleRuntimeCommand('start', options);
  const recorded = readBundleOwner(context)!;
  expect(recorded.verification.packageSha256).toBe(applicationIdentity(app));
  for (const identity of [{ dev: recorded.verification.identity.dev + 3, ino: recorded.verification.identity.ino }, { ino: recorded.verification.identity.ino }]) {
    const receipt = { ...recorded.verification, identity };
    fs.writeFileSync(ownerFile, JSON.stringify({ ...recorded, verification: receipt }));
    expect(() => assertInstalledApplicationVerification(resources, receipt)).not.toThrow();
    events.length = 0;
    await bundleRuntimeCommand('start', noReverification);
    expect(events).toEqual(['initialize', 'register:backend']);
  }
  const copy = `${app}.copy`;
  fs.cpSync(app, copy, { recursive: true });
  fs.rmSync(app, { recursive: true });
  fs.renameSync(copy, app);
  expect(fs.lstatSync(app).ino).not.toBe(recorded.verification.identity.ino);
  events.length = 0;
  await bundleRuntimeCommand('start', options);
  expect(events).toEqual(['initialize', 'register:backend']);
  expect(readBundleOwner(context)!.verification).toEqual({ ...recorded.verification, identity: { dev: fs.lstatSync(app).dev, ino: fs.lstatSync(app).ino } });
  fs.appendFileSync(manifest, '\n');
  const before = fs.readFileSync(ownerFile, 'utf8');
  events.length = 0;
  await expect(bundleRuntimeCommand('start', options)).rejects.toThrow('Application bytes differ from the verified installation');
  expect(events).toEqual([]);
  expect(fs.readFileSync(ownerFile, 'utf8')).toBe(before);
});

it('keeps manual starts within their login session and never overrides native denial', async () => {
  expect(bundleLaunchAllowed({ enabled: true, launchMode: 'manual', session: 'login-1' }, 'login-1')).toBe(true);
  expect(bundleLaunchAllowed({ enabled: true, launchMode: 'manual', session: 'login-1' }, 'login-2')).toBe(false);
  expect(bundleLaunchAllowed({ enabled: false, launchMode: 'on_demand' }, 'login-2')).toBe(false);
  expect(bundleLaunchAllowed({ enabled: true, launchMode: 'on_demand' }, 'login-2')).toBe(true);
  const { options, events } = fixture();
  await bundleRuntimeCommand('start', options);
  events.length = 0;
  await expect(bundleRuntimeCommand('start', { ...options,
    startService: async () => ({ ok: false, error: new RuntimeObservationError('background_permission_required', 'Allow background services.', null, 'pending') }),
    control: (_: unknown, operation: string) => {
    if (operation !== 'status') events.push(operation);
    return { status: 'requires_approval' };
  } })).resolves.toMatchObject({ state: 'background_permission_required',
    service_registration: { code: 'background_permission_required', outcome: 'pending' } });
  expect(events).not.toContain('unregister');
});

it('returns actionable registration pending status and evidence while ownership failures remain errors', async () => {
  const { options } = fixture();
  const evidence = { observations: [{ native: { status: 'enabled' }, job: { loaded: false } }] };
  await expect(bundleRuntimeCommand('start', { ...options,
    startService: async () => ({ ok: false, error: new RuntimeObservationError('registration_inconsistent', 'Registration did not converge.', evidence, 'pending') }),
    waitReady: async () => { throw new Error('Pending registration must not begin another readiness budget'); },
  })).resolves.toMatchObject({ state: 'registration_pending', detail: expect.stringContaining('Retry Start'),
    service_registration: { outcome: 'pending', code: 'registration_inconsistent', evidence } });
  await expect(bundleRuntimeCommand('start', { ...options,
    startService: async () => ({ ok: false, error: new RuntimeObservationError('ownership_conflict', 'Foreign service.', evidence) }),
  })).rejects.toMatchObject({ code: 'ownership_conflict', outcome: 'failed' });
});
