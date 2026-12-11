import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import type SqliteDatabase from "./sqlite.js";

/**
 * Full online backups of a ledger, taken before a migration run or an ad hoc
 * repair and stored zstd-compressed, are kept for one week, then removed by the
 * generated-storage pass.
 */
export const LEDGER_BACKUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const LABEL = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME = /^before-([a-z0-9]+(?:-[a-z0-9]+)*)-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2}\.\d{3}Z)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.db\.zst$/;

/** Measured on a 1.82 GB ledger: level 2 adds 2.9 s for 4.1x; level 3 adds 4.7 s for 4.2x. */
const ZSTD_LEVEL = 2;

/** The backups of a ledger live in `backups/` beside it. */
export function ledgerBackupDirectory(ledger: string): string {
  return path.join(path.dirname(path.resolve(ledger)), "backups");
}

export function ledgerBackupFile(directory: string, label: string, at: Date): string {
  if (!LABEL.test(label)) throw new Error(`Backup label must be lowercase words joined by hyphens: ${label}`);
  const timestamp = at.toISOString().replaceAll(":", "-");
  return path.join(directory, `before-${label}-${timestamp}-${crypto.randomUUID()}.db.zst`);
}

/**
 * When the backup named `name` was taken, or null when the name is not exactly
 * one that `ledgerBackupFile` writes.
 */
export function ledgerBackupTime(name: string): number | null {
  const match = NAME.exec(name);
  if (!match) return null;
  const iso = `${match[2]}T${match[3]}:${match[4]}:${match[5]}`;
  const time = Date.parse(iso);
  return Number.isFinite(time) && new Date(time).toISOString() === iso ? time : null;
}

export interface LedgerBackup {
  /** The backup file, in the ledger's backups directory. */
  file: string;
  taken_at: string;
  /** The first storage pass after this instant removes the backup. */
  removed_after: string;
}

/** Take a consistent, compressed online backup of `db`, including its WAL, under the retained name for `label`. */
export function takeLedgerBackup(db: SqliteDatabase, label: string, at = new Date()): LedgerBackup {
  const directory = ledgerBackupDirectory(db.name);
  const file = ledgerBackupFile(directory, label, at);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  db.durableBackup(file, { zstdLevel: ZSTD_LEVEL });
  return {
    file,
    taken_at: at.toISOString(),
    removed_after: new Date(at.getTime() + LEDGER_BACKUP_RETENTION_MS).toISOString(),
  };
}

/**
 * Write a consistent, uncompressed online copy of `db`, including its WAL, to
 * `file`, replacing any file there. The copy is not retained: the caller owns it.
 */
export function writeLedgerCopy(db: SqliteDatabase, file: string, at = new Date()): { file: string; taken_at: string } {
  const destination = path.resolve(file);
  db.durableBackup(destination);
  return { file: destination, taken_at: at.toISOString() };
}

/** Decompress the backup `file` into a new database file at `destination`, which must not exist. */
export async function unpackLedgerBackup(file: string, destination: string): Promise<void> {
  const output = fs.createWriteStream(destination, { flags: "wx", mode: 0o600 });
  let created = false;
  output.once("open", () => { created = true; });
  try {
    await pipeline(fs.createReadStream(file, { highWaterMark: 1 << 20 }), zlib.createZstdDecompress(), output);
  } catch (error) {
    if (created) fs.rmSync(destination, { force: true });
    throw error;
  }
}
