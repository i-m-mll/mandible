// Launchers that predate scripts/installed-environment.sh exec this module of
// the release MANDIBLE_RELEASE_ROOT selects; forward them to its own launcher.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const launcher = path.join(root, 'bin/mandible');
process.execve(launcher, [launcher, ...process.argv.slice(2)], { ...process.env, MANDIBLE_RELEASE_ROOT: root });
