import crypto from "node:crypto";
import path from "node:path";

/** Automatic pre-migration backups are kept for one week, then removed by the generated-storage pass. */
export const MIGRATION_BACKUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const LABEL = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME = /^before-([a-z0-9]+(?:-[a-z0-9]+)*)-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2}\.\d{3}Z)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.db$/;

/** Files SQLite may create beside a database once something opens it. */
export const MIGRATION_BACKUP_SIDECARS = ["-wal", "-shm", "-journal"] as const;

/** The pre-migration backups of a ledger live in `backups/` beside it. */
export function migrationBackupDirectory(ledger: string): string {
  return path.join(path.dirname(path.resolve(ledger)), "backups");
}

export function migrationBackupFile(directory: string, label: string, at: Date): string {
  if (!LABEL.test(label)) throw new Error(`Migration backup label must be lowercase words joined by hyphens: ${label}`);
  const timestamp = at.toISOString().replaceAll(":", "-");
  return path.join(directory, `before-${label}-${timestamp}-${crypto.randomUUID()}.db`);
}

/**
 * When the backup named `name` was taken, or null when the name is not exactly
 * one that `migrationBackupFile` writes.
 */
export function migrationBackupTime(name: string): number | null {
  const match = NAME.exec(name);
  if (!match) return null;
  const iso = `${match[2]}T${match[3]}:${match[4]}:${match[5]}`;
  const time = Date.parse(iso);
  return Number.isFinite(time) && new Date(time).toISOString() === iso ? time : null;
}
