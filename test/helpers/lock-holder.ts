import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

/** A process that holds the lifecycle lock of `root`, and on request releases it and takes it again. */
export async function holdLock(root: string) {
  const runtime = spawnSync('/bin/sh', [path.resolve('scripts/bun-runtime.sh')], { encoding: 'utf8', timeout: 5000 });
  if (runtime.error || runtime.status !== 0) throw new Error(runtime.error?.message ?? runtime.stderr);
  const child = spawn(runtime.stdout.trim(), ['--eval', `
    import { createInterface } from 'node:readline';
    import { withLifecycleLock } from ${JSON.stringify(pathToFileURL(path.resolve('scripts/lifecycle-lock.mjs')).href)};
    const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
    for (let more = true; more;) await withLifecycleLock(${JSON.stringify(root)}, async () => {
      console.log('HELD');
      more = !(await lines.next()).done;
    });`], { stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const held = async () => { if ((await lines.next()).done) throw new Error('The lock holder exited before it took the lock.'); };
  await held();
  return {
    pid: child.pid!,
    retake: async () => { child.stdin.write('\n'); await held(); },
    exit: async () => { child.stdin.end(); await exited; },
  };
}
