import { BASELINE_SCHEMA_VERSION, createFreshSchemaBaseline } from "./db-baseline.js";
import { ISSUE_TAG_MIGRATIONS } from "./db-migrations-issue-tags.js";
import { REQUEST_RENAME_MIGRATIONS } from "./db-migrations-request-rename.js";
import type { Db } from "./db.js";
import { takeLedgerBackup } from "./ledger-backups.js";
import { normalizeTagSpelling, parseTag, type Tag } from "./tags/tag.js";

const SCHEMA_VERSION_KEY = "schema_version";

export interface Migration {
  version: number;
  name: string;
  statements: string[];
  /** SQLite cannot toggle foreign_keys from inside a transaction. */
  requires_foreign_keys_off?: boolean;
  /** Names the full online backup taken into `backups/` beside the ledger before the migration writes; see `src/ledger-backups.ts`. */
  backup?: string;
  /** Data transformation run after `statements`, in the same transaction. */
  apply?: (db: Db) => void;
}

function backupBeforeMigration(db: Db, label: string): void {
  if (db.name !== ":memory:") takeLedgerBackup(db, label);
}

/**
 * The oldest schema version this build can open.
 *
 * `src/db-baseline.ts` IS the schema: it is the single representation of the
 * head shape, applied verbatim to a fresh database. `MIGRATIONS` carries only
 * what landed after the floor was last raised, and moves a database at or above
 * the floor to that same head shape. A database below the floor is refused
 * loudly rather than migrated, because this build no longer carries the
 * statements that would move it forward.
 */
export const MINIMUM_SUPPORTED_SCHEMA_VERSION = 276;

export const MIGRATIONS: readonly Migration[] = [
  ...REQUEST_RENAME_MIGRATIONS,
  {
    version: 279,
    name: "trash_unfinished_removals",
    // An entry is `active` only once its removal completes; one whose branch
    // removal never completed is an unfinished removal for the trash GC pass to resume.
    statements: [
      `UPDATE trash_entries SET state = 'remove_failed'
        WHERE state = 'active' AND json_type(outcome_json, '$.branch_removed') IS NOT 'true'`,
    ],
  },
  {
    version: 280,
    name: "entity_tags",
    statements: [
      `CREATE TABLE entity_tags (
    entity_kind TEXT NOT NULL CHECK(entity_kind IN ('issue', 'artifact', 'briefing', 'request', 'conversation', 'reminder', 'space')),
    entity_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'mandible',
    created_at INTEGER NOT NULL,
    deleted_at INTEGER,
    PRIMARY KEY (entity_kind, entity_id, tag)
  )`,
      "CREATE INDEX idx_entity_tags_tag ON entity_tags(tag) WHERE deleted_at IS NULL",
      `CREATE TABLE tag_aliases (
    alias TEXT PRIMARY KEY,
    tag TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
    ],
  },
  ...ISSUE_TAG_MIGRATIONS,
  {
    version: 282,
    name: "conversation_tags_to_tag_store",
    backup: "conversation-tags-to-tag-store",
    apply: moveConversationTagsToStore,
    statements: [],
  },
];

/**
 * Copy each element of `conversations.tags` into `entity_tags` through
 * `parseTag`, then drop the column. An element that is not a valid tag (a
 * reserved field value or a grammar failure) is kept soft-deleted under its
 * normalized spelling, so nothing authored is lost.
 */
function moveConversationTagsToStore(db: Db): void {
  const aliases = new Map((db.prepare("SELECT alias, tag FROM tag_aliases").all() as Array<{ alias: string; tag: Tag }>)
    .map(({ alias, tag }) => [alias, tag]));
  const rows = db.prepare(`SELECT c.id, t.value AS tag, COALESCE(c.updated_at_ms, c.created_at_ms, ?) AS at
    FROM conversations c, json_each(c.tags) t WHERE t.type = 'text' ORDER BY c.id, t.key`).all(Date.now()) as Array<{ id: string; tag: string; at: number }>;
  const insert = db.prepare(`INSERT INTO entity_tags (entity_kind, entity_id, tag, source, created_at, deleted_at)
    VALUES ('conversation', ?, ?, 'mandible', ?, ?)
    ON CONFLICT(entity_kind, entity_id, tag) DO UPDATE SET deleted_at = CASE WHEN excluded.deleted_at IS NULL THEN NULL ELSE entity_tags.deleted_at END`);
  for (const row of rows) {
    const parsed = parseTag(row.tag, aliases);
    const tag = parsed.ok ? parsed.value : normalizeTagSpelling(row.tag);
    if (!tag) continue;
    insert.run(row.id, tag, row.at, parsed.ok ? null : row.at);
  }
  db.exec("ALTER TABLE conversations DROP COLUMN tags");
}

/**
 * Migration versions must be unique and form a contiguous ascending run
 * starting immediately above the supported floor, so `CURRENT_SCHEMA_VERSION`
 * is the only head and no version can be skipped or reused.
 */
export function assertMigrationSequence(
  migrations: readonly Migration[] = MIGRATIONS,
  floor: number = MINIMUM_SUPPORTED_SCHEMA_VERSION,
): void {
  const seen = new Map<number, string>();
  for (const migration of migrations) {
    const previous = seen.get(migration.version);
    if (previous) {
      throw new Error(
        `Duplicate migration version ${migration.version}: ${previous}, ${migration.name}`,
      );
    }
    seen.set(migration.version, migration.name);
  }
  const sorted = [...migrations].map((migration) => migration.version).sort((a, b) => a - b);
  for (let index = 0; index < sorted.length; index += 1) {
    const expected = floor + index + 1;
    if (sorted[index] !== expected) {
      throw new Error(
        `Migration versions must be contiguous above v${floor}: expected ${expected}, got ${sorted[index]}`,
      );
    }
  }
}

assertMigrationSequence();

export const CURRENT_SCHEMA_VERSION =
  MIGRATIONS.at(-1)?.version ?? MINIMUM_SUPPORTED_SCHEMA_VERSION;

/**
 * Raised when a database records a schema version this build cannot serve. Both
 * directions are refusals, not repairs: an older database needs statements this
 * build no longer carries, and a newer one was written by a build that knows
 * columns and tables this one does not.
 */
export class UnsupportedSchemaVersionError extends Error {
  constructor(readonly found: number, message: string) {
    super(message);
    this.name = "UnsupportedSchemaVersionError";
  }
}

function belowFloorMessage(found: number, dbPath: string): string {
  return [
    `Database schema v${found} is older than the minimum supported v${MINIMUM_SUPPORTED_SCHEMA_VERSION}`,
    `(this build serves v${CURRENT_SCHEMA_VERSION}).`,
    `Mandible no longer carries the migrations that upgrade a pre-v${MINIMUM_SUPPORTED_SCHEMA_VERSION} database.`,
    `Open ${dbPath} once with a Mandible build from before the v${MINIMUM_SUPPORTED_SCHEMA_VERSION} floor`,
    "to bring it to that version, or move it aside and let this build create a fresh database.",
  ].join(" ");
}

function aboveHeadMessage(found: number, dbPath: string): string {
  return [
    `Database schema v${found} is newer than the v${CURRENT_SCHEMA_VERSION} this build serves.`,
    `${dbPath} was written by a newer Mandible; running this build against it would`,
    "read and write a schema it does not know.",
    "Upgrade Mandible, or point MANDIBLE_DB at a database this build can serve.",
  ].join(" ");
}

function databasePath(db: Db): string {
  return db.name || "the database";
}

function isFreshDatabase(db: Db): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1")
    .get();
  return !row;
}

function getSchemaVersion(db: Db): number {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(SCHEMA_VERSION_KEY) as
    | { value: string }
    | undefined;
  if (!row) return 0;
  const version = Number(row.value);
  return Number.isFinite(version) ? version : 0;
}

/** Read the live schema window without applying migrations. Null denotes a fresh database. */
export function checkSchemaCompatibility(db: Db): number | null {
  if (isFreshDatabase(db)) return null;
  const found = getSchemaVersion(db);
  if (found < MINIMUM_SUPPORTED_SCHEMA_VERSION) {
    throw new UnsupportedSchemaVersionError(found, belowFloorMessage(found, databasePath(db)));
  }
  if (found > CURRENT_SCHEMA_VERSION) {
    throw new UnsupportedSchemaVersionError(found, aboveHeadMessage(found, databasePath(db)));
  }
  return found;
}

function applySchemaMigrations(db: Db, migrations: readonly Migration[]): void {
  if (migrations.length === 0) return;
  const setVersion = db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  let normal: Migration[] = [];
  const applyNormal = (): void => {
    if (normal.length === 0) return;
    const group = normal;
    normal = [];
    db.transaction(() => {
      for (const migration of group) if (migration.backup) backupBeforeMigration(db, migration.backup);
      for (const migration of group) {
        for (const statement of migration.statements) db.exec(statement);
        migration.apply?.(db);
        setVersion.run(SCHEMA_VERSION_KEY, String(migration.version));
      }
    })();
  };
  for (const migration of migrations) {
    if (!migration.requires_foreign_keys_off) {
      normal.push(migration);
      continue;
    }
    applyNormal();
    if (migration.backup) backupBeforeMigration(db, migration.backup);
    const baselineForeignKeyViolations = db.pragma("foreign_key_check") as Array<Record<string, unknown>>;
    const foreignKeysWereEnabled = Number(db.pragma("foreign_keys", { simple: true })) === 1;
    if (foreignKeysWereEnabled) db.pragma("foreign_keys = OFF");
    try {
      db.transaction(() => {
        for (const statement of migration.statements) db.exec(statement);
        migration.apply?.(db);
        const remainingViolations = db.pragma("foreign_key_check") as Array<Record<string, unknown>>;
        const baselineCounts = new Map<string, number>();
        for (const violation of baselineForeignKeyViolations) {
          const key = JSON.stringify(violation);
          baselineCounts.set(key, (baselineCounts.get(key) ?? 0) + 1);
        }
        const unexpected = remainingViolations.filter((violation) => {
          const key = JSON.stringify(violation);
          const count = baselineCounts.get(key) ?? 0;
          if (count === 0) return true;
          baselineCounts.set(key, count - 1);
          return false;
        });
        if (unexpected.length > 0) {
          throw new Error(`Migration v${migration.version} left foreign-key violations`);
        }
        setVersion.run(SCHEMA_VERSION_KEY, String(migration.version));
      })();
    } finally {
      if (foreignKeysWereEnabled) db.pragma("foreign_keys = ON");
    }
  }
  applyNormal();
}

/**
 * Move a supported database to `through` (head by default). Stopping short of
 * head exists so tests can build the database a migration starts from by the
 * same path production takes; a fresh database is only ever created at head.
 */
export function migrate(db: Db, through: number = CURRENT_SCHEMA_VERSION): void {
  assertMigrationSequence();
  if (BASELINE_SCHEMA_VERSION !== CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `Fresh schema baseline v${BASELINE_SCHEMA_VERSION} does not match migration head v${CURRENT_SCHEMA_VERSION}`,
    );
  }
  if (through < MINIMUM_SUPPORTED_SCHEMA_VERSION || through > CURRENT_SCHEMA_VERSION) {
    throw new Error(`Cannot migrate to v${through}: this build serves v${MINIMUM_SUPPORTED_SCHEMA_VERSION}-v${CURRENT_SCHEMA_VERSION}`);
  }

  const existingVersion = checkSchemaCompatibility(db);
  if (existingVersion === null) {
    if (through !== CURRENT_SCHEMA_VERSION) throw new Error(`A fresh database is created at head, not v${through}`);
    createFreshSchemaBaseline(db, CURRENT_SCHEMA_VERSION);
    return;
  }

  applySchemaMigrations(db, MIGRATIONS.filter((migration) => migration.version > existingVersion && migration.version <= through));
}
