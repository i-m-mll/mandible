import { expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import SqliteDatabase from '../src/sqlite';
import { PRODUCTION_DB_PATH } from '../src/db';
import { getMandibleCacheDir } from '../src/platform-paths';
import { ConversationStructureCache } from '../src/conversations/structure-cache';
import { conversationStructureCachePath, settleConversationStructureCacheFiles } from '../src/conversations/structure-cache-path';
import { testRuntimeRoot } from './helpers/runtime-isolation';

function root(name: string): string {
  const dir = path.join(testRuntimeRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

it('puts the production cache under the disposable root and keeps other ledgers apart', () => {
  const production = conversationStructureCachePath(PRODUCTION_DB_PATH);
  expect(production.startsWith(getMandibleCacheDir() + path.sep)).toBe(true);
  expect(path.dirname(production)).not.toBe(path.dirname(PRODUCTION_DB_PATH));
  const dir = root('cache-location-rule');
  const first = conversationStructureCachePath(path.join(dir, 'a', 'mandible.db'));
  const second = conversationStructureCachePath(path.join(dir, 'b', 'mandible.db'));
  expect(first).not.toBe(second);
  expect(path.dirname(first)).toBe(path.join(dir, 'a'));
  const override = path.join(dir, 'preview', 'structure.db');
  expect(path.dirname(conversationStructureCachePath(PRODUCTION_DB_PATH, override))).toBe(path.dirname(override));
});

it('adopts a ledger-adjacent family, uncheckpointed WAL included, while its old writer holds it', () => {
  const dir = root('cache-location-adopt');
  const ledger = path.join(dir, 'mandible.db');
  const cacheDir = path.join(dir, 'cache', 'conversations');
  const legacy = conversationStructureCachePath(ledger);
  new ConversationStructureCache(undefined, { cachePath: legacy.replace(/\.v\d+$/, '') }).close();
  const oldWriter = new SqliteDatabase(legacy);
  oldWriter.pragma('wal_autocheckpoint = 0');
  oldWriter.prepare("INSERT INTO cache_meta(key, value) VALUES ('sentinel', 'kept')").run();
  try {
    settleConversationStructureCacheFiles(ledger, cacheDir);
    const adopted = fs.readdirSync(cacheDir).find(name => name.endsWith('.db'))!;
    expect(fs.readdirSync(dir).filter(name => name.includes('conversation-structure'))).toEqual([]);
    const cache = new ConversationStructureCache(undefined, { cachePath: path.join(cacheDir, adopted), readonly: true });
    cache.close();
    const reader = new SqliteDatabase(path.join(cacheDir, adopted), { readonly: true });
    expect(reader.prepare("SELECT value FROM cache_meta WHERE key = 'sentinel'").get()).toEqual({ value: 'kept' });
    reader.close();
  } finally {
    oldWriter.close();
  }
});

it('removes non-current families and transition receipts in both locations', () => {
  const dir = root('cache-location-obsolete');
  const ledger = path.join(dir, 'mandible.db');
  const cacheDir = path.join(dir, 'cache', 'conversations');
  fs.mkdirSync(cacheDir, { recursive: true });
  const keep = [ledger, `${ledger}-wal`, path.join(cacheDir, 'structure.v20.db'), path.join(cacheDir, 'structure.v20.db-wal'), path.join(cacheDir, 'prose-index.v1.db')];
  const drop = [path.join(cacheDir, 'structure.v19.db'), path.join(cacheDir, 'structure.v19.db-wal'),
    `${ledger}.conversation-structure.db.v18`, `${ledger}.conversation-structure.db.v19-shm`,
    `${ledger}.conversation-structure.db.v20.transition-v18.json`];
  for (const file of [...keep, ...drop]) fs.writeFileSync(file, '');
  settleConversationStructureCacheFiles(ledger, cacheDir);
  expect(keep.filter(file => !fs.existsSync(file))).toEqual([]);
  expect(drop.filter(file => fs.existsSync(file))).toEqual([]);
});
