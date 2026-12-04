import fs from 'node:fs';
import path from 'node:path';
import { LEDGER_BACKUP_RETENTION_MS, LEDGER_BACKUP_SIDECARS, ledgerBackupTime } from '../src/ledger-backups.ts';
import { failedRow } from './storage-pass.mjs';

/**
 * Ledger backups older than a week, whether a migration or `mandible db backup`
 * took them. Only regular files whose name is exactly one `ledgerBackupFile`
 * writes are entries; everything else in the directory is someone else's. A
 * backup is published under that name by hard-linking a finished, synced
 * snapshot from a dot-directory, so a backup still being written has no such name. Age is the time in the name:
 * the writer's clock at the start of the backup, which copying or touching the
 * file does not change.
 */
export function ledgerBackupStorage(directory, { apply = false, now = Date.now } = {}) {
  return { name: 'ledger-backups', entries: () => {
    if (!fs.existsSync(directory)) return [];
    return fs.readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && ledgerBackupTime(entry.name) !== null)
      .map(({ name }) => ({ key: name, reconcile: () => {
        const file = path.join(directory, name);
        const takenAt = ledgerBackupTime(name);
        const reason = `taken ${new Date(takenAt).toISOString()}`;
        if (now() - takenAt <= LEDGER_BACKUP_RETENTION_MS) return [{ file, action: 'retain', reason }];
        if (!apply) return [{ file, action: 'dispose', reason }];
        try {
          // The backup goes last, so that an interrupted removal leaves an entry for the next pass.
          for (const suffix of LEDGER_BACKUP_SIDECARS) fs.rmSync(file + suffix, { force: true });
          fs.rmSync(file, { force: true });
          return [{ file, action: 'disposed', reason }];
        } catch (error) { return [{ file, ...failedRow(error) }]; }
      } }));
  } };
}
