import { afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from '../../src/sqlite.ts';
import { createMigratedDb } from './ledger-fixtures.js';

const homes: string[] = [];
const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

/** A private home with its ledger and cache, removed after the test. */
export function installation() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mandible-storage-process-')));
  homes.push(home);
  const file = path.join(home, 'db');
  const db = createMigratedDb({ path: file });
  databases.push(db);
  return { home, db, options: { home, cache: path.join(home, 'cache'), db: file } };
}
