import type { Db } from "../db.js";

/**
 * A conversation's current transcript path is the one alias of its source
 * marked current; every other alias is a further path. The alias table's
 * unique `path` gives each path one conversation, and its partial unique index
 * gives each source at most one current path. A conversation with no current
 * alias (a creation shell, or one whose path another conversation took) has
 * no current path.
 */
export const CONVERSATION_CURRENT_PATH_SCHEMA_SQL: readonly string[] = [
  "ALTER TABLE conversation_source_aliases ADD COLUMN is_current INTEGER NOT NULL DEFAULT 0 CHECK(is_current IN (0, 1))",
  "CREATE UNIQUE INDEX idx_conversation_source_aliases_current ON conversation_source_aliases(source_id) WHERE is_current = 1",
  `CREATE VIEW conversation_current_paths AS
    SELECT source.conversation_id, alias.source_id, alias.id AS alias_id, alias.path, alias.availability
      FROM conversation_source_aliases alias
      JOIN conversation_sources source ON source.id = alias.source_id
     WHERE alias.is_current = 1`,
];

/** Retires `conversations.source_path`, which the current alias replaces. */
export const CONVERSATION_SOURCE_PATH_RETIREMENT_SQL: readonly string[] = [
  "DROP INDEX idx_conv_source_path",
  "DROP INDEX idx_conv_sidebar",
  `CREATE INDEX idx_conv_sidebar ON conversations(started_at, id, source, starred, block_count, project_path, cwd, title)
    WHERE parent_conversation_id IS NULL`,
  "ALTER TABLE conversations DROP COLUMN source_path",
];

/** Marks each source's alias at its conversation's `source_path` current, before that column is dropped. */
export const CONVERSATION_CURRENT_PATH_BACKFILL_SQL = `UPDATE conversation_source_aliases SET is_current = 1
  WHERE id IN (SELECT alias.id FROM conversations c
    JOIN conversation_sources source ON source.conversation_id = c.id AND source.provider = c.source
    JOIN conversation_source_aliases alias ON alias.source_id = source.id AND alias.path = c.source_path)`;

/**
 * SQL for `row`'s current path, null when it has none. A scalar subquery, not a
 * `LEFT JOIN` of the view: SQLite materializes a joined view on the right of a
 * `LEFT JOIN` instead of searching it by index.
 */
export function currentPathSql(row: string): string {
  return `(SELECT current_path.path FROM conversation_current_paths current_path WHERE current_path.conversation_id = ${row}.id)`;
}

/**
 * Every conversation's current path, by conversation id, from one table scan
 * each of sources and aliases. Searching either by its text key, row by row,
 * costs several times as much as reading both whole.
 */
export function allCurrentConversationPaths(db: Db): Map<string, string> {
  const conversationOf = new Map((db.prepare("SELECT id, conversation_id FROM conversation_sources").all() as
    Array<{ id: string; conversation_id: string }>).map((row) => [row.id, row.conversation_id]));
  const paths = new Map<string, string>();
  for (const alias of db.prepare("SELECT source_id, path FROM conversation_source_aliases NOT INDEXED WHERE is_current = 1").all() as
    Array<{ source_id: string; path: string }>) {
    paths.set(conversationOf.get(alias.source_id)!, alias.path);
  }
  return paths;
}

/** The conversation whose current path is `filePath`; the alias table admits at most one. */
export function conversationAtCurrentPath(db: Db, filePath: string): string | null {
  const row = db.prepare("SELECT conversation_id FROM conversation_current_paths WHERE path = ?").get(filePath) as
    | { conversation_id: string } | undefined;
  return row?.conversation_id ?? null;
}

const currentPathStatements = new WeakMap<Db, ReturnType<Db["prepare"]>>();

/** The current path of `conversationId`, or null when it has none. Response mapping calls this once per row. */
export function currentConversationPath(db: Db, conversationId: string): string | null {
  let statement = currentPathStatements.get(db);
  if (!statement) {
    statement = db.prepare("SELECT path FROM conversation_current_paths WHERE conversation_id = ?");
    currentPathStatements.set(db, statement);
  }
  const row = statement.get(conversationId) as { path: string } | undefined;
  return row?.path ?? null;
}

/**
 * SQL for an alias upsert's `ON CONFLICT(path) DO UPDATE`: a path that changes
 * source arrives as a further path, so it never gives its new source a second
 * current alias.
 */
export const MOVED_ALIAS_IS_FURTHER_SQL =
  "is_current = CASE WHEN conversation_source_aliases.source_id = excluded.source_id THEN conversation_source_aliases.is_current ELSE 0 END";

/**
 * Make the alias of `sourceId` at `filePath` its current path. The previous
 * current alias becomes a further path first, so the partial unique index
 * never sees two.
 */
export function setCurrentPath(db: Db, sourceId: string, filePath: string): void {
  db.prepare("UPDATE conversation_source_aliases SET is_current = 0 WHERE source_id = ? AND is_current = 1 AND path != ?")
    .run(sourceId, filePath);
  const marked = db.prepare("UPDATE conversation_source_aliases SET is_current = 1 WHERE path = ? AND source_id = ?")
    .run(filePath, sourceId);
  if (marked.changes !== 1) throw new Error(`source ${sourceId} has no alias at ${filePath}`);
}
