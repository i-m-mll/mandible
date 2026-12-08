import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function observe(program, args, options) {
  const { deadline, ...childOptions } = options;
  const timeout = Math.ceil(deadline - performance.now());
  if (timeout <= 0) return Promise.resolve({ status: null, stdout: '', stderr: 'Checkout readiness inspection exceeded 5000ms.' });
  return new Promise(resolve => {
    execFile(program, args, { ...childOptions, encoding: 'utf8', timeout, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ status: error ? error.code : 0, stdout, stderr, error });
    });
  });
}

function quote(value) {
  if (!value) return "''";
  if (/[\x00-\x1f\x7f]/.test(value)) {
    return "$'" + value.replace(/[\\'\x00-\x1f\x7f]/g, char => ({ '\n': '\\n', '\r': '\\r', '\t': '\\t', "'": "\\'", '\\': '\\\\' }[char] ?? `\\${char.charCodeAt(0).toString(8).padStart(3, '0')}`)) + "'";
  }
  return value.replace(/[^a-zA-Z0-9_./-]/g, '\\$&');
}

function submoduleDescription(submodule) {
  if (submodule[1] === 'C') return 'submodule checkout is not at the recorded commit';
  if (submodule[2] === 'M') return 'submodule has tracked changes';
  return 'submodule has untracked files';
}

/**
 * Describe each entry of `git status --porcelain=v2 -z` records that blocks a
 * protected sync whatever the merge changes: staged, unmerged, or submodule
 * state. An unstaged edit of a file blocks only when the merge changes that
 * file, which `checkout-sync.sh check` decides (issue 860330d).
 */
export function blockingEntries(records) {
  const entries = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    const kind = record[0];
    if (!['1', '2', 'u'].includes(kind)) continue;
    const fields = kind === '1' ? 8 : kind === '2' ? 9 : 10;
    let start = 0;
    for (let n = 0; n < fields; n++) start = record.indexOf(' ', start) + 1;
    const state = record.slice(2, 4).replaceAll('.', ' ');
    const submodule = record.slice(5, 9);
    if (kind === '2') i++;
    if (kind !== 'u' && submodule[0] !== 'S' && state[0] === ' ') continue;
    const description = kind === 'u' ? 'unmerged'
      : submodule[0] === 'S' && state[0] === ' ' ? submoduleDescription(submodule)
      : state[1] !== ' ' ? 'staged and unstaged' : 'staged';
    entries.push(`${description} [${state}]: ${quote(record.slice(start))}`);
  }
  return entries;
}

async function indexLockRefusal(indexPath, root) {
  const lockPath = `${indexPath}.lock`;
  try {
    await lstat(lockPath);
    return { status: 'error', exitCode: 1, message: `Checkout ${quote(root)} cannot be approved while its Git index is locked (${quote(lockPath)}). Readiness will be checked again when the lock is removed.` };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    return { status: 'error', exitCode: 2, message: `Could not inspect Git index state in checkout ${quote(root)}: ${error.message}` };
  }
}

async function checkCandidateSync(root, indexPath, candidate, options) {
  let privateDirectory;
  let result;
  try {
    privateDirectory = await mkdtemp(join(tmpdir(), 'mandible-readiness-index-'));
    const privateIndex = join(privateDirectory, 'index');
    try { await copyFile(indexPath, privateIndex); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const privateOptions = { ...options, env: { ...options.env, GIT_INDEX_FILE: privateIndex } };
    const check = await observe('bash', [fileURLToPath(new URL('./checkout-sync.sh', import.meta.url)), 'check', root, candidate.base, candidate.target], privateOptions);
    if (check.status === 0) result = { status: 'clean' };
    else if (check.status === 1) result = { status: 'error', exitCode: 1, message: check.stdout.trim() };
    else result = { status: 'error', exitCode: 2, message: `Checkout sync check failed for ${quote(root)}: ${check.stderr.trim() || String(check.error)}` };
  } catch (error) {
    result = { status: 'error', exitCode: 2, message: `Could not create a private Git index for checkout ${quote(root)}: ${error.message}` };
  }
  if (privateDirectory) {
    try { await rm(privateDirectory, { recursive: true }); }
    catch (error) { return { status: 'error', exitCode: 2, message: `Could not remove the private Git index for checkout ${quote(root)}: ${error.message}` }; }
  }
  return result;
}

/** Observe current checkout state afresh. Never retains a verdict across calls. */
export async function checkCheckoutReadiness(checkout, candidate, env = process.env) {
  const options = { cwd: checkout, env: { ...env, GIT_OPTIONAL_LOCKS: '0' }, deadline: performance.now() + 5_000 };
  const git = args => observe('git', args, options);
  const location = await git(['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-path', 'index']);
  if (location.status !== 0) return { status: 'error', exitCode: 2, message: `Checkout readiness inspection failed for ${checkout}: ${location.stderr.trim() || String(location.error)}` };
  const [rootPath, gitDirectory, indexPath] = location.stdout.trimEnd().split('\n');
  let root;
  try { root = resolve(await realpath(checkout), rootPath); }
  catch (error) { return { status: 'error', exitCode: 2, message: `Could not inspect checkout ${quote(checkout)}: ${error.message}` }; }
  if (!gitDirectory || !indexPath) return { status: 'error', exitCode: 2, message: `Checkout readiness inspection returned incomplete Git paths for ${quote(root)}.` };
  const mergeHead = join(gitDirectory, 'MERGE_HEAD');
  try {
    await lstat(mergeHead);
    return { status: 'error', exitCode: 1, message: `Checkout ${quote(root)} has a merge in progress. Resolve it separately, then refresh approval readiness.` };
  } catch (error) {
    if (error.code !== 'ENOENT') return { status: 'error', exitCode: 2, message: `Could not inspect merge state in checkout ${quote(root)}: ${error.message}` };
  }
  const status = await git(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=no', '--ignore-submodules=none']);
  if (status.status !== 0) return { status: 'error', exitCode: 2, message: `Could not inspect tracked state in checkout ${quote(root)}. This readiness check changed no checkout files.` };
  const records = status.stdout.split('\0');
  const entries = blockingEntries(records);
  if (entries.length) return { status: 'error', exitCode: 1, message: `Protected checkout ${quote(root)}: staged, unmerged or submodule changes are present:\n${entries.map(entry => `  ${entry}`).join('\n')}\nCheckout blocked: ${entries.join('; ')} (checkout ${quote(root)}). Unstage or commit them elsewhere and refresh; unstaged file edits may stay. This readiness check changed no checkout files.` };
  const lockedBeforeSync = await indexLockRefusal(indexPath, root);
  if (lockedBeforeSync) return lockedBeforeSync;
  const branch = records.find(record => record.startsWith('# branch.head '))?.slice(14);
  const oid = records.find(record => record.startsWith('# branch.oid '))?.slice(13);
  // `(initial)` is a branch with no commits: an unborn base (issue c8817ff).
  const head = oid === '(initial)' ? '0'.repeat(candidate?.base.length ?? 40) : oid;
  if (candidate && branch === candidate.baseBranch && head === candidate.base) {
    const sync = await checkCandidateSync(root, indexPath, candidate, options);
    if (sync.status === 'error') return sync;
  }
  const lockedAfterSync = await indexLockRefusal(indexPath, root);
  if (lockedAfterSync) return lockedAfterSync;
  return { status: 'clean' };
}
