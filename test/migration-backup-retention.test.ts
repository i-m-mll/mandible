import { describe, expect, it, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { runStorageSlice } from '../scripts/storage-pass.mjs';
import { migrationBackupStorage } from '../scripts/migration-backup-retention.mjs';
import { generatedStorage } from '../scripts/generated-storage.mjs';
import { migrationBackupFile } from '../src/migration-backups.ts';
import { installation } from './helpers/storage-installation.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-04T12:00:00.000Z');

afterEach(() => { vi.unstubAllEnvs(); });

/** A private home whose HOME and MANDIBLE_HOME point inside it, with the ledger's backups directory. */
function backups() {
  const setup = installation();
  vi.stubEnv('HOME', setup.home);
  vi.stubEnv('MANDIBLE_HOME', setup.home);
  const directory = path.join(setup.home, 'backups');
  fs.mkdirSync(directory);
  return { ...setup, directory };
}

function write(file: string, mtime = NOW) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'ledger');
  fs.utimesSync(file, new Date(mtime), new Date(mtime));
  return file;
}

function backup(directory: string, ageDays: number) {
  return write(migrationBackupFile(directory, 'request-row-values', new Date(NOW - ageDays * DAY)), NOW - 30 * DAY);
}

describe('automatic pre-migration backups', () => {
  it('are removed with their sidecars after a week; nothing else in the directory is touched', async () => {
    const { directory } = backups();
    const kept = backup(directory, 6);
    const expired = backup(directory, 8);
    const sidecars = ['-wal', '-shm', '-journal'].map(suffix => write(expired + suffix));
    const old = new Date(NOW - 30 * DAY).toISOString().replaceAll(':', '-');
    const foreign = [
      `pre-briefing-cleanup-${old}.db`,
      `pre-briefing-cleanup-${old}.db-wal`,
      'mandible-metadata.sql',
      `before-2bbb1e2b-recovery-${old}.evidence`,
      `${path.basename(expired, '.db')}.db.bak`,
      `c1ba883-rehearsal-kofBmY/${path.basename(migrationBackupFile(directory, 'request-row-values', new Date(NOW - 30 * DAY)))}`,
    ].map(name => write(path.join(directory, name), NOW - 30 * DAY));
    const writing = write(path.join(directory, '.mandible-snapshot-AbC123/snapshot.db'), NOW - 30 * DAY);

    const { rows, cursor } = await runStorageSlice([migrationBackupStorage(directory, { apply: true, now: () => NOW })], { until: Infinity });

    expect(cursor).toBeNull();
    expect(rows.map(({ file, action }: { file: string; action: string }) => [file, action]).sort())
      .toEqual([[expired, 'disposed'], [kept, 'retain']].sort());
    for (const file of [expired, ...sidecars]) expect(fs.existsSync(file)).toBe(false);
    for (const file of [kept, ...foreign, writing]) expect(fs.existsSync(file)).toBe(true);
  });

  it('are only reported without --apply', async () => {
    const { directory } = backups();
    const expired = backup(directory, 8);
    const { rows } = await runStorageSlice([migrationBackupStorage(directory, { now: () => NOW })], { until: Infinity });
    expect(rows.map(({ action }: { action: string }) => action)).toEqual(['dispose']);
    expect(fs.existsSync(expired)).toBe(true);
  });

  it('are removed only by the daemon\'s pass for the ledger it is given, never by acceptance\'s', async () => {
    const { db, options, directory } = backups();
    const expired = write(migrationBackupFile(directory, 'request-row-values', new Date(Date.now() - 8 * DAY)));
    const kept = write(migrationBackupFile(directory, 'request-row-values', new Date(Date.now() - 6 * DAY)));
    const pass = async (daemonPass: boolean) => {
      for (let cursor; cursor !== null;) ({ cursor } = await generatedStorage({ ...options, db, apply: true, daemonPass, cursor } as any));
      return [fs.existsSync(expired), fs.existsSync(kept)];
    };
    expect(await pass(false)).toEqual([true, true]);
    expect(await pass(true)).toEqual([false, true]);
  });
});
