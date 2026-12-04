// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { beforeAll, it } from 'vitest';
import { admissionScenario, type Side } from './helpers/runtime-handoff-admission.js';
import { testRuntimeRoot } from './helpers/runtime-isolation.js';

/** The last revision whose runtime handoff records hold only `lstart` text; it plays the older version. */
const OLD_REVISION = 'efcb399ecf000b7deb5d02541c7a9a8aa085ad58';
/** The daemon and the producer it launches share the user's locale; the launchd helper has none. */
const DAEMON = { LANG: 'en_CA.UTF-8', TZ: 'America/Toronto' };
const HELPER = { LC_ALL: 'C', TZ: 'UTC' };
type Version = 'old' | 'new';

const roots: Record<Version, string> = { new: process.cwd(), old: '' };
beforeAll(() => {
  roots.old = fs.mkdtempSync(path.join(testRuntimeRoot, 'old-checkout-'));
  execFileSync('/bin/sh', ['-c', `git archive ${OLD_REVISION} scripts src cli test/helpers package.json | tar -x -C "$1"`, 'archive', roots.old]);
  fs.symlinkSync(path.resolve('node_modules'), path.join(roots.old, 'node_modules'));
});

/** The new producer's record of the daemon, made in the daemon's environment as the hook inherits it. */
async function newRecord({ pid }: { pid: number }) {
  const runtime = execFileSync('/bin/sh', ['scripts/bun-runtime.sh'], { encoding: 'utf8' }).trim();
  const { stdout } = await promisify(execFile)(runtime, ['--eval',
    `const { recordProcessStart } = await import(${JSON.stringify(path.resolve('scripts/lifecycle-lock.mjs'))}); console.log(JSON.stringify(recordProcessStart(${pid})));`],
  { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...DAEMON }, timeout: 20_000 });
  return JSON.parse(stdout);
}

it.each([['old', 'new'], ['new', 'old'], ['new', 'new'], ['old', 'old']] as [Version, Version][])(
  'a %s daemon drains for a %s updater', async (daemon, updater) => {
    const side = (version: Version, env: Record<string, string>): Side => ({ root: roots[version], env });
    // An older helper, or an older daemon reading the helper's lock, compares text in its own environment; such pairs share the daemon's.
    await admissionScenario(2, undefined, { daemon: side(daemon, DAEMON), producer: side(updater, DAEMON),
      worker: side(updater, updater === 'new' && daemon === 'new' ? HELPER : DAEMON), oldProcess: updater === 'new' ? newRecord : undefined });
  });
