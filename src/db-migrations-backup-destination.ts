import fs from "node:fs";
import path from "node:path";
import type { Db } from "./db.js";
import type { Migration } from "./db-migrations.js";
import { getDefaultMetadataBackupPath, getLegacyMetadataBackupPath, resolveMetadataBackupPath } from "./ledger/backup.js";

/**
 * A stored `backup.destination` that resolves to the old cache default is a
 * leftover of that default, not a choice (issue 37d4cab): clear it so backups
 * follow the durable default, and carry the newer legacy file there. Any other
 * destination is untouched. The move runs last so a failure rolls the setting
 * back, and a rerun after a partial commit finds nothing left to move.
 */
function moveLegacyBackupDestination(db: Db): void {
  const stored = (db.prepare("SELECT value FROM settings WHERE key = 'backup.destination'").get() as { value: string } | undefined)?.value;
  const legacy = path.resolve(getLegacyMetadataBackupPath());
  if (stored === undefined || resolveMetadataBackupPath(stored) !== legacy) return;
  db.prepare("DELETE FROM settings WHERE key = 'backup.destination'").run();
  if (!fs.existsSync(legacy)) return;
  const durable = getDefaultMetadataBackupPath();
  if (fs.existsSync(durable) && fs.statSync(durable).mtimeMs >= fs.statSync(legacy).mtimeMs) return;
  fs.mkdirSync(path.dirname(durable), { recursive: true });
  fs.renameSync(legacy, durable);
}

export const BACKUP_DESTINATION_MIGRATION: Migration = {
  version: 300,
  name: "backup_destination_durable_default",
  statements: [],
  apply: moveLegacyBackupDestination,
};
