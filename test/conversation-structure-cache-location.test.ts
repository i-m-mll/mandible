import { expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { PRODUCTION_DB_PATH } from '../src/db';
import { getMandibleCacheDir } from '../src/platform-paths';
import { CONVERSATION_STRUCTURE_CACHE_VERSION, conversationStructureCachePath, settleConversationStructureCacheFiles } from '../src/conversations/structure-cache-path';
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

it('removes non-current families and transition receipts in both locations', () => {
  const dir = root('cache-location-obsolete');
  const ledger = path.join(dir, 'mandible.db');
  const cacheDir = path.join(dir, 'cache', 'conversations');
  fs.mkdirSync(cacheDir, { recursive: true });
  const current = CONVERSATION_STRUCTURE_CACHE_VERSION, previous = current - 1;
  const keep = [ledger, `${ledger}-wal`, path.join(cacheDir, `structure.v${current}.db`), path.join(cacheDir, `structure.v${current}.db-wal`), path.join(cacheDir, 'prose-index.v1.db')];
  const drop = [path.join(cacheDir, `structure.v${previous}.db`), path.join(cacheDir, `structure.v${previous}.db-wal`),
    `${ledger}.conversation-structure.db.v${previous}`, `${ledger}.conversation-structure.db.v${current}-shm`,
    `${ledger}.conversation-structure.db.v20.transition-v18.json`];
  for (const file of [...keep, ...drop]) fs.writeFileSync(file, '');
  settleConversationStructureCacheFiles(ledger, cacheDir);
  expect(keep.filter(file => !fs.existsSync(file))).toEqual([]);
  expect(drop.filter(file => fs.existsSync(file))).toEqual([]);
});
