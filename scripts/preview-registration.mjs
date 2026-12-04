import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import SqliteDatabase from '../src/sqlite.ts';
import { withInstallationGatewayLock } from './lifecycle-lock.mjs';
import { saveOwnedMetadata } from './owned-run.mjs';
import { isPortOpen } from './preview-port.mjs';
import { localCaPaths } from './local-ca-trust.mjs';

const fields = ['instance_id', 'installation_id', 'role', 'public_origin', 'backend_origin', 'backend_generation', 'effect_ceiling_json', 'writable_roots_json'];
const tuple = row => row ? Object.fromEntries(fields.map(key => [key, row[key]])) : null;
const originPort = origin => { try { return Number(new URL(origin).port) || null; } catch { return null; } };
/** How long every caller but the daemon's storage pass waits for the gateway lock. */
export const GATEWAY_WAIT_MS = 60_000;

/** The name the gateway serves a preview instance under. */
export const previewHost = instanceId => `${instanceId}.mandible.localhost`;

export function previewRegistration(env) {
  return { instance_id: env.MANDIBLE_INSTANCE_ID, installation_id: env.MANDIBLE_INSTALLATION_ID,
    role: 'preview', public_origin: env.MANDIBLE_PUBLIC_ORIGIN, backend_origin: `http://127.0.0.1:${env.MANDIBLE_PORT}`,
    backend_generation: env.MANDIBLE_BACKEND_GENERATION, effect_ceiling_json: env.MANDIBLE_ALLOWED_EFFECTS,
    writable_roots_json: env.MANDIBLE_WRITABLE_ROOTS };
}

/**
 * Remove a preview instance's registration, gateway block and binding, and then
 * the certificate and key the gateway stored for its host. The caller holds the
 * gateway lock, whose token is `token`, and the lifecycle lock of the instance's
 * root, so no other run can hold its registration. The pending binding outlives
 * the row until the gateway has reloaded, so a failed reload is repeated by the
 * next call. A row that cannot be deleted is an error, and its binding is retired.
 */
export async function discardPreviewRegistration({ home, instanceId, reload, token }) {
  const { authorityDir, storageRoot } = localCaPaths(home);
  const bindings = path.join(authorityDir, 'preview-bindings');
  const file = path.join(bindings, `${instanceId}.json`);
  const sessions = path.join(authorityDir, 'sessions.db');
  let row = null;
  if (fs.existsSync(sessions)) {
    const db = new SqliteDatabase(sessions, { readonly: true, fileMustExist: true });
    try { row = tuple(db.prepare('SELECT * FROM instance_registrations WHERE instance_id = ?').get(instanceId)); }
    finally { db.close(); }
  }
  if (row && row.role !== 'preview') throw new Error(`Registration ${instanceId} is not a preview; refusing to remove it`);
  if (row || fs.existsSync(file)) {
    fs.mkdirSync(bindings, { recursive: true });
    if (fs.lstatSync(bindings).isSymbolicLink()) throw new Error('Invalid preview registration custody path');
    if (row) {
      const db = new SqliteDatabase(sessions, { fileMustExist: true });
      let error;
      try { error = removeRegistration(db, row, file); }
      finally { db.close(); }
      if (error) throw error;
    } else saveOwnedMetadata(file, { registration: null, state: 'pending', desired: null });
    await reload(token);
    fs.rmSync(file);
  }
  // Caddy drops the host from its certificate cache before a reload returns, so it neither serves nor rewrites these.
  fs.rmSync(path.join(storageRoot, 'certificates', 'local', previewHost(instanceId)), { recursive: true, force: true });
}

/**
 * Delete the preview registration `row`, whose binding file is `file`, in its
 * own statement. The binding is pending from before the delete, so a crash
 * before the gateway reload leaves that reload to the next call; if the delete
 * fails the row still holds its host, and the binding is retired. Returns the
 * error of a failed delete, or null.
 */
function removeRegistration(db, row, file) {
  saveOwnedMetadata(file, { registration: row, state: 'pending', desired: null });
  try {
    db.prepare("DELETE FROM instance_registrations WHERE instance_id = ? AND role = 'preview'").run(row.instance_id);
    return null;
  } catch (error) {
    saveOwnedMetadata(file, { registration: row, state: 'retired', desired: null });
    return error;
  }
}

const PREVIEW_INSTANCE = /^preview-[0-9a-f]{16}$/;
const entries = directory => fs.existsSync(directory) ? fs.readdirSync(directory) : [];

/**
 * The preview registrations, bindings and certificate directories of instances
 * not in `live`. Only a `preview-` instance with role `preview`, or a host that
 * `previewHost` produces, is a candidate: the `main` registration, other hosts
 * and the gateway's authority under `pki/` never are.
 */
export function orphanRegistrations({ home, live }) {
  const { authorityDir, storageRoot } = localCaPaths(home);
  const orphan = id => PREVIEW_INSTANCE.test(id) && !live.has(id);
  const sessions = path.join(authorityDir, 'sessions.db');
  let rows = [];
  if (fs.existsSync(sessions)) {
    const db = new SqliteDatabase(sessions, { readonly: true, fileMustExist: true });
    try { rows = db.prepare("SELECT * FROM instance_registrations WHERE role = 'preview'").all().map(tuple).filter(row => orphan(row.instance_id)); }
    finally { db.close(); }
  }
  const bindings = path.join(authorityDir, 'preview-bindings');
  const certificates = path.join(storageRoot, 'certificates', 'local');
  return {
    sessions, rows, bindings,
    bindingFiles: entries(bindings).filter(name => name.endsWith('.json') && orphan(name.slice(0, -'.json'.length))).map(name => path.join(bindings, name)),
    certificates: entries(certificates).filter(host => host.endsWith('.mandible.localhost') && orphan(host.slice(0, -'.mandible.localhost'.length)))
      .map(host => path.join(certificates, host)),
  };
}

/**
 * Remove `orphanRegistrations`, reloading the gateway at most once. The caller
 * holds the gateway lock, whose token is `token`, and the lock-namespace guard
 * of the previews cache, under which `live` was read. As in
 * `discardPreviewRegistration`, each removed row leaves a pending binding until
 * the reload has succeeded, so a failed reload is repeated by the next pass.
 * Each row is deleted on its own, so one that cannot be deleted keeps only its
 * own binding and certificate directory, and is listed in `failed` with its
 * error. Returns how many of each were removed.
 */
export async function discardOrphanRegistrations({ home, live, reload, token }) {
  const found = orphanRegistrations({ home, live });
  if (fs.lstatSync(found.bindings, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Invalid preview registration custody path');
  const pending = found.bindingFiles.some(file => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')).state !== 'retired'; } catch { return true; }
  });
  const bindingFile = instanceId => path.join(found.bindings, `${instanceId}.json`);
  const failed = [];
  if (found.rows.length) {
    fs.mkdirSync(found.bindings, { recursive: true });
    const db = new SqliteDatabase(found.sessions, { fileMustExist: true });
    try {
      for (const row of found.rows) {
        const error = removeRegistration(db, row, bindingFile(row.instance_id));
        if (error) failed.push({ instanceId: row.instance_id, error });
      }
    } finally { db.close(); }
  }
  const held = new Set(failed.map(({ instanceId }) => instanceId));
  const bindingFiles = new Set([...found.bindingFiles, ...found.rows.map(row => bindingFile(row.instance_id))]);
  const removed = found.rows.length - failed.length;
  const reloaded = removed > 0 || pending;
  if (reloaded) await reload(token);
  for (const file of bindingFiles) fs.rmSync(file, { force: true });
  // Caddy drops a host from its certificate cache before a reload returns, so it neither serves nor rewrites these.
  const certificates = found.certificates.filter(directory => !held.has(path.basename(directory).slice(0, -'.mandible.localhost'.length)));
  for (const directory of certificates) fs.rmSync(directory, { recursive: true, force: true });
  return { registrations: removed, bindings: bindingFiles.size, certificates: certificates.length, reloaded, failed };
}

export async function reconcilePreviewRegistration(options) {
  return withInstallationGatewayLock(options.home, token => reconcilePreviewRegistrationLocked(options, token), { waitMs: GATEWAY_WAIT_MS });
}

/**
 * Claim the first of `ports` that no registration uses and nothing accepts
 * connections on, by registering it: the registration row is the claim. Runs
 * under the installation gateway lock, so concurrent launches see each other's
 * rows. `intend(port)` records the run's registration intent and returns it.
 */
export async function claimPreviewRegistration({ home, runId, ports, intend, reload }) {
  return withInstallationGatewayLock(home, async token => {
    const db = new SqliteDatabase(path.join(home, 'config', 'local-sessions', 'sessions.db'), { readonly: true, fileMustExist: true });
    let registered;
    try { registered = new Set(db.prepare('SELECT backend_origin FROM instance_registrations').all().map(row => originPort(row.backend_origin))); }
    finally { db.close(); }
    for (const port of ports) {
      if (registered.has(port) || await isPortOpen(port)) continue;
      const registration = await intend(port);
      return { port, registration, binding: await reconcilePreviewRegistrationLocked({ home, runId, expected: null, desired: registration, reload }, token) };
    }
    throw new Error(`No preview backend port is free: ${ports.length === 1 ? ports[0] : `${ports[0]}-${ports.at(-1)}`} is registered or in use`);
  }, { waitMs: GATEWAY_WAIT_MS });
}

async function reconcilePreviewRegistrationLocked({ home, runId, expected, desired, reload }, token) {
  const target = desired ?? expected;
  if (!target || target.role !== 'preview' || !runId) throw new Error('Exact owned preview registration required');
  const authority = path.join(home, 'config', 'local-sessions');
  if (fs.readFileSync(path.join(home, 'config', 'client-auth', 'authority-id'), 'utf8').trim() !== target.installation_id) throw new Error('Preview installation authority changed');
  const bindings = path.join(authority, 'preview-bindings');
  fs.mkdirSync(bindings, { recursive: true });
  if (fs.lstatSync(bindings).isSymbolicLink() || !/^preview-[a-f0-9]+$/.test(target.instance_id)) throw new Error('Invalid preview registration custody path');
  const file = path.join(bindings, `${target.instance_id}.json`);
  const binding = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  const db = new SqliteDatabase(path.join(authority, 'sessions.db'), { fileMustExist: true });
  try {
    db.transaction(() => {
      const current = tuple(db.prepare('SELECT * FROM instance_registrations WHERE instance_id = ?').get(target.instance_id));
      if (binding && binding.runId !== runId && (binding.state !== 'retired' || current)) throw new Error('Preview registration is held by another run');
      if (current && (!binding || binding.runId !== runId)) throw new Error('Preview registration lacks this run acquisition binding');
      if (!isDeepStrictEqual(current, tuple(expected)) && !isDeepStrictEqual(current, tuple(desired))) throw new Error('Preview registration identity changed; refusing mutation');
      const port = desired && originPort(desired.backend_origin);
      const holder = port && db.prepare('SELECT instance_id, backend_origin FROM instance_registrations WHERE instance_id != ?').all(desired.instance_id)
        .find(row => originPort(row.backend_origin) === port);
      if (holder) throw new Error(`Preview backend port ${port} is registered to ${holder.instance_id}; refusing registration`);
      if (binding?.runId === runId && !(binding.state === 'retired' && current === null)
        && ![expected, desired].some(row => isDeepStrictEqual(tuple(row), binding.registration))) throw new Error('Preview registration custody changed');
      saveOwnedMetadata(file, { runId, registration: tuple(desired ?? expected), state: 'pending', desired: tuple(desired) });
      if (!desired) db.prepare('DELETE FROM instance_registrations WHERE instance_id = ?').run(target.instance_id);
      else db.prepare(`INSERT INTO instance_registrations (${fields.join(', ')}, updated_at)
        VALUES (${fields.map(() => '?').join(', ')}, ?) ON CONFLICT(instance_id) DO UPDATE SET
        ${fields.filter(key => key !== 'instance_id').map(key => `${key}=excluded.${key}`).join(', ')}, updated_at=excluded.updated_at`)
        .run(...fields.map(key => desired[key]), Date.now());
    })();
  } finally { db.close(); }
  await reload(token);
  const result = { runId, registration: tuple(desired ?? expected), state: desired ? 'registered' : 'retired', reconciledAt: new Date().toISOString() };
  saveOwnedMetadata(file, result);
  return result;
}
