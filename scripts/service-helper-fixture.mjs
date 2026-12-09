import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { stageBundleServices } from './prepare-bundle-services.mjs';

/**
 * A private app around the real native service helper. Its fixture bundle identifier makes the
 * helper read the owner record under `accountHome`; its declared runtime records that foreground
 * dispatch happened instead of starting Bun.
 */
export function assembleServiceHelperFixture({ app, helper, accountHome }) {
  const contents = path.join(app, 'Contents');
  const identifier = `bio.mll.mandible.fixture.${randomUUID()}`;
  stageBundleServices(contents, helper, identifier);
  fs.writeFileSync(path.join(contents, 'Info.plist'), `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${identifier}</string><key>CFBundleExecutable</key><string>mandible-service</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
  fs.writeFileSync(path.join(contents, 'MacOS/fixture-runtime'), '#!/bin/sh\necho "$@" > "$HOME/foreground-dispatched"\n', { mode: 0o755 });
  fs.mkdirSync(path.join(contents, 'Resources'), { recursive: true });
  fs.writeFileSync(path.join(contents, 'Resources/service.mjs'), '');
  fs.writeFileSync(path.join(contents, 'Resources/service-fixture.json'), JSON.stringify({ accountHome }));
  fs.writeFileSync(path.join(contents, 'Resources/release.json'), JSON.stringify({ schema: 'mandible-installed-release@1',
    native: { bun: '../MacOS/fixture-runtime', serviceHelper: '../MacOS/mandible-service' }, entrypoints: { service: 'service.mjs' } }));
  const ownerFile = path.join(accountHome, '.mandible/config/local-sessions/bundle-owner.json');
  fs.mkdirSync(path.dirname(ownerFile), { recursive: true });
  return {
    identifier, ownerFile,
    /** Run the launchd entry point once; `dispatched` is whether it passed the receipt check and executed the runtime. */
    foreground() {
      const marker = path.join(accountHome, 'foreground-dispatched');
      fs.rmSync(marker, { force: true });
      const result = spawnSync(path.join(contents, 'MacOS/mandible-service'), ['foreground', 'backend'], { encoding: 'utf8', timeout: 10_000 });
      return { status: result.status, dispatched: fs.existsSync(marker) };
    },
    stderr: () => fs.readFileSync(path.join(accountHome, '.cache/mandible/production-stderr.log'), 'utf8'),
  };
}
