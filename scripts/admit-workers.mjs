import { spawnSync } from 'node:child_process';

/**
 * Workers leased from the host's `admit` for this process, or undefined when the
 * host does not admit work (`ADMIT` unset). The lease ends with this process.
 * `want` and `mem` default to the repository's admit.toml. Children started with
 * the returned `env` run under the lease and take no second one.
 */
export function admitWorkers({ want, mem } = {}) {
  if (!process.env.ADMIT) return undefined;
  const args = ['acquire', '--pid', String(process.pid), '--cmd', process.argv.join(' ')];
  if (want !== undefined) args.push('--want', String(want));
  if (mem !== undefined) args.push('--mem', mem);
  const result = spawnSync('admit', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  if (result.error?.code === 'ENOENT') {
    console.error('ADMIT is set, but the admit command is not on PATH.');
    process.exit(127);
  }
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  const workers = Number(result.stdout.trim());
  if (!Number.isInteger(workers) || workers < 1) throw new Error(`admit acquire printed ${JSON.stringify(result.stdout)}`);
  if (!process.env.ADMIT_LEASE) process.env.ADMIT_LEASE = String(process.pid);
  return workers;
}
