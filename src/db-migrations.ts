import { TRACKED_BRIEFING_MEMBER_MIGRATION_SQL, TRACKED_BRIEFING_REVIEW_SCHEMA_SQL } from "./feedback/schema.js";
import { ANTIGRAVITY_PROVIDER_MIGRATION_SQL } from "./antigravity-provider-schema.js";
import { convertSpaceDocuments } from "./spaces/migrate-document.js";
import { REQUEST_REVIEW_DRAFT_SCHEMA_SQL } from "./feedback/request-draft-schema.js";
import { STANDING_REVIEW_ROUND_MIGRATION_SQL, REQUEST_REVIEW_ROUND_MIGRATION_SQL, REVIEW_ROUND_MIGRATION_SQL, REVIEW_THREAD_SCHEMA_SQL, REVIEW_SUBMISSION_ATTESTATION_SCHEMA_SQL } from "./feedback/review-schema.js";
import { exactAgentRef } from "./ambient-provider-identity.js";
import { GLOBAL_GRANT_SCHEMA_SQL, GLOBAL_GRANT_INDEX_SQL } from "./permissions/schema.js";
import { INTERFACE_NOTE_EMBED_GRANTS_SQL } from "./interface-notes/schema.js";
import { HISTORICAL_PROJECT_ROOTS_SCHEMA_SQL } from "./ledger/historical-root-schema.js";
import { MESSAGE_BODY_MIGRATION_SQL, NOTICE_MESSAGE_SQL, NOTICE_REVIEW_SUBMISSION_SQL, NOTIFICATIONS_BASIS_MIGRATION_SQL, NOTIFICATIONS_V236_SQL, SESSION_WAKES_SCHEMA_SQL } from "./notices/schema.js";
import { RESPONSIBILITY_SCHEMA_SQL } from "./responsibility-schema.js";
import { migrateLocalAuthorizationEvidence } from "./local-authorization-migration.js";
import { WORK_UNIT_ASSIGNMENT_SCHEMA_SQL, seedLegacyAssignmentTargets, EXACT_AGENT_WORK_UNIT_SCHEMA_SQL, recoverHistoricalExactAssignments } from "./work-unit-assignment-schema.js";
import { CHILD_RETENTION_SCHEMA_SQL } from "./conversations/retention-schema.js";
import { AUTH_GO_LIVE_SUPERSESSIONS_TABLE_SQL, AUTH_HOOK_EXECUTIONS_TABLE_SQL, AUTH_HOOK_EXECUTIONS_INDEX_SQL } from './auth-hook-schema.js';
import { AUTH_REQUEST_ACTIONS_ORIGIN_MIGRATION_SQL, LEDGER_ORIGIN_SCHEMA_SQL, MANAGED_SESSION_ORIGIN_INDEX_SQL, ledgerOriginColumnSql } from "./ledger-origin-schema.js";
import { AUTH_REQUEST_ACTIONS_REBUILD_SQL } from "./auth-actions-schema.js";
import { SPACE_PUBLICATION_AUTH_SCHEMA_SQL } from "./spaces/publication-auth-schema.js";
import { SPACE_PUBLICATION_SCHEMA_SQL } from "./spaces/publication-schema.js";
import { artifactDescriptiveMetadataJson } from "./artifact-metadata.js";
import { CONVERSATION_RUNTIME_SCHEMA_SQL } from "./conversation-control/runtime-schema.js";
import { CONVERSATION_IDENTITY_V209_SCHEMA_SQL, CONVERSATION_RETIRED_ROW_SCHEMA_SQL, validateConversationIdentitySchema } from './conversations/identity.js';
import { repairConversationIdentities } from './conversations/identity-repair.js';
import { CONVERSATION_CURRENT_PATH_BACKFILL_SQL, CONVERSATION_CURRENT_PATH_SCHEMA_SQL, CONVERSATION_SOURCE_PATH_RETIREMENT_SQL } from './conversations/current-path.js';
import { ARTIFACT_CUSTODY_MIGRATION_SQL, ARTIFACT_CUSTODY_TRIGGERS_SQL } from './artifact-custody-schema.js';
import { ARTIFACT_SOURCE_SCHEMA_SQL, ARTIFACT_SOURCE_BACKFILL_SQL } from './artifact-source-schema.js';
import {
  AUTH_PROTECTED_ROOT_DIRTY_ACTION_COLUMN_SQL,
  AUTH_LIFECYCLE_AUTHORITY_PATHS,
  AUTH_LIFECYCLE_AUTHORITY_PATHS_V212,
  AUTH_LIFECYCLE_AUTHORITY_PATHS_V242,
  AUTH_REQUEST_LIFECYCLE_EVENTS_SCHEMA_SQL,
  authRequestLifecycleEventsSchemaSql,
  WORKER_THREAD_ARCHIVES_SCHEMA_SQL,
  BASELINE_SCHEMA_VERSION,
  FROZEN_REQUEST_REVIEW_COLUMNS_SQL,
  AUTH_APPROVAL_REQUIRED_COLUMN_SQL,
  AUTH_PREREQUISITE_SCHEMA_SQL,
  SESSION_EXECUTION_SCHEMA_SQL,
  LEDGER_SESSION_ISSUE_LINKS_SCHEMA_SQL,
  WORK_UNIT_CUSTODY_EVENTS_SCHEMA_SQL,
  CONVERSATION_DECLARED_PARENT_SQL,
  CONVERSATION_OPENING_LINEAGE_SQL,
  CONVERSATION_SIDEBAR_INDEX_SQL,
  PROJECT_ISSUE_READ_INDEX_SQL,
  LEDGER_ISSUE_RELATIONSHIP_SOURCES_SCHEMA_SQL,
  LANDED_ISSUE_ACCOUNTING_COLUMNS_SQL,
  ARTIFACT_BLOB_CONTENT_HASH_INDEX_SQL,
  AUTH_REQUEST_HISTORY_INDEX_SQL,
  GRAPH_READ_INDEX_SQL,
  ISSUE_EVENT_READ_INDEX_SQL,
  createFreshSchemaBaseline,
  USER_SETTINGS_SCHEMA_SQL,
  SUBAGENT_SPAWN_TASKS_SCHEMA_SQL,
  CONVERSATION_EFFORT_COLUMN_SQL,
  CONVERSATION_FORK_ORIGIN_COLUMN_SQL,
  RETIRE_CONSOLE_PINS_SQL,
} from "./db-baseline.js";
import type { Db } from "./db.js";
import { AUTH_SNAPSHOT_SHAPE_V212, AUTH_SNAPSHOT_SHAPE_V221, AUTH_SNAPSHOT_SHAPE_V238, AUTH_SNAPSHOT_SHAPE_V240, authRequestSnapshot } from "./auth-request-snapshot.js";
import crypto, { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { CONVERSATION_CONTROL_SCHEMA_V163_SQL, CONVERSATION_CONTROL_PENDING_IDENTITY_MIGRATION_SQL, CONVERSATION_CONTROL_KNOWN_OWNERSHIP_MIGRATION_SQL } from "./conversation-control/schema.js";
import {
  CONVERSATION_SPAWN_SCHEMA_SQL,
  CONVERSATION_SPAWN_SCHEMA_V2_SQL,
  CONVERSATION_SPAWN_SCHEMA_V1_SQL,
} from "./conversation-spawn/schema.js";
import {
  BRIEFING_COMPOSER_SCHEMA_V165_SQL,
  BRIEFING_COMPOSER_SCHEMA_V171_SQL,
  BRIEFING_DESTINATION_MUTATION_SCHEMA_SQL,
  BRIEFING_GROUP_REVIEW_SCHEMA_V167_SQL,
  BRIEFING_GROUP_SCHEMA_SQL,
  REQUEST_NARRATIVE_MIGRATION_SQL,
} from "./feedback/schema.js";
import { TASK_ACTIVATION_SCHEMA_SQL } from "./task-activation-schema.js";
import { CANDIDATE_ACCEPTANCE_SCHEMA_SQL } from "./candidate-acceptance-schema.js";
import { PROTECTED_BASE_AUDIT_SCHEMA_SQL } from "./protected-base-audit-schema.js";
import { ISSUE_SEARCH_SCHEMA_SQL } from "./ledger/issue-search.js";
import { DOTFILES_INSTRUCTION_HOOK_MIGRATION_SQL } from "./dotfiles-instruction-hook.js";
import { OPERATOR_SIGNING_CUSTODY_MIGRATION_SQL, TOUCH_ID_ONLY_OPERATOR_MIGRATION_SQL } from "./operator-signing/schema.js";
import { PROJECT_PROTECTED_BRANCHES_SCHEMA_SQL } from "./protected-branches.js";
import { seedProtectionFromCompletedMerges } from "./protection-seed.js";

const SCHEMA_VERSION_KEY = "schema_version";

type HistoricalMigrations = typeof import("./db-migrations-historical.js");

let historicalMigrations: HistoricalMigrations | undefined;

function loadHistoricalMigrations(): HistoricalMigrations {
  historicalMigrations ??= createRequire(import.meta.url)("./db-migrations-historical.js") as HistoricalMigrations;
  return historicalMigrations;
}

// Retain historical preference shapes for forward migration and collision recognition.
/** v232 listed the keys in a CHECK; from v262 `USER_SETTING_KEYS` alone decides them. */
const USER_SETTINGS_V232_SCHEMA_SQL = `CREATE TABLE user_settings (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        key TEXT NOT NULL CHECK(key IN ('app_rail_order', 'ui_font_face', 'ui_font_size', 'detail_font_face', 'detail_font_size', 'managed_chat_defaults', 'chat_stream_max_width_px')),
        value TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision >= 1),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(user_id, key)
      )`;

const USER_SETTINGS_V208_SCHEMA_SQL = `CREATE TABLE user_settings (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        key TEXT NOT NULL CHECK(key IN ('app_rail_order', 'ui_font_face', 'ui_font_size', 'detail_font_face', 'detail_font_size', 'managed_chat_defaults')),
        value TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision >= 1),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(user_id, key)
      )`;

const USER_SETTINGS_V170_SCHEMA_SQL = `CREATE TABLE user_settings (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        key TEXT NOT NULL CHECK(key IN ('app_rail_order', 'ui_font_face', 'ui_font_size', 'detail_font_face', 'detail_font_size', 'chat_bottom_shelf')),
        value TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision >= 1),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(user_id, key)
      )`;

// Freeze v172's admitted keys independently of the current fresh baseline.
const USER_SETTINGS_V172_SCHEMA_SQL = `CREATE TABLE user_settings (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        key TEXT NOT NULL CHECK(key IN ('app_rail_order', 'ui_font_face', 'ui_font_size', 'detail_font_face', 'detail_font_size')),
        value TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision >= 1),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(user_id, key)
      )`;

export interface Migration {
  version: number;
  name: string;
  statements: string[];
  /** SQLite cannot toggle foreign_keys from inside a transaction. */
  requires_foreign_keys_off?: boolean;
  /** Names the full online backup taken into `backups/` beside the ledger before the migration writes. */
  backup?: string;
  /** Data transformation run after `statements`, in the same transaction. */
  apply?: (db: Db) => void;
}

function backupBeforeMigration(db: Db, label: string): void {
  if (db.name === ":memory:") return;
  const directory = path.join(path.dirname(path.resolve(db.name)), "backups");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const timestamp = new Date().toISOString().replaceAll(":", "-");
  db.backupBeforeMigration(path.join(directory, `before-${label}-${timestamp}-${crypto.randomUUID()}.db`));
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
export const MINIMUM_SUPPORTED_SCHEMA_VERSION = 158;

/**
 * Retire the legacy artifact model (`artifacts`, `artifact_series`,
 * `artifact_versions`) and the legacy foreign keys that reach into it.
 *
 * The canonical model (`artifact_blob`, `artifact`, `artifact_version`) is
 * authoritative and is a legitimate SUPERSET of the legacy rows: a canonical
 * artifact may carry versions the legacy series never had. Nothing here copies
 * a legacy counter or latest-version pointer back over canonical state.
 *
 * Four things are ported forward before the legacy rows go, because they are
 * facts the canonical rows did not yet carry:
 *
 *  1. A legacy artifact id that is not the default `artifact:sha256:<hash>`
 *     spelling (the `artifact:ref:<hash>` external-reference locators) becomes
 *     `artifact_blob.metadata_json.$.compatibility_artifact_id`, which is the
 *     field the canonical resolver already reads for those refs. Durable text
 *     in the ledger names those ids, so they must keep resolving.
 *  2. A legacy `uri` with no canonical equivalent becomes the blob's
 *     `reference_json.$.uri`, the locator slot for non-custodied bytes.
 *  3. A legacy `home_repo_id` / `repo_locator_json` with no canonical
 *     equivalent becomes `metadata_json.$.home_repo_id` and
 *     `$.repo_locator`, the slots `projectCanonicalArtifactRecord` reads. A
 *     `link`-custody blob resolves its bytes through that locator and nothing
 *     else, so dropping it makes the content unreadable while every row
 *     survives. Rehearsal against a copy of the live database found 96 blobs
 *     in exactly that state.
 *  4. A blob id that is not `artifact-blob:<content_hash>` is normalized to
 *     that spelling, along with every column that references it. Those ids
 *     were built from the legacy artifact id by an older backfill, so hash
 *     lookups could not find them.
 *
 * The guards are generic predicates over the whole database, not assertions
 * about one machine's rows: each writes a count into a CHECK-constrained temp
 * table, so a nonzero count aborts the surrounding migration transaction and
 * leaves the database at v159.
 */
const RETIRE_LEGACY_ARTIFACT_MODEL: string[] = [
  // Rewriting primary keys their own children reference means rows are briefly
  // inconsistent. Defer enforcement to COMMIT rather than dropping it.
  "PRAGMA defer_foreign_keys = ON",

  `CREATE TEMP TABLE artifact_retirement_guard (
     check_name TEXT PRIMARY KEY,
     offending  INTEGER NOT NULL CHECK (offending = 0)
   )`,

  // A referenced legacy artifact must already exist canonically. An
  // unreferenced one (no alias, link, or version) is dropped with the table.
  `INSERT INTO artifact_retirement_guard (check_name, offending)
   SELECT 'referenced_legacy_artifact_without_canonical_blob', COUNT(*)
     FROM artifacts a
    WHERE NOT EXISTS (
            SELECT 1 FROM artifact_blob b
             WHERE b.algorithm = a.algorithm AND b.content_hash = a.content_hash)
      AND (EXISTS (SELECT 1 FROM artifact_aliases al WHERE al.artifact_id = a.id)
        OR EXISTS (SELECT 1 FROM artifact_links l WHERE l.artifact_id = a.id)
        OR EXISTS (SELECT 1 FROM artifact_versions v WHERE v.artifact_id = a.id)
        OR EXISTS (SELECT 1 FROM space_exports s
                    WHERE s.last_export_artifact_id = a.id
                       OR s.pre_export_snapshot_artifact_id = a.id)
        OR EXISTS (SELECT 1 FROM provider_manifests m WHERE m.artifact_id = a.id))`,

  // Every legacy series is the same logical artifact as its canonical row.
  `INSERT INTO artifact_retirement_guard (check_name, offending)
   SELECT 'legacy_series_without_matching_canonical_artifact', COUNT(*)
     FROM artifact_series s
    WHERE NOT EXISTS (
      SELECT 1 FROM artifact a
       WHERE a.id = 'artifact:' || substr(s.id, length('artifact-series:') + 1)
         AND a.identity_key = s.series_key)`,

  // Canonical may be ahead of legacy; it may never be behind it.
  `INSERT INTO artifact_retirement_guard (check_name, offending)
   SELECT 'canonical_artifact_behind_legacy_series', COUNT(*)
     FROM artifact_series s
     JOIN artifact a
       ON a.id = 'artifact:' || substr(s.id, length('artifact-series:') + 1)
    WHERE a.version_count < s.version_count`,

  // Every legacy version id is already the canonical version id, same number
  // and same bytes.
  `INSERT INTO artifact_retirement_guard (check_name, offending)
   SELECT 'legacy_version_without_matching_canonical_version', COUNT(*)
     FROM artifact_versions v
    WHERE NOT EXISTS (
      SELECT 1 FROM artifact_version cv
       WHERE cv.id = v.id
         AND cv.version_no = v.version_no
         AND cv.content_hash = v.content_hash
         AND cv.artifact_id = 'artifact:' || substr(v.series_id, length('artifact-series:') + 1))`,

  // A link's legacy artifact id and its canonical blob must name the same
  // bytes, and the duplicate legacy_blob_id must not disagree with blob_id.
  `INSERT INTO artifact_retirement_guard (check_name, offending)
   SELECT 'artifact_link_legacy_and_canonical_target_disagree', COUNT(*)
     FROM artifact_links l
    WHERE (l.legacy_blob_id IS NOT NULL AND l.legacy_blob_id <> l.blob_id)
       OR (l.artifact_id IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM artifacts a JOIN artifact_blob b
                    ON b.algorithm = a.algorithm AND b.content_hash = a.content_hash
              WHERE a.id = l.artifact_id AND b.id = l.blob_id))`,

  `INSERT INTO artifact_retirement_guard (check_name, offending)
   SELECT 'artifact_alias_legacy_and_canonical_target_disagree', COUNT(*)
     FROM artifact_aliases al
    WHERE al.artifact_id IS NOT NULL AND al.blob_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM artifacts a JOIN artifact_blob b
             ON b.algorithm = a.algorithm AND b.content_hash = a.content_hash
       WHERE a.id = al.artifact_id AND b.id = al.blob_id)`,

  // A living link's stored series id is exactly its canonical target spelled
  // the old way, so the column carries no fact the target does not.
  `INSERT INTO artifact_retirement_guard (check_name, offending)
   SELECT 'living_link_series_id_not_derivable_from_target', COUNT(*)
     FROM artifact_links l
    WHERE l.series_id IS NOT NULL
      AND l.series_id <> 'artifact-series:' || substr(l.target_id, length('artifact:') + 1)`,

  // Space exports and provider manifests must already carry their canonical
  // target wherever they carry a legacy one.
  `INSERT INTO artifact_retirement_guard (check_name, offending)
   SELECT 'space_export_legacy_artifact_without_blob', COUNT(*)
     FROM space_exports s
    WHERE (s.last_export_artifact_id IS NOT NULL AND s.last_export_blob_id IS NULL)
       OR (s.pre_export_snapshot_artifact_id IS NOT NULL AND s.pre_export_snapshot_blob_id IS NULL)`,

  `INSERT INTO artifact_retirement_guard (check_name, offending)
   SELECT 'provider_manifest_artifact_without_canonical_blob', COUNT(*)
     FROM provider_manifests m
    WHERE m.artifact_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM artifacts a JOIN artifact_blob b
               ON b.algorithm = a.algorithm AND b.content_hash = a.content_hash
         WHERE a.id = m.artifact_id)`,

  // A draft must resolve to a canonical artifact and version, directly or
  // through its legacy series/base pair.
  `INSERT INTO artifact_retirement_guard (check_name, offending)
   SELECT 'draft_without_canonical_artifact_or_version', COUNT(*)
     FROM artifact_drafts d
    WHERE COALESCE(d.artifact_id,
            CASE WHEN d.series_id IS NULL THEN NULL
                 ELSE 'artifact:' || substr(d.series_id, length('artifact-series:') + 1) END) IS NULL
       OR COALESCE(d.version_id, d.base_version_id) IS NULL`,

  // --- Port legacy-only facts into the canonical rows -----------------------

  // 1. Non-default legacy ids become the blob's compatibility id.
  `UPDATE artifact_blob
      SET metadata_json = json_set(
            CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,
            '$.compatibility_artifact_id',
            (SELECT a.id FROM artifacts a
              WHERE a.algorithm = artifact_blob.algorithm
                AND a.content_hash = artifact_blob.content_hash))
    WHERE json_extract(
            CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,
            '$.compatibility_artifact_id') IS NULL
      AND EXISTS (
        SELECT 1 FROM artifacts a
         WHERE a.algorithm = artifact_blob.algorithm
           AND a.content_hash = artifact_blob.content_hash
           AND a.id <> 'artifact:sha256:' || a.content_hash)`,

  // 2. A legacy locator the canonical row never recorded.
  `UPDATE artifact_blob
      SET reference_json = json_set(
            CASE WHEN json_valid(reference_json) THEN reference_json ELSE '{}' END,
            '$.uri',
            (SELECT a.uri FROM artifacts a
              WHERE a.algorithm = artifact_blob.algorithm
                AND a.content_hash = artifact_blob.content_hash))
    WHERE storage_uri IS NULL
      AND json_extract(
            CASE WHEN json_valid(reference_json) THEN reference_json ELSE '{}' END,
            '$.uri') IS NULL
      AND EXISTS (
        SELECT 1 FROM artifacts a
         WHERE a.algorithm = artifact_blob.algorithm
           AND a.content_hash = artifact_blob.content_hash
           AND a.uri IS NOT NULL AND a.uri <> '')`,

  // 3. A legacy repo locator the canonical row never recorded. Without it a
  //    `link`-custody blob has nothing to resolve its bytes from, so the
  //    content becomes unreadable even though every row survives.
  `UPDATE artifact_blob
      SET metadata_json = json_set(
            CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,
            '$.home_repo_id',
            (SELECT a.home_repo_id FROM artifacts a
              WHERE a.algorithm = artifact_blob.algorithm
                AND a.content_hash = artifact_blob.content_hash))
    WHERE json_extract(
            CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,
            '$.home_repo_id') IS NULL
      AND EXISTS (
        SELECT 1 FROM artifacts a
         WHERE a.algorithm = artifact_blob.algorithm
           AND a.content_hash = artifact_blob.content_hash
           AND a.home_repo_id IS NOT NULL AND a.home_repo_id <> '')`,

  `UPDATE artifact_blob
      SET metadata_json = json_set(
            CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,
            '$.repo_locator',
            json((SELECT a.repo_locator_json FROM artifacts a
                   WHERE a.algorithm = artifact_blob.algorithm
                     AND a.content_hash = artifact_blob.content_hash)))
    WHERE json_extract(
            CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,
            '$.repo_locator') IS NULL
      AND EXISTS (
        SELECT 1 FROM artifacts a
         WHERE a.algorithm = artifact_blob.algorithm
           AND a.content_hash = artifact_blob.content_hash
           AND json_valid(a.repo_locator_json)
           AND a.repo_locator_json NOT IN ('', '{}'))`,

  // 4. Normalize blob ids that were built from a legacy artifact id, and every
  //    column that references one. Children first is fine: enforcement is
  //    deferred to COMMIT.
  `UPDATE artifact_version SET blob_id = 'artifact-blob:' || (
     SELECT b.content_hash FROM artifact_blob b WHERE b.id = artifact_version.blob_id)
    WHERE blob_id IN (SELECT id FROM artifact_blob WHERE id <> 'artifact-blob:' || content_hash)`,
  `UPDATE artifact_aliases SET blob_id = 'artifact-blob:' || (
     SELECT b.content_hash FROM artifact_blob b WHERE b.id = artifact_aliases.blob_id)
    WHERE blob_id IN (SELECT id FROM artifact_blob WHERE id <> 'artifact-blob:' || content_hash)`,
  `UPDATE artifact_links SET blob_id = 'artifact-blob:' || (
     SELECT b.content_hash FROM artifact_blob b WHERE b.id = artifact_links.blob_id)
    WHERE blob_id IN (SELECT id FROM artifact_blob WHERE id <> 'artifact-blob:' || content_hash)`,
  `UPDATE artifact_links SET target_id = 'artifact-blob:' || (
     SELECT b.content_hash FROM artifact_blob b WHERE b.id = artifact_links.target_id)
    WHERE target_type = 'artifact_blob'
      AND target_id IN (SELECT id FROM artifact_blob WHERE id <> 'artifact-blob:' || content_hash)`,
  `UPDATE space_exports SET last_export_blob_id = 'artifact-blob:' || (
     SELECT b.content_hash FROM artifact_blob b WHERE b.id = space_exports.last_export_blob_id)
    WHERE last_export_blob_id IN (SELECT id FROM artifact_blob WHERE id <> 'artifact-blob:' || content_hash)`,
  `UPDATE space_exports SET pre_export_snapshot_blob_id = 'artifact-blob:' || (
     SELECT b.content_hash FROM artifact_blob b WHERE b.id = space_exports.pre_export_snapshot_blob_id)
    WHERE pre_export_snapshot_blob_id IN (SELECT id FROM artifact_blob WHERE id <> 'artifact-blob:' || content_hash)`,
  `UPDATE artifact_blob SET id = 'artifact-blob:' || content_hash
    WHERE id <> 'artifact-blob:' || content_hash`,

  // --- Drop the legacy foreign keys -----------------------------------------

  `CREATE TABLE artifact_aliases__v160 (
          id                TEXT PRIMARY KEY,
          blob_id           TEXT REFERENCES artifact_blob(id) ON DELETE RESTRICT,
          scheme            TEXT NOT NULL,
          alias             TEXT NOT NULL,
          normalized_ref    TEXT NOT NULL,
          locator_json      TEXT NOT NULL DEFAULT '{}',
          resolution_status TEXT NOT NULL DEFAULT 'resolved'
            CHECK(resolution_status IN ('resolved','unresolved','ambiguous','unsupported')),
          source            TEXT NOT NULL DEFAULT 'artifact_registry',
          created_at        INTEGER NOT NULL,
          updated_at        INTEGER NOT NULL,
          CHECK (
            (resolution_status = 'resolved' AND blob_id IS NOT NULL) OR
            (resolution_status != 'resolved' AND blob_id IS NULL)
          )
        )`,
  `INSERT INTO artifact_aliases__v160 (
     id, blob_id, scheme, alias, normalized_ref, locator_json,
     resolution_status, source, created_at, updated_at)
   SELECT id, blob_id, scheme, alias, normalized_ref, locator_json,
          resolution_status, source, created_at, updated_at
     FROM artifact_aliases`,
  "DROP TABLE artifact_aliases",
  "ALTER TABLE artifact_aliases__v160 RENAME TO artifact_aliases",
  `CREATE INDEX idx_artifact_aliases_blob
      ON artifact_aliases(blob_id) WHERE blob_id IS NOT NULL`,
  `CREATE UNIQUE INDEX idx_artifact_aliases_scheme_ref
      ON artifact_aliases(scheme, normalized_ref)`,
  `CREATE INDEX idx_artifact_aliases_status
      ON artifact_aliases(resolution_status, scheme)`,

  `CREATE TABLE artifact_links__v160 (
          id                  TEXT PRIMARY KEY,
          blob_id             TEXT NOT NULL REFERENCES artifact_blob(id) ON DELETE RESTRICT,
          entity_type         TEXT NOT NULL,
          entity_id           TEXT NOT NULL,
          link_type           TEXT NOT NULL DEFAULT 'references',
          role                TEXT,
          repo_id             TEXT,
          provider_id         TEXT,
          source              TEXT NOT NULL DEFAULT 'artifact_registry',
          metadata_json       TEXT NOT NULL DEFAULT '{}',
          created_at          INTEGER NOT NULL,
          updated_at          INTEGER NOT NULL,
          link_kind           TEXT NOT NULL DEFAULT 'pinned'
            CHECK(link_kind IN ('pinned','living')),
          series_ref          TEXT,
          target_type         TEXT NOT NULL
            CHECK(target_type IN ('artifact','artifact_version','artifact_blob')),
          target_id           TEXT NOT NULL,
          fallback_version_id TEXT REFERENCES artifact_version(id) ON DELETE RESTRICT,
          CHECK (
            (link_kind = 'living' AND target_type = 'artifact') OR
            (link_kind = 'pinned' AND target_type IN ('artifact_version','artifact_blob'))
          )
        )`,
  `INSERT INTO artifact_links__v160 (
     id, blob_id, entity_type, entity_id, link_type, role, repo_id, provider_id,
     source, metadata_json, created_at, updated_at, link_kind, series_ref,
     target_type, target_id, fallback_version_id)
   SELECT id, blob_id, entity_type, entity_id, link_type, role, repo_id, provider_id,
          source, metadata_json, created_at, updated_at, link_kind, series_ref,
          target_type, target_id, fallback_version_id
     FROM artifact_links`,
  "DROP TABLE artifact_links",
  "ALTER TABLE artifact_links__v160 RENAME TO artifact_links",
  `CREATE INDEX idx_artifact_links_blob
      ON artifact_links(blob_id, link_type)`,
  `CREATE INDEX idx_artifact_links_entity
      ON artifact_links(entity_type, entity_id)`,
  `CREATE INDEX idx_artifact_links_fallback_version
      ON artifact_links(fallback_version_id) WHERE fallback_version_id IS NOT NULL`,
  "CREATE INDEX idx_artifact_links_kind ON artifact_links(link_kind)",
  `CREATE INDEX idx_artifact_links_provider
      ON artifact_links(provider_id) WHERE provider_id IS NOT NULL`,
  `CREATE INDEX idx_artifact_links_repo
      ON artifact_links(repo_id) WHERE repo_id IS NOT NULL`,
  `CREATE INDEX idx_artifact_links_role
      ON artifact_links(role) WHERE role IS NOT NULL`,
  `CREATE INDEX idx_artifact_links_target
      ON artifact_links(target_type, target_id)`,

  `CREATE TABLE artifact_drafts__v160 (
          id              TEXT PRIMARY KEY,
          artifact_id     TEXT NOT NULL REFERENCES artifact(id) ON DELETE CASCADE,
          version_id      TEXT NOT NULL REFERENCES artifact_version(id) ON DELETE RESTRICT,
          content         TEXT NOT NULL,
          media_type      TEXT,
          label           TEXT,
          note            TEXT,
          metadata_json   TEXT NOT NULL DEFAULT '{}',
          created_at      INTEGER NOT NULL,
          updated_at      INTEGER NOT NULL,
          UNIQUE(artifact_id)
        )`,
  `INSERT INTO artifact_drafts__v160 (
     id, artifact_id, version_id, content, media_type, label, note,
     metadata_json, created_at, updated_at)
   SELECT id,
          COALESCE(artifact_id,
            'artifact:' || substr(series_id, length('artifact-series:') + 1)),
          COALESCE(version_id, base_version_id),
          content, media_type, label, note, metadata_json, created_at, updated_at
     FROM artifact_drafts`,
  "DROP TABLE artifact_drafts",
  "ALTER TABLE artifact_drafts__v160 RENAME TO artifact_drafts",
  "CREATE INDEX idx_artifact_drafts_version ON artifact_drafts(version_id)",

  "ALTER TABLE space_exports DROP COLUMN last_export_artifact_id",
  "ALTER TABLE space_exports DROP COLUMN pre_export_snapshot_artifact_id",

  "ALTER TABLE provider_manifests ADD COLUMN blob_id TEXT REFERENCES artifact_blob(id) ON DELETE SET NULL",
  `UPDATE provider_manifests SET blob_id = (
     SELECT b.id FROM artifacts a JOIN artifact_blob b
            ON b.algorithm = a.algorithm AND b.content_hash = a.content_hash
      WHERE a.id = provider_manifests.artifact_id)
    WHERE artifact_id IS NOT NULL`,
  "ALTER TABLE provider_manifests DROP COLUMN artifact_id",

  // --- Drop the legacy tables, children before parents ----------------------

  "DROP TABLE artifact_versions",
  "DROP TABLE artifact_series",
  "DROP TABLE artifacts",

  "DROP TABLE artifact_retirement_guard",
];

/**
 * Delegation (clearances, delegated signing leases, the standing delegated
 * key and its YubiKey recipient) is gone. Its tables and request columns are
 * dropped; its credentials stay as revoked history. A request or evidence row
 * that ever used delegation would lose its meaning here, so their presence
 * aborts the migration instead. A metadata backup restored through these
 * migrations never carries the delegation tables, hence `IF EXISTS`.
 */
const REMOVE_DELEGATION_MIGRATION_SQL: string[] = [
  `CREATE TEMP TABLE delegated_history_guard (
     rows INTEGER CONSTRAINT delegated_history_would_be_lost CHECK(rows = 0)
   )`,
  `INSERT INTO temp.delegated_history_guard
     SELECT (SELECT COUNT(*) FROM auth_requests WHERE approval_lease_id IS NOT NULL OR clearance_use_id IS NOT NULL)
          + (SELECT COUNT(*) FROM attribution_evidence WHERE lease_id IS NOT NULL)`,
  "DROP TABLE temp.delegated_history_guard",
  `CREATE TEMP TABLE auth_snapshot_rebase AS
     SELECT r.id FROM auth_requests r
     JOIN auth_request_lifecycle_events e ON e.auth_request_id = r.id
      AND e.revision = (SELECT MAX(revision) FROM auth_request_lifecycle_events WHERE auth_request_id = r.id)
     WHERE r.status NOT IN ('approved', 'executing')
       AND e.snapshot_sha256 = mandible_sha256(mandible_auth_request_snapshot_v238(r.id))`,
  "DROP TRIGGER IF EXISTS auth_requests_clearance_review_frozen",
  "DROP TRIGGER IF EXISTS auth_prerequisites_clearance_review_frozen",
  "DROP TABLE IF EXISTS auth_clearance_uses",
  "DROP TABLE IF EXISTS auth_clearances",
  "DROP TABLE IF EXISTS delegated_signing_runtime_bindings",
  "DROP INDEX IF EXISTS idx_attribution_evidence_lease",
  "ALTER TABLE attribution_evidence DROP COLUMN lease_id",
  "ALTER TABLE auth_requests DROP COLUMN clearance_use_id",
  "ALTER TABLE auth_requests DROP COLUMN approval_lease_id",
  "ALTER TABLE auth_requests DROP COLUMN approval_source",
  "DROP TABLE IF EXISTS delegated_signing_leases",
  `UPDATE user_credentials SET status = 'revoked', revoked_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
     WHERE type IN ('delegated_ssh_key', 'yubikey_recipient') AND status = 'active'`,
  "DELETE FROM settings WHERE key = 'auth_auto_approve_duration_minutes'",
  `WITH rebased AS (
     SELECT r.id, ar.status, ar.custody_work_unit_id, wu.custody_generation,
       mandible_auth_request_snapshot_v240(r.id) AS snapshot_json,
       (SELECT MAX(revision) + 1 FROM auth_request_lifecycle_events WHERE auth_request_id = r.id) AS revision
     FROM temp.auth_snapshot_rebase r
     JOIN auth_requests ar ON ar.id = r.id
     LEFT JOIN work_units wu ON wu.id = ar.custody_work_unit_id
   )
   INSERT INTO auth_request_lifecycle_events (
     id, auth_request_id, revision, event_type, prior_status, next_status,
     snapshot_json, snapshot_sha256, reason, custody_work_unit_id, custody_generation,
     authority_path, occurred_at
   )
   SELECT lower(hex(randomblob(16))), id, revision, 'revised', status, status,
     snapshot_json, mandible_sha256(snapshot_json),
     'Schema v240 removed the delegation columns from the request snapshot.',
     custody_work_unit_id, CASE WHEN custody_work_unit_id IS NULL THEN NULL ELSE custody_generation END,
     'legacy', CAST(unixepoch('subsec') * 1000 AS INTEGER)
   FROM rebased`,
  "DROP TABLE temp.auth_snapshot_rebase",
];

const AUTH_LIFECYCLE_EVENT_COLUMNS = [
  "id", "auth_request_id", "revision", "event_type", "prior_status", "next_status",
  "snapshot_json", "snapshot_sha256", "prior_snapshot_json", "prior_snapshot_sha256",
  "actor_user_id", "evidence_method", "evidence_id", "credential_id", "reason", "related_request_id",
  "custody_work_unit_id", "custody_generation", "authority_path", "occurred_at", "request_origin_json",
].join(", ");

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 159,
    name: "drop_retired_git_bug_and_preset_tables",
    statements: [
      // Children before parents: convention_setting_links -> preset_nodes -> presets.
      // Nothing that survives references any of these tables.
      "DROP TABLE IF EXISTS convention_setting_links",
      "DROP TABLE IF EXISTS preset_nodes",
      "DROP TABLE IF EXISTS presets",
      "DROP TABLE IF EXISTS preset_diffs",
      "DROP TABLE IF EXISTS session_presets",
      "DROP TABLE IF EXISTS session_instruction_artifacts",
      "DROP TABLE IF EXISTS starred_chats",
      "DROP TABLE IF EXISTS ledger_outbox",
      "DROP TABLE IF EXISTS ledger_external_refs",
      "DROP TABLE IF EXISTS ledger_conflicts",
      "DROP TABLE IF EXISTS ledger_sync_jobs",
      "ALTER TABLE message_params DROP COLUMN preset_ids",
      // Completion markers for the retired v1-v158 post-DDL backfills.
      "DELETE FROM meta WHERE key LIKE 'post_migration.%'",
    ],
  },
  {
    version: 160,
    name: "retire_legacy_artifact_model",
    statements: RETIRE_LEGACY_ARTIFACT_MODEL,
  },
  {
    version: 161,
    name: "briefing_logical_artifact_identity",
    statements: [
      `CREATE TEMP TABLE briefing_lineage_guard (
         briefing_id TEXT PRIMARY KEY,
         logical_artifact_count INTEGER NOT NULL CHECK(logical_artifact_count <= 1)
       )`,
      `INSERT INTO briefing_lineage_guard (briefing_id, logical_artifact_count)
       SELECT r.briefing_id, COUNT(DISTINCT v.artifact_id)
         FROM briefing_rounds r
         JOIN artifact_version v ON v.id = r.artifact_version_id
        GROUP BY r.briefing_id`,
      "ALTER TABLE briefings ADD COLUMN logical_artifact_id TEXT REFERENCES artifact(id) ON DELETE RESTRICT",
      `UPDATE briefings
          SET logical_artifact_id = (
            SELECT v.artifact_id
              FROM briefing_rounds r
              JOIN artifact_version v ON v.id = r.artifact_version_id
             WHERE r.briefing_id = briefings.id
             ORDER BY r.ordinal
             LIMIT 1
          )
        WHERE EXISTS (SELECT 1 FROM briefing_rounds r WHERE r.briefing_id = briefings.id)`,
      "CREATE INDEX idx_briefings_logical_artifact ON briefings(logical_artifact_id, archived_at) WHERE logical_artifact_id IS NOT NULL",
      `CREATE TABLE briefing_creation_overrides (
         id TEXT PRIMARY KEY,
         briefing_id TEXT NOT NULL UNIQUE REFERENCES briefings(id) ON DELETE RESTRICT,
         logical_artifact_id TEXT NOT NULL REFERENCES artifact(id) ON DELETE RESTRICT,
         reason TEXT NOT NULL CHECK(trim(reason) != ''),
         actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
         evidence_method TEXT NOT NULL CHECK(evidence_method IN (
           'local_default','session_claim','external_import','credential_signature',
           'hardware_presence','delegated_lease','system_internal','api_token'
         )),
         credential_id TEXT REFERENCES user_credentials(id) ON DELETE RESTRICT,
         created_at INTEGER NOT NULL
       )`,
      `CREATE TRIGGER briefing_creation_overrides_immutable_update
         BEFORE UPDATE ON briefing_creation_overrides BEGIN
           SELECT RAISE(ABORT, 'briefing creation override receipts are immutable');
         END`,
      `CREATE TRIGGER briefing_creation_overrides_immutable_delete
         BEFORE DELETE ON briefing_creation_overrides BEGIN
           SELECT RAISE(ABORT, 'briefing creation override receipts are immutable');
         END`,
      "DROP TABLE briefing_lineage_guard",
    ],
  },
  {
    version: 162,
    name: "briefing_group_lifecycle_and_collection_placement",
    statements: [
      "ALTER TABLE briefing_groups ADD COLUMN archived_at INTEGER",
      "DROP INDEX idx_briefing_groups_current_bundle",
      `CREATE INDEX idx_briefing_groups_current_bundle
        ON briefing_groups(current_bundle_id) WHERE current_bundle_id IS NOT NULL`,
      "ALTER TABLE briefing_group_updates RENAME TO briefing_group_updates_v161",
      `CREATE TABLE briefing_group_updates (
        group_id TEXT NOT NULL REFERENCES briefing_groups(id) ON DELETE RESTRICT,
        bundle_id TEXT NOT NULL REFERENCES briefing_bundles(id) ON DELETE RESTRICT,
        position INTEGER NOT NULL CHECK(position >= 0),
        created_at INTEGER NOT NULL,
        PRIMARY KEY(group_id, bundle_id), UNIQUE(group_id, position) )`,
      `INSERT INTO briefing_group_updates (group_id, bundle_id, position, created_at)
        SELECT group_id, bundle_id, position, created_at FROM briefing_group_updates_v161`,
      "DROP TABLE briefing_group_updates_v161",
      `CREATE TABLE briefing_collection_sharing_receipts (
        id TEXT PRIMARY KEY,
        operation TEXT NOT NULL CHECK(trim(operation) != ''),
        target_kind TEXT NOT NULL CHECK(target_kind IN ('group','bundle')),
        target_id TEXT NOT NULL CHECK(trim(target_id) != ''),
        subject_kind TEXT NOT NULL CHECK(subject_kind IN ('bundle','briefing')),
        subject_id TEXT NOT NULL CHECK(trim(subject_id) != ''),
        owner_kind TEXT NOT NULL CHECK(owner_kind IN ('group','bundle')),
        owner_id TEXT NOT NULL CHECK(trim(owner_id) != ''),
        reason TEXT NOT NULL CHECK(trim(reason) != ''),
        actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        evidence_method TEXT NOT NULL CHECK(evidence_method = 'api_token'),
        credential_id TEXT REFERENCES user_credentials(id) ON DELETE RESTRICT,
        created_at INTEGER NOT NULL )`,
      `CREATE INDEX idx_briefing_collection_sharing_target
        ON briefing_collection_sharing_receipts(target_kind, target_id, created_at)`,
      `CREATE TRIGGER briefing_collection_sharing_receipts_immutable_update
        BEFORE UPDATE ON briefing_collection_sharing_receipts BEGIN
          SELECT RAISE(ABORT, 'Briefing collection sharing receipts are immutable');
        END`,
      `CREATE TRIGGER briefing_collection_sharing_receipts_immutable_delete
        BEFORE DELETE ON briefing_collection_sharing_receipts BEGIN
          SELECT RAISE(ABORT, 'Briefing collection sharing receipts are immutable');
        END`,
    ],
  },
  {
    version: 163,
    name: "authoritative_conversation_control",
    statements: [...CONVERSATION_CONTROL_SCHEMA_V163_SQL],
  },
  {
    version: 164,
    name: "bounded_ledger_change_feed",
    statements: [
      `CREATE TABLE ledger_change_feed_state (
        project_id TEXT PRIMARY KEY REFERENCES ledger_projects(id) ON DELETE RESTRICT,
        next_sequence INTEGER NOT NULL DEFAULT 1 CHECK(next_sequence >= 1),
        retained_from_sequence INTEGER NOT NULL DEFAULT 1 CHECK(retained_from_sequence >= 1),
        updated_at INTEGER NOT NULL,
        CHECK(retained_from_sequence <= next_sequence)
      )`,
      `CREATE TABLE ledger_change_log (
        project_id TEXT NOT NULL REFERENCES ledger_projects(id) ON DELETE RESTRICT,
        sequence INTEGER NOT NULL CHECK(sequence >= 1),
        event_id TEXT NOT NULL UNIQUE,
        recorded_at INTEGER NOT NULL,
        PRIMARY KEY(project_id, sequence)
      )`,
      `CREATE INDEX idx_ledger_change_log_event
        ON ledger_change_log(event_id)`,
    ],
  },
  {
    version: 165,
    name: "base_relative_briefing_composer",
    statements: [...BRIEFING_COMPOSER_SCHEMA_V165_SQL],
  },
  {
    version: 166,
    name: "task_activation_health",
    statements: [...TASK_ACTIVATION_SCHEMA_SQL],
  },
  {
    version: 167,
    name: "human_reviewed_briefing_group_disposition",
    statements: [...BRIEFING_GROUP_REVIEW_SCHEMA_V167_SQL],
  },
  {
    version: 168,
    name: "conversation_turn_runtime_options",
    statements: [
      `ALTER TABLE conversation_control_outbox ADD COLUMN runtime_options_json TEXT NOT NULL DEFAULT '{}'
        CHECK(json_valid(runtime_options_json) AND json_type(runtime_options_json) = 'object')`,
    ],
  },
  {
    version: 169,
    name: "mandible_conversation_spawn_authority",
    statements: [...CONVERSATION_SPAWN_SCHEMA_V1_SQL],
  },
  {
    version: 170,
    name: "chat_bottom_shelf_user_setting",
    statements: [
      "ALTER TABLE user_settings RENAME TO user_settings_v169",
      USER_SETTINGS_V170_SCHEMA_SQL,
      `INSERT INTO user_settings (user_id, key, value, revision, updated_at)
       SELECT user_id, key, value, revision, updated_at FROM user_settings_v169`,
      "DROP TABLE user_settings_v169",
    ],
  },
  {
    version: 171,
    name: "briefing_group_keys_and_destination_ownership",
    statements: [
      `CREATE TEMP TABLE briefing_destination_owner_guard (
        logical_artifact_id TEXT PRIMARY KEY,
        group_count INTEGER NOT NULL CHECK(group_count = 1),
        heading_count INTEGER NOT NULL CHECK(heading_count = 1),
        active_group_count INTEGER NOT NULL CHECK(active_group_count = 1),
        base_document_count INTEGER NOT NULL CHECK(base_document_count = 1)
      )`,
      `INSERT INTO briefing_destination_owner_guard (
         logical_artifact_id, group_count, heading_count, active_group_count, base_document_count)
       SELECT logical_artifact_id, COUNT(DISTINCT group_id),
         MAX((SELECT COUNT(*) FROM briefing_destination_routes sibling
           WHERE sibling.logical_artifact_id = route.logical_artifact_id
             AND sibling.heading = route.heading)),
         COUNT(DISTINCT CASE WHEN owner.archived_at IS NULL AND owner.current_bundle_id IS NOT NULL
           THEN owner.id END),
         MAX((SELECT COUNT(*)
           FROM briefing_bundle_members member
           JOIN briefings briefing ON briefing.id = member.briefing_id
           WHERE member.bundle_id = owner.current_bundle_id
             AND briefing.logical_artifact_id = route.logical_artifact_id
             AND briefing.archived_at IS NULL))
       FROM briefing_destination_routes route
       JOIN briefing_groups owner ON owner.id = route.group_id
       GROUP BY logical_artifact_id`,
      "DROP INDEX idx_briefing_groups_current_bundle",
      "DROP INDEX idx_briefing_group_dispositions_group",
      "DROP INDEX idx_briefing_group_review_dispositions_group",
      "DROP INDEX idx_briefing_composition_contributions_pending",
      "DROP TRIGGER briefing_group_review_disposition_items_bounded_insert",
      "DROP TRIGGER briefing_group_review_dispositions_immutable_update",
      "DROP TRIGGER briefing_group_review_dispositions_immutable_delete",
      "DROP TRIGGER briefing_group_review_disposition_items_immutable_update",
      "DROP TRIGGER briefing_group_review_disposition_items_immutable_delete",
      "ALTER TABLE briefing_group_review_disposition_items RENAME TO briefing_group_review_disposition_items_v170",
      "ALTER TABLE briefing_group_review_dispositions RENAME TO briefing_group_review_dispositions_v170",
      "ALTER TABLE briefing_group_dispositions RENAME TO briefing_group_dispositions_v170",
      "ALTER TABLE briefing_group_updates RENAME TO briefing_group_updates_v170",
      "ALTER TABLE briefing_destination_templates RENAME TO briefing_destination_templates_v170",
      "ALTER TABLE briefing_composition_inputs RENAME TO briefing_composition_inputs_v170",
      "ALTER TABLE briefing_composition_contributions RENAME TO briefing_composition_contributions_v170",
      "ALTER TABLE briefing_composition_targets RENAME TO briefing_composition_targets_v170",
      "ALTER TABLE briefing_destination_routes RENAME TO briefing_destination_routes_v170",
      "ALTER TABLE briefing_groups RENAME TO briefing_groups_v170",
      ...BRIEFING_GROUP_SCHEMA_SQL.map((sql) => sql.replace(
        "composition_run_id TEXT REFERENCES", "composition_run_id TEXT NOT NULL REFERENCES",
      )),
      ...BRIEFING_COMPOSER_SCHEMA_V171_SQL,
      `WITH RECURSIVE normalized (
          id, name, current_bundle_id, created_at, updated_at, archived_at, position, candidate
        ) AS (
          SELECT id, name, current_bundle_id, created_at, updated_at, archived_at, 1, ''
          FROM briefing_groups_v170
          UNION ALL
          SELECT id, name, current_bundle_id, created_at, updated_at, archived_at, position + 1,
            CASE
              WHEN length(substr(name, position, 1)) = 1
                AND lower(substr(name, position, 1)) GLOB '[a-z0-9]'
                THEN candidate || lower(substr(name, position, 1))
              WHEN substr(name, position, 1) IN ('''', '’') THEN candidate
              WHEN candidate = '' OR substr(candidate, -1, 1) = '-' THEN candidate
              ELSE candidate || '-'
            END
          FROM normalized WHERE position <= length(name)
        ), slugs AS (
          SELECT id, name, current_bundle_id, created_at, updated_at, archived_at,
            CASE WHEN rtrim(candidate, '-') = '' THEN 'group-' || substr(replace(id, '-', ''), 1, 12)
              ELSE substr(rtrim(candidate, '-'), 1, 80) END AS candidate
          FROM normalized WHERE position = length(name) + 1
        ), ranked AS (
          SELECT *, CASE WHEN archived_at IS NULL THEN
            row_number() OVER (PARTITION BY candidate, archived_at IS NULL ORDER BY created_at, id)
            ELSE 1 END AS active_rank
          FROM slugs
        )
        INSERT INTO briefing_groups (id, key, name, current_bundle_id, created_at, updated_at, archived_at)
        SELECT id,
          CASE WHEN archived_at IS NULL AND active_rank > 1
            THEN substr(candidate, 1, 40) || '-' || substr(replace(id, '-', ''), 1, 32)
            ELSE candidate END,
          name, current_bundle_id, created_at, updated_at, archived_at
        FROM ranked ORDER BY created_at, id`,
      `INSERT INTO briefing_group_updates (group_id, bundle_id, position, created_at)
       SELECT group_id, bundle_id, position, created_at FROM briefing_group_updates_v170`,
      `INSERT INTO briefing_group_dispositions (
         id, group_id, kind, prior_base_bundle_id, proposal_bundle_id, resulting_base_bundle_id,
         auth_request_id, merge_head_sha, created_at)
       SELECT id, group_id, kind, prior_base_bundle_id, proposal_bundle_id, resulting_base_bundle_id,
         auth_request_id, merge_head_sha, created_at FROM briefing_group_dispositions_v170`,
      `INSERT INTO briefing_group_review_dispositions (
         id, group_id, decision, expected_base_bundle_id, proposal_bundle_id, composition_run_id,
         resulting_base_bundle_id, base_layout_digest, proposal_layout_digest, binding_digest,
         manifest_json, item_count, destination_change_count, actor_user_id, evidence_method,
         credential_id, created_at)
       SELECT id, group_id, decision, expected_base_bundle_id, proposal_bundle_id, composition_run_id,
         resulting_base_bundle_id, NULL, NULL, binding_digest, manifest_json, item_count, 0,
         actor_user_id, evidence_method, credential_id, created_at
       FROM briefing_group_review_dispositions_v170`,
      `INSERT INTO briefing_group_review_disposition_items (
         disposition_id, position, proposal_briefing_id, proposal_round_id,
         proposal_artifact_version_id, base_briefing_id, base_round_id,
         base_artifact_version_id, submission_id)
       SELECT disposition_id, position, proposal_briefing_id, proposal_round_id,
         proposal_artifact_version_id, base_briefing_id, base_round_id,
         base_artifact_version_id, submission_id
       FROM briefing_group_review_disposition_items_v170`,
      `INSERT INTO briefing_destination_owners (
         logical_artifact_id, group_id, bound_by_user_id, evidence_method, credential_id,
         created_at, updated_at)
       SELECT logical_artifact_id, MIN(group_id), NULL, 'migration', NULL,
         MIN(created_at), MAX(updated_at)
       FROM briefing_destination_routes_v170 GROUP BY logical_artifact_id`,
      `INSERT INTO briefing_destination_routes (
         route_key, logical_artifact_id, heading, composer_kind, active_template_version,
         max_contributions, max_document_bytes, max_directives, created_at, updated_at)
       SELECT route_key, logical_artifact_id, heading, composer_kind, active_template_version,
         max_contributions, max_document_bytes, max_directives, created_at, updated_at
       FROM briefing_destination_routes_v170`,
      `INSERT INTO briefing_destination_templates (
         route_key, version, contribution_template, slots_json, created_at)
       SELECT route_key, version, contribution_template, slots_json, created_at
       FROM briefing_destination_templates_v170`,
      `INSERT INTO briefing_composition_inputs (
         run_id, route_key, expected_base_artifact_version_id, agentic_markdown)
       SELECT run_id, route_key, expected_base_artifact_version_id, agentic_markdown
       FROM briefing_composition_inputs_v170`,
      `INSERT INTO briefing_composition_contributions (
         id, run_id, publisher_user_id, source_key, route_key, change_id, evidence_ref,
         evidence_digest, occurred_at, slots_json, observed_base_artifact_version_id,
         state, proposal_bundle_id, created_at)
       SELECT id, run_id, publisher_user_id, source_key, route_key, change_id, evidence_ref,
         evidence_digest, occurred_at, slots_json, observed_base_artifact_version_id,
         state, proposal_bundle_id, created_at
       FROM briefing_composition_contributions_v170`,
      `INSERT INTO briefing_composition_targets (
         run_id, group_id, outcome, base_bundle_id, proposal_bundle_id)
       SELECT run_id, group_id, outcome, base_bundle_id, proposal_bundle_id
       FROM briefing_composition_targets_v170`,
      "DROP TABLE briefing_group_review_disposition_items_v170",
      "DROP TABLE briefing_group_review_dispositions_v170",
      "DROP TABLE briefing_group_dispositions_v170",
      "DROP TABLE briefing_group_updates_v170",
      "DROP TABLE briefing_destination_templates_v170",
      "DROP TABLE briefing_composition_inputs_v170",
      "DROP TABLE briefing_composition_contributions_v170",
      "DROP TABLE briefing_composition_targets_v170",
      "DROP TABLE briefing_destination_routes_v170",
      "DROP TABLE briefing_groups_v170",
      "DROP TABLE briefing_destination_owner_guard",
    ],
  },
  {
    version: 172,
    name: "remove_chat_bottom_shelf_user_setting",
    statements: [
      "ALTER TABLE user_settings RENAME TO user_settings_v171",
      USER_SETTINGS_V172_SCHEMA_SQL,
      `INSERT INTO settings (key, value, updated_at)
       SELECT 'chat_entity_link_action', json_extract(legacy.value, '$.clickAction'), legacy.updated_at
         FROM user_settings_v171 legacy
        WHERE legacy.key = 'chat_bottom_shelf'
          AND legacy.user_id = (SELECT value FROM settings WHERE key = 'user.operator_id')
          AND json_valid(legacy.value)
          AND json_extract(legacy.value, '$.clickAction') IN ('preview', 'open')
       ON CONFLICT(key) DO NOTHING`,
      `INSERT INTO user_settings (user_id, key, value, revision, updated_at)
       SELECT user_id, key, value, revision, updated_at FROM user_settings_v171
       WHERE key <> 'chat_bottom_shelf'`,
      "DROP TABLE user_settings_v171",
    ],
  },
  {
    version: 173,
    name: "auth_request_immutable_lifecycle",
    statements: [
      "ALTER TABLE auth_requests ADD COLUMN supersedes_request_id TEXT REFERENCES auth_requests(id) ON DELETE RESTRICT",
      "ALTER TABLE auth_requests ADD COLUMN superseded_by_request_id TEXT REFERENCES auth_requests(id) ON DELETE RESTRICT",
      "ALTER TABLE auth_requests ADD COLUMN custody_work_unit_id TEXT REFERENCES work_units(id) ON DELETE RESTRICT",
      "ALTER TABLE work_units ADD COLUMN owner_credential_id TEXT REFERENCES user_credentials(id) ON DELETE RESTRICT",
      "ALTER TABLE work_units ADD COLUMN custody_generation INTEGER NOT NULL DEFAULT 0 CHECK(custody_generation >= 0)",
      "ALTER TABLE auth_request_actions ADD COLUMN replacement_action_id TEXT REFERENCES auth_request_actions(id) ON DELETE RESTRICT",
      `CREATE TABLE auth_request_lifecycle_events (
        id TEXT PRIMARY KEY,
        auth_request_id TEXT NOT NULL REFERENCES auth_requests(id) ON DELETE RESTRICT,
        revision INTEGER NOT NULL CHECK(revision >= 1),
        event_type TEXT NOT NULL CHECK(event_type IN ('legacy_snapshot','submitted','revised','approved','executing','rejected','withdrawn','superseded','needs_rebase','expired','completed')),
        prior_status TEXT,
        next_status TEXT NOT NULL,
        snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)),
        snapshot_sha256 TEXT NOT NULL CHECK(length(snapshot_sha256) = 64 AND snapshot_sha256 NOT GLOB '*[^0-9a-f]*'),
        prior_snapshot_json TEXT CHECK(prior_snapshot_json IS NULL OR json_valid(prior_snapshot_json)),
        prior_snapshot_sha256 TEXT CHECK(prior_snapshot_sha256 IS NULL OR length(prior_snapshot_sha256) = 64),
        actor_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
        evidence_method TEXT,
        evidence_id TEXT,
        credential_id TEXT REFERENCES user_credentials(id) ON DELETE RESTRICT,
        reason TEXT,
        related_request_id TEXT REFERENCES auth_requests(id) ON DELETE RESTRICT,
        custody_work_unit_id TEXT REFERENCES work_units(id) ON DELETE RESTRICT,
        custody_generation INTEGER,
        authority_path TEXT CHECK(authority_path IN ('custodian','operator_recovery','system','legacy')),
        occurred_at INTEGER NOT NULL,
        UNIQUE(auth_request_id, revision)
      )`,
      "CREATE INDEX idx_auth_request_lifecycle_events_request ON auth_request_lifecycle_events(auth_request_id, revision)",
      `CREATE TRIGGER auth_request_lifecycle_events_immutable_update
        BEFORE UPDATE ON auth_request_lifecycle_events
        BEGIN SELECT RAISE(ABORT, 'auth request lifecycle events are immutable'); END`,
      `CREATE TRIGGER auth_request_lifecycle_events_immutable_delete
        BEFORE DELETE ON auth_request_lifecycle_events
        BEGIN SELECT RAISE(ABORT, 'auth request lifecycle events are immutable'); END`,
      `CREATE TABLE work_unit_custody_events (
        id TEXT PRIMARY KEY,
        work_unit_id TEXT NOT NULL REFERENCES work_units(id) ON DELETE RESTRICT,
        prior_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
        prior_credential_id TEXT REFERENCES user_credentials(id) ON DELETE RESTRICT,
        new_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        new_credential_id TEXT NOT NULL REFERENCES user_credentials(id) ON DELETE RESTRICT,
        prior_generation INTEGER NOT NULL,
        new_generation INTEGER NOT NULL CHECK(new_generation = prior_generation + 1),
        authority_path TEXT NOT NULL CHECK(authority_path IN ('initial_assignment','parent_role_handoff','operator_recovery')),
        parent_role_checkpoint_id TEXT REFERENCES ledger_issue_checkpoints(id) ON DELETE RESTRICT,
        operator_evidence_method TEXT,
        reason TEXT NOT NULL CHECK(length(trim(reason)) > 0),
        occurred_at INTEGER NOT NULL,
        UNIQUE(work_unit_id, new_generation)
      )`,
      `CREATE TRIGGER work_unit_custody_events_immutable_update
        BEFORE UPDATE ON work_unit_custody_events
        BEGIN SELECT RAISE(ABORT, 'work unit custody events are immutable'); END`,
      `CREATE TRIGGER work_unit_custody_events_immutable_delete
        BEFORE DELETE ON work_unit_custody_events
        BEGIN SELECT RAISE(ABORT, 'work unit custody events are immutable'); END`,
      `WITH snapshots AS (
        SELECT ar.*,
          json_object(
            'request', json_object(
              'id', ar.id, 'session_id', ar.session_id, 'requested_by_user_id', ar.requested_by_user_id,
              'requester_evidence_method', ar.requester_evidence_method,
              'requester_credential_id', ar.requester_credential_id, 'type', ar.type,
              'command', ar.command, 'title', ar.title, 'cwd', ar.cwd, 'status', ar.status,
              'repo', ar.repo, 'base_branch', ar.base_branch, 'head_branch', ar.head_branch,
              'merge_head_sha', ar.merge_head_sha, 'issue_references', json(ar.issue_references),
              'issue_closures', json(ar.issue_closures), 'created_at', ar.created_at,
              'updated_at', ar.updated_at, 'approved_at', ar.approved_at, 'resolved_at', ar.resolved_at,
              'expires_at', ar.expires_at, 'exit_code', ar.exit_code, 'error', ar.error
            ),
            'actions', json(COALESCE((
              SELECT json_group_array(json(action_json)) FROM (
                SELECT json_object(
                  'id', action.id, 'ordinal', action.ordinal, 'kind', action.kind,
                  'target_issue_ref', action.target_issue_ref, 'payload', json(action.payload),
                  'state', action.state, 'target_digest', action.target_digest,
                  'staged_at', action.staged_at, 'updated_at', action.updated_at,
                  'applied_at', action.applied_at, 'outcome_detail', action.outcome_detail
                ) AS action_json
                FROM auth_request_actions action
                WHERE action.auth_request_id = ar.id
                ORDER BY action.ordinal, action.id
              )
            ), '[]'))
          ) AS lifecycle_snapshot
        FROM auth_requests ar
      )
      INSERT INTO auth_request_lifecycle_events (
        id, auth_request_id, revision, event_type, prior_status, next_status,
        snapshot_json, snapshot_sha256, actor_user_id, evidence_method,
        credential_id, reason, custody_work_unit_id, custody_generation, authority_path, occurred_at
      )
      SELECT
        lower(hex(randomblob(16))), id, 1, 'legacy_snapshot', NULL, status,
        lifecycle_snapshot, mandible_sha256(lifecycle_snapshot),
        NULL, NULL, NULL,
        'Baseline captured during migration; earlier transition provenance is unknown.',
        NULL, NULL, 'legacy', updated_at
      FROM snapshots`,
    ],
  },
  {
    version: 174,
    name: "backfill_canonical_artifact_parent_lineage",
    statements: [
      `UPDATE artifact_version AS child
          SET source_locator_json = json_set(
            child.source_locator_json,
            '$.parent_version_id',
            (SELECT parent.id
               FROM artifact_version AS parent
              WHERE parent.artifact_id = child.artifact_id
                AND parent.version_no = child.version_no - 1)
          )
        WHERE child.version_no > 1
          AND json_valid(child.source_locator_json)
          AND (json_type(child.source_locator_json, '$.parent_version_id') IS NULL
            OR json_type(child.source_locator_json, '$.parent_version_id') = 'null')
          AND EXISTS (
            SELECT 1
              FROM artifact_version AS parent
             WHERE parent.artifact_id = child.artifact_id
               AND parent.version_no = child.version_no - 1
          )`,
    ],
  },
  {
    version: 175,
    name: "provider_first_conversation_spawn",
    statements: [
      "DROP TRIGGER conversation_spawn_events_immutable_update",
      "DROP TRIGGER conversation_spawn_events_immutable_delete",
      "DROP INDEX idx_conversation_spawn_requests_state",
      "ALTER TABLE conversation_spawn_events RENAME TO conversation_spawn_events_v174",
      "ALTER TABLE conversation_spawn_requests RENAME TO conversation_spawn_requests_v174",
      ...CONVERSATION_SPAWN_SCHEMA_V2_SQL,
      `INSERT INTO conversation_spawn_requests (
         id, schema_version, idempotency_key, request_digest, request_json, provider,
         project_id, checkout_id, topology_kind, topology_target_conversation_id,
         state, attempt_count, native_session_id, provider_session_id, provider_receipt_json,
         initial_message_state, error_json, created_at, updated_at)
       SELECT id, schema_version, idempotency_key, request_digest, request_json, provider,
         project_id, checkout_id, topology_kind, topology_target_conversation_id,
         state, attempt_count, native_session_id, provider_session_id, provider_receipt_json,
         initial_message_state, error_json, created_at, updated_at
       FROM conversation_spawn_requests_v174`,
      `INSERT INTO conversation_spawn_events
         (id, spawn_id, ordinal, event_kind, event_json, created_at)
       SELECT id, spawn_id, ordinal, event_kind, event_json, created_at
       FROM conversation_spawn_events_v174`,
      "DROP TABLE conversation_spawn_events_v174",
      "DROP TABLE conversation_spawn_requests_v174",
    ],
  },
  {
    version: 176,
    name: "immutable_auth_change_reports",
    statements: [
      `ALTER TABLE auth_requests ADD COLUMN change_report_json TEXT
         CHECK(change_report_json IS NULL OR (
           json_valid(change_report_json)
           AND json_extract(change_report_json, '$.schema') = 'mandible-auth-change-report@1'
           AND json_type(change_report_json, '$.files') = 'array'
           AND json_extract(change_report_json, '$.totals.files') = json_array_length(json_extract(change_report_json, '$.files'))
         ))`,
      `CREATE TRIGGER auth_change_report_insert_consistent
         BEFORE INSERT ON auth_requests
         WHEN NEW.change_report_json IS NOT NULL AND (
           NEW.files_changed IS NOT json_extract(NEW.change_report_json, '$.totals.files')
           OR NEW.additions IS NOT json_extract(NEW.change_report_json, '$.totals.additions')
           OR NEW.deletions IS NOT json_extract(NEW.change_report_json, '$.totals.deletions')
         )
         BEGIN SELECT RAISE(ABORT, 'auth change report totals must own headline counts'); END`,
      `CREATE TRIGGER auth_change_report_immutable_update
         BEFORE UPDATE OF change_report_json ON auth_requests
         WHEN OLD.change_report_json IS NOT NEW.change_report_json
         BEGIN SELECT RAISE(ABORT, 'auth change reports are immutable'); END`,
      `CREATE TRIGGER auth_change_report_counts_immutable_update
         BEFORE UPDATE OF files_changed, additions, deletions ON auth_requests
         WHEN OLD.change_report_json IS NOT NULL AND (
           OLD.files_changed IS NOT NEW.files_changed
           OR OLD.additions IS NOT NEW.additions
           OR OLD.deletions IS NOT NEW.deletions
         )
         BEGIN SELECT RAISE(ABORT, 'captured auth headline counts are immutable'); END`,
    ],
  },
  {
    version: 177,
    name: "unified_chat_creation_lifecycle",
    statements: [
      "DROP TRIGGER conversation_spawn_events_immutable_update",
      "DROP TRIGGER conversation_spawn_events_immutable_delete",
      "DROP INDEX idx_conversation_spawn_requests_state",
      "ALTER TABLE conversation_spawn_events RENAME TO conversation_spawn_events_v175",
      "ALTER TABLE conversation_spawn_requests RENAME TO conversation_spawn_requests_v175",
      ...CONVERSATION_SPAWN_SCHEMA_SQL,
      `INSERT INTO conversation_spawn_requests (
         id, schema_version, idempotency_key, request_digest, request_json, provider,
         project_id, checkout_id, topology_kind, topology_target_conversation_id,
         state, attempt_count, native_session_id, provider_session_id, provider_receipt_json,
         initial_message_state, error_json, created_at, updated_at)
       SELECT id, schema_version, idempotency_key, request_digest, request_json, provider,
         project_id, checkout_id, topology_kind, topology_target_conversation_id,
         state, attempt_count, native_session_id, provider_session_id, provider_receipt_json,
         initial_message_state, error_json, created_at, updated_at
       FROM conversation_spawn_requests_v175`,
      `INSERT INTO conversation_spawn_events
         (id, spawn_id, ordinal, event_kind, event_json, created_at)
       SELECT id, spawn_id, ordinal, event_kind, event_json, created_at
       FROM conversation_spawn_events_v175`,
      "DROP TABLE conversation_spawn_events_v175",
      "DROP TABLE conversation_spawn_requests_v175",
    ],
  },
  {
    version: 178,
    name: "mandible_conversation_archive_state",
    statements: [
      `CREATE TABLE conversation_archive_states (
        conversation_id TEXT PRIMARY KEY,
        archived_at INTEGER NOT NULL CHECK(archived_at > 0)
      )`,
    ],
  },
  {
    version: 179,
    name: "briefing_destination_publication_modes",
    statements: [
      `CREATE TABLE IF NOT EXISTS briefing_destination_policies (
        route_key TEXT PRIMARY KEY REFERENCES briefing_destination_routes(route_key) ON DELETE RESTRICT,
        publication_mode TEXT NOT NULL CHECK(publication_mode IN ('reviewed-document','published-report')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `INSERT INTO briefing_destination_policies (route_key, publication_mode, created_at, updated_at)
       SELECT route_key, 'reviewed-document', created_at, updated_at FROM briefing_destination_routes`,
      `CREATE TABLE IF NOT EXISTS briefing_composition_report_publications (
        run_id TEXT NOT NULL REFERENCES briefing_composition_runs(id) ON DELETE RESTRICT,
        logical_artifact_id TEXT NOT NULL REFERENCES artifact(id) ON DELETE RESTRICT,
        group_id TEXT NOT NULL REFERENCES briefing_groups(id) ON DELETE RESTRICT,
        briefing_id TEXT NOT NULL REFERENCES briefings(id) ON DELETE RESTRICT,
        outcome TEXT NOT NULL CHECK(outcome IN ('unchanged','published')),
        previous_round_id TEXT NOT NULL REFERENCES briefing_rounds(id) ON DELETE RESTRICT,
        current_round_id TEXT NOT NULL REFERENCES briefing_rounds(id) ON DELETE RESTRICT,
        previous_artifact_version_id TEXT NOT NULL REFERENCES artifact_version(id) ON DELETE RESTRICT,
        current_artifact_version_id TEXT NOT NULL REFERENCES artifact_version(id) ON DELETE RESTRICT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(run_id, logical_artifact_id),
        CHECK((outcome = 'unchanged' AND previous_round_id = current_round_id
          AND previous_artifact_version_id = current_artifact_version_id)
          OR (outcome = 'published' AND previous_round_id != current_round_id))
      )`,
    ],
  },
  {
    version: 180,
    name: "briefing_report_round_compare_and_swap",
    statements: [
      "ALTER TABLE briefing_composition_inputs ADD COLUMN expected_current_round_id TEXT REFERENCES briefing_rounds(id) ON DELETE RESTRICT",
    ],
  },
  {
    version: 181,
    name: "manual_briefing_group_review",
    statements: [
      "DROP INDEX idx_briefing_group_review_dispositions_group",
      ...BRIEFING_GROUP_SCHEMA_SQL.filter((sql) => sql.startsWith("CREATE TRIGGER IF NOT EXISTS briefing_group_review_"))
        .map((sql) => `DROP TRIGGER ${sql.split(/\s+/)[5]}`),
      "ALTER TABLE briefing_group_review_disposition_items RENAME TO briefing_group_review_disposition_items_v180",
      "ALTER TABLE briefing_group_review_destination_items RENAME TO briefing_group_review_destination_items_v180",
      "ALTER TABLE briefing_group_review_dispositions RENAME TO briefing_group_review_dispositions_v180",
      ...BRIEFING_GROUP_SCHEMA_SQL.filter((sql) => /(?:CREATE TABLE IF NOT EXISTS|CREATE TRIGGER IF NOT EXISTS) briefing_group_review_|CREATE INDEX IF NOT EXISTS idx_briefing_group_review_/.test(sql)),
      "INSERT INTO briefing_group_review_dispositions SELECT * FROM briefing_group_review_dispositions_v180",
      "INSERT INTO briefing_group_review_disposition_items SELECT * FROM briefing_group_review_disposition_items_v180",
      "INSERT INTO briefing_group_review_destination_items SELECT * FROM briefing_group_review_destination_items_v180",
      "DROP TABLE briefing_group_review_disposition_items_v180",
      "DROP TABLE briefing_group_review_destination_items_v180",
      "DROP TABLE briefing_group_review_dispositions_v180",
    ],
  },
  {
    version: 182,
    name: "briefing_destination_mutation_receipts",
    statements: [...BRIEFING_DESTINATION_MUTATION_SCHEMA_SQL],
  },
  {
    version: 183,
    name: "issue_work_notes_and_kind_retirement",
    requires_foreign_keys_off: true,
    statements: [
      `CREATE TEMP TABLE ledger_migration_events (
        event_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        occurred_at INTEGER NOT NULL
      )`,
      `CREATE TEMP TABLE ledger_resolution_migration (
        issue_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        previous_resolution TEXT,
        next_resolution TEXT,
        legacy_updated_at INTEGER NOT NULL,
        occurred_at INTEGER NOT NULL,
        observed_at INTEGER NOT NULL,
        event_id TEXT NOT NULL UNIQUE
      )`,
      `INSERT INTO ledger_resolution_migration (
        issue_id, project_id, previous_resolution, next_resolution, legacy_updated_at, occurred_at, observed_at,
        event_id
      )
      SELECT id, project_id, resolution,
        CASE resolution
          WHEN 'fixed' THEN 'delivered'
          WHEN 'merged' THEN 'delivered'
          WHEN 'obsolete' THEN 'wontfix'
          WHEN 'duplicate' THEN 'duplicate'
          WHEN 'wontfix' THEN 'wontfix'
          ELSE NULL
        END,
        updated_at,
        CAST(strftime('%s', 'now') AS INTEGER) * 1000,
        CAST(strftime('%s', 'now') AS INTEGER) * 1000,
        lower(hex(randomblob(32)))
      FROM ledger_issues
      WHERE resolution IN ('fixed', 'merged', 'obsolete')`,
      `CREATE TEMP TABLE ledger_issue_lifecycle_guard (
        check_name TEXT PRIMARY KEY,
        offending INTEGER NOT NULL CONSTRAINT v183_metadata_requires_explicit_review CHECK(offending = 0)
      )`,
      `INSERT INTO ledger_issue_lifecycle_guard (check_name, offending)
       SELECT 'closed_without_resolution', COUNT(*)
       FROM ledger_issues
       WHERE status = 'closed' AND (resolution IS NULL OR resolution IN ('invalid', 'unknown'))`,
      `INSERT INTO ledger_issue_lifecycle_guard (check_name, offending)
       SELECT 'open_with_resolution', COUNT(*)
       FROM ledger_issues
       WHERE status = 'open' AND resolution IS NOT NULL`,
      `CREATE TEMP TABLE ledger_parent_label_migration (
        issue_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        label TEXT NOT NULL,
        parent_ref TEXT NOT NULL,
        parent_project_id TEXT,
        resolved_parent_id TEXT,
        match_count INTEGER NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        occurred_at INTEGER NOT NULL,
        PRIMARY KEY(issue_id, label)
      )`,
      `WITH parsed AS (
        SELECT l.issue_id, i.project_id, l.label,
          CASE
            WHEN l.label LIKE 'parent:%' THEN substr(l.label, length('parent:') + 1)
            ELSE substr(l.label, length('mandible:parent:') + 1)
          END AS parent_ref
        FROM ledger_labels l
        JOIN ledger_issues i ON i.id = l.issue_id
        WHERE l.deleted_at IS NULL
          AND (l.label LIKE 'parent:%' OR l.label LIKE 'mandible:parent:%')
      ), candidates AS (
        SELECT p.issue_id, p.project_id, p.label, p.parent_ref,
          parent.id AS parent_id, parent.project_id AS parent_project_id
        FROM parsed p
        LEFT JOIN ledger_issues parent
          ON parent.id = p.parent_ref
          OR (parent.project_id = p.project_id AND parent.short_id = p.parent_ref)
          OR EXISTS (
            SELECT 1 FROM ledger_issue_aliases alias
            WHERE alias.issue_id = parent.id
              AND alias.project_id = p.project_id
              AND alias.alias = p.parent_ref
          )
      )
      INSERT INTO ledger_parent_label_migration (
        issue_id, project_id, label, parent_ref, parent_project_id, resolved_parent_id,
        match_count, event_id, occurred_at
      )
      SELECT issue_id, project_id, label, parent_ref,
        CASE WHEN COUNT(DISTINCT parent_id) = 1 THEN MAX(parent_project_id) END,
        CASE WHEN COUNT(DISTINCT parent_id) = 1 THEN MAX(parent_id) END,
        COUNT(DISTINCT parent_id), lower(hex(randomblob(32))),
        CAST(strftime('%s', 'now') AS INTEGER) * 1000
      FROM candidates
      GROUP BY issue_id, project_id, label, parent_ref`,
      `INSERT INTO ledger_issue_lifecycle_guard (check_name, offending)
       SELECT 'unresolved_parent_reference', COUNT(*)
       FROM ledger_parent_label_migration WHERE match_count <> 1`,
      `CREATE TEMP TABLE ledger_parent_relationship_migration AS
      SELECT p.resolved_parent_id AS parent_id, p.issue_id AS child_id,
        p.parent_project_id, p.project_id, 'migration-v183-parent-edge:' || p.resolved_parent_id || ':' || p.issue_id AS relationship_id,
        'migration-v183-parent:' || p.resolved_parent_id || ':' || p.issue_id AS action_id,
        lower(hex(randomblob(32))) AS event_id, p.occurred_at
      FROM ledger_parent_label_migration p
      WHERE p.match_count = 1 AND p.resolved_parent_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM ledger_relationship_edges r
          WHERE r.source_issue_id = p.resolved_parent_id
            AND r.target_issue_id = p.issue_id
            AND r.link_type = 'parent_child'
        )
      GROUP BY p.resolved_parent_id, p.issue_id, p.parent_project_id, p.project_id, p.occurred_at`,
      `CREATE TEMP TABLE ledger_kind_migration (
        issue_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        previous_kind TEXT NOT NULL,
        next_kind TEXT NOT NULL CHECK(next_kind IN ('bug','feature','maintenance','experiment','tracker','umbrella','unknown')),
        event_id TEXT NOT NULL UNIQUE,
        occurred_at INTEGER NOT NULL
      )`,
      `CREATE TEMP TABLE ledger_kind_candidates AS
        SELECT i.id, i.project_id, i.kind,
          (SELECT COUNT(DISTINCT CASE l.label
             WHEN 'error' THEN 'bug'
             WHEN 'enhancement' THEN 'feature'
             WHEN 'coordination' THEN 'tracker'
             ELSE l.label END)
             FROM ledger_labels l
            WHERE l.issue_id = i.id AND l.deleted_at IS NULL
              AND l.label IN ('bug','error','feature','enhancement','maintenance','experiment','coordination','umbrella','unknown')) AS candidate_count,
          (SELECT MAX(CASE WHEN l.label IN ('task','question') THEN 1 ELSE 0 END)
             FROM ledger_labels l
            WHERE l.issue_id = i.id AND l.deleted_at IS NULL) AS retired_label,
          (SELECT MAX(CASE l.label
             WHEN 'error' THEN 'bug'
             WHEN 'enhancement' THEN 'feature'
             WHEN 'coordination' THEN 'tracker'
             ELSE l.label END)
             FROM ledger_labels l
            WHERE l.issue_id = i.id AND l.deleted_at IS NULL
              AND l.label IN ('bug','error','feature','enhancement','maintenance','experiment','coordination','umbrella','unknown')) AS candidate_kind
        FROM ledger_issues i`,
      `INSERT INTO ledger_kind_migration (
        issue_id, project_id, previous_kind, next_kind, event_id, occurred_at
      )
      SELECT id, project_id, kind,
        CASE
          WHEN kind = 'error' THEN 'bug'
          WHEN kind = 'enhancement' THEN 'feature'
          WHEN kind = 'coordination' THEN 'tracker'
          WHEN kind IN ('deferred','task','question') THEN 'unknown'
          WHEN candidate_count = 1 AND kind IN ('unknown','bug','feature','maintenance','experiment','tracker','umbrella')
            AND (kind = candidate_kind OR kind = 'unknown') THEN candidate_kind
          ELSE kind
        END,
        lower(hex(randomblob(32))), CAST(strftime('%s', 'now') AS INTEGER) * 1000
      FROM ledger_kind_candidates
      WHERE kind IN ('error','enhancement','coordination','deferred','task','question')
         OR (candidate_count = 1 AND (kind = 'unknown' OR kind = candidate_kind))`,
      `INSERT INTO ledger_issue_lifecycle_guard (check_name, offending)
      SELECT 'unreviewed_ambiguous_kind', COUNT(*)
      FROM ledger_kind_candidates c
      WHERE (
          c.candidate_count > 1
          OR c.retired_label = 1
          OR (c.candidate_count = 1
              AND c.kind NOT IN ('unknown','bug','feature','maintenance','experiment','tracker','umbrella')
              AND c.kind NOT IN ('error','enhancement','coordination','deferred','task','question'))
          OR (c.candidate_count = 1
              AND c.kind IN ('bug','feature','maintenance','experiment','tracker','umbrella')
              AND c.kind <> c.candidate_kind)
        )`,
      `INSERT INTO ledger_issue_lifecycle_guard (check_name, offending)
       SELECT 'branch_label_without_structured_row', COUNT(*)
       FROM ledger_labels l
       LEFT JOIN issue_branches b
         ON b.issue_id = l.issue_id
        AND b.branch = substr(l.label, length('mandible:branch:') + 1)
       WHERE l.deleted_at IS NULL
         AND l.label LIKE 'mandible:branch:%'
         AND b.issue_id IS NULL`,
      `INSERT INTO ledger_issue_lifecycle_guard (check_name, offending)
       SELECT 'worker_status_label_drift', COUNT(*)
       FROM ledger_labels l
       JOIN ledger_issues i ON i.id = l.issue_id
       WHERE l.deleted_at IS NULL
         AND l.label IN (
           'mandible:status:none', 'mandible:status:in_progress',
           'mandible:status:done', 'mandible:status:blocked',
           'mandible:status:pivot-needed'
         )
         AND i.worker_status <> CASE l.label
           WHEN 'mandible:status:none' THEN 'none'
           WHEN 'mandible:status:in_progress' THEN 'in_progress'
           WHEN 'mandible:status:done' THEN 'done'
           WHEN 'mandible:status:blocked' THEN 'blocked'
           WHEN 'mandible:status:pivot-needed' THEN 'pivot-needed'
         END`,
      `CREATE TEMP TABLE ledger_metadata_label_migration (
        issue_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        label TEXT NOT NULL,
        reason TEXT NOT NULL,
        resolved_parent_id TEXT,
        parent_match_count INTEGER,
        event_id TEXT NOT NULL UNIQUE,
        occurred_at INTEGER NOT NULL,
        PRIMARY KEY(issue_id, label)
      )`,
      `INSERT INTO ledger_metadata_label_migration (
        issue_id, project_id, label, reason, resolved_parent_id,
        parent_match_count, event_id, occurred_at
      )
      SELECT l.issue_id, i.project_id, l.label,
        CASE
          WHEN l.label LIKE 'parent:%' OR l.label LIKE 'mandible:parent:%' THEN 'parent_reference'
          WHEN l.label LIKE 'mandible:branch:%' THEN 'branch_reference'
          WHEN l.label LIKE 'mandible:status:%' THEN 'worker_status'
          WHEN l.label LIKE 'mandible:priority:%' OR l.label = 'important' THEN 'priority'
          WHEN l.label = 'user-action-required' THEN 'user_action_required'
          WHEN l.label IN ('bug','error','feature','enhancement','maintenance','experiment','coordination','umbrella','unknown','task','question','deferred') THEN 'kind'
          ELSE 'legacy_resolution'
        END,
        p.resolved_parent_id, p.match_count, lower(hex(randomblob(32))),
        CAST(strftime('%s', 'now') AS INTEGER) * 1000
      FROM ledger_labels l
      JOIN ledger_issues i ON i.id = l.issue_id
      LEFT JOIN ledger_parent_label_migration p
        ON p.issue_id = l.issue_id AND p.label = l.label
      WHERE l.deleted_at IS NULL
        AND (
          l.label IN (
            'bug','error','feature','enhancement','maintenance','experiment','coordination','umbrella','unknown',
            'task','question','deferred','merged','fixed','duplicate','invalid','obsolete','wontfix','superseded',
            'open','closed','important','user-action-required'
          )
          OR l.label LIKE 'mandible:branch:%'
          OR l.label LIKE 'mandible:parent:%'
          OR l.label LIKE 'parent:%'
          OR l.label IN ('mandible:priority:low','mandible:priority:normal','mandible:priority:high','mandible:priority:urgent','mandible:priority:unknown')
          OR l.label IN ('mandible:status:none','mandible:status:in_progress','mandible:status:done','mandible:status:blocked','mandible:status:pivot-needed')
        )`,
      "DROP INDEX idx_ledger_issues_author_user",
      "DROP INDEX idx_ledger_issues_kind",
      "DROP INDEX idx_ledger_issues_project_short_id",
      "DROP INDEX idx_ledger_issues_project_status_updated",
      `CREATE TABLE ledger_issues_new (
        id TEXT PRIMARY KEY,
        short_id TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL REFERENCES ledger_projects(id) ON DELETE RESTRICT,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        work_notes TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('open','closed')),
        resolution TEXT CHECK(resolution IN ('delivered','duplicate','wontfix') OR resolution IS NULL),
        kind TEXT NOT NULL DEFAULT 'unknown'
          CHECK(kind IN ('bug','feature','maintenance','experiment','tracker','umbrella','unknown')),
        priority TEXT NOT NULL DEFAULT 'unknown'
          CHECK(priority IN ('low','normal','high','urgent','unknown')),
        author_actor_id TEXT,
        author_actor_type TEXT NOT NULL DEFAULT 'external_adapter'
          CHECK(author_actor_type IN ('mandible_user','agent','system','external_adapter')),
        author_display TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'mandible'
          CHECK(source IN ('mandible','git_bug','auth_queue','session','work_unit','import','system')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        closed_at INTEGER,
        deleted_at INTEGER
      , worker_status TEXT NOT NULL DEFAULT 'none'
          CHECK(worker_status IN ('none','in_progress','done','blocked','pivot-needed')),
        author_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
        evidence_method TEXT,
        evidence_id TEXT REFERENCES attribution_evidence(id) ON DELETE SET NULL,
        CHECK((status = 'open' AND resolution IS NULL) OR (status = 'closed' AND resolution IS NOT NULL))
      )`,
      `INSERT INTO ledger_issues_new (
        id, short_id, project_id, title, body, work_notes, status, resolution, kind, priority,
        author_actor_id, author_actor_type, author_display, source, created_at, updated_at,
        closed_at, deleted_at, worker_status, author_user_id, evidence_method, evidence_id
      )
      SELECT id, short_id, project_id, title, body,
        CASE WHEN kind = 'deferred'
          THEN 'this issue had kind ''deferred'', when ''deferred'' was a kind'
          ELSE '' END
        || CASE WHEN EXISTS (
            SELECT 1 FROM ledger_labels l
             WHERE l.issue_id = ledger_issues.id
               AND l.label = 'deferred'
               AND l.deleted_at IS NULL
          ) THEN CASE WHEN kind IN ('deferred', 'task', 'question') THEN char(10) ELSE '' END
            || 'this issue had an active ''deferred'' label, when ''deferred'' was an active label'
          ELSE '' END
        || CASE WHEN EXISTS (
            SELECT 1 FROM ledger_labels l
             WHERE l.issue_id = ledger_issues.id
               AND l.label = 'user-action-required'
               AND l.deleted_at IS NULL
          ) THEN CASE
            WHEN kind = 'deferred' OR EXISTS (
              SELECT 1 FROM ledger_labels l2
               WHERE l2.issue_id = ledger_issues.id
                 AND l2.label = 'deferred'
                 AND l2.deleted_at IS NULL
            ) THEN char(10)
            ELSE '' END || 'user action required'
          ELSE '' END,
        status,
        COALESCE(
          (SELECT m.next_resolution FROM ledger_resolution_migration m WHERE m.issue_id = ledger_issues.id),
          CASE resolution
            WHEN 'fixed' THEN 'delivered'
            WHEN 'merged' THEN 'delivered'
            WHEN 'obsolete' THEN 'wontfix'
            WHEN 'invalid' THEN NULL
            WHEN 'unknown' THEN NULL
            ELSE resolution
          END
        ),
        COALESCE(
          (SELECT m.next_kind FROM ledger_kind_migration m WHERE m.issue_id = ledger_issues.id),
          CASE
            WHEN kind = 'error' THEN 'bug'
            WHEN kind = 'enhancement' THEN 'feature'
            WHEN kind = 'coordination' THEN 'tracker'
            WHEN kind IN ('deferred', 'task', 'question') THEN 'unknown'
            ELSE kind
          END
        ),
        CASE
          WHEN EXISTS (SELECT 1 FROM ledger_labels l WHERE l.issue_id = ledger_issues.id AND l.deleted_at IS NULL AND l.label IN ('important','mandible:priority:high')) THEN 'high'
          WHEN EXISTS (SELECT 1 FROM ledger_labels l WHERE l.issue_id = ledger_issues.id AND l.deleted_at IS NULL AND l.label = 'mandible:priority:urgent') THEN 'urgent'
          WHEN EXISTS (SELECT 1 FROM ledger_labels l WHERE l.issue_id = ledger_issues.id AND l.deleted_at IS NULL AND l.label = 'mandible:priority:normal') THEN 'normal'
          WHEN EXISTS (SELECT 1 FROM ledger_labels l WHERE l.issue_id = ledger_issues.id AND l.deleted_at IS NULL AND l.label = 'mandible:priority:low') THEN 'low'
          ELSE priority
        END,
        author_actor_id, author_actor_type, author_display, source, created_at, updated_at,
        closed_at, deleted_at, worker_status, author_user_id, evidence_method, evidence_id
      FROM ledger_issues`,
      "DROP TABLE ledger_issues",
      `CREATE TABLE ledger_issues (
        id TEXT PRIMARY KEY,
        short_id TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL REFERENCES ledger_projects(id) ON DELETE RESTRICT,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        work_notes TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('open','closed')),
        resolution TEXT CHECK(resolution IN ('delivered','duplicate','wontfix') OR resolution IS NULL),
        kind TEXT NOT NULL DEFAULT 'unknown'
          CHECK(kind IN ('bug','feature','maintenance','experiment','tracker','umbrella','unknown')),
        priority TEXT NOT NULL DEFAULT 'unknown'
          CHECK(priority IN ('low','normal','high','urgent','unknown')),
        author_actor_id TEXT,
        author_actor_type TEXT NOT NULL DEFAULT 'external_adapter'
          CHECK(author_actor_type IN ('mandible_user','agent','system','external_adapter')),
        author_display TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'mandible'
          CHECK(source IN ('mandible','git_bug','auth_queue','session','work_unit','import','system')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        closed_at INTEGER,
        deleted_at INTEGER
      , worker_status TEXT NOT NULL DEFAULT 'none'
        CHECK(worker_status IN ('none','in_progress','done','blocked','pivot-needed')), author_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT, evidence_method TEXT, evidence_id TEXT REFERENCES attribution_evidence(id) ON DELETE SET NULL,
        CHECK((status = 'open' AND resolution IS NULL) OR (status = 'closed' AND resolution IS NOT NULL)))`,
      `INSERT INTO ledger_issues
        SELECT id, short_id, project_id, title, body, work_notes, status, resolution, kind, priority,
          author_actor_id, author_actor_type, author_display, source, created_at, updated_at,
          closed_at, deleted_at, worker_status, author_user_id, evidence_method, evidence_id
        FROM ledger_issues_new`,
      "DROP TABLE ledger_issues_new",
      `INSERT INTO ledger_relationship_edges (
        id, source_entity_type, source_entity_id, source_project_id, source_issue_id,
        target_entity_type, target_entity_id, target_project_id, target_issue_id,
        link_type, provenance, note, action_id, actor_id, actor_type, source,
        metadata_json, created_at, updated_at, deleted_at
      )
      SELECT relationship_id, 'issue', parent_id, parent_project_id, parent_id,
        'issue', child_id, project_id, child_id, 'parent_child', 'system',
        'Migrated from parent label', action_id, 'schema-migration-v183', 'system', 'system',
        json_object('migration', 'metadata_label_retirement', 'source_label', (
          SELECT MIN(p.label) FROM ledger_parent_label_migration p
          WHERE p.resolved_parent_id = m.parent_id AND p.issue_id = m.child_id
        )), occurred_at, occurred_at, NULL
      FROM ledger_parent_relationship_migration m`,
      `INSERT INTO ledger_events (
        id, entity_type, entity_id, event_type, actor_id, actor_type, source,
        payload_json, occurred_at, observed_at, actor_user_id, evidence_method, evidence_id
      )
      SELECT event_id, 'issue', issue_id, 'issue.updated', 'schema-migration-v183', 'system', 'system',
        json_object(
          'issue_id', issue_id,
          'patch', json_object('resolution', next_resolution),
          'previous_resolution', previous_resolution,
          'resolution', next_resolution,
          'migration', 'resolution_retirement',
          'retired_resolution', previous_resolution,
          'replacement_resolution', next_resolution,
          'legacy_updated_at', legacy_updated_at
        ),
        occurred_at, observed_at, NULL, NULL, NULL
      FROM ledger_resolution_migration`,
      `INSERT INTO ledger_migration_events (event_id, project_id, occurred_at)
       SELECT event_id, project_id, occurred_at FROM ledger_resolution_migration`,
      `INSERT INTO ledger_events (
        id, entity_type, entity_id, event_type, actor_id, actor_type, source,
        payload_json, occurred_at, observed_at, actor_user_id, evidence_method, evidence_id
      )
      SELECT event_id, 'issue', issue_id, 'issue.updated', 'schema-migration-v183', 'system', 'system',
        json_object(
          'issue_id', issue_id,
          'patch', json_object('kind', next_kind),
          'previous_kind', previous_kind,
          'kind', next_kind,
          'migration', 'kind_normalization'
        ),
        occurred_at, occurred_at, NULL, NULL, NULL
      FROM ledger_kind_migration`,
      `INSERT INTO ledger_migration_events (event_id, project_id, occurred_at)
       SELECT event_id, project_id, occurred_at FROM ledger_kind_migration`,
      `INSERT INTO ledger_events (
        id, entity_type, entity_id, event_type, actor_id, actor_type, source,
        payload_json, occurred_at, observed_at, actor_user_id, evidence_method, evidence_id
      )
      SELECT event_id, 'issue_relationship_edge', relationship_id, 'relationship.upserted',
        'schema-migration-v183', 'system', 'system',
        json_object(
          'relationship_id', relationship_id,
          'source_issue_id', parent_id,
          'target_issue_id', child_id,
          'relationship_type', 'parent_child',
          'migration', 'parent_label_normalization',
          'action_id', action_id
        ), occurred_at, occurred_at, NULL, NULL, NULL
      FROM ledger_parent_relationship_migration`,
      `INSERT INTO ledger_migration_events (event_id, project_id, occurred_at)
       SELECT event_id, project_id, occurred_at FROM ledger_parent_relationship_migration`,
      `INSERT INTO ledger_events (
        id, entity_type, entity_id, event_type, actor_id, actor_type, source,
        payload_json, occurred_at, observed_at, actor_user_id, evidence_method, evidence_id
      )
      SELECT event_id, 'issue', issue_id, 'label.updated', 'schema-migration-v183', 'system', 'system',
        json_object(
          'issue_id', issue_id,
          'label', label,
          'present', 0,
          'migration', 'metadata_label_retirement',
          'reason', reason,
          'resolved_parent_id', resolved_parent_id,
          'parent_match_count', parent_match_count
        ), occurred_at, occurred_at, NULL, NULL, NULL
      FROM ledger_metadata_label_migration`,
      `INSERT INTO ledger_migration_events (event_id, project_id, occurred_at)
       SELECT event_id, project_id, occurred_at FROM ledger_metadata_label_migration`,
      `CREATE TABLE ledger_body_revisions_new (
        id TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL CHECK(entity_type IN ('issue_body','issue_work_notes','comment_body')),
        entity_id TEXT NOT NULL,
        issue_id TEXT NOT NULL REFERENCES ledger_issues(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES ledger_projects(id) ON DELETE RESTRICT,
        revision_no INTEGER NOT NULL,
        event_id TEXT UNIQUE REFERENCES ledger_events(id) ON DELETE SET NULL,
        actor_id TEXT,
        actor_type TEXT NOT NULL CHECK(actor_type IN ('mandible_user','agent','system','external_adapter')),
        source TEXT NOT NULL CHECK(source IN ('mandible','git_bug','auth_queue','session','work_unit','import','system')),
        reason TEXT NOT NULL DEFAULT 'edit'
          CHECK(reason IN ('create','edit','import_snapshot','external_update','normalize','migration_snapshot','restore')),
        occurred_at INTEGER NOT NULL,
        observed_at INTEGER NOT NULL,
        base_revision_id TEXT REFERENCES ledger_body_revisions(id) ON DELETE SET NULL,
        base_hash TEXT,
        new_hash TEXT NOT NULL,
        snapshot_body TEXT NOT NULL,
        patch_format TEXT,
        patch_text TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        redacted_at INTEGER,
        redacted_by_actor_id TEXT,
        redaction_reason TEXT,
        actor_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
        evidence_method TEXT,
        evidence_id TEXT REFERENCES attribution_evidence(id) ON DELETE SET NULL,
        redacted_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
        UNIQUE(entity_type, entity_id, revision_no)
      )`,
      `INSERT INTO ledger_body_revisions_new
        SELECT id, entity_type, entity_id, issue_id, project_id, revision_no, event_id,
          actor_id, actor_type, source, reason, occurred_at, observed_at, base_revision_id,
          base_hash, new_hash, snapshot_body, patch_format, patch_text, metadata_json,
          redacted_at, redacted_by_actor_id, redaction_reason, actor_user_id, evidence_method,
          evidence_id, redacted_by_user_id
        FROM ledger_body_revisions`,
      "DROP INDEX idx_ledger_body_revisions_entity",
      "DROP INDEX idx_ledger_body_revisions_event",
      "DROP INDEX idx_ledger_body_revisions_issue",
      "DROP TABLE ledger_body_revisions",
      `CREATE TABLE ledger_body_revisions (
        id TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL CHECK(entity_type IN ('issue_body','issue_work_notes','comment_body')),
        entity_id TEXT NOT NULL,
        issue_id TEXT NOT NULL REFERENCES ledger_issues(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES ledger_projects(id) ON DELETE RESTRICT,
        revision_no INTEGER NOT NULL,
        event_id TEXT UNIQUE REFERENCES ledger_events(id) ON DELETE SET NULL,
        actor_id TEXT,
        actor_type TEXT NOT NULL CHECK(actor_type IN ('mandible_user','agent','system','external_adapter')),
        source TEXT NOT NULL CHECK(source IN ('mandible','git_bug','auth_queue','session','work_unit','import','system')),
        reason TEXT NOT NULL DEFAULT 'edit'
          CHECK(reason IN ('create','edit','import_snapshot','external_update','normalize','migration_snapshot','restore')),
        occurred_at INTEGER NOT NULL,
        observed_at INTEGER NOT NULL,
        base_revision_id TEXT REFERENCES ledger_body_revisions(id) ON DELETE SET NULL,
        base_hash TEXT,
        new_hash TEXT NOT NULL,
        snapshot_body TEXT NOT NULL,
        patch_format TEXT,
        patch_text TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        redacted_at INTEGER,
        redacted_by_actor_id TEXT,
        redaction_reason TEXT, actor_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT, evidence_method TEXT, evidence_id TEXT REFERENCES attribution_evidence(id) ON DELETE SET NULL, redacted_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
        UNIQUE(entity_type, entity_id, revision_no)
      )`,
      `INSERT INTO ledger_body_revisions
        SELECT id, entity_type, entity_id, issue_id, project_id, revision_no, event_id,
          actor_id, actor_type, source, reason, occurred_at, observed_at, base_revision_id,
          base_hash, new_hash, snapshot_body, patch_format, patch_text, metadata_json,
          redacted_at, redacted_by_actor_id, redaction_reason, actor_user_id, evidence_method,
          evidence_id, redacted_by_user_id
        FROM ledger_body_revisions_new`,
      "DROP TABLE ledger_body_revisions_new",
      `UPDATE ledger_labels
          SET deleted_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
        WHERE EXISTS (
          SELECT 1 FROM ledger_metadata_label_migration m
          WHERE m.issue_id = ledger_labels.issue_id AND m.label = ledger_labels.label
        ) AND deleted_at IS NULL`,
      `CREATE TEMP TABLE ledger_work_notes_migration (
        issue_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        snapshot_body TEXT NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        revision_id TEXT NOT NULL UNIQUE,
        occurred_at INTEGER NOT NULL
      )`,
      `INSERT INTO ledger_work_notes_migration (
        issue_id, project_id, snapshot_body, event_id, revision_id, occurred_at
      )
      SELECT id, project_id, work_notes, lower(hex(randomblob(32))), lower(hex(randomblob(16))),
        CAST(strftime('%s', 'now') AS INTEGER) * 1000
      FROM ledger_issues
      WHERE trim(work_notes) <> ''
        AND NOT EXISTS (
          SELECT 1 FROM ledger_body_revisions r
          WHERE r.entity_type = 'issue_work_notes' AND r.entity_id = ledger_issues.id
        )`,
      `INSERT INTO ledger_events (
        id, entity_type, entity_id, event_type, actor_id, actor_type, source,
        payload_json, occurred_at, observed_at, actor_user_id, evidence_method, evidence_id
      )
      SELECT event_id, 'issue', issue_id, 'issue.work_notes_updated',
        'schema-migration-v183', 'system', 'system',
        json_object(
          'issue_id', issue_id,
          'work_notes', snapshot_body,
          'changed_fields', json_array('work_notes'),
          'body_revision_id', revision_id,
          'migration', 'metadata_label_retirement'
        ), occurred_at, occurred_at, NULL, NULL, NULL
      FROM ledger_work_notes_migration`,
      `INSERT INTO ledger_migration_events (event_id, project_id, occurred_at)
       SELECT event_id, project_id, occurred_at FROM ledger_work_notes_migration`,
      `INSERT INTO ledger_body_revisions (
        id, entity_type, entity_id, issue_id, project_id, revision_no, event_id,
        actor_id, actor_type, source, reason, occurred_at, observed_at,
        base_revision_id, base_hash, new_hash, snapshot_body, patch_format,
        patch_text, metadata_json, redacted_at, redacted_by_actor_id,
        redaction_reason, actor_user_id, evidence_method, evidence_id,
        redacted_by_user_id
      )
      SELECT revision_id, 'issue_work_notes', issue_id, issue_id, project_id, 1, event_id,
        'schema-migration-v183', 'system', 'system', 'migration_snapshot', occurred_at, occurred_at,
        NULL, NULL, mandible_sha256(snapshot_body), snapshot_body, NULL, NULL,
        json_object('migration', 'metadata_label_retirement'), NULL, NULL, NULL,
        NULL, NULL, NULL, NULL
      FROM ledger_work_notes_migration`,
      `INSERT INTO ledger_change_feed_state (project_id, next_sequence, retained_from_sequence, updated_at)
       SELECT project_id, 1, 1, MAX(occurred_at)
       FROM ledger_migration_events
       GROUP BY project_id
       ON CONFLICT(project_id) DO NOTHING`,
      `INSERT INTO ledger_change_log (project_id, sequence, event_id, recorded_at)
       SELECT m.project_id,
         s.next_sequence + ROW_NUMBER() OVER (PARTITION BY m.project_id ORDER BY m.event_id) - 1,
         m.event_id, m.occurred_at
       FROM ledger_migration_events m
       JOIN ledger_change_feed_state s ON s.project_id = m.project_id`,
      `UPDATE ledger_change_feed_state
       SET next_sequence = next_sequence + (
         SELECT COUNT(*) FROM ledger_migration_events m
         WHERE m.project_id = ledger_change_feed_state.project_id
       ),
       updated_at = (
         SELECT MAX(m.occurred_at) FROM ledger_migration_events m
         WHERE m.project_id = ledger_change_feed_state.project_id
       )
       WHERE project_id IN (SELECT project_id FROM ledger_migration_events)`,
      "CREATE INDEX idx_ledger_body_revisions_entity ON ledger_body_revisions(entity_type, entity_id, revision_no)",
      "CREATE INDEX idx_ledger_body_revisions_event ON ledger_body_revisions(event_id) WHERE event_id IS NOT NULL",
      "CREATE INDEX idx_ledger_body_revisions_issue ON ledger_body_revisions(issue_id, occurred_at)",
      "CREATE INDEX idx_ledger_issues_author_user ON ledger_issues(author_user_id) WHERE author_user_id IS NOT NULL",
      "CREATE INDEX idx_ledger_issues_kind ON ledger_issues(kind)",
      "CREATE UNIQUE INDEX idx_ledger_issues_project_short_id ON ledger_issues(project_id, short_id) WHERE short_id != ''",
      "CREATE INDEX idx_ledger_issues_project_status_updated ON ledger_issues(project_id, status, updated_at DESC)",
      "DROP TABLE ledger_issue_lifecycle_guard",
      "DROP TABLE ledger_work_notes_migration",
      "DROP TABLE ledger_metadata_label_migration",
      "DROP TABLE ledger_parent_relationship_migration",
      "DROP TABLE ledger_parent_label_migration",
      "DROP TABLE ledger_kind_migration",
      "DROP TABLE ledger_kind_candidates",
      "DROP TABLE ledger_migration_events",
      "DROP TABLE ledger_resolution_migration",
    ],
  },
  { version: 184, name: "artifact_registered_sources", statements: [...ARTIFACT_SOURCE_SCHEMA_SQL, ...ARTIFACT_SOURCE_BACKFILL_SQL] },
  { version: 185, name: "artifact_two_custodies", statements: [...ARTIFACT_CUSTODY_MIGRATION_SQL, ...ARTIFACT_CUSTODY_TRIGGERS_SQL], requires_foreign_keys_off: true },
  { version: 186, name: "remove_commit_message_closure_setting", statements: ["DELETE FROM settings WHERE key = 'auto_close_issues_on_merge'"] },
  { version: 187, name: "chat_attachment_custody", statements: [
    `CREATE TABLE chat_attachment_files (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      media_type TEXT NOT NULL,
      byte_length INTEGER NOT NULL CHECK(byte_length > 0),
      sha256 TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`,
    `ALTER TABLE conversation_control_outbox ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(attachments_json) AND json_type(attachments_json) = 'array')`,
  ] },
  { version: 188, name: "local_reminder_attribution", statements: [
    "ALTER TABLE managed_task_events RENAME TO managed_task_events_v187",
    `CREATE TABLE managed_task_events (
        id              TEXT PRIMARY KEY,
        task_id         TEXT NOT NULL REFERENCES managed_tasks(id) ON DELETE RESTRICT,
        revision_id     TEXT NOT NULL,
        project_id      TEXT NOT NULL REFERENCES ledger_projects(id) ON DELETE RESTRICT,
        event_type      TEXT NOT NULL CHECK(event_type IN ('created','completed','cancelled')),
        actor_user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        evidence_method TEXT NOT NULL CHECK(evidence_method IN ('api_token','ephemeral','local_default','session_claim','system_internal')),
        payload_json    TEXT NOT NULL DEFAULT '{}' CHECK(
                          json_valid(payload_json) AND json_type(payload_json) = 'object'
                        ),
        occurred_at     INTEGER NOT NULL,
        FOREIGN KEY(task_id, revision_id)
          REFERENCES managed_task_revisions(task_id, id) ON DELETE RESTRICT
    )`,
    `INSERT INTO managed_task_events
      (id, task_id, revision_id, project_id, event_type, actor_user_id, evidence_method, payload_json, occurred_at)
      SELECT id, task_id, revision_id, project_id, event_type, actor_user_id, evidence_method, payload_json, occurred_at
      FROM managed_task_events_v187`,
    "DROP TABLE managed_task_events_v187",
    "CREATE INDEX idx_managed_task_events_task\n        ON managed_task_events(task_id, occurred_at, id)",
  ] },
  { version: 189, name: "managed_conversation_runtime", statements: [...CONVERSATION_CONTROL_PENDING_IDENTITY_MIGRATION_SQL, ...CONVERSATION_RUNTIME_SCHEMA_SQL] },
  { version: 190, name: "managed_document_publications", statements: SPACE_PUBLICATION_SCHEMA_SQL },
  { version: 191, name: "frozen_publication_auth_binding", statements: SPACE_PUBLICATION_AUTH_SCHEMA_SQL },
  { version: 192, name: "compile_dotfiles_instructions_without_home_repair", statements: DOTFILES_INSTRUCTION_HOOK_MIGRATION_SQL },
  { version: 193, name: "unify_channel_session_app", statements: [
    "UPDATE sessions SET app = 'claude' WHERE app = 'claude-channel'",
  ] },
  // Issue a09b4d2 — runtime self-update approval requires a passing candidate
  // acceptance bound to the exact retained candidate.
  { version: 194, name: "auth_candidate_acceptances", statements: [...CANDIDATE_ACCEPTANCE_SCHEMA_SQL] },
  { version: 195, name: "known_conversation_ownership", statements: [...CONVERSATION_CONTROL_KNOWN_OWNERSHIP_MIGRATION_SQL] },
  { version: 196, name: "issue_search", statements: [...ISSUE_SEARCH_SCHEMA_SQL] },
  // Issue 4ebef51 — every issue has a real priority: `normal` is the default
  // and `unknown` is no longer a value. The rebuild keeps each issue's rowid,
  // which keys its issue_search document, and records one ledger event per
  // converted issue so issue heads and the change feed see the change.
  {
    version: 197,
    name: "issue_priority_normal_default",
    requires_foreign_keys_off: true,
    statements: [
      `CREATE TEMP TABLE ledger_priority_migration (
        issue_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        occurred_at INTEGER NOT NULL
      )`,
      `INSERT INTO ledger_priority_migration (issue_id, project_id, event_id, occurred_at)
       SELECT id, project_id, lower(hex(randomblob(32))), CAST(strftime('%s', 'now') AS INTEGER) * 1000
       FROM ledger_issues
       WHERE priority = 'unknown'`,
      `CREATE TEMP TABLE ledger_issues_v196 AS
       SELECT rowid AS issue_rowid, id, short_id, project_id, title, body, work_notes, status, resolution,
         kind, priority, author_actor_id, author_actor_type, author_display, source, created_at,
         updated_at, closed_at, deleted_at, worker_status, author_user_id, evidence_method, evidence_id
       FROM ledger_issues`,
      "DROP TABLE ledger_issues",
      `CREATE TABLE ledger_issues (
        id TEXT PRIMARY KEY,
        short_id TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL REFERENCES ledger_projects(id) ON DELETE RESTRICT,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        work_notes TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('open','closed')),
        resolution TEXT CHECK(resolution IN ('delivered','duplicate','wontfix') OR resolution IS NULL),
        kind TEXT NOT NULL DEFAULT 'unknown'
          CHECK(kind IN ('bug','feature','maintenance','experiment','tracker','umbrella','unknown')),
        priority TEXT NOT NULL DEFAULT 'normal'
          CHECK(priority IN ('low','normal','high','urgent')),
        author_actor_id TEXT,
        author_actor_type TEXT NOT NULL DEFAULT 'external_adapter'
          CHECK(author_actor_type IN ('mandible_user','agent','system','external_adapter')),
        author_display TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'mandible'
          CHECK(source IN ('mandible','git_bug','auth_queue','session','work_unit','import','system')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        closed_at INTEGER,
        deleted_at INTEGER
      , worker_status TEXT NOT NULL DEFAULT 'none'
        CHECK(worker_status IN ('none','in_progress','done','blocked','pivot-needed')), author_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT, evidence_method TEXT, evidence_id TEXT REFERENCES attribution_evidence(id) ON DELETE SET NULL,
        CHECK((status = 'open' AND resolution IS NULL) OR (status = 'closed' AND resolution IS NOT NULL)))`,
      `INSERT INTO ledger_issues (
        rowid, id, short_id, project_id, title, body, work_notes, status, resolution, kind, priority,
        author_actor_id, author_actor_type, author_display, source, created_at, updated_at,
        closed_at, deleted_at, worker_status, author_user_id, evidence_method, evidence_id
      )
      SELECT issue_rowid, id, short_id, project_id, title, body, work_notes, status, resolution, kind,
        CASE WHEN priority = 'unknown' THEN 'normal' ELSE priority END,
        author_actor_id, author_actor_type, author_display, source, created_at, updated_at,
        closed_at, deleted_at, worker_status, author_user_id, evidence_method, evidence_id
      FROM ledger_issues_v196
      ORDER BY issue_rowid`,
      "DROP TABLE ledger_issues_v196",
      "CREATE INDEX idx_ledger_issues_author_user ON ledger_issues(author_user_id) WHERE author_user_id IS NOT NULL",
      "CREATE INDEX idx_ledger_issues_kind ON ledger_issues(kind)",
      "CREATE UNIQUE INDEX idx_ledger_issues_project_short_id ON ledger_issues(project_id, short_id) WHERE short_id != ''",
      "CREATE INDEX idx_ledger_issues_project_status_updated ON ledger_issues(project_id, status, updated_at DESC)",
      ...ISSUE_SEARCH_SCHEMA_SQL.filter((sql) => sql.startsWith("CREATE TRIGGER") && sql.includes(" ON ledger_issues ")),
      `INSERT INTO ledger_events (
        id, entity_type, entity_id, event_type, actor_id, actor_type, source,
        payload_json, occurred_at, observed_at, actor_user_id, evidence_method, evidence_id
      )
      SELECT event_id, 'issue', issue_id, 'issue.updated', 'schema-migration-v197', 'system', 'system',
        json_object(
          'issue_id', issue_id,
          'patch', json_object('priority', 'normal'),
          'previous_priority', 'unknown',
          'priority', 'normal',
          'migration', 'priority_unknown_retirement'
        ),
        occurred_at, occurred_at, NULL, NULL, NULL
      FROM ledger_priority_migration`,
      `INSERT INTO ledger_change_feed_state (project_id, next_sequence, retained_from_sequence, updated_at)
       SELECT project_id, 1, 1, MAX(occurred_at)
       FROM ledger_priority_migration
       GROUP BY project_id
       ON CONFLICT(project_id) DO NOTHING`,
      `INSERT INTO ledger_change_log (project_id, sequence, event_id, recorded_at)
       SELECT m.project_id,
         s.next_sequence + ROW_NUMBER() OVER (PARTITION BY m.project_id ORDER BY m.issue_id) - 1,
         m.event_id, m.occurred_at
       FROM ledger_priority_migration m
       JOIN ledger_change_feed_state s ON s.project_id = m.project_id`,
      `UPDATE ledger_change_feed_state
       SET next_sequence = next_sequence + (
         SELECT COUNT(*) FROM ledger_priority_migration m
         WHERE m.project_id = ledger_change_feed_state.project_id
       ),
       updated_at = (
         SELECT MAX(m.occurred_at) FROM ledger_priority_migration m
         WHERE m.project_id = ledger_change_feed_state.project_id
       )
       WHERE project_id IN (SELECT project_id FROM ledger_priority_migration)`,
      "DROP TABLE ledger_priority_migration",
    ],
  },
  // Issue 117ba80 — the latest protected-base history audit of each merge request.
  { version: 198, name: "auth_base_audits", statements: [...PROTECTED_BASE_AUDIT_SCHEMA_SQL] },
  // Issue 2212987 — migration 143 sealed each v1 Briefing's rounds into
  // briefing_legacy_custody and left the Briefing row with no round. Those rows
  // cannot be listed, and the custody packet still references them, so they are
  // archived rather than deleted. Each archive records one briefing.archived
  // ledger event.
  {
    version: 199,
    name: "archive_roundless_legacy_briefings",
    statements: [
      `CREATE TEMP TABLE briefing_roundless_archive (
        briefing_id TEXT PRIMARY KEY,
        custody_id TEXT NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        archived_at INTEGER NOT NULL
      )`,
      `INSERT INTO briefing_roundless_archive (briefing_id, custody_id, event_id, archived_at)
       SELECT b.id, custody.id, lower(hex(randomblob(32))), CAST(strftime('%s', 'now') AS INTEGER) * 1000
       FROM briefings b
       JOIN briefing_legacy_custody custody ON custody.briefing_id = b.id
       WHERE b.archived_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM briefing_rounds r WHERE r.briefing_id = b.id)`,
      `UPDATE briefings
       SET archived_at = (SELECT a.archived_at FROM briefing_roundless_archive a WHERE a.briefing_id = briefings.id)
       WHERE id IN (SELECT briefing_id FROM briefing_roundless_archive)`,
      `INSERT INTO ledger_events (
        id, entity_type, entity_id, event_type, actor_id, actor_type, source,
        payload_json, occurred_at, observed_at, actor_user_id, evidence_method, evidence_id
      )
      SELECT a.event_id, 'briefing', a.briefing_id, 'briefing.archived', 'schema-migration-v199', 'system', 'system',
        json_object(
          'briefing_id', a.briefing_id,
          'briefing_key', b.briefing_key,
          'title', b.title,
          'archived_at', a.archived_at,
          'legacy_custody_id', a.custody_id,
          'reason', 'Migration 143 retired every round of this Briefing to sealed legacy custody, so it has no round to show.',
          'migration', 'roundless_legacy_briefing_archive'
        ),
        a.archived_at, a.archived_at, NULL, NULL, NULL
      FROM briefing_roundless_archive a
      JOIN briefings b ON b.id = a.briefing_id`,
      "DROP TABLE briefing_roundless_archive",
    ],
  },
  // Issue d9e59e8 — `in_progress` is derived from an open or committed work
  // unit and is no longer stored. Stored `in_progress` rows are cleared to
  // `none`, each with one issue.worker_status.updated ledger event.
  {
    version: 200,
    name: "clear_stored_in_progress_worker_status",
    statements: [
      `CREATE TEMP TABLE worker_status_in_progress_clear (
        issue_id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        cleared_at INTEGER NOT NULL
      )`,
      `INSERT INTO worker_status_in_progress_clear (issue_id, event_id, cleared_at)
       SELECT id, lower(hex(randomblob(32))), CAST(strftime('%s', 'now') AS INTEGER) * 1000
       FROM ledger_issues
       WHERE worker_status = 'in_progress'`,
      `UPDATE ledger_issues SET worker_status = 'none'
       WHERE id IN (SELECT issue_id FROM worker_status_in_progress_clear)`,
      `INSERT INTO ledger_events (
        id, entity_type, entity_id, event_type, actor_id, actor_type, source,
        payload_json, occurred_at, observed_at, actor_user_id, evidence_method, evidence_id
      )
      SELECT c.event_id, 'issue', c.issue_id, 'issue.worker_status.updated', 'schema-migration-v200', 'system', 'system',
        json_object(
          'issue_id', c.issue_id,
          'previous_worker_status', 'in_progress',
          'worker_status', 'none',
          'reason', 'in_progress is derived from an open or committed work unit and is no longer stored.',
          'migration', 'clear_stored_in_progress_worker_status'
        ),
        c.cleared_at, c.cleared_at, NULL, NULL, NULL
      FROM worker_status_in_progress_clear c`,
      "DROP TABLE worker_status_in_progress_clear",
    ],
  },
  // Issue 8ae6b5f — a merge request records what an explicit protected-root
  // dirty policy did before submission. Existing rows stay NULL.
  {
    version: 201,
    name: "auth_protected_root_dirty_action",
    statements: [AUTH_PROTECTED_ROOT_DIRTY_ACTION_COLUMN_SQL],
  },
  // Issue 72b00f8 — custody receipts gain the stopped-holder takeover and
  // operator-approval authority paths. SQLite cannot alter a CHECK, so the
  // immutable table is rebuilt with every existing receipt copied unchanged.
  {
    version: 202,
    name: "work_unit_custody_takeover_paths",
    statements: [
      "DROP TRIGGER work_unit_custody_events_immutable_update",
      "DROP TRIGGER work_unit_custody_events_immutable_delete",
      "ALTER TABLE work_unit_custody_events RENAME TO work_unit_custody_events_v201",
      ...WORK_UNIT_CUSTODY_EVENTS_SCHEMA_SQL.slice(0, 1),
      `INSERT INTO work_unit_custody_events (
        id, work_unit_id, prior_user_id, prior_credential_id, new_user_id, new_credential_id,
        prior_generation, new_generation, authority_path, parent_role_checkpoint_id,
        operator_evidence_method, reason, occurred_at
      )
      SELECT id, work_unit_id, prior_user_id, prior_credential_id, new_user_id, new_credential_id,
        prior_generation, new_generation, authority_path, parent_role_checkpoint_id,
        operator_evidence_method, reason, occurred_at
      FROM work_unit_custody_events_v201`,
      "DROP TABLE work_unit_custody_events_v201",
      ...WORK_UNIT_CUSTODY_EVENTS_SCHEMA_SQL.slice(1),
    ],
  },
  // Issue 3b8aa50 — process discovery is retired. Its `discovered-*` rows carry
  // a pid and no provider session id, so nothing joins them to a conversation;
  // any row something still references is kept.
  {
    version: 203,
    name: "reap_discovered_sessions",
    statements: [
      `DELETE FROM sessions
      WHERE id GLOB 'discovered-*'
        AND NOT EXISTS (SELECT 1 FROM sessions child WHERE child.parent_id = sessions.id)
        AND NOT EXISTS (SELECT 1 FROM work_units w WHERE w.assigned_session_id = sessions.id)
        AND NOT EXISTS (SELECT 1 FROM ledger_session_issue_links l WHERE l.session_id = sessions.id)`,
    ],
  },
  // Issue 2043af5 — a session-to-issue link is keyed on the provider session id
  // (else the console or session row id that is the session's only identity)
  // and never requires a `sessions` row. The link table loses its foreign key
  // and every existing link moves to that key; the on-demand `codex-<thread>`
  // projection rows that existed only to satisfy the foreign key are deleted.
  // `ledger_session_issue_links` becomes the only link table: each legacy
  // `session_issues` row whose issue ref names exactly one ledger issue is
  // carried over, and the rest (refs to issues the ledger never held) are
  // dropped with the legacy tables. The statements also apply to a database
  // already at this shape, which tests replaying later migrations produce.
  {
    version: 204,
    name: "session_issue_links_provider_key",
    statements: [
      `CREATE TEMP TABLE session_link_keys AS
       SELECT alias, key, MIN(rank) AS rank FROM (
         SELECT s.id AS alias, s.conversation_id AS key, 1 AS rank
         FROM sessions s
         WHERE s.conversation_id IS NOT NULL AND s.conversation_id != ''
         UNION ALL
         SELECT c.id, c.provider_session_id, 0 FROM console_sessions c
         WHERE c.provider_session_id IS NOT NULL AND c.provider_session_id != ''
         UNION ALL
         SELECT c.mandible_session_id, c.provider_session_id, 0 FROM console_sessions c
         WHERE c.mandible_session_id IS NOT NULL
           AND c.provider_session_id IS NOT NULL AND c.provider_session_id != ''
       )
       GROUP BY alias`,
      "ALTER TABLE ledger_session_issue_links RENAME TO ledger_session_issue_links_v203",
      LEDGER_SESSION_ISSUE_LINKS_SCHEMA_SQL,
      `INSERT OR IGNORE INTO ledger_session_issue_links (
        session_id, issue_id, link_type, source, created_at, last_seen_at, metadata_json
      )
      SELECT COALESCE(k.key, l.session_id), l.issue_id, l.link_type, l.source,
        l.created_at, l.last_seen_at, l.metadata_json
      FROM ledger_session_issue_links_v203 l
      LEFT JOIN session_link_keys k ON k.alias = l.session_id
      ORDER BY k.key IS NOT NULL, l.created_at`,
      "DROP TABLE ledger_session_issue_links_v203",
      "CREATE INDEX idx_ledger_session_issue_issue\n        ON ledger_session_issue_links(issue_id)",
      `CREATE TABLE IF NOT EXISTS session_issues (
        session_id TEXT NOT NULL, issue_id TEXT NOT NULL, repo_id TEXT NOT NULL, created_at INTEGER NOT NULL
      )`,
      `INSERT OR IGNORE INTO ledger_session_issue_links (
        session_id, issue_id, link_type, source, created_at, last_seen_at, metadata_json
      )
      SELECT COALESCE(k.key, si.session_id),
        (SELECT MIN(a.issue_id) FROM ledger_issue_aliases a
          WHERE a.alias >= si.issue_id AND a.alias < si.issue_id || '~'
            AND substr(a.alias, 1, length(si.issue_id)) = si.issue_id),
        'worked_on', 'system', si.created_at, si.created_at,
        json_object('legacy_issue_id', si.issue_id, 'repo_id', si.repo_id)
      FROM session_issues si
      LEFT JOIN session_link_keys k ON k.alias = si.session_id
      WHERE length(si.issue_id) > 0
        AND (SELECT COUNT(DISTINCT a.issue_id) FROM ledger_issue_aliases a
          WHERE a.alias >= si.issue_id AND a.alias < si.issue_id || '~'
            AND substr(a.alias, 1, length(si.issue_id)) = si.issue_id) = 1`,
      "DROP TABLE session_link_keys",
      `DELETE FROM sessions
       WHERE agent_type = 'provider-session'
          OR (app = 'codex' AND pid IS NULL AND id = 'codex-' || conversation_id)`,
      "DROP TABLE session_issues",
      "DROP TABLE IF EXISTS session_projects",
    ],
  },
  // Issue 23f8142 — conversations record the parent session their provider
  // declares. Rows already linked declare their parent's session; unlinked
  // rows wait for the one-time lineage backfill of the startup reconcile.
  {
    version: 205,
    name: "conversation_declared_parent",
    statements: [
      ...CONVERSATION_DECLARED_PARENT_SQL,
      `UPDATE conversations
          SET parent_source = (SELECT parent.source FROM conversations parent WHERE parent.id = conversations.parent_conversation_id),
              parent_session_id = (SELECT parent.session_id FROM conversations parent WHERE parent.id = conversations.parent_conversation_id)
        WHERE parent_conversation_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM conversations parent WHERE parent.id = conversations.parent_conversation_id)`,
    ],
  },
  // Issue 061c5d6 — conversations record what their opening line declares.
  // Rows already indexed stay unread until a full parse, which keeps history
  // out of lineage gaps.
  {
    version: 206,
    name: "conversation_opening_lineage",
    statements: [
      ...CONVERSATION_OPENING_LINEAGE_SQL,
      "UPDATE conversations SET opening_lineage = 'unread'",
    ],
  },
  // Issue 506adca — archive records for Codex worker threads of resolved work
  // units. No rows are seeded: units resolved earlier are processed by the same
  // archive pass under the same guards.
  {
    version: 207,
    name: "worker_thread_archives",
    statements: [...WORKER_THREAD_ARCHIVES_SCHEMA_SQL],
  },
  { version: 208, name: "managed_chat_user_defaults", statements: [
    "ALTER TABLE user_settings RENAME TO user_settings_v207",
    USER_SETTINGS_V208_SCHEMA_SQL,
    "INSERT INTO user_settings SELECT user_id, key, value, revision, updated_at FROM user_settings_v207",
    "DROP TABLE user_settings_v207",
  ] },
  { version: 209, name: "durable_chat_identity_aliases", statements: [CONVERSATION_IDENTITY_V209_SCHEMA_SQL] },
  { version: 210, name: "provider_session_execution", statements: [SESSION_EXECUTION_SCHEMA_SQL] },
  { version: 211, name: "conversation_sidebar_indexes", statements: [...CONVERSATION_SIDEBAR_INDEX_SQL] },
  // Issue cc8fe29 — a failed execution is its own lifecycle state. The
  // lifecycle table is rebuilt to admit `failed` revisions, copying every
  // immutable revision verbatim. A request recorded as `completed` with a
  // non-zero exit becomes `failed` through one appended revision whose snapshot
  // is the canonical serialization of the reclassified row, so the request's
  // latest lifecycle digest matches its row.
  { version: 212, name: "auth_failed_execution_state", statements: [
    "DROP TRIGGER auth_request_lifecycle_events_immutable_update",
    "DROP TRIGGER auth_request_lifecycle_events_immutable_delete",
    "DROP INDEX idx_auth_request_lifecycle_events_request",
    "ALTER TABLE auth_request_lifecycle_events RENAME TO auth_request_lifecycle_events_v210",
    ...authRequestLifecycleEventsSchemaSql(AUTH_LIFECYCLE_AUTHORITY_PATHS_V212),
    "INSERT INTO auth_request_lifecycle_events SELECT * FROM auth_request_lifecycle_events_v210",
    "DROP TABLE auth_request_lifecycle_events_v210",
    `CREATE TEMP TABLE auth_failed_reclassification AS
       SELECT id, exit_code FROM auth_requests
       WHERE status = 'completed' AND exit_code IS NOT NULL AND exit_code != 0`,
    "UPDATE auth_requests SET status = 'failed' WHERE id IN (SELECT id FROM temp.auth_failed_reclassification)",
    `WITH reclassified AS (
       SELECT r.id, r.exit_code, ar.custody_work_unit_id, wu.custody_generation,
         mandible_auth_request_snapshot_v212(r.id) AS snapshot_json,
         (SELECT COALESCE(MAX(revision), 0) + 1 FROM auth_request_lifecycle_events WHERE auth_request_id = r.id) AS revision
       FROM temp.auth_failed_reclassification r
       JOIN auth_requests ar ON ar.id = r.id
       LEFT JOIN work_units wu ON wu.id = ar.custody_work_unit_id
     )
     INSERT INTO auth_request_lifecycle_events (
       id, auth_request_id, revision, event_type, prior_status, next_status,
       snapshot_json, snapshot_sha256, reason, custody_work_unit_id, custody_generation,
       authority_path, occurred_at
     )
     SELECT lower(hex(randomblob(16))), id, revision, 'revised', 'completed', 'failed',
       snapshot_json, mandible_sha256(snapshot_json),
       'Reclassified as failed: the recorded execution exited ' || exit_code || ' and did not complete.',
       custody_work_unit_id, CASE WHEN custody_work_unit_id IS NULL THEN NULL ELSE custody_generation END,
       'legacy', CAST(unixepoch('subsec') * 1000 AS INTEGER)
     FROM reclassified`,
    "DROP TABLE temp.auth_failed_reclassification",
  ] },
  { version: 213, name: "project_issue_read_indexes", statements: [...PROJECT_ISSUE_READ_INDEX_SQL] },
  { version: 214, name: "artifact_blob_content_hash_index", statements: [ARTIFACT_BLOB_CONTENT_HASH_INDEX_SQL] },
  { version: 215, name: "auth_request_unacknowledged_index", statements: [
    "CREATE INDEX idx_auth_requests_unacknowledged ON auth_requests(status) WHERE acknowledged_by IS NULL",
  ] },
  { version: 216, name: "graph_read_indexes", statements: [
    "DROP INDEX idx_ledger_comments_issue_created",
    ...GRAPH_READ_INDEX_SQL,
  ] },
  { version: 217, name: "issue_event_read_indexes", statements: [...ISSUE_EVENT_READ_INDEX_SQL] },
  { version: 218, name: "auth_request_history_index", statements: [AUTH_REQUEST_HISTORY_INDEX_SQL] },
  { version: 219, name: "specialized_ledger_request_origin", statements: [...LEDGER_ORIGIN_SCHEMA_SQL, AUTH_REQUEST_ACTIONS_ORIGIN_MIGRATION_SQL, MANAGED_SESSION_ORIGIN_INDEX_SQL] },
  { version: 220, name: "indexed_child_retention", statements: [...CHILD_RETENTION_SCHEMA_SQL] },
  { version: 221, name: "auth_prerequisite_sets", statements: [...AUTH_PREREQUISITE_SCHEMA_SQL] },
  { version: 222, name: "failed_delivery_retirement", statements: [
    'DROP INDEX idx_auth_hook_executions_runnable',
    'ALTER TABLE auth_hook_executions RENAME TO auth_hook_executions_v221',
    AUTH_HOOK_EXECUTIONS_TABLE_SQL,
    'INSERT INTO auth_hook_executions SELECT * FROM auth_hook_executions_v221',
    'DROP TABLE auth_hook_executions_v221',
    AUTH_HOOK_EXECUTIONS_INDEX_SQL,
  ] },
  { version: 223, name: "durable_work_unit_assignment", statements: [...WORK_UNIT_ASSIGNMENT_SCHEMA_SQL] },
  { version: 224, name: "release_withdrawn_work_unit_custody", statements: [
    `UPDATE work_units SET auth_request_id = NULL
     WHERE resolved_at IS NULL
       AND auth_request_id IN (SELECT id FROM auth_requests WHERE status = 'withdrawn')`,
  ] },
  { version: 225, name: "conversation_navigation_publication", statements: [
    "ALTER TABLE conversation_sources ADD COLUMN navigation_kind TEXT NOT NULL DEFAULT 'legacy' CHECK(navigation_kind IN ('legacy','sparse'))",
  ] },
  { version: 226, name: "native_conversation_content", statements: [
    "DROP TABLE IF EXISTS conversation_block_aliases",
    "DROP TABLE IF EXISTS conversation_structural_blocks",
    "DROP TABLE IF EXISTS conversation_normalization_checkpoints",
    "DROP TABLE IF EXISTS conversation_blocks",
    "ALTER TABLE conversation_sources DROP COLUMN navigation_kind",
    "UPDATE conversation_sources SET availability = 'unsupported', unavailable_reason = 'normalized body source retired' WHERE parser_format = 'mandible-normalized-jsonl'",
  ] },
  { version: 227, name: "explicit_agent_responsibility", statements: [
    "ALTER TABLE work_units ADD COLUMN responsibility_session_id TEXT",
    "UPDATE work_units SET responsibility_session_id = COALESCE(worker_provider_session_id, provider_session_id, assigned_session_id)",
    "ALTER TABLE work_units DROP COLUMN owner_credential_id",
    ...RESPONSIBILITY_SCHEMA_SQL,
    "INSERT INTO auth_request_responsibility (auth_request_id, owner_user_id, responsibility_session_id) SELECT id, requested_by_user_id, session_id FROM auth_requests",
  ] },
  { version: 228, name: "retire_ledger_operational_logs", statements: [
    "DROP TABLE IF EXISTS daemon_log",
  ] },
  { version: 229, name: "local_authorization_evidence", statements: [], requires_foreign_keys_off: true },
  { version: 230, name: "retire_project_acl", statements: [
    "ALTER TABLE permission_grants RENAME TO retired_permission_grants",
    GLOBAL_GRANT_SCHEMA_SQL,
    "INSERT INTO permission_grants (id, subject_type, subject_id, permission, created_at) SELECT id, subject_type, subject_id, permission, created_at FROM retired_permission_grants WHERE resource_type = 'global'",
    "DROP TABLE retired_permission_grants",
    ...GLOBAL_GRANT_INDEX_SQL,
    "ALTER TABLE ledger_projects DROP COLUMN restricted",
  ] },
  { version: 231, name: "conversation_position_spaces", statements: [
    "ALTER TABLE conversation_sources ADD COLUMN position_space_id TEXT",
    "ALTER TABLE conversation_sources ADD COLUMN position_count INTEGER",
    "ALTER TABLE conversation_sources ADD COLUMN position_fingerprint TEXT",
    "ALTER TABLE conversation_sources ADD COLUMN position_fingerprint_version INTEGER",
    "ALTER TABLE conversation_sources ADD COLUMN publication_revision INTEGER NOT NULL DEFAULT 0",
  ] },
  { version: 232, name: "chat_stream_width_preference", statements: [
    "ALTER TABLE user_settings RENAME TO user_settings_v231",
    USER_SETTINGS_V232_SCHEMA_SQL,
    "INSERT INTO user_settings SELECT user_id, key, value, revision, updated_at FROM user_settings_v231",
    "DROP TABLE user_settings_v231",
  ] },
  { version: 233, name: "exact_agent_work_unit_identity", statements: EXACT_AGENT_WORK_UNIT_SCHEMA_SQL },
  { version: 234, name: "historical_project_roots", statements: HISTORICAL_PROJECT_ROOTS_SCHEMA_SQL },
  { version: 235, name: "interface_notes", statements: [
    `CREATE TABLE interface_notes (
      id TEXT PRIMARY KEY,
      comment_id TEXT REFERENCES ledger_comments(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      target_json TEXT NOT NULL CHECK(json_valid(target_json) AND json_type(target_json) = 'object'),
      pin_json TEXT NOT NULL CHECK(json_valid(pin_json) AND json_type(pin_json) = 'object' AND json_extract(pin_json, '$.id') = id),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    "CREATE INDEX idx_interface_notes_comment ON interface_notes(comment_id)",
  ] },
  { version: 236, name: "notifications", statements: [...NOTIFICATIONS_V236_SQL] },
  { version: 237, name: "preview_teardown_action", statements: [...AUTH_REQUEST_ACTIONS_REBUILD_SQL], requires_foreign_keys_off: true },
  { version: 238, name: "retire_delivery_columns", statements: [
    // Requests whose latest revision still matches their row get one revision
    // in the shape without these columns, so lifecycle compare-and-swap keeps
    // holding. An approved or executing request keeps its frozen approval as
    // its latest revision, which the runtime handoff proof binds.
    `CREATE TEMP TABLE auth_snapshot_rebase AS
       SELECT r.id FROM auth_requests r
       JOIN auth_request_lifecycle_events e ON e.auth_request_id = r.id
        AND e.revision = (SELECT MAX(revision) FROM auth_request_lifecycle_events WHERE auth_request_id = r.id)
       WHERE r.status NOT IN ('approved', 'executing')
         AND e.snapshot_sha256 = mandible_sha256(mandible_auth_request_snapshot_v221(r.id))`,
    "DROP INDEX idx_auth_requests_target_session",
    "DROP INDEX idx_auth_requests_conversation_id",
    "DROP INDEX idx_auth_requests_unacknowledged",
    "DROP INDEX sessions_channel_idx",
    "ALTER TABLE auth_requests DROP COLUMN acknowledged_by",
    "ALTER TABLE auth_requests DROP COLUMN target_session_id",
    "ALTER TABLE auth_requests DROP COLUMN delivered_at",
    "ALTER TABLE auth_requests DROP COLUMN conversation_id",
    "ALTER TABLE sessions DROP COLUMN continuation",
    "ALTER TABLE sessions DROP COLUMN continuation_acked_by",
    "ALTER TABLE sessions DROP COLUMN channel_connected_at",
    "ALTER TABLE sessions DROP COLUMN channel_last_tool_call",
    "ALTER TABLE work_units DROP COLUMN continuation",
    "ALTER TABLE work_units DROP COLUMN continuation_by",
    "ALTER TABLE work_units DROP COLUMN continuation_at",
    "ALTER TABLE console_sessions DROP COLUMN channel_enabled",
    "DELETE FROM settings WHERE key IN ('inbox.project_grace_days', 'inbox.global_grace_days')",
    // The Notifications view takes the Inbox view's saved place in the app rail.
    `UPDATE user_settings SET value = replace(value, '"inbox"', '"notifications"'), revision = revision + 1
      WHERE key = 'app_rail_order' AND instr(value, '"inbox"') > 0`,
    `WITH rebased AS (
       SELECT r.id, ar.status, ar.custody_work_unit_id, wu.custody_generation,
         mandible_auth_request_snapshot_v238(r.id) AS snapshot_json,
         (SELECT MAX(revision) + 1 FROM auth_request_lifecycle_events WHERE auth_request_id = r.id) AS revision
       FROM temp.auth_snapshot_rebase r
       JOIN auth_requests ar ON ar.id = r.id
       LEFT JOIN work_units wu ON wu.id = ar.custody_work_unit_id
     )
     INSERT INTO auth_request_lifecycle_events (
       id, auth_request_id, revision, event_type, prior_status, next_status,
       snapshot_json, snapshot_sha256, reason, custody_work_unit_id, custody_generation,
       authority_path, occurred_at
     )
     SELECT lower(hex(randomblob(16))), id, revision, 'revised', status, status,
       snapshot_json, mandible_sha256(snapshot_json),
       'Schema v238 removed the retired delivery columns from the request snapshot.',
       custody_work_unit_id, CASE WHEN custody_work_unit_id IS NULL THEN NULL ELSE custody_generation END,
       'legacy', CAST(unixepoch('subsec') * 1000 AS INTEGER)
     FROM rebased`,
    "DROP TABLE temp.auth_snapshot_rebase",
  ] },
  { version: 239, name: "operator_signing_custody", statements: OPERATOR_SIGNING_CUSTODY_MIGRATION_SQL, requires_foreign_keys_off: true },
  { version: 240, name: "remove_delegation", statements: REMOVE_DELEGATION_MIGRATION_SQL, requires_foreign_keys_off: true },
  { version: 241, name: "touch_id_only_operator", statements: [...TOUCH_ID_ONLY_OPERATOR_MIGRATION_SQL] },
  // Issue db5caee — the user acts on held requests under the `operator`
  // authority path; `operator_recovery` was never written.
  { version: 242, name: "auth_lifecycle_operator_authority", statements: [
    "DROP TRIGGER auth_request_lifecycle_events_immutable_update",
    "DROP TRIGGER auth_request_lifecycle_events_immutable_delete",
    "DROP INDEX idx_auth_request_lifecycle_events_request",
    "ALTER TABLE auth_request_lifecycle_events RENAME TO auth_request_lifecycle_events_v241",
    ...AUTH_REQUEST_LIFECYCLE_EVENTS_SCHEMA_SQL,
    `ALTER TABLE auth_request_lifecycle_events ADD COLUMN ${ledgerOriginColumnSql}`,
    `INSERT INTO auth_request_lifecycle_events (${AUTH_LIFECYCLE_EVENT_COLUMNS})
       SELECT ${AUTH_LIFECYCLE_EVENT_COLUMNS} FROM auth_request_lifecycle_events_v241`,
    "DROP TABLE auth_request_lifecycle_events_v241",
  ] },
  // Issue 077f152 — a later verified go-live settles a predecessor it contains.
  { version: 243, name: "auth_go_live_supersessions", statements: [AUTH_GO_LIVE_SUPERSESSIONS_TABLE_SQL] },
  // Issue 8388a7c — notes made on other apps' interfaces through the embed.
  { version: 244, name: "interface_notes_app", statements: [
    "ALTER TABLE interface_notes ADD COLUMN app TEXT NOT NULL DEFAULT 'mandible'",
    "ALTER TABLE interface_notes ADD COLUMN origin TEXT",
    `CREATE TABLE interface_note_embed_grants (
      origin TEXT NOT NULL,
      directory TEXT NOT NULL,
      app TEXT NOT NULL,
      project_id TEXT NOT NULL REFERENCES ledger_projects(id) ON DELETE CASCADE,
      state TEXT NOT NULL CHECK(state IN ('pending', 'granted')),
      requested_at INTEGER NOT NULL,
      decided_at INTEGER,
      PRIMARY KEY (origin, directory)
    )`,
  ] },
  // Issue 8388a7c — embed grants are per app. Of an app's rows, a granted one wins, then the latest request.
  { version: 245, name: "interface_note_embed_grants_per_app", statements: [
    "ALTER TABLE interface_note_embed_grants RENAME TO interface_note_embed_grants_v244",
    INTERFACE_NOTE_EMBED_GRANTS_SQL,
    `INSERT INTO interface_note_embed_grants (project_id, app, state, origin, directory, requested_at, decided_at)
     SELECT project_id, app, state, origin, directory, requested_at, decided_at FROM (
       SELECT *, ROW_NUMBER() OVER (PARTITION BY project_id, app ORDER BY state = 'granted' DESC, requested_at DESC) AS rank
       FROM interface_note_embed_grants_v244
     ) WHERE rank = 1`,
    "DROP TABLE interface_note_embed_grants_v244",
  ] },
  // Issue 9395f25 — a merge request accounts for every issue it lands.
  { version: 246, name: "landed_issue_accounting", requires_foreign_keys_off: true, statements: [
    ...LANDED_ISSUE_ACCOUNTING_COLUMNS_SQL,
    ...AUTH_REQUEST_ACTIONS_REBUILD_SQL,
    "DROP INDEX idx_ledger_relationship_sources_source_issue",
    "DROP INDEX idx_ledger_relationship_sources_relationship",
    "DROP INDEX idx_ledger_relationship_sources_source",
    "DROP INDEX idx_ledger_relationship_sources_target",
    "ALTER TABLE ledger_issue_relationship_sources RENAME TO ledger_issue_relationship_sources_v245",
    ...LEDGER_ISSUE_RELATIONSHIP_SOURCES_SCHEMA_SQL,
    "INSERT INTO ledger_issue_relationship_sources SELECT * FROM ledger_issue_relationship_sources_v245",
    "DROP TABLE ledger_issue_relationship_sources_v245",
    PROJECT_ISSUE_READ_INDEX_SQL.find((sql) => sql.includes("idx_ledger_relationship_sources_source_issue"))!,
  ] },
  // Issue 2927dd8 — a conditional closure that finds its issue still held ends skipped_held.
  { version: 247, name: "skipped_held_action_state", statements: [...AUTH_REQUEST_ACTIONS_REBUILD_SQL], requires_foreign_keys_off: true },
  { version: 248, name: "review_round_document_bindings", statements: [...REVIEW_ROUND_MIGRATION_SQL], requires_foreign_keys_off: true },
  { version: 249, name: "spaces_document_source", statements: [], backup: "spaces-text", apply: (db) => convertSpaceDocuments(db, "apply") },
  { version: 250, name: "request_review_rounds", requires_foreign_keys_off: true, statements: [
    ...REQUEST_REVIEW_ROUND_MIGRATION_SQL,
    NOTICE_REVIEW_SUBMISSION_SQL,
    "DROP TRIGGER auth_request_lifecycle_events_immutable_update",
    "DROP TRIGGER auth_request_lifecycle_events_immutable_delete",
    "DROP INDEX idx_auth_request_lifecycle_events_request",
    "ALTER TABLE auth_request_lifecycle_events RENAME TO auth_request_lifecycle_events_v248",
    ...authRequestLifecycleEventsSchemaSql(AUTH_LIFECYCLE_AUTHORITY_PATHS_V242, "returns"),
    `ALTER TABLE auth_request_lifecycle_events ADD COLUMN ${ledgerOriginColumnSql}`,
    `INSERT INTO auth_request_lifecycle_events (${AUTH_LIFECYCLE_EVENT_COLUMNS})
       SELECT ${AUTH_LIFECYCLE_EVENT_COLUMNS} FROM auth_request_lifecycle_events_v248`,
    "DROP TABLE auth_request_lifecycle_events_v248",
    "DROP INDEX idx_auth_requests_history",
    AUTH_REQUEST_HISTORY_INDEX_SQL,
  ] },
  { version: 251, name: "review_comment_threads", statements: REVIEW_THREAD_SCHEMA_SQL },
  { version: 252, name: "request_review_drafts", statements: REQUEST_REVIEW_DRAFT_SCHEMA_SQL },
  { version: 253, name: "standing_document_notes", requires_foreign_keys_off: true, statements: STANDING_REVIEW_ROUND_MIGRATION_SQL },
  { version: 254, name: "request_narrative", requires_foreign_keys_off: true, statements: REQUEST_NARRATIVE_MIGRATION_SQL },
  { version: 255, name: "frozen_request_review", requires_foreign_keys_off: true, statements: [
    ...FROZEN_REQUEST_REVIEW_COLUMNS_SQL,
    "DROP TRIGGER auth_request_lifecycle_events_immutable_update",
    "DROP TRIGGER auth_request_lifecycle_events_immutable_delete",
    "DROP INDEX idx_auth_request_lifecycle_events_request",
    "ALTER TABLE auth_request_lifecycle_events RENAME TO auth_request_lifecycle_events_v254",
    ...authRequestLifecycleEventsSchemaSql(AUTH_LIFECYCLE_AUTHORITY_PATHS_V242, "decisions"),
    `ALTER TABLE auth_request_lifecycle_events ADD COLUMN ${ledgerOriginColumnSql}`,
    `INSERT INTO auth_request_lifecycle_events (${AUTH_LIFECYCLE_EVENT_COLUMNS}, review_submission_id)
       SELECT ${AUTH_LIFECYCLE_EVENT_COLUMNS}, review_submission_id FROM auth_request_lifecycle_events_v254`,
    "DROP TABLE auth_request_lifecycle_events_v254",
  ] },
  { version: 256, name: "tracked_briefing_members",
    statements: [...TRACKED_BRIEFING_MEMBER_MIGRATION_SQL, ...TRACKED_BRIEFING_REVIEW_SCHEMA_SQL] },
  { version: 257, name: "antigravity_provider", requires_foreign_keys_off: true, statements: [...ANTIGRAVITY_PROVIDER_MIGRATION_SQL] },
  { version: 258, name: "agent_messages", statements: [...NOTICE_MESSAGE_SQL] },
  { version: 259, name: "session_wakes", statements: [...SESSION_WAKES_SCHEMA_SQL] },
  { version: 260, name: "verbatim_message_bodies", statements: [...MESSAGE_BODY_MIGRATION_SQL] },
  { version: 261, name: "notice_basis", requires_foreign_keys_off: true, statements: [...NOTIFICATIONS_BASIS_MIGRATION_SQL] },
  { version: 262, name: "user_setting_keys_from_contract", statements: [
    "ALTER TABLE user_settings RENAME TO user_settings_v261",
    USER_SETTINGS_SCHEMA_SQL,
    "INSERT INTO user_settings SELECT user_id, key, value, revision, updated_at FROM user_settings_v261",
    "DROP TABLE user_settings_v261",
  ] },
  { version: 263, name: "app_wide_sidebar_group_limit", statements: [
    "UPDATE OR IGNORE settings SET key = 'sidebar.group_limit' WHERE key = 'conversations.sidebar_group_limit'",
    "DELETE FROM settings WHERE key = 'conversations.sidebar_group_limit'",
  ] },
  { version: 264, name: "subagent_spawn_tasks", statements: [SUBAGENT_SPAWN_TASKS_SCHEMA_SQL] },
  // Issue 52da308 — a request returns for a review submission or a head move.
  { version: 265, name: "head_moved_returns", requires_foreign_keys_off: true, statements: [
    "DROP TRIGGER auth_request_lifecycle_events_immutable_update",
    "DROP TRIGGER auth_request_lifecycle_events_immutable_delete",
    "DROP INDEX idx_auth_request_lifecycle_events_request",
    "ALTER TABLE auth_request_lifecycle_events RENAME TO auth_request_lifecycle_events_v264",
    ...authRequestLifecycleEventsSchemaSql(AUTH_LIFECYCLE_AUTHORITY_PATHS_V242, "return_causes"),
    `ALTER TABLE auth_request_lifecycle_events ADD COLUMN ${ledgerOriginColumnSql}`,
    `INSERT INTO auth_request_lifecycle_events (${AUTH_LIFECYCLE_EVENT_COLUMNS}, review_submission_id)
       SELECT ${AUTH_LIFECYCLE_EVENT_COLUMNS}, review_submission_id FROM auth_request_lifecycle_events_v264`,
    "DROP TABLE auth_request_lifecycle_events_v264",
  ] },
  { version: 266, name: "conversation_effort", statements: [CONVERSATION_EFFORT_COLUMN_SQL] },
  { version: 267, name: "conversation_fork_origin", statements: [CONVERSATION_FORK_ORIGIN_COLUMN_SQL] },
  // Pinning is a sidebar concept, read from the per-user pin list; the original Console's pin stores retire.
  { version: 268, name: "retire_console_pins", statements: [...RETIRE_CONSOLE_PINS_SQL] },
  { version: 269, name: "one_row_per_conversation_identity", statements: [...CONVERSATION_RETIRED_ROW_SCHEMA_SQL],
    backup: "conversation-identity-repair", apply: (db) => { repairConversationIdentities(db); } },
  // Issue da7ce5f — a conversation's current path is its current source alias.
  { version: 270, name: "conversation_current_alias", statements: [
    ...CONVERSATION_CURRENT_PATH_SCHEMA_SQL, CONVERSATION_CURRENT_PATH_BACKFILL_SQL, ...CONVERSATION_SOURCE_PATH_RETIREMENT_SQL,
  ] },
  // Issue 0d19a57 — the sessions an issue lists are the holders of its work units; session-to-issue links retire.
  { version: 271, name: "retire_session_issue_links", statements: ["DROP TABLE IF EXISTS ledger_session_issue_links"] },
  // Issue 9d83261 — a lifecycle event records `ancestor` when a session acts on a request its descendant holds.
  { version: 272, name: "ancestor_auth_lifecycle_authority", requires_foreign_keys_off: true, statements: [
    "DROP TRIGGER auth_request_lifecycle_events_immutable_update",
    "DROP TRIGGER auth_request_lifecycle_events_immutable_delete",
    "DROP INDEX idx_auth_request_lifecycle_events_request",
    "ALTER TABLE auth_request_lifecycle_events RENAME TO auth_request_lifecycle_events_v271",
    ...authRequestLifecycleEventsSchemaSql(AUTH_LIFECYCLE_AUTHORITY_PATHS, "return_causes"),
    `ALTER TABLE auth_request_lifecycle_events ADD COLUMN ${ledgerOriginColumnSql}`,
    `INSERT INTO auth_request_lifecycle_events (${AUTH_LIFECYCLE_EVENT_COLUMNS}, review_submission_id, head_moved_from_sha, head_moved_to_sha)
       SELECT ${AUTH_LIFECYCLE_EVENT_COLUMNS}, review_submission_id, head_moved_from_sha, head_moved_to_sha FROM auth_request_lifecycle_events_v271`,
    "DROP TABLE auth_request_lifecycle_events_v271",
  ] },
  { version: 273, name: "kept_for_preview_in_use", statements: [
    `UPDATE auth_requests SET merge_finalizer_state = replace(merge_finalizer_state, '"reason":"preview_running"', '"reason":"preview_in_use"')
       WHERE instr(merge_finalizer_state, '"reason":"preview_running"') > 0`,
    `UPDATE notifications SET basis = replace(basis, ':kept:preview_running"', ':kept:preview_in_use"')
       WHERE instr(basis, ':kept:preview_running"') > 0`,
  ] },
  // Issue c98cd80 — protection is a per-project set; the global setting and default-branch rule retire.
  { version: 274, name: "project_protected_branches", statements: [
    ...PROJECT_PROTECTED_BRANCHES_SCHEMA_SQL,
    "DELETE FROM settings WHERE key = 'protected_branches'",
  ], apply: (db) => { seedProtectionFromCompletedMerges(db); } },
  // Issue 672154b — a merge request records whether it waits for approval.
  { version: 275, name: "auth_request_approval_gate", statements: [AUTH_APPROVAL_REQUIRED_COLUMN_SQL] },
  // Issue 53bfdde — every review submission records its attestation; existing ones are legacy.
  { version: 276, name: "review_submission_attestation", statements: [...REVIEW_SUBMISSION_ATTESTATION_SCHEMA_SQL] },
];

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

/**
 * Reconcile retained schema-number collisions from persistent Chat previews.
 * Reading-window v230/v231 already contain source positions and optionally
 * width preferences, but precede canonical v230 ACL retirement. Exact shape
 * checks permit replaying that migration while retaining the preview data.
 *
 * That preview recorded the v3 Chat lifecycle as v176 and archive state as
 * v177. The protected branch independently used v176 for immutable auth change
 * reports. Exact shape checks distinguish the preview lineage: archive state
 * and the v3 spawn schema are present, while the auth-report column is absent.
 * Applying the canonical auth migration completes the v178 shape without
 * rebuilding or discarding preview-only Chat state.
 */
function reconcileCollidedChatPreviewSchema(db: Db, found: number, through: number): number {
  if (found === 230 || found === 231) {
    const restricted = db.prepare("SELECT 1 FROM pragma_table_info('ledger_projects') WHERE name = 'restricted'").get();
    const scopedGrants = db.prepare("SELECT 1 FROM pragma_table_info('permission_grants') WHERE name = 'resource_type'").get();
    if (!restricted && !scopedGrants) return found;
    const positionColumns = db.prepare("SELECT name, type, [notnull], dflt_value FROM pragma_table_info('conversation_sources') WHERE name IN ('position_space_id', 'position_count', 'position_fingerprint', 'position_fingerprint_version', 'publication_revision') ORDER BY cid").all();
    const expectedColumns = [
      { name: "position_space_id", type: "TEXT", notnull: 0, dflt_value: null },
      { name: "position_count", type: "INTEGER", notnull: 0, dflt_value: null },
      { name: "position_fingerprint", type: "TEXT", notnull: 0, dflt_value: null },
      { name: "position_fingerprint_version", type: "INTEGER", notnull: 0, dflt_value: null },
      { name: "publication_revision", type: "INTEGER", notnull: 1, dflt_value: "0" },
    ];
    const preference = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'user_settings'").get() as { sql: string } | undefined;
    const normalize = (sql: string) => sql.replace(/\s+/g, " ").trim();
    const expectedPreference = found === 230 ? USER_SETTINGS_V208_SCHEMA_SQL : USER_SETTINGS_V232_SCHEMA_SQL;
    if (!restricted || !scopedGrants || JSON.stringify(positionColumns) !== JSON.stringify(expectedColumns)
      || !preference || normalize(preference.sql) !== normalize(expectedPreference)) {
      throw new Error("Unrecognized reading-window Chat preview migration collision");
    }
    const canonicalVersion = found + 1;
    if (through < canonicalVersion) throw new Error(`The reading-window Chat preview lineage must converge through v${canonicalVersion}`);
    const aclMigration = MIGRATIONS.find(item => item.name === "retire_project_acl")!;
    db.transaction(() => {
      for (const statement of aclMigration.statements) db.exec(statement);
      db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(String(canonicalVersion), SCHEMA_VERSION_KEY);
    })();
    return canonicalVersion;
  }
  if (found === 194) {
    const preference = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'user_settings'")
      .get() as { sql: string } | undefined;
    const defaults = preference?.sql.includes("'managed_chat_defaults'") ?? false;
    const aliases = validateConversationIdentitySchema(db);
    if (defaults || aliases) {
      const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim();
      if (!defaults || !aliases || normalize(preference!.sql) !== normalize(USER_SETTINGS_V208_SCHEMA_SQL)) {
        throw new Error('Unrecognized October Chat v194 migration collision');
      }
      db.transaction(() => {
        for (const migration of MIGRATIONS.filter(item => item.version === 193 || item.version === 194)) {
          for (const statement of migration.statements) db.exec(statement);
        }
      })();
    }
    return found;
  }
  if (found !== 177) return found;
  const archiveState = db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'conversation_archive_states'",
  ).get();
  const authReportColumn = db.prepare(
    "SELECT 1 FROM pragma_table_info('auth_requests') WHERE name = 'change_report_json'",
  ).get();
  const spawnSchema = db.prepare(
    "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'conversation_spawn_requests'",
  ).get() as { sql?: string } | undefined;
  if (!archiveState || authReportColumn || !spawnSchema?.sql?.includes("mandible-conversation-spawn-request@3")) {
    return found;
  }

  const authMigration = MIGRATIONS.find((migration) => migration.name === "immutable_auth_change_reports");
  if (!authMigration) throw new Error("Canonical immutable auth change-report migration is missing");
  db.transaction(() => {
    for (const statement of authMigration.statements) db.exec(statement);
    db.prepare(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(SCHEMA_VERSION_KEY, "178");
  })();
  return 178;
}

/** Reconcile the exact v208 execution lineage authored by afe677c. */
function reconcileExecutionSchemaCollision(db: Db, found: number, through: number): number {
  if (found !== 208) return found;
  const objects = db.prepare("SELECT name, sql FROM sqlite_schema WHERE tbl_name = 'provider_session_execution' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string; sql: string }[];
  if (objects.length === 0) return found;
  const preferences = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'user_settings'").get() as { sql: string } | undefined;
  const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim();
  if (objects.length !== 1 || objects[0].name !== 'provider_session_execution'
      || normalize(objects[0].sql) !== normalize(SESSION_EXECUTION_SCHEMA_SQL)
      || !preferences || normalize(preferences.sql) !== normalize(USER_SETTINGS_V172_SCHEMA_SQL)
      || validateConversationIdentitySchema(db)) {
    throw new Error('Unrecognized provider execution v208 migration collision');
  }
  if (through < 210) throw new Error('The provider execution v208 lineage must converge through v210');
  db.transaction(() => {
    applySchemaMigrations(db, MIGRATIONS.filter(item => item.version === 208 || item.version === 209));
    // The exact validated execution table already implements canonical v210.
    db.prepare("UPDATE meta SET value = '210' WHERE key = ?").run(SCHEMA_VERSION_KEY);
  })();
  return 210;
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
        if (migration.version !== 209 || !validateConversationIdentitySchema(db)) {
          for (const statement of migration.statements) db.exec(statement);
        }
        if (migration.version === 190) loadHistoricalMigrations().preserveLegacyDocuments(db);
        if (migration.version === 223) seedLegacyAssignmentTargets(db);
        if (migration.version === 233) recoverHistoricalExactAssignments(db);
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
        if (migration.version === 229) migrateLocalAuthorizationEvidence(db);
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
  db.function("mandible_exact_agent_ref", { deterministic: true }, (provider: unknown, agent: unknown) => exactAgentRef({ provider: String(provider), agent_id: String(agent), session_id: null }));
  db.function("mandible_artifact_metadata", { deterministic: true }, artifactDescriptiveMetadataJson);
  db.function("mandible_sha256", { deterministic: true }, (value: unknown) =>
    createHash("sha256").update(String(value)).digest("hex"));
  // Each migration that writes revisions hashes the shape of its own schema version.
  db.function("mandible_auth_request_snapshot_v212", {}, (id: unknown) => authRequestSnapshot(db, String(id), AUTH_SNAPSHOT_SHAPE_V212));
  db.function("mandible_auth_request_snapshot_v221", {}, (id: unknown) => authRequestSnapshot(db, String(id), AUTH_SNAPSHOT_SHAPE_V221));
  db.function("mandible_auth_request_snapshot_v238", {}, (id: unknown) => authRequestSnapshot(db, String(id), AUTH_SNAPSHOT_SHAPE_V238));
  db.function("mandible_auth_request_snapshot_v240", {}, (id: unknown) => authRequestSnapshot(db, String(id), AUTH_SNAPSHOT_SHAPE_V240));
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

  let found = existingVersion;
  found = reconcileExecutionSchemaCollision(db, found, through);
  found = reconcileCollidedChatPreviewSchema(db, found, through);

  if (found < 185 && through >= 185) {
    applySchemaMigrations(db, MIGRATIONS.filter(migration => migration.version > found && migration.version <= 184));
    loadHistoricalMigrations().recoverPre185ArtifactCustody(db);
    found = 184;
  }
  {
    const legacyTable = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'runtime_patches'",
    ).get();
    if (legacyTable) {
      const { count } = db.prepare("SELECT count(*) AS count FROM runtime_patches").get() as { count: number };
      if (count === 0) {
        db.exec("DROP TABLE runtime_patches");
      } else {
        console.warn(`Retaining ${count} historical runtime_patches rows; the retired table has no application readers or writers.`);
      }
    }
  }
  applySchemaMigrations(db, MIGRATIONS.filter((migration) => migration.version > found && migration.version <= through));
}
