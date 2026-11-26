import { installedRelease, installedRuntimeEnvironment, releaseFile } from './installed-release.mjs';

// The manifest is large; parse it once per launch and pass it down.
const installed = installedRelease();
if (!installed) throw new Error('Installed command requires an installed Mandible release.');
const { root, release } = installed;
if (process.argv[2] === '--runtime') {
  process.stdout.write(`${releaseFile(root, release.native.bun, release.layout)}\n`);
} else {
  process.execve('/bin/zsh', ['zsh', '-f', releaseFile(root, 'cli/main.zsh', release.layout), ...process.argv.slice(2)], installedRuntimeEnvironment(root, process.env, release));
}
