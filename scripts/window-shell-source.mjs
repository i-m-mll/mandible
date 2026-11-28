import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const WINDOW_SHELL = 'vendor/window-shell';

function run(program, args, cwd, input, timeout = 10_000) {
  const result = spawnSync(program, args, { cwd, input, timeout });
  if (result.error || result.status !== 0) {
    throw new Error(`${program} ${args[0]}: ${result.error?.message ?? result.stderr.toString().trim()}`);
  }
  return result.stdout;
}

function git(cwd, ...args) {
  return run('git', args, cwd).toString().trim();
}

export function checkedWindowShell(root) {
  const entry = git(root, 'ls-files', '--stage', '--', WINDOW_SHELL);
  if (!entry) return undefined;
  const match = /^160000 ([a-f0-9]{40}) 0\tvendor\/window-shell$/.exec(entry);
  if (!match) throw new Error('The shared window shell must be pinned as one Git submodule.');
  const [, commit] = match;
  const directory = path.join(fs.realpathSync(root), WINDOW_SHELL);
  if (!fs.existsSync(directory) || git(directory, 'rev-parse', '--show-toplevel') !== directory) {
    throw new Error('Initialize the pinned shared window shell submodule before building.');
  }
  if (git(directory, 'rev-parse', 'HEAD') !== commit ||
      git(directory, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')) {
    throw new Error('The shared window shell checkout must be clean and match the pinned commit.');
  }
  return { commit, directory };
}

export function stageWindowShell(root, stagingRoot) {
  const shell = checkedWindowShell(root);
  if (!shell) return;
  const target = path.join(stagingRoot, WINDOW_SHELL);
  fs.mkdirSync(target, { recursive: true });
  const archive = run('git', ['archive', shell.commit], shell.directory);
  run('tar', ['-xf', '-', '-C', target], stagingRoot, archive);
}

/** Brings the submodule to its pinned commit, cloning or fetching it when the checkout lacks it; returns the pin. */
export function obtainWindowShell(root) {
  const entry = git(root, 'ls-files', '--stage', '--', WINDOW_SHELL);
  if (!entry) return undefined;
  run('git', ['submodule', 'update', '--init', '--', WINDOW_SHELL], root, undefined, 120_000);
  return entry.split(/\s/)[1];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  obtainWindowShell(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
}
