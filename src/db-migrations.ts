import { BASE_AUDIT_SHAPE_MIGRATIONS } from "./db-migrations-base-audit-shape.js";
import { BASELINE_SCHEMA_VERSION, createFreshSchemaBaseline, REQUEST_NARRATIVE_REVISIONS_TABLE, SESSION_WAKES_INDEX, SESSION_WAKES_TABLE } from "./db-baseline.js";
import { ISSUE_TAG_MIGRATIONS } from "./db-migrations-issue-tags.js";
import { REQUEST_RENAME_MIGRATIONS } from "./db-migrations-request-rename.js";
import { AGENDA_RULES_PINS_MIGRATION, AGENDAS_MIGRATION, SESSION_OVERVIEW_ITEMS_MIGRATION } from "./db-migrations-agendas.js";
import { AGENDA_SUBMISSION_NOTICES_MIGRATION, SIGNED_AGENDAS_MIGRATION } from "./db-migrations-agenda-delivery.js";
import { AGENT_DISPATCH_STARTERS_MIGRATION } from "./db-migrations-agent-dispatch.js";
import { BACKUP_DESTINATION_MIGRATION } from "./db-migrations-backup-destination.js";
import { PROTECTION_ANCHOR_MIGRATIONS } from "./db-migrations-protection-anchors.js";
import type { Db } from "./db.js";
import { takeLedgerBackup } from "./ledger-backups.js";
import { applyMaintenanceIssueRepair, planMaintenanceIssueRepair } from "./ledger/maintenance-issue-repair.js";
import { ISSUE_SEARCH_REBUILD_SQL, ISSUE_SEARCH_TABLE_SQL } from "./ledger/issue-search.js";
import { normalizeTagSpelling, parseTag, type Tag } from "./tags/tag.js";
import { WORK_UNIT_HOLDER_INDEXES } from "./work-unit-holders.js";

const SCHEMA_VERSION_KEY = "schema_version";

export interface Migration {
  version: number;
  name: string;
  statements: string[];
  /** SQLite cannot toggle foreign_keys from inside a transaction. */
  requires_foreign_keys_off?: boolean;
  /** A run that includes this migration first takes one full online backup into `backups/` beside the ledger; see `src/ledger-backups.ts`. */
  backup?: true;
  /** Data transformation run after `statements`, in the same transaction. */
  apply?: (db: Db) => void;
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

const ISSUES_V280_COLUMNS = ["id","short_id","project_id","title","body","work_notes","status","resolution","kind","priority","author_actor_id","author_actor_type","author_display","source","created_at","updated_at","closed_at","deleted_at","worker_status","author_user_id","evidence_method","evidence_id","remainder","remainder_set_at"].join(", ");

const BUNDLE_MEMBERS_V286_COLUMNS = "bundle_id, briefing_id, layout_position, entry_kind, subgroup_name, subgroup_position, created_at";

const MAINTENANCE_ISSUE_SCHEMA = [
  "CREATE UNIQUE INDEX idx_ledger_issues_project_maintenance ON ledger_issues(project_id) WHERE kind = 'maintenance' AND deleted_at IS NULL",
  "CREATE TRIGGER ledger_issues_maintenance_insert BEFORE INSERT ON ledger_issues WHEN NEW.kind = 'maintenance' AND NEW.status != 'open' BEGIN SELECT RAISE(ABORT, 'a maintenance issue stays open'); END",
  "CREATE TRIGGER ledger_issues_maintenance_update BEFORE UPDATE OF kind, status ON ledger_issues WHEN (OLD.kind = 'maintenance') != (NEW.kind = 'maintenance') OR (NEW.kind = 'maintenance' AND NEW.status != 'open') BEGIN SELECT RAISE(ABORT, 'a maintenance issue stays open and keeps its kind'); END",
];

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
    name: "issue_kind_annotation",
    backup: true,
    requires_foreign_keys_off: true,
    statements: [
      // Widening the kind CHECK rebuilds the table; rowids are kept for issue search.
      "PRAGMA legacy_alter_table = ON",
      "CREATE TABLE ledger_issues__v280 ( id TEXT PRIMARY KEY, short_id TEXT NOT NULL DEFAULT '', project_id TEXT NOT NULL REFERENCES ledger_projects(id) ON DELETE RESTRICT, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', work_notes TEXT NOT NULL DEFAULT '', status TEXT NOT NULL CHECK(status IN ('open','closed')), resolution TEXT CHECK(resolution IN ('delivered','duplicate','wontfix') OR resolution IS NULL), kind TEXT NOT NULL DEFAULT 'unknown' CHECK(kind IN ('bug','feature','maintenance','experiment','tracker','umbrella','annotation','unknown')), priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')), author_actor_id TEXT, author_actor_type TEXT NOT NULL DEFAULT 'external_adapter' CHECK(author_actor_type IN ('mandible_user','agent','system','external_adapter')), author_display TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'mandible' CHECK(source IN ('mandible','git_bug','request_queue','session','work_unit','import','system')), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER, deleted_at INTEGER , worker_status TEXT NOT NULL DEFAULT 'none' CHECK(worker_status IN ('none','in_progress','done','blocked','pivot-needed')), author_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT, evidence_method TEXT, evidence_id TEXT REFERENCES attribution_evidence(id) ON DELETE SET NULL, remainder TEXT CHECK(remainder IS NULL OR length(trim(remainder)) > 0), remainder_set_at INTEGER, CHECK((status = 'open' AND resolution IS NULL) OR (status = 'closed' AND resolution IS NOT NULL)))",
      `INSERT INTO ledger_issues__v280 (rowid, ${ISSUES_V280_COLUMNS}) SELECT rowid, ${ISSUES_V280_COLUMNS} FROM ledger_issues`,
      "DROP TABLE ledger_issues",
      "ALTER TABLE ledger_issues__v280 RENAME TO ledger_issues",
      "CREATE INDEX idx_ledger_issues_graph_summary ON ledger_issues(updated_at, created_at, id, short_id, project_id, title, status) WHERE deleted_at IS NULL",
      "CREATE INDEX idx_ledger_issues_project_summary ON ledger_issues(project_id, created_at, short_id, id, title, status, resolution, kind, priority, deleted_at)",
      "CREATE INDEX idx_ledger_issues_author_user ON ledger_issues(author_user_id) WHERE author_user_id IS NOT NULL",
      "CREATE INDEX idx_ledger_issues_kind ON ledger_issues(kind)",
      "CREATE UNIQUE INDEX idx_ledger_issues_project_short_id ON ledger_issues(project_id, short_id) WHERE short_id != ''",
      "CREATE INDEX idx_ledger_issues_project_status_updated ON ledger_issues(project_id, status, updated_at DESC)",
      "CREATE TRIGGER issue_search_issue_insert AFTER INSERT ON ledger_issues BEGIN INSERT INTO issue_search(rowid, title, body, comments) VALUES (NEW.rowid, NEW.title, NEW.body, ''); END",
      "CREATE TRIGGER issue_search_issue_update AFTER UPDATE OF title, body ON ledger_issues BEGIN UPDATE issue_search SET title = NEW.title, body = NEW.body WHERE rowid = NEW.rowid; END",
      "CREATE TRIGGER issue_search_issue_delete AFTER DELETE ON ledger_issues BEGIN DELETE FROM issue_search WHERE rowid = OLD.rowid; END",
      "PRAGMA legacy_alter_table = OFF",
      // An issue filed from interface notes carries them on its first comment.
      `UPDATE ledger_issues SET kind = 'annotation'
        WHERE kind = 'unknown'
          AND EXISTS (
            SELECT 1 FROM ledger_comments c JOIN interface_notes n ON n.comment_id = c.id
             WHERE c.issue_id = ledger_issues.id
               AND c.ordinal = (SELECT min(first.ordinal) FROM ledger_comments first
                                 WHERE first.issue_id = ledger_issues.id AND first.deleted_at IS NULL))`,
    ],
  },
  {
    version: 281,
    name: "one_maintenance_issue_per_project",
    backup: true,
    statements: [],
    // The schema rule holds only once the existing issues are repaired into it.
    apply: (db) => {
      applyMaintenanceIssueRepair(db, planMaintenanceIssueRepair(db));
      for (const statement of MAINTENANCE_ISSUE_SCHEMA) db.exec(statement);
    },
  },
  {
    version: 282,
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
    version: 284,
    name: "conversation_tags_to_tag_store",
    backup: true,
    apply: moveConversationTagsToStore,
    statements: [],
  },
  {
    version: 285,
    name: "merge_request_review_fields",
    // Legacy rows keep null fields: their commit_message is the whole stored Git message.
    statements: [
      "ALTER TABLE requests ADD COLUMN verification TEXT CHECK(verification IS NULL OR length(trim(verification)) > 0)",
      "ALTER TABLE requests ADD COLUMN caveats TEXT CHECK(caveats IS NULL OR (verification IS NOT NULL AND length(trim(caveats)) > 0))",
    ],
  },
  {
    version: 286,
    name: "briefing_members_are_briefings",
    backup: true,
    requires_foreign_keys_off: true,
    // A member row without a Briefing exists only where a tracked conversion was tried; it is dropped.
    statements: [
      "PRAGMA legacy_alter_table = ON",
      `CREATE TABLE briefing_bundle_members__v286 (
      bundle_id TEXT NOT NULL REFERENCES briefing_bundles(id) ON DELETE RESTRICT,
      briefing_id TEXT NOT NULL REFERENCES briefings(id) ON DELETE RESTRICT,
      layout_position INTEGER NOT NULL CHECK(layout_position >= 0),
      entry_kind TEXT NOT NULL CHECK(entry_kind IN ('briefing','subgroup')),
      subgroup_name TEXT,
      subgroup_position INTEGER NOT NULL CHECK(subgroup_position >= 0),
      created_at INTEGER NOT NULL,
      PRIMARY KEY(bundle_id, layout_position, subgroup_position),
      UNIQUE(bundle_id, briefing_id),
      CHECK((entry_kind = 'briefing' AND subgroup_name IS NULL AND subgroup_position = 0)
        OR (entry_kind = 'subgroup' AND subgroup_name IS NOT NULL AND trim(subgroup_name) != ''))
    )`,
      `INSERT INTO briefing_bundle_members__v286 (${BUNDLE_MEMBERS_V286_COLUMNS})
        SELECT ${BUNDLE_MEMBERS_V286_COLUMNS} FROM briefing_bundle_members WHERE briefing_id IS NOT NULL`,
      "DROP TABLE briefing_bundle_members",
      "ALTER TABLE briefing_bundle_members__v286 RENAME TO briefing_bundle_members",
      "CREATE INDEX idx_briefing_bundle_members_briefing ON briefing_bundle_members(briefing_id)",
      "PRAGMA legacy_alter_table = OFF",
      "ALTER TABLE briefing_group_dispositions DROP COLUMN tracked_snapshot_json",
      "ALTER TABLE briefing_group_review_dispositions DROP COLUMN tracked_snapshot_json",
    ],
  },
  SESSION_OVERVIEW_ITEMS_MIGRATION,
  {
    version: 288,
    name: "drop_briefing_request_group_snapshots",
    backup: true,
    statements: ["DROP TABLE briefing_request_group_snapshots"],
  },
  {
    version: 289,
    name: "request_effective_narrative",
    // An operator edit carries the narrative's quotes into a revised narrative; earlier rounds read theirs by digest.
    statements: [
      "ALTER TABLE requests ADD COLUMN effective_narrative TEXT CHECK(effective_narrative IS NULL OR merge_effective_head_sha IS NOT NULL)",
      REQUEST_NARRATIVE_REVISIONS_TABLE,
    ],
  },
  ...PROTECTION_ANCHOR_MIGRATIONS,
  {
    version: 291,
    name: "issue_search_prefix_indexes",
    // The triggers name the table, so they resume writing to the recreated one.
    statements: ["DROP TABLE issue_search", ISSUE_SEARCH_TABLE_SQL, ISSUE_SEARCH_REBUILD_SQL],
  },
  { version: 292, name: "work_unit_holder_indexes", statements: [...WORK_UNIT_HOLDER_INDEXES] },
  ...BASE_AUDIT_SHAPE_MIGRATIONS,
  {
    version: 294,
    name: "session_wakes_answered",
    // A wake records that the post was sent and, separately, when a turn answered it.
    statements: [
      "ALTER TABLE session_wakes RENAME TO session_wakes__v293",
      SESSION_WAKES_TABLE,
      `INSERT INTO session_wakes (id, provider, session_id, attempted_at, finished_at, outcome, error, answered_at)
        SELECT id, provider, session_id, attempted_at, finished_at, CASE outcome WHEN 'woken' THEN 'sent' ELSE outcome END, error, cleared_at
        FROM session_wakes__v293`,
      "DROP TABLE session_wakes__v293",
      SESSION_WAKES_INDEX,
    ],
  },
  AGENDAS_MIGRATION,
  AGENDA_RULES_PINS_MIGRATION,
  AGENDA_SUBMISSION_NOTICES_MIGRATION,
  SIGNED_AGENDAS_MIGRATION,
  AGENT_DISPATCH_STARTERS_MIGRATION,
  BACKUP_DESTINATION_MIGRATION,
  // Merge resolution no longer scans work units by ancestry, so nothing retires them from it (issue caaa817).
  { version: 301, name: "drop_work_unit_merge_scan_retirement", statements: ["ALTER TABLE work_units DROP COLUMN merge_scan_retired_at"] },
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
  if (db.name !== ":memory:" && migrations.some((migration) => migration.backup)) {
    takeLedgerBackup(db, `migration-v${getSchemaVersion(db)}-to-v${migrations.at(-1)!.version}`);
  }
  const setVersion = db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  let normal: Migration[] = [];
  const applyNormal = (): void => {
    if (normal.length === 0) return;
    const group = normal;
    normal = [];
    db.transaction(() => {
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
