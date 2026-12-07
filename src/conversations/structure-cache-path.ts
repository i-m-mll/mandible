import fs from "node:fs";
import path from "node:path";

import { resolvesToProductionDbPath } from "../../cli/production-db-guard.cjs";
import { getMandibleCacheDir } from "../platform-paths.js";

export const CONVERSATION_STRUCTURE_CACHE_VERSION = 20;

const SQLITE_SIDECARS = ["-wal", "-shm", "-journal"] as const;

/** Where the production ledger's derived conversation files live. */
export function conversationCacheDir(): string {
  return path.join(getMandibleCacheDir(), "conversations");
}

/**
 * The cache directory of a ledger whose derived files live under the
 * disposable root, or null when its cache sits beside the ledger.
 * Only the production ledger moves: any other ledger's directory is its
 * instance's private root, which keeps distinct ledgers on distinct files.
 */
export function cacheRootedLedgerDir(ledgerPath: string, override?: string): string | null {
  if (override?.trim() || !ledgerPath || ledgerPath === ":memory:") return null;
  return resolvesToProductionDbPath(ledgerPath) ? conversationCacheDir() : null;
}

function structureCacheFile(dir: string, version: number): string {
  return path.join(dir, `structure.v${version}.db`);
}

function ledgerAdjacentBase(ledgerPath: string): string {
  return `${path.resolve(ledgerPath)}.conversation-structure.db`;
}

/** Physical cache names include the schema, so opening never migrates another writer's cache. */
export function conversationStructureCachePath(ledgerPath: string, override?: string): string {
  if (override === ":memory:" || (!override && ledgerPath === ":memory:")) return ":memory:";
  if (!ledgerPath && !override) throw new Error("conversation structure cache requires an owning ledger");
  const dir = cacheRootedLedgerDir(ledgerPath, override);
  if (dir) return structureCacheFile(dir, CONVERSATION_STRUCTURE_CACHE_VERSION);
  const base = override?.trim() || ledgerAdjacentBase(ledgerPath);
  return `${path.resolve(base)}.v${CONVERSATION_STRUCTURE_CACHE_VERSION}`;
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function unlinkIfPresent(file: string): void {
  try { fs.unlinkSync(file); } catch (error) { if (errno(error) !== "ENOENT") throw error; }
}

/**
 * Moves the ledger-adjacent v20 family into `dir` when `dir` has none yet.
 * Sidecars move before the main file, so the main file's arrival marks a
 * complete adoption; a main file without its WAL is still consistent as of its
 * last checkpoint. Across volumes nothing moves, and the obsolete-family sweep
 * drops the legacy files: the cache is rebuildable.
 */
function adoptLedgerAdjacentCache(ledgerPath: string, dir: string): void {
  const target = structureCacheFile(dir, CONVERSATION_STRUCTURE_CACHE_VERSION);
  const legacy = `${ledgerAdjacentBase(ledgerPath)}.v${CONVERSATION_STRUCTURE_CACHE_VERSION}`;
  if (fs.existsSync(target) || !fs.existsSync(legacy)) return;
  for (const suffix of SQLITE_SIDECARS) unlinkIfPresent(target + suffix);
  for (const suffix of [...SQLITE_SIDECARS, ""]) {
    try { fs.renameSync(legacy + suffix, target + suffix); }
    catch (error) {
      if (errno(error) === "EXDEV") return;
      if (errno(error) !== "ENOENT") throw error;
    }
  }
}

function removeObsoleteFamilies(ledgerPath: string, dir: string): void {
  const current = new RegExp(`^structure\\.v${CONVERSATION_STRUCTURE_CACHE_VERSION}\\.db(-wal|-shm|-journal)?$`);
  for (const name of fs.readdirSync(dir)) {
    if (/^structure\.v\d+\.db(-wal|-shm|-journal)?$/.test(name) && !current.test(name)) unlinkIfPresent(path.join(dir, name));
  }
  const ledgerDir = path.dirname(path.resolve(ledgerPath));
  const prefix = `${path.basename(ledgerAdjacentBase(ledgerPath))}.v`;
  for (const name of fs.readdirSync(ledgerDir)) {
    if (name.startsWith(prefix) && /^\d+(-wal|-shm|-journal|\.transition-v\d+\.json)?$/.test(name.slice(prefix.length))) {
      unlinkIfPresent(path.join(ledgerDir, name));
    }
  }
}

/**
 * Brings a cache-rooted ledger's structure cache files to the current layout
 * before the writer opens them: adopts the ledger-adjacent v20 family without a
 * rebuild, then unlinks every family that is not the current one.
 * Delete the adoption step with the next format bump, when the ledger-adjacent
 * location can only hold obsolete versions.
 */
export function settleConversationStructureCacheFiles(ledgerPath: string, dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  adoptLedgerAdjacentCache(ledgerPath, dir);
  removeObsoleteFamilies(ledgerPath, dir);
}
