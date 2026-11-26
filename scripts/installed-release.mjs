import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

export const RELEASE_SCHEMA = 'mandible-installed-release@1';
const VERIFICATION_SCHEMA = 'mandible-installed-verification@1';
const executionContext = 'source';
const moduleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Hashing is synchronous with no callbacks; each worker has its own module instance.
let identityScratch;

export function installedFileIdentity(file) {
  const descriptor = fs.openSync(file, 'r');
  try {
    const digest = createHash('sha256');
    const buffer = identityScratch ??= Buffer.allocUnsafe(1024 * 1024);
    let size = 0;
    let count;
    while ((count = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
      digest.update(buffer.subarray(0, count));
      size += count;
    }
    return { sha256: digest.digest('hex'), size };
  } finally { fs.closeSync(descriptor); }
}

/** Bind the entire signed app, including links, modes, and files outside the payload inventory. */
function inspectApplication(app, onFile = () => {}) {
  const entries = [];
  const visit = relative => {
    const file = path.join(app, relative);
    const stat = fs.lstatSync(file);
    const entry = { path: relative, mode: stat.mode & 0o777 };
    if (stat.isSymbolicLink()) entries.push({ ...entry, link: fs.readlinkSync(file) });
    else if (stat.isDirectory()) {
      entries.push({ ...entry, directory: true });
      for (const child of fs.readdirSync(file).sort()) visit(path.join(relative, child));
    } else if (stat.isFile()) {
      const identity = installedFileIdentity(file);
      onFile(file, identity);
      entries.push({ ...entry, ...identity });
    }
    else throw new Error(`Unsupported application entry: ${relative}`);
  };
  visit('');
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

export function applicationIdentity(app) { return inspectApplication(app); }

export function applicationRootIdentity(root) {
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(root) !== root) throw new Error('Application root must be a canonical directory.');
  return Object.freeze({ dev: stat.dev, ino: stat.ino });
}

/** Record the identity of an app whose exact package digest was already verified. */
export function installedApplicationVerification(app, packageSha256, manifestSha256 = installedFileIdentity(path.join(app, 'Contents/Resources/release.json')).sha256) {
  return Object.freeze({ schema: VERIFICATION_SCHEMA, identity: applicationRootIdentity(app), manifestSha256, packageSha256 });
}

export function assertInstalledApplicationVerification(resources, verification) {
  if (verification?.schema !== VERIFICATION_SCHEMA || !/^[a-f0-9]{64}$/.test(verification.packageSha256 ?? '')) {
    throw new Error('Application has no verified installation receipt. Install or repair the owned app before starting its services.');
  }
  const app = path.resolve(resources, '../..');
  const actual = installedApplicationVerification(app, verification.packageSha256);
  if (actual.identity.dev !== verification.identity?.dev || actual.identity.ino !== verification.identity?.ino
      || actual.manifestSha256 !== verification.manifestSha256) {
    throw new Error('Application root or manifest differs from the verified installation receipt.');
  }
}

/** Installed context is supplied by the native launcher or the installed module location. */
export function installedRelease() {
  const explicit = process.env.MANDIBLE_RELEASE_ROOT;
  if (explicit) {
    if (!path.isAbsolute(explicit)) throw new Error('MANDIBLE_RELEASE_ROOT must be absolute.');
    const root = fs.realpathSync(explicit);
    return { root, release: readInstalledRelease(root) };
  }
  if (executionContext === 'installed') return { root: moduleRoot, release: readInstalledRelease(moduleRoot) };
  return null;
}

export function installedResourceRoot() { return installedRelease()?.root ?? null; }

/** Layout adapters declare program roots; the resource root only locates the manifest. */
export function installedProgramRoots(root, layout) {
  if (layout?.kind !== 'macos-app') throw new Error('Unsupported installed program layout.');
  return Object.values(layout.roots).map(relative => path.resolve(fs.realpathSync(root), relative));
}

export function releaseFile(root, relative, layout = JSON.parse(fs.readFileSync(path.join(root, 'release.json'), 'utf8')).layout) {
  root = fs.realpathSync(root);
  if (typeof relative !== 'string' || path.isAbsolute(relative) || relative.includes('\\')) throw new Error('Invalid installed resource path.');
  const absolute = path.resolve(root, relative);
  if (!installedProgramRoots(root, layout).some(directory => absolute.startsWith(`${directory}${path.sep}`))) throw new Error(`Installed resource leaves its program roots: ${relative}`);
  if (!fs.statSync(absolute).isFile()) throw new Error(`Installed resource is missing: ${relative}`);
  if (fs.realpathSync(absolute) !== absolute) throw new Error(`Installed resource must not reference another installation: ${relative}`);
  return absolute;
}

export function readInstalledRelease(root) {
  return parseInstalledRelease(root, fs.readFileSync(path.join(root, 'release.json'), 'utf8'));
}

export function readInstalledReleaseIdentity(root) {
  const bytes = fs.readFileSync(path.join(root, 'release.json'));
  return { release: parseInstalledRelease(root, bytes.toString('utf8')), sha256: createHash('sha256').update(bytes).digest('hex') };
}

function parseInstalledRelease(root, text) {
  const release = JSON.parse(text);
  if (release.schema !== RELEASE_SCHEMA || !/^[a-f0-9]{40}$/.test(release.provenance?.commit ?? '')
      || !/^[a-f0-9]{64}$/.test(release.provenance?.source_digest ?? '')
      || (release.provenance.repository !== undefined && (typeof release.provenance.repository !== 'string' || !release.provenance.repository))
      || release.target !== `${process.platform}-${process.arch}` || typeof release.version !== 'string'
      || !release.files || !release.entrypoints || !release.native) throw new Error('Invalid or incompatible installed Mandible release.');
  for (const relative of [...Object.values(release.entrypoints), ...Object.values(release.native), ...Object.values(release.resources ?? {})]) {
    if (!/^[a-f0-9]{64}$/.test(release.files[relative]?.sha256 ?? '')) throw new Error(`Unidentified installed resource: ${relative}`);
    releaseFile(root, relative, release.layout);
  }
  if (release.serviceExecutables && (release.serviceExecutables.backend !== 'bun' || release.serviceExecutables.gateway !== 'caddy')) throw new Error('Invalid native service executable contract.');
  if (release.serviceControlProtocol !== undefined && release.serviceControlProtocol !== 2) throw new Error('Unsupported native service control protocol.');
  return release;
}

/** Verify final shipped bytes, including signed native files; the package receipt binds this manifest. */
function verifyReleaseFiles(root, release, identify) {
  for (const [relative, expected] of Object.entries(release.files)) {
    const file = releaseFile(root, relative, release.layout);
    const actual = identify(file);
    if (actual.size !== expected.size || actual.sha256 !== expected.sha256) throw new Error(`Installed resource changed: ${relative}`);
  }
}

export function verifyInstalledRelease(root) {
  const release = readInstalledRelease(root);
  verifyReleaseFiles(root, release, installedFileIdentity);
  return release;
}

/** Verify the shipped inventory and bind all app bytes in one traversal. */
export function verifyApplicationRelease(app) {
  if (!fs.lstatSync(app).isDirectory()) throw new Error('Application must be a directory.');
  app = fs.realpathSync(app);
  const resources = path.join(app, 'Contents/Resources');
  const { release, sha256: manifestSha256 } = readInstalledReleaseIdentity(resources);
  const identities = new Map();
  const digest = inspectApplication(app, (file, identity) => identities.set(file, identity));
  verifyReleaseFiles(resources, release, file => {
    const identity = identities.get(file);
    if (!identity) throw new Error('Installed resource is outside the application tree: ' + file);
    return identity;
  });
  if (identities.get(path.join(resources, 'release.json'))?.sha256 !== manifestSha256) {
    throw new Error('Installed release manifest changed during package verification.');
  }
  return { release, digest, verification: installedApplicationVerification(app, digest, manifestSha256) };
}

const installedRuntimeKeys = ['MANDIBLE_RELEASE_ROOT', 'MANDIBLE_RUNTIME', 'MANDIBLE_SQLITE_LIBRARY', 'MANDIBLE_CADDY', 'MANDIBLE_CLI_DIR'];

export function installedRuntimeEnvironment(root, environment = process.env, release = readInstalledRelease(root)) {
  root = fs.realpathSync(root);
  const native = Object.fromEntries(Object.entries(release.native).map(([key, relative]) => [key, releaseFile(root, relative, release.layout)]));
  const result = { ...environment, MANDIBLE_RELEASE_ROOT: root, MANDIBLE_RUNTIME: native.bun,
    MANDIBLE_SQLITE_LIBRARY: native.sqlite, MANDIBLE_CADDY: native.caddy,
    MANDIBLE_CLI_DIR: path.join(root, 'cli'),
    MANDIBLE_INSTALLED_KEYS: installedRuntimeKeys.join(' '),
    PATH: [...new Set([path.dirname(native.bun), path.join(root, 'bin'), ...(environment.PATH ?? '').split(path.delimiter)])].join(path.delimiter),
  };
  delete result.MANDIBLE_SQLITE_LIBRARY_ARCHIVE;
  delete result.MANDIBLE_RUNTIME_ARCHIVE;
  return result;
}

/**
 * The environment for a process Mandible launches on someone's behalf, such as
 * an agent or a terminal. Mandible's own runtime selection stays behind: a
 * source checkout reads MANDIBLE_RELEASE_ROOT as selecting the installed
 * release. The public command directory stays on PATH; it locates its own
 * release. cli/api.sh mandible_leave_installed_runtime is the shell counterpart.
 */
export function leaveInstalledRuntime(environment = process.env) {
  const result = { ...environment };
  if (result.MANDIBLE_RUNTIME && result.PATH) {
    const natives = path.dirname(result.MANDIBLE_RUNTIME);
    result.PATH = result.PATH.split(path.delimiter).filter(entry => entry !== natives).join(path.delimiter);
  }
  for (const key of installedRuntimeKeys) delete result[key];
  delete result.MANDIBLE_INSTALLED_KEYS;
  return result;
}
