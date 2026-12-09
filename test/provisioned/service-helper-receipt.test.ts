// @provisioned cargo
// @vitest-environment node
// Provisioned: builds the native service helper with the account's Rust toolchain and registry cache.
import { beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildBundleService } from '../../scripts/prepare-bundle-services.mjs';
import { assembleServiceHelperFixture } from '../../scripts/service-helper-fixture.mjs';
import { applicationIdentity, installedApplicationVerification } from '../../scripts/installed-release.mjs';
import { testRuntimeRoot } from '../helpers/runtime-isolation.js';

const root = fs.mkdtempSync(path.join(fs.realpathSync(testRuntimeRoot), 'service-helper-receipt-'));
const app = path.join(root, 'Fixture Service.app');
let fixture: ReturnType<typeof assembleServiceHelperFixture>;
let verification: ReturnType<typeof installedApplicationVerification>;

beforeAll(() => {
  const account = execFileSync('/bin/sh', ['-c', 'eval "printf %s ~$(id -un)"'], { encoding: 'utf8', timeout: 5000 });
  const helper = buildBundleService(path.resolve('.'), { ...process.env, CARGO_HOME: path.join(account, '.cargo'), RUSTUP_HOME: path.join(account, '.rustup'),
    CARGO_TARGET_DIR: path.join(root, 'cargo'), CARGO_NET_OFFLINE: 'true' });
  fixture = assembleServiceHelperFixture({ app, helper, accountHome: path.join(root, 'account') });
  verification = installedApplicationVerification(app, applicationIdentity(app));
});

const foreground = (identity: Record<string, number>) => {
  fs.writeFileSync(fixture.ownerFile, JSON.stringify({ schema: 'mandible-bundle-owner@1', bundleRoot: app, verification: { ...verification, identity } }));
  return fixture.foreground();
};

it('the native launcher admits a receipt whose dev differs or is absent and refuses another inode', () => {
  const { dev, ino } = verification.identity as { dev: number; ino: number };
  expect(foreground({ dev, ino })).toEqual({ status: 0, dispatched: true });
  expect(foreground({ dev: dev + 3, ino })).toEqual({ status: 0, dispatched: true });
  expect(foreground({ ino })).toEqual({ status: 0, dispatched: true });
  expect(foreground({ dev, ino: ino + 1 })).toEqual({ status: 1, dispatched: false });
  expect(fixture.stderr()).toContain('Application root differs from its verified installation receipt.');
});
