// @vitest-environment node
/**
 * The one home for migration tests.
 *
 * The schema has two representations: src/db-baseline.ts creates the head shape
 * outright for a fresh database, and src/db-migrations.ts moves a supported
 * existing database to it. The premise checked here is that a floor-version
 * database migrated to head is indistinguishable from a fresh one.
 *
 * A migration gets a test only when it transforms data. Such a test starts from
 * `migrateFixtureThrough(N - 1)`, which is the frozen floor fixture moved forward
 * by the production runner, seeds the legacy rows, migrates, and asserts what
 * became of them. Nothing here edits `schema_version` or drops a table to fake
 * history, and no other test file builds a pre-head database. A migration that
 * only adds shape needs no test: the floor-to-head equality below covers it.
 *
 * Raising the floor (`MINIMUM_SUPPORTED_SCHEMA_VERSION`):
 *   1. Dump a database at the new floor version, built by migrating the old
 *      floor fixture, to `test/fixtures/schema-v<floor>.sql`, and delete the old
 *      fixture.
 *   2. Delete the migrations at or below the new floor from MIGRATIONS.
 *   3. Delete every case here whose migration is at or below the new floor.
 */
import crypto from "node:crypto";
import { gunzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import SqliteDatabase from "../src/sqlite.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CURRENT_SCHEMA_VERSION,
  MINIMUM_SUPPORTED_SCHEMA_VERSION,
  UnsupportedSchemaVersionError,
  migrate,
  openDb,
  type Db,
} from "../src/db.js";
import { MIGRATIONS } from "../src/db-migrations.js";
import { startDaemon } from "../src/index.js";
import { checkHealth } from "../src/lifecycle.js";
import { readArtifactBytesFull } from "../src/artifact-content.js";
import { publishBriefingFromArtifactVersion, readBriefing } from "../src/feedback/briefings.js";
import { resolveConversationId } from "../src/conversations/identity.js";
import { setSetting } from "../src/client-auth/settings-kv.js";
import { recordArtifactVersion } from "./helpers/artifact-http-write-fixtures.js";
import { appendAuthLifecycleEvent, listAuthExecutionAttempts, listAuthLifecycleEvents } from "../src/auth-lifecycle.js";
import { AUTH_SNAPSHOT_SHAPE_V220, AUTH_SNAPSHOT_SHAPE_V221, AUTH_SNAPSHOT_SHAPE_V238, authRequestSnapshot, authSnapshotDigest } from "../src/auth-request-snapshot.js";
import { buildMetadataBackupSql } from "../src/ledger/backup.js";
import { readLedgerChangeFeed } from "../src/ledger/change-feed.js";
import { addProject } from "../src/ledger/project-registry.js";
import { listSpaceBlocks } from "../src/ledger/space-blocks.js";
import { resolveId } from "../src/entity-refs.js";
import { getSpace, createSpace } from "../src/ledger/spaces.js";
import { getSpaceDocument } from "../src/spaces/document-store.js";
import { convertSpaceDocuments } from "../src/spaces/migrate-document.js";
import { readLegacySpaceBlocks } from "../src/spaces/legacy-blocks.js";
import { exportDocument } from "../src/spaces/serialize.js";
import { LedgerStore } from "../src/ledger/store.js";
import { serializeSpaceDocument, spaceDocTree } from "../src/spaces/export.js";
import { listDocumentHistory } from "../src/spaces/history.js";
import { executePublication, getPublication } from "../src/spaces/publication.js";
import { NoticeLog } from "../src/notices/log.js";
import { getMessage } from "../src/notices/messages.js";
import { createUser, setupOperator } from "../src/users/store.js";
import { insertRawLedgerIssue, insertRawLedgerProject, SYSTEM_ACTOR } from "./helpers/ledger-fixtures.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";
import {
  builtinAuthHooks,
  FLOOR_FIXTURE,
  metaRows,
  migrateFixtureThrough,
  schemaVersion,
  seededUsers,
  settingsRows,
  sqliteMaster,
  tableInfo,
} from "./helpers/schema-snapshot.js";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(testRuntimeRoot, "migration-"));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const sha256 = (value: string | Buffer) => crypto.createHash("sha256").update(value).digest("hex");

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
}

function makeRepo(repo: string, files: Record<string, string>): string {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.invalid");
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), body);
  git(repo, "add", ".");
  git(repo, "commit", "-m", "fixture");
  return git(repo, "rev-parse", "HEAD");
}

describe("floor to head", () => {
  it("separates active execution identity while retaining historical attribution and reviewed bytes", () => {
    const db = migrateFixtureThrough(232);
    try {
      const origin = '{ "provider": "claude", "provider_session_id": "enclosing" }';
      const assignment = JSON.stringify({ kind: "native", provider: "claude_code", session_id: "enclosing" });
      db.prepare(`INSERT INTO work_units(id, issue_id, repo_id, state, created_at, provider, provider_session_id,
        assignment_target_json, responsibility_session_id, custody_generation) VALUES ('legacy-claude', '', '', 'open', 1,
        'claude', 'enclosing', ?, 'enclosing', 1)`).run(assignment);
      db.prepare(`INSERT INTO work_units(id, issue_id, repo_id, state, created_at, provider, provider_session_id)
        VALUES ('legacy-codex', '', '', 'open', 1, 'codex', 'thread:escaped')`).run();
      db.prepare(`INSERT INTO ledger_events(id, entity_type, entity_id, event_type, actor_id, actor_type, source,
        payload_json, occurred_at, observed_at) VALUES ('identity-event', 'work_unit', 'legacy-claude',
        'test', 'legacy', 'system', 'system', ?, 1, 1)`).run(origin);
      db.prepare(`INSERT INTO auth_requests(id, command, title, status, created_at, updated_at, expires_at)
        VALUES ('identity-review', 'echo reviewed', 'Reviewed', 'rejected', 1, 1, 2)`).run();
      const reviewed = authRequestSnapshot(db, "identity-review");
      db.prepare(`INSERT INTO auth_request_lifecycle_events(id, auth_request_id, revision, event_type, next_status,
        snapshot_json, snapshot_sha256, occurred_at, request_origin_json) VALUES ('identity-receipt', 'identity-review', 1,
        'submitted', 'rejected', ?, ?, 1, ?)`).run(reviewed, authSnapshotDigest(reviewed), origin);
      const receipt = db.prepare("SELECT * FROM auth_request_lifecycle_events WHERE id = 'identity-receipt'").get();
      const event = db.prepare("SELECT * FROM ledger_events WHERE id = 'identity-event'").get();
      migrate(db);
      expect(authRequestSnapshot(db, "identity-review")).toBe(reviewed);
      expect(db.prepare("SELECT * FROM auth_request_lifecycle_events WHERE id = 'identity-receipt'").get()).toEqual({ ...receipt as object, review_submission_id: null, head_moved_from_sha: null, head_moved_to_sha: null });
      expect(db.prepare("SELECT * FROM ledger_events WHERE id = 'identity-event'").get()).toEqual(event);
      const row = db.prepare("SELECT legacy_assignment_target_json, assignment_target_json, execution_identity_json, responsibility_session_id, custody_generation FROM work_units WHERE id = 'legacy-claude'").get() as Record<string, unknown>;
      expect(row).toEqual({ legacy_assignment_target_json: assignment, assignment_target_json: null,
        execution_identity_json: JSON.stringify({ provider: "claude", agent_id: null, session_id: "enclosing" }), responsibility_session_id: "enclosing", custody_generation: 1 });
      expect(JSON.parse(String((db.prepare("SELECT execution_identity_json FROM work_units WHERE id = 'legacy-codex'").get() as Record<string, unknown>).execution_identity_json)))
        .toEqual({ provider: "codex", agent_id: "thread:escaped", session_id: null });
    } finally { db.close(); }
  });
  it("observes retained assignment evidence without inventing actor ownership or historical binding time", () => {
    const db = migrateFixtureThrough(220);
    const prior = Date.now();
    db.prepare("INSERT INTO sessions(id,app,status,conversation_id) VALUES ('session','codex','ended','native')").run();
    const insert = db.prepare(`INSERT INTO work_units(id,issue_id,repo_id,state,created_at,assigned_session_id,
      provider,provider_session_id,worker_provider,worker_provider_session_id) VALUES (?, '', '', 'resolved', 1, ?, 'codex', 'actor', ?, ?)`);
    insert.run('actor-only', null, null, null);
    insert.run('explicit', 'session', null, null);
    insert.run('pending', 'unindexed-alias', null, null);
    insert.run('positive', null, 'codex', 'positive-native');
    insert.run('conflict', 'session', 'codex', 'other');
    insert.run('uncertain-conflict', 'unknown', 'codex', 'other');
    db.prepare("INSERT INTO sessions(id,app,status,conversation_id) VALUES ('collision-codex','codex','ended','shared-native'),('collision-claude','claude','ended','shared-native')").run();
    insert.run('ambiguous', 'shared-native', null, null);
    migrate(db);
    const rows = db.prepare("SELECT id,assignment_target_json,provider_session_id FROM work_units ORDER BY id").all() as Array<{id:string;assignment_target_json:string|null;provider_session_id:string}>;
    expect(rows.map(row => [row.id, row.assignment_target_json ? JSON.parse(row.assignment_target_json) : null])).toEqual([
      ['actor-only',null], ['ambiguous',{kind:'alias',session_id:'shared-native'}], ['conflict',null], ['explicit',{kind:'native',agent_ref:'agent:codex:native'}],
      ['pending',{kind:'alias',session_id:'unindexed-alias'}], ['positive',{kind:'native',agent_ref:'agent:codex:positive-native'}], ['uncertain-conflict',null],
    ]);
    expect(rows.every(row => row.provider_session_id === 'actor')).toBe(true);
    const events = db.prepare("SELECT occurred_at,observed_at,payload_json FROM ledger_events WHERE event_type='work_unit.assignment.observed'").all() as Array<{occurred_at:number;observed_at:number;payload_json:string}>;
    expect(events).toHaveLength(4);
    for (const event of events) {
      expect(event.occurred_at).toBeGreaterThanOrEqual(prior);
      expect(event.observed_at).toBe(event.occurred_at);
      expect(JSON.parse(event.payload_json).provenance).toBe('legacy_retained_assignment_observation');
    }
    migrate(db);
    expect((db.prepare("SELECT count(*) AS n FROM ledger_events WHERE event_type='work_unit.assignment.observed'").get() as {n:number}).n).toBe(4);
    db.close();
  });
  it("converges original execution v208 without losing native observations or preferences", () => {
    const bytes = gunzipSync(fs.readFileSync(new URL('./fixtures/afe677c-schema-v208.db.gz', import.meta.url)));
    const database = SqliteDatabase.fromSnapshot(bytes);
    const fresh = new SqliteDatabase(); migrate(fresh);
    const unknown = SqliteDatabase.fromSnapshot(bytes);
    try {
      const execution = database.prepare('SELECT * FROM provider_session_execution').all();
      const preferences = database.prepare('SELECT * FROM user_settings').all();
      expect(schemaVersion(database)).toBe('208');
      migrate(database);
      expect(database.prepare('SELECT * FROM provider_session_execution').all()).toEqual(execution);
      expect(database.prepare('SELECT * FROM user_settings').all()).toEqual(preferences);
      expect(sqliteMaster(database)).toEqual(sqliteMaster(fresh));
      expect(tableInfo(database)).toEqual(tableInfo(fresh));
      expect(schemaVersion(database)).toBe(String(CURRENT_SCHEMA_VERSION));
      migrate(database);
      expect(database.prepare('SELECT * FROM provider_session_execution').all()).toEqual(execution);
      unknown.exec('CREATE INDEX unknown_execution_shape ON provider_session_execution(observed_at)');
      expect(() => migrate(unknown)).toThrow('Unrecognized provider execution v208 migration collision');
      expect(schemaVersion(unknown)).toBe('208');
      expect(unknown.prepare('SELECT * FROM user_settings').all()).toEqual(preferences);
    } finally { database.close(); fresh.close(); unknown.close(); }
  });

  it("migrates the floor fixture to the schema a fresh database gets, and a daemon boots on the result", async () => {
    const freshPath = path.join(tempDir, "fresh.db");
    const migratedPath = path.join(tempDir, "migrated.db");
    new SqliteDatabase(migratedPath).exec(FLOOR_FIXTURE).close();

    const fresh = openDb(freshPath);
    const migrated = openDb(migratedPath);
    try {
      for (const db of [fresh, migrated]) {
        expect(schemaVersion(db)).toBe(String(CURRENT_SCHEMA_VERSION));
        expect(db.pragma("foreign_key_check")).toEqual([]);
        expect(db.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
      }
      expect(sqliteMaster(migrated)).toEqual(sqliteMaster(fresh));
      expect(tableInfo(migrated)).toEqual(tableInfo(fresh));
      expect(metaRows(migrated)).toEqual(metaRows(fresh));
      expect(settingsRows(migrated)).toEqual(settingsRows(fresh));
      expect(builtinAuthHooks(migrated)).toEqual(builtinAuthHooks(fresh));
      expect(seededUsers(migrated)).toEqual(seededUsers(fresh));
    } finally {
      migrated.close();
      fresh.close();
    }

    const priorSessionAuthorityDir = process.env.MANDIBLE_LOCAL_SESSION_AUTHORITY_DIR;
    const priorSocket = process.env.MANDIBLE_SOCKET;
    process.env.MANDIBLE_LOCAL_SESSION_AUTHORITY_DIR = path.join(tempDir, "local-sessions");
    process.env.MANDIBLE_SOCKET = path.join(tempDir, "api.sock");
    const daemon = await startDaemon({ port: 0, dbPath: migratedPath, pidFilePath: path.join(tempDir, "daemon.pid"), handleSignals: false });
    try {
      expect(await checkHealth(daemon.port)).toMatchObject({ status: "ok", ready: true });
    } finally {
      await daemon.close();
      if (priorSocket === undefined) delete process.env.MANDIBLE_SOCKET;
      else process.env.MANDIBLE_SOCKET = priorSocket;
      if (priorSessionAuthorityDir === undefined) delete process.env.MANDIBLE_LOCAL_SESSION_AUTHORITY_DIR;
      else process.env.MANDIBLE_LOCAL_SESSION_AUTHORITY_DIR = priorSessionAuthorityDir;
    }
  });

  it("drops the retired tables and column, keeps nonempty patch history, and disturbs no surviving row", () => {
    const RETIRED_TABLES = [
      "ledger_external_refs", "ledger_sync_jobs", "ledger_outbox", "ledger_conflicts",
      "starred_chats", "presets", "preset_nodes", "preset_diffs", "session_presets",
      "convention_setting_links", "session_instruction_artifacts",
    ];
    const tableExists = (db: Db, table: string) =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
    const db = migrateFixtureThrough(MINIMUM_SUPPORTED_SCHEMA_VERSION);
    try {
      // The floor really carries these tables and the chain's completion
      // markers, so the drop below does work rather than passing over absences.
      for (const table of RETIRED_TABLES) expect(tableExists(db, table)).toBe(true);
      expect((db.prepare("SELECT count(*) AS n FROM meta WHERE key LIKE 'post_migration.%'").get() as { n: number }).n)
        .toBeGreaterThan(0);
      db.prepare("INSERT INTO presets (id, name, created_at, updated_at) VALUES ('p1', 'Preset', 1, 1)").run();
      db.prepare("INSERT INTO preset_nodes (id, preset_id, created_at, updated_at) VALUES ('n1', 'p1', 1, 1)").run();
      db.prepare(`INSERT INTO message_params (session_id, message_index, model, preset_ids, created_at)
        VALUES ('s1', 0, 'opus', '["p1"]', 7)`).run();
      db.prepare(`INSERT INTO runtime_patches
        (id, fingerprint, commit_hash, diff_summary, applied_at, source, submitted)
        VALUES ('historical-patch', 'fingerprint', 'commit', 'unique patch history', 123, 'manual', 1)`).run();

      migrate(db);

      for (const table of RETIRED_TABLES) expect(tableExists(db, table)).toBe(false);
      expect(db.prepare("PRAGMA table_info(message_params)").all())
        .not.toContainEqual(expect.objectContaining({ name: "preset_ids" }));
      expect(db.prepare("SELECT session_id, message_index, model, created_at FROM message_params").all())
        .toEqual([{ session_id: "s1", message_index: 0, model: "opus", created_at: 7 }]);
      expect(db.prepare("SELECT count(*) AS n FROM meta WHERE key LIKE 'post_migration.%'").get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT id, diff_summary FROM runtime_patches").all())
        .toEqual([{ id: "historical-patch", diff_summary: "unique patch history" }]);
      const backup = buildMetadataBackupSql(db);
      expect(backup).toContain('INSERT INTO "runtime_patches"');
      expect(backup).toContain("unique patch history");
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("supported version range", () => {
  /** A database recording a version outside what this build serves. */
  function databaseRecording(version: number): Db {
    const db = new SqliteDatabase(path.join(tempDir, `v${version}.db`)).exec(FLOOR_FIXTURE);
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(version));
    return db;
  }

  it("refuses a database below the floor and says what to do about it", () => {
    const belowFloor = MINIMUM_SUPPORTED_SCHEMA_VERSION - 1;
    const db = databaseRecording(belowFloor);
    try {
      let thrown: unknown;
      try {
        migrate(db);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(UnsupportedSchemaVersionError);
      // The operator must be able to act on this without reading the source.
      const message = (thrown as Error).message;
      expect(message).toContain(`v${belowFloor}`);
      expect(message).toContain(`v${MINIMUM_SUPPORTED_SCHEMA_VERSION}`);
      expect(message).toContain(db.name);
      expect(message).toMatch(/older Mandible|move it aside/);
      expect(schemaVersion(db)).toBe(String(belowFloor));
    } finally {
      db.close();
    }
  });

  it("refuses a database newer than the head this build serves", () => {
    const db = databaseRecording(CURRENT_SCHEMA_VERSION + 1);
    try {
      expect(() => migrate(db)).toThrow(UnsupportedSchemaVersionError);
      expect(() => migrate(db)).toThrow(new RegExp(`newer than the v${CURRENT_SCHEMA_VERSION} this build serves`));
    } finally {
      db.close();
    }
  });
});

describe("v159 legacy artifact retirement", () => {
  const hash = (seed: string) => seed.repeat(64).slice(0, 64);
  /** A blob-only row: content represented canonically, no logical version. */
  const BLOB_ONLY = hash("a");
  /** A series with one legacy version and one canonical version: the ordinary case. */
  const SERIES_V1 = hash("b");
  /** The second canonical version of the superset series, which legacy never had. */
  const SUPERSET_V2 = hash("c");
  /** An external-reference locator whose legacy id is not the sha256 spelling. */
  const REF_LOCATOR = hash("d");
  /** The same, but whose blob id was built from the legacy id by an old backfill. */
  const MALFORMED_ID = hash("e");
  /** A legacy row whose uri the canonical blob never recorded. */
  const URI_ONLY = hash("f");
  /** A link-custody row whose repo locator lives only on the legacy row. */
  const REPO_LOCATOR = hash("2");
  /** Bytes referenced by the Space export and the provider manifest. */
  const EXPORTED = hash("1");

  function seedCorpus(db: Db): void {
    db.pragma("foreign_keys = OFF");
    const blob = db.prepare(
      `INSERT INTO artifact_blob (id, algorithm, content_hash, storage_uri, metadata_json,
                                  custody_mode, availability, reference_json, created_at)
       VALUES (?, 'sha256', ?, ?, '{}', 'managed', 'present', '{}', 1000)`,
    );
    const legacy = db.prepare(
      `INSERT INTO artifacts (id, algorithm, content_hash, uri, custody_mode, availability, created_at)
       VALUES (?, 'sha256', ?, ?, 'managed', 'present', 1000)`,
    );
    const linkedLegacy = db.prepare(
      `INSERT INTO artifacts (id, algorithm, content_hash, uri, custody_mode, home_repo_id,
                              repo_locator_json, availability, created_at)
       VALUES (?, 'sha256', ?, ?, 'link', ?, ?, 'present', 1000)`,
    );
    const logical = db.prepare(
      `INSERT INTO artifact (id, identity_key, source_kind, latest_version_id, version_count, created_at, updated_at)
       VALUES (?, ?, 'managed', ?, ?, 1000, 1000)`,
    );
    const version = db.prepare(
      `INSERT INTO artifact_version (id, artifact_id, version_no, blob_id, source_kind, content_hash, created_at)
       VALUES (?, ?, ?, ?, 'managed', ?, 1000)`,
    );

    // 1. blob-only content, referenced by an alias and a pinned link.
    blob.run(`artifact-blob:${BLOB_ONLY}`, BLOB_ONLY, "file:///corpus/blob-only");
    legacy.run(`artifact:sha256:${BLOB_ONLY}`, BLOB_ONLY, "file:///corpus/blob-only");
    // 2. the superset series: legacy stops at v1, canonical carries v2 as latest.
    blob.run(`artifact-blob:${SERIES_V1}`, SERIES_V1, "file:///corpus/series-v1");
    blob.run(`artifact-blob:${SUPERSET_V2}`, SUPERSET_V2, "file:///corpus/series-v2");
    legacy.run(`artifact:sha256:${SERIES_V1}`, SERIES_V1, "file:///corpus/series-v1");
    legacy.run(`artifact:sha256:${SUPERSET_V2}`, SUPERSET_V2, "file:///corpus/series-v2");
    logical.run("artifact:superset", "managed:corpus:superset", "artifact-version:superset-2", 2);
    version.run("artifact-version:superset-1", "artifact:superset", 1, `artifact-blob:${SERIES_V1}`, SERIES_V1);
    version.run("artifact-version:superset-2", "artifact:superset", 2, `artifact-blob:${SUPERSET_V2}`, SUPERSET_V2);
    db.prepare(`INSERT INTO artifact_series (id, series_key, source_kind, latest_version_id, version_count, created_at, updated_at)
      VALUES ('artifact-series:superset', 'managed:corpus:superset', 'managed', 'artifact-version:superset-1', 1, 1000, 1000)`).run();
    db.prepare(`INSERT INTO artifact_versions (id, series_id, artifact_id, version_no, source_kind, content_hash, created_at)
      VALUES ('artifact-version:superset-1', 'artifact-series:superset', ?, 1, 'managed', ?, 1000)`)
      .run(`artifact:sha256:${SERIES_V1}`, SERIES_V1);
    // 3. an artifact:ref: locator whose compatibility id is not yet recorded.
    blob.run(`artifact-blob:${REF_LOCATOR}`, REF_LOCATOR, null);
    legacy.run(`artifact:ref:${REF_LOCATOR}`, REF_LOCATOR, "repo://corpus/ref-locator.md");
    // 4. the same, plus the malformed blob id an older backfill wrote, referenced
    //    from a version, an alias, a link target, and a Space export.
    blob.run(`artifact-blob:artifact:ref:${MALFORMED_ID}`, MALFORMED_ID, null);
    legacy.run(`artifact:ref:${MALFORMED_ID}`, MALFORMED_ID, "repo://corpus/malformed.md");
    logical.run("artifact:malformed", "managed:corpus:malformed", "artifact-version:malformed-1", 1);
    version.run("artifact-version:malformed-1", "artifact:malformed", 1, `artifact-blob:artifact:ref:${MALFORMED_ID}`, MALFORMED_ID);
    // 5. link custody whose repo locator exists only on the legacy row; losing
    //    it makes the bytes unreadable while the row survives.
    blob.run(`artifact-blob:${REPO_LOCATOR}`, REPO_LOCATOR, null);
    linkedLegacy.run(`artifact:sha256:${REPO_LOCATOR}`, REPO_LOCATOR, "repo://corpus/tracked.md", "corpus",
      JSON.stringify({ repo_id: "corpus", path: "docs/tracked.md", root: "/corpus" }));
    // 6. a legacy uri the canonical blob never recorded.
    blob.run(`artifact-blob:${URI_ONLY}`, URI_ONLY, null);
    legacy.run(`artifact:sha256:${URI_ONLY}`, URI_ONLY, "repo://corpus/uri-only.md");
    // 7. exported bytes for the Space export and the provider manifest.
    blob.run(`artifact-blob:${EXPORTED}`, EXPORTED, "file:///corpus/exported");
    legacy.run(`artifact:sha256:${EXPORTED}`, EXPORTED, "file:///corpus/exported");
    // 8. an unreferenced artifact:ref: placeholder with no canonical blob at all.
    legacy.run(`artifact:ref:${hash("9")}`, hash("9"), "repo://corpus/placeholder.md");

    const alias = db.prepare(
      `INSERT INTO artifact_aliases (id, artifact_id, blob_id, scheme, alias, normalized_ref, resolution_status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'resolved', 1000, 1000)`,
    );
    alias.run("alias-blob-only", `artifact:sha256:${BLOB_ONLY}`, `artifact-blob:${BLOB_ONLY}`,
      "file", "file:///corpus/blob-only", "file:///corpus/blob-only");
    alias.run("alias-malformed", `artifact:ref:${MALFORMED_ID}`, `artifact-blob:artifact:ref:${MALFORMED_ID}`,
      "repo", "repo://corpus/malformed.md", "repo://corpus/malformed.md");

    db.prepare(
      `INSERT INTO artifact_links (id, artifact_id, blob_id, legacy_blob_id, entity_type, entity_id,
                                   link_type, link_kind, series_id, series_ref,
                                   target_type, target_id, fallback_version_id, created_at, updated_at)
       VALUES ('link-pinned-blob', ?, ?, ?, 'issue', 'issue-corpus', 'references', 'pinned',
               NULL, NULL, 'artifact_blob', ?, NULL, 1000, 1000)`,
    ).run(`artifact:sha256:${BLOB_ONLY}`, `artifact-blob:${BLOB_ONLY}`, `artifact-blob:${BLOB_ONLY}`, `artifact-blob:${BLOB_ONLY}`);
    db.prepare(
      `INSERT INTO artifact_links (id, artifact_id, blob_id, entity_type, entity_id,
                                   link_type, link_kind, target_type, target_id, created_at, updated_at)
       VALUES ('link-pinned-malformed', NULL, ?, 'issue', 'issue-corpus', 'references', 'pinned', 'artifact_blob', ?, 1000, 1000)`,
    ).run(`artifact-blob:artifact:ref:${MALFORMED_ID}`, `artifact-blob:artifact:ref:${MALFORMED_ID}`);
    db.prepare(
      `INSERT INTO artifact_links (id, artifact_id, blob_id, entity_type, entity_id,
                                   link_type, link_kind, series_id, series_ref,
                                   target_type, target_id, fallback_version_id, created_at, updated_at)
       VALUES ('link-living', NULL, ?, 'issue', 'issue-corpus', 'references', 'living',
               'artifact-series:superset', 'artifact-series:superset',
               'artifact', 'artifact:superset', 'artifact-version:superset-2', 1000, 1000)`,
    ).run(`artifact-blob:${SUPERSET_V2}`);
    db.prepare(
      `INSERT INTO artifact_drafts (id, artifact_id, version_id, series_id, base_version_id, content, created_at, updated_at)
       VALUES ('draft-superset', 'artifact:superset', 'artifact-version:superset-1',
               'artifact-series:superset', 'artifact-version:superset-1', 'draft body', 1000, 1000)`,
    ).run();
    db.prepare("INSERT INTO ledger_projects (id, display_name, created_at, updated_at) VALUES ('prj-corpus', 'Corpus', 1000, 1000)").run();
    db.prepare(`INSERT INTO ledger_project_checkouts (id, project_id, root, name, created_at, updated_at)
      VALUES ('checkout-corpus', 'prj-corpus', '/corpus', 'corpus', 1000, 1000)`).run();
    db.prepare("INSERT INTO spaces (id, project_id, title, created_at, updated_at) VALUES ('space-corpus', 'prj-corpus', 'Corpus', 1000, 1000)").run();
    db.prepare(
      `INSERT INTO space_exports (id, space_id, repo_id, branch, path, authority, status,
                                  last_export_artifact_id, pre_export_snapshot_artifact_id,
                                  last_export_blob_id, pre_export_snapshot_blob_id,
                                  last_export_commit, created_at, updated_at)
       VALUES ('export-corpus', 'space-corpus', 'checkout-corpus', 'docs', 'docs/corpus.md',
               'mandible', 'clean', ?, ?, ?, ?, 'c-corpus', 1000, 1000)`,
    ).run(`artifact:sha256:${EXPORTED}`, `artifact:ref:${MALFORMED_ID}`,
      `artifact-blob:${EXPORTED}`, `artifact-blob:artifact:ref:${MALFORMED_ID}`);
    db.prepare(
      `INSERT INTO provider_manifests (id, provider_id, manifest_type, content_hash, artifact_id, source, content_json, created_at)
       VALUES ('manifest-corpus', 'provider-corpus', 'provider_manifest', ?, ?, 'ingest', '{}', 1000)`,
    ).run(EXPORTED, `artifact:sha256:${EXPORTED}`);
    db.pragma("foreign_keys = ON");
  }

  it("ports one row of every supported artifact shape to the canonical model without losing a fact", () => {
    const db = migrateFixtureThrough(MINIMUM_SUPPORTED_SCHEMA_VERSION);
    try {
      seedCorpus(db);
      // The v185 custody recovery owns these synthetic descriptors, so stop before it.
      migrate(db, 184);

      expect(db.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
      expect(db.pragma("foreign_key_check")).toEqual([]);
      for (const table of ["artifacts", "artifact_series", "artifact_versions"]) {
        expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)).toBeUndefined();
      }
      // Port 1: artifact:ref: locators keep resolving through the blob's compatibility id.
      expect(db.prepare(
        `SELECT content_hash, json_extract(metadata_json, '$.compatibility_artifact_id') AS id
           FROM artifact_blob WHERE json_extract(metadata_json, '$.compatibility_artifact_id') IS NOT NULL
          ORDER BY content_hash`,
      ).all()).toEqual([
        { content_hash: REF_LOCATOR, id: `artifact:ref:${REF_LOCATOR}` },
        { content_hash: MALFORMED_ID, id: `artifact:ref:${MALFORMED_ID}` },
      ].sort((a, b) => a.content_hash.localeCompare(b.content_hash)));
      // Port 2: a legacy uri with no canonical equivalent lands in the locator slot.
      const uri = db.prepare("SELECT json_extract(reference_json, '$.uri') AS uri FROM artifact_blob WHERE content_hash = ?");
      expect(uri.get(URI_ONLY)).toEqual({ uri: "repo://corpus/uri-only.md" });
      expect(uri.get(BLOB_ONLY)).toEqual({ uri: null });
      // Port 3: the repo locator only the legacy row carried lands where readers look.
      expect(db.prepare(
        `SELECT json_extract(metadata_json, '$.home_repo_id') AS repo, json_extract(metadata_json, '$.repo_locator') AS locator
           FROM artifact_blob WHERE content_hash = ?`,
      ).get(REPO_LOCATOR)).toEqual({
        repo: "corpus",
        locator: JSON.stringify({ repo_id: "corpus", path: "docs/tracked.md", root: "/corpus" }),
      });
      expect(db.prepare("SELECT json_extract(metadata_json, '$.repo_locator') AS locator FROM artifact_blob WHERE content_hash = ?")
        .get(BLOB_ONLY)).toEqual({ locator: null });
      // Port 4: the malformed blob id is normalized everywhere it was referenced.
      expect(db.prepare("SELECT id FROM artifact_blob WHERE id <> 'artifact-blob:' || content_hash").all()).toEqual([]);
      const normalized = `artifact-blob:${MALFORMED_ID}`;
      expect(db.prepare("SELECT blob_id FROM artifact_version WHERE id = 'artifact-version:malformed-1'").get())
        .toEqual({ blob_id: normalized });
      expect(db.prepare("SELECT blob_id FROM artifact_aliases WHERE id = 'alias-malformed'").get())
        .toEqual({ blob_id: normalized });
      expect(db.prepare("SELECT blob_id, target_id FROM artifact_links WHERE id = 'link-pinned-malformed'").get())
        .toEqual({ blob_id: normalized, target_id: normalized });
      expect(db.prepare("SELECT pre_export_snapshot_blob_id FROM space_exports WHERE id = 'export-corpus'").get())
        .toEqual({ pre_export_snapshot_blob_id: normalized });
      // Canonical state is a superset and was never pulled back to the legacy counts.
      expect(db.prepare("SELECT latest_version_id, version_count FROM artifact WHERE id = 'artifact:superset'").get())
        .toEqual({ latest_version_id: "artifact-version:superset-2", version_count: 2 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM artifact_aliases").get()).toEqual({ n: 2 });
      expect(db.prepare("SELECT id, link_kind, target_type, target_id FROM artifact_links ORDER BY id").all()).toEqual([
        { id: "link-living", link_kind: "living", target_type: "artifact", target_id: "artifact:superset" },
        { id: "link-pinned-blob", link_kind: "pinned", target_type: "artifact_blob", target_id: `artifact-blob:${BLOB_ONLY}` },
        { id: "link-pinned-malformed", link_kind: "pinned", target_type: "artifact_blob", target_id: normalized },
      ]);
      for (const [table, column] of [
        ["artifact_aliases", "artifact_id"], ["artifact_links", "artifact_id"], ["artifact_links", "legacy_blob_id"],
        ["artifact_links", "series_id"], ["artifact_drafts", "series_id"], ["artifact_drafts", "base_version_id"],
        ["space_exports", "last_export_artifact_id"], ["space_exports", "pre_export_snapshot_artifact_id"],
        ["provider_manifests", "artifact_id"],
      ]) {
        expect(db.prepare(`PRAGMA table_info(${table})`).all()).not.toContainEqual(expect.objectContaining({ name: column }));
      }
      expect(db.prepare("SELECT artifact_id, version_id FROM artifact_drafts").get())
        .toEqual({ artifact_id: "artifact:superset", version_id: "artifact-version:superset-1" });
      expect(db.prepare("SELECT blob_id FROM provider_manifests WHERE id = 'manifest-corpus'").get())
        .toEqual({ blob_id: `artifact-blob:${EXPORTED}` });
    } finally {
      db.close();
    }
  });
});

describe("v161 Briefing lineage", () => {
  function seedBriefingLineage(db: Db, mixed: boolean): unknown[] {
    for (const suffix of ["a", "b"]) {
      const hash = suffix.repeat(64);
      db.prepare(`INSERT INTO artifact_blob
        (id, content_hash, size_bytes, metadata_json, custody_mode, availability, retention_json, reference_json, created_at)
        VALUES (?, ?, 1, '{}', 'managed', 'present', '{}', '{}', 1)`).run(`artifact-blob:${suffix}`, hash);
      db.prepare(`INSERT INTO artifact
        (id, identity_key, source_kind, logical_name, latest_version_id, version_count, metadata_json, created_at, updated_at)
        VALUES (?, ?, 'managed', ?, ?, 1, '{}', 1, 1)`)
        .run(`artifact:${suffix}`, `lineage-${suffix}`, `${suffix}.md`, `artifact-version:${suffix}`);
      db.prepare(`INSERT INTO artifact_version
        (id, artifact_id, version_no, blob_id, source_kind, content_hash, source_locator_json, custody_mode, metadata_json, created_at)
        VALUES (?, ?, 1, ?, 'managed', ?, '{}', 'managed', '{}', 1)`)
        .run(`artifact-version:${suffix}`, `artifact:${suffix}`, `artifact-blob:${suffix}`, hash);
    }
    db.prepare(`INSERT INTO briefings (id, briefing_key, title, latest_round_id, round_count, created_at, updated_at)
      VALUES ('briefing-lineage', 'lineage', 'Lineage', 'round-2', 2, 1, 2)`).run();
    const round = db.prepare(`INSERT INTO briefing_rounds
      (id, briefing_id, ordinal, artifact_version_id, comparison_base_artifact_version_id, previous_round_id, profile, binding_digest, created_at)
      VALUES (?, 'briefing-lineage', ?, ?, NULL, ?, 'mandible-briefing.v3', ?, ?)`);
    round.run("round-1", 1, "artifact-version:a", null, "1".repeat(64), 1);
    round.run("round-2", 2, mixed ? "artifact-version:b" : "artifact-version:a", "round-1", "2".repeat(64), 2);
    return db.prepare("SELECT * FROM briefing_rounds ORDER BY ordinal").all();
  }

  it("records the one logical Artifact of a single-lineage Briefing and leaves its rounds untouched", () => {
    const db = migrateFixtureThrough(160);
    try {
      const rounds = seedBriefingLineage(db, false);
      migrate(db, 161);
      expect(db.prepare("SELECT logical_artifact_id FROM briefings WHERE id = 'briefing-lineage'").get())
        .toEqual({ logical_artifact_id: "artifact:a" });
      expect(db.prepare("SELECT * FROM briefing_rounds ORDER BY ordinal").all()).toEqual(rounds);
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("refuses mixed logical Artifact history and leaves the database at v160", () => {
    const db = migrateFixtureThrough(160);
    try {
      seedBriefingLineage(db, true);
      expect(() => migrate(db)).toThrow(/briefing_lineage_guard|CHECK constraint failed/);
      expect(schemaVersion(db)).toBe("160");
      expect(db.prepare("PRAGMA table_info(briefings)").all())
        .not.toContainEqual(expect.objectContaining({ name: "logical_artifact_id" }));
      expect(db.prepare("SELECT COUNT(*) AS n FROM briefing_rounds").get()).toEqual({ n: 2 });
    } finally {
      db.close();
    }
  });
});

describe("v171 Briefing destination ownership", () => {
  it("rolls back completely when destination ownership is ambiguous", () => {
    const db = migrateFixtureThrough(170);
    try {
      db.prepare(`INSERT INTO artifact (id, identity_key, source_kind, logical_name, latest_version_id, version_count, metadata_json, created_at, updated_at)
        VALUES ('artifact:destination', 'destination', 'managed', 'Destination.md', NULL, 0, '{}', 1, 1)`).run();
      const group = db.prepare("INSERT INTO briefing_groups (id, name, current_bundle_id, created_at, updated_at, archived_at) VALUES (?, ?, NULL, 1, 1, NULL)");
      group.run("group-one", "One");
      group.run("group-two", "Two");
      const route = db.prepare(`INSERT INTO briefing_destination_routes (
        route_key, group_id, logical_artifact_id, heading, composer_kind, active_template_version,
        max_contributions, max_document_bytes, max_directives, created_at, updated_at
      ) VALUES (?, ?, 'artifact:destination', ?, 'deterministic', 1, 1, 1000, 0, 1, 1)`);
      route.run("destination.one", "group-one", "One");
      route.run("destination.two", "group-two", "Two");

      expect(() => migrate(db)).toThrow(/group_count/);

      expect(schemaVersion(db)).toBe("170");
      expect(db.prepare("SELECT COUNT(*) AS count FROM briefing_destination_routes").get()).toEqual({ count: 2 });
      expect(db.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('briefing_groups') WHERE name = 'key'").get())
        .toEqual({ count: 0 });
      expect(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'briefing_destination_owners'").get())
        .toEqual({ count: 0 });
      expect(db.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
    } finally {
      db.close();
    }
  });
});

describe("v172 Chat click preference", () => {
  it("moves the operator's click preference into the canonical app setting", () => {
    const db = migrateFixtureThrough(171);
    try {
      const operator = db.prepare("SELECT id FROM users ORDER BY created_at LIMIT 1").get() as { id: string };
      db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('user.operator_id', ?, 1)").run(operator.id);
      db.prepare("INSERT INTO user_settings (user_id, key, value, revision, updated_at) VALUES (?, 'chat_bottom_shelf', ?, 1, 9)")
        .run(operator.id, JSON.stringify({ version: 1, visible: true, tab: "overview", clickAction: "open" }));
      migrate(db, 172);
      expect(db.prepare("SELECT value FROM settings WHERE key = 'chat_entity_link_action'").get()).toEqual({ value: "open" });
      expect(db.prepare("SELECT 1 FROM user_settings WHERE key = 'chat_bottom_shelf'").get()).toBeUndefined();
    } finally {
      db.close();
    }
  });
});

describe("v173 auth request lifecycle", () => {
  it("gives each historical request an honest baseline receipt", () => {
    const db = migrateFixtureThrough(172);
    try {
      db.prepare(`INSERT INTO auth_requests (id, command, title, status, created_at, updated_at, expires_at)
        VALUES ('legacy-request', 'echo old', 'Old request', 'rejected', 10, 20, 30)`).run();
      migrate(db, 173);
      const event = db.prepare("SELECT * FROM auth_request_lifecycle_events WHERE auth_request_id = 'legacy-request'")
        .get() as Record<string, unknown>;
      expect(event).toMatchObject({
        revision: 1,
        event_type: "legacy_snapshot",
        prior_status: null,
        next_status: "rejected",
        actor_user_id: null,
        evidence_method: null,
        credential_id: null,
        reason: "Baseline captured during migration; earlier transition provenance is unknown.",
      });
      expect(event.snapshot_sha256).toBe(authSnapshotDigest(String(event.snapshot_json)));
    } finally {
      db.close();
    }
  });
});

describe("v174 Artifact parent locators", () => {
  it("backfills only missing parent locators without changing identity", () => {
    const db = migrateFixtureThrough(173);
    try {
      for (const suffix of ["1", "2", "3", "4"]) {
        db.prepare(`INSERT INTO artifact_blob
          (id, content_hash, size_bytes, metadata_json, custody_mode, availability, retention_json, reference_json, created_at)
          VALUES (?, ?, 1, '{}', 'managed', 'present', '{}', '{}', 1)`).run(`artifact-blob:${suffix}`, suffix.repeat(64));
      }
      db.prepare(`INSERT INTO artifact (id, identity_key, source_kind, latest_version_id, version_count, metadata_json, created_at, updated_at)
        VALUES ('artifact:lineage', 'lineage', 'managed', 'artifact-version:4', 4, '{}', 1, 4)`).run();
      const insertVersion = db.prepare(`INSERT INTO artifact_version
        (id, artifact_id, version_no, blob_id, source_kind, content_hash, source_locator_json, custody_mode, metadata_json, created_at)
        VALUES (?, 'artifact:lineage', ?, ?, 'managed', ?, ?, 'managed', '{}', ?)`);
      insertVersion.run("artifact-version:1", 1, "artifact-blob:1", "1".repeat(64), '{"parent_version_id":null}', 1);
      insertVersion.run("artifact-version:2", 2, "artifact-blob:2", "2".repeat(64), "{}", 2);
      insertVersion.run("artifact-version:3", 3, "artifact-blob:3", "3".repeat(64), '{"parent_version_id":"artifact-version:explicit"}', 3);
      insertVersion.run("artifact-version:4", 4, "artifact-blob:4", "4".repeat(64), '{"parent_version_id":null}', 4);
      db.prepare(`INSERT INTO briefings (id, briefing_key, title, logical_artifact_id, latest_round_id, round_count, created_at, updated_at)
        VALUES ('briefing:lineage', 'lineage', 'Lineage', 'artifact:lineage', 'round:lineage', 1, 1, 1)`).run();
      db.prepare(`INSERT INTO briefing_rounds (id, briefing_id, ordinal, artifact_version_id, profile, binding_digest, created_at)
        VALUES ('round:lineage', 'briefing:lineage', 1, 'artifact-version:4', 'mandible-briefing.v3', ?, 1)`).run("a".repeat(64));

      migrate(db, 174);

      expect((db.prepare("SELECT id, source_locator_json FROM artifact_version ORDER BY version_no").all() as
        Array<{ id: string; source_locator_json: string }>).map((row) => ({
        id: row.id,
        parent: JSON.parse(row.source_locator_json).parent_version_id ?? null,
      }))).toEqual([
        { id: "artifact-version:1", parent: null },
        { id: "artifact-version:2", parent: "artifact-version:1" },
        { id: "artifact-version:3", parent: "artifact-version:explicit" },
        { id: "artifact-version:4", parent: "artifact-version:3" },
      ]);
      expect(db.prepare("SELECT id, latest_version_id, version_count FROM artifact WHERE id = 'artifact:lineage'").get())
        .toEqual({ id: "artifact:lineage", latest_version_id: "artifact-version:4", version_count: 4 });
      expect(db.prepare("SELECT briefing_id, artifact_version_id FROM briefing_rounds WHERE id = 'round:lineage'").get())
        .toEqual({ briefing_id: "briefing:lineage", artifact_version_id: "artifact-version:4" });
    } finally {
      db.close();
    }
  });
});

describe("v177 Chat preview collision", () => {
  // The persistent Chat preview recorded its lifecycle and archive migrations as
  // v176 and v177 while main used v176 for auth change reports. That lineage is
  // not reachable through MIGRATIONS, so it is built by hand. Delete this case
  // when the floor passes 177.
  it("reconciles the retained Chat preview schema-version collision without losing archive state", () => {
    const db = migrateFixtureThrough(175);
    try {
      db.transaction(() => {
        for (const name of ["unified_chat_creation_lifecycle", "mandible_conversation_archive_state"]) {
          for (const statement of MIGRATIONS.find((candidate) => candidate.name === name)!.statements) db.exec(statement);
        }
        db.prepare("UPDATE meta SET value = '177' WHERE key = 'schema_version'").run();
      })();
      expect(db.prepare("SELECT 1 FROM pragma_table_info('auth_requests') WHERE name = 'change_report_json'").get()).toBeUndefined();

      migrate(db);

      expect(schemaVersion(db)).toBe(String(CURRENT_SCHEMA_VERSION));
      expect(db.prepare(`SELECT "notnull" FROM pragma_table_info('briefing_group_review_dispositions')
        WHERE name = 'composition_run_id'`).get()).toEqual({ notnull: 0 });
      expect(db.prepare("SELECT 1 FROM pragma_table_info('briefing_composition_inputs') WHERE name = 'expected_current_round_id'").get())
        .toBeDefined();
      expect(db.prepare("SELECT 1 FROM pragma_table_info('auth_requests') WHERE name = 'change_report_json'").get()).toBeDefined();
      expect(db.prepare("SELECT 1 FROM conversation_archive_states").all()).toEqual([]);
    } finally {
      db.close();
    }
  });});

describe("v183 issue metadata", () => {
  function legacyMetadataDatabase(): Db {
    const db = migrateFixtureThrough(182);
    insertRawLedgerProject(db, { id: "metadata-project", name: "Metadata" });
    insertRawLedgerIssue(db, { id: "parent", projectId: "metadata-project", kind: "feature" });
    insertRawLedgerIssue(db, { id: "child", projectId: "metadata-project", kind: "unknown" });
    return db;
  }

  it("migrates rules without installation-specific records and leaves v183 data unchanged on reopen", () => {
    const db = legacyMetadataDatabase();
    try {
      db.exec(`UPDATE ledger_issues SET status = 'closed', resolution = 'fixed' WHERE id = 'parent';
        INSERT INTO ledger_labels (issue_id, label, created_at) VALUES
          ('child', 'coordination', 1), ('child', 'parent:parent', 1),
          ('child', 'user-action-required', 1), ('child', 'general-topic', 1)`);
      migrate(db);
      expect(db.prepare("SELECT resolution FROM ledger_issues WHERE id = 'parent'").get()).toEqual({ resolution: "delivered" });
      expect(db.prepare("SELECT kind, work_notes FROM ledger_issues WHERE id = 'child'").get())
        .toEqual({ kind: "tracker", work_notes: "user action required" });
      expect(db.prepare("SELECT label FROM ledger_labels WHERE deleted_at IS NULL").all()).toEqual([{ label: "general-topic" }]);
      expect(db.prepare("SELECT source_issue_id, target_issue_id FROM ledger_relationship_edges WHERE link_type = 'parent_child'").all())
        .toEqual([{ source_issue_id: "parent", target_issue_id: "child" }]);
      expect(db.prepare("SELECT snapshot_body FROM ledger_body_revisions WHERE entity_type = 'issue_work_notes'").get())
        .toEqual({ snapshot_body: "user action required" });
      expect(db.pragma("foreign_key_check")).toEqual([]);
      const snapshot = db.serialize();
      migrate(db);
      expect(db.serialize().equals(snapshot)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("records retired kinds, labels and resolutions as working notes and events", () => {
    const db = migrateFixtureThrough(182);
    try {
      const projectId = "project-working-notes";
      db.prepare(`INSERT INTO ledger_projects (id, display_name, remote_identity, upstream_identity, namespace_policy, created_at, updated_at)
        VALUES (?, 'Working notes', '', '', 'local', 1, 1)`).run(projectId);
      const issue = db.prepare(`INSERT INTO ledger_issues
        (id, short_id, project_id, title, body, status, resolution, kind, priority, source, created_at, updated_at)
        VALUES (?, ?, ?, ?, '', ?, ?, ?, 'unknown', 'mandible', 1, 1)`);
      for (const kind of ["deferred", "task", "question"]) issue.run(`issue-${kind}`, kind, projectId, kind, "open", null, kind);
      issue.run("issue-label", "label", projectId, "Label", "open", null, "unknown");
      for (const resolution of ["fixed", "merged", "obsolete"]) {
        issue.run(`issue-${resolution}`, resolution, projectId, resolution, "closed", resolution, "feature");
      }
      db.prepare(`INSERT INTO ledger_labels (issue_id, label, source, created_at)
        VALUES ('issue-deferred', 'deferred', 'mandible', 1), ('issue-label', 'deferred', 'mandible', 1)`).run();

      migrate(db);

      expect(db.prepare("SELECT id, kind, work_notes FROM ledger_issues ORDER BY id").all()).toEqual([
        { id: "issue-deferred", kind: "unknown", work_notes: "this issue had kind 'deferred', when 'deferred' was a kind\nthis issue had an active 'deferred' label, when 'deferred' was an active label" },
        { id: "issue-fixed", kind: "feature", work_notes: "" },
        { id: "issue-label", kind: "unknown", work_notes: "this issue had an active 'deferred' label, when 'deferred' was an active label" },
        { id: "issue-merged", kind: "feature", work_notes: "" },
        { id: "issue-obsolete", kind: "feature", work_notes: "" },
        { id: "issue-question", kind: "unknown", work_notes: "" },
        { id: "issue-task", kind: "unknown", work_notes: "" },
      ]);
      expect(db.prepare(`SELECT entity_id, json_extract(payload_json, '$.previous_resolution') AS previous,
          json_extract(payload_json, '$.replacement_resolution') AS replacement
        FROM ledger_events WHERE event_type = 'issue.updated' AND json_extract(payload_json, '$.migration') = 'resolution_retirement'
        ORDER BY entity_id`).all()).toEqual([
        { entity_id: "issue-fixed", previous: "fixed", replacement: "delivered" },
        { entity_id: "issue-merged", previous: "merged", replacement: "delivered" },
        { entity_id: "issue-obsolete", previous: "obsolete", replacement: "wontfix" },
      ]);
      expect(db.prepare("SELECT issue_id FROM ledger_labels WHERE label = 'deferred' ORDER BY issue_id").all())
        .toEqual([{ issue_id: "issue-deferred" }, { issue_id: "issue-label" }]);
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it.each([
    "UPDATE ledger_issues SET status = 'closed', resolution = NULL WHERE id = 'child'",
    "INSERT INTO ledger_labels (issue_id, label, created_at) VALUES ('child', 'bug', 1), ('child', 'feature', 1)",
    "INSERT INTO ledger_labels (issue_id, label, created_at) VALUES ('child', 'parent:missing', 1)",
  ])("refuses unresolved legacy metadata without changing the database: %s", (seed) => {
    const db = legacyMetadataDatabase();
    try {
      db.exec(seed);
      const snapshot = db.serialize();
      expect(() => migrate(db)).toThrow("v183_metadata_requires_explicit_review");
      expect(schemaVersion(db)).toBe("182");
      expect(db.serialize().equals(snapshot)).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe("v185 artifact custody", () => {
  const originalArtifactDir = process.env.MANDIBLE_ARTIFACT_DIR;
  afterEach(() => {
    if (originalArtifactDir === undefined) delete process.env.MANDIBLE_ARTIFACT_DIR;
    else process.env.MANDIBLE_ARTIFACT_DIR = originalArtifactDir;
  });

  it("recovers populated v184 custody before installing two custodies and preserves exact version identity", () => {
    const db = migrateFixtureThrough(184);
    process.env.MANDIBLE_ARTIFACT_DIR = path.join(tempDir, "cas");
    try {
      const repo = path.join(tempDir, "repo");
      const commit = makeRepo(repo, { "report.md": "committed bytes", "collision.md": "collision bytes" });
      db.prepare("INSERT INTO ledger_projects(id,project_key,display_name,created_at,updated_at) VALUES('prj_fixture','fixture','fixture',1,1)").run();
      db.prepare("INSERT INTO ledger_project_checkouts(id,project_id,root,name,work_repo_id,created_at,updated_at) VALUES('checkout_fixture','prj_fixture',?,'fixture','fixture',1,1)").run(repo);
      for (const [name, body] of [["git", "committed bytes"], ["managed", "stored bytes"], ["collision-a", "collision bytes"], ["collision-b", "collision bytes"]]) {
        const hash = sha256(body);
        const file = path.join(tempDir, name);
        fs.writeFileSync(file, body);
        const tracked = name !== "managed";
        db.prepare("INSERT OR IGNORE INTO artifact_blob(id,content_hash,storage_uri,custody_mode,availability,created_at) VALUES(?,?,?,?,?,1)")
          .run(`artifact-blob:${hash}`, hash, tracked ? null : `file://${file}`, tracked ? "link" : "copy", "present");
        db.prepare("INSERT INTO artifact(id,identity_key,source_kind,latest_version_id,version_count,created_at,updated_at) VALUES(?,?,'managed',?,1,1,1)")
          .run(`artifact:${name}`, name, `artifact-version:${name}`);
        db.prepare(`INSERT INTO artifact_version(id,artifact_id,version_no,blob_id,source_kind,content_hash,source_project_id,source_repo_id,repo_path,commit_sha,custody_mode,created_at)
          VALUES(?,?,1,?,?,?,?,?,?,?,?,1)`).run(`artifact-version:${name}`, `artifact:${name}`, `artifact-blob:${hash}`,
          tracked ? "tracked_repo" : "managed", hash, "prj_fixture", "fixture",
          name === "git" ? "report.md" : name.startsWith("collision") ? "collision.md" : null,
          tracked ? commit : null, tracked ? "link" : "copy");
      }
      db.exec("INSERT INTO artifact_source SELECT id,NULL,1,'historical_source_ambiguous',1 FROM artifact");
      const metadata = JSON.stringify({ title: "keep", custom: { caption: "keep" }, provenance: { author: "keep", artifact_recovery: { original: { repo_locator: { path: "old" } } } }, nested: { custody: { mode: "external" }, description: "keep" }, repo_locator: { path: "old" }, git: { commit: "old" } });
      for (const table of ["artifact", "artifact_blob", "artifact_version"]) db.prepare(`UPDATE ${table} SET metadata_json=?`).run(metadata);

      migrate(db);

      for (const table of ["artifact", "artifact_blob", "artifact_version"]) {
        for (const row of db.prepare(`SELECT metadata_json FROM ${table}`).all() as Array<{ metadata_json: string }>) {
          expect(JSON.parse(row.metadata_json)).toEqual({ title: "keep", custom: { caption: "keep" }, provenance: { author: "keep" }, nested: { description: "keep" } });
        }
      }
      expect(schemaVersion(db)).toBe(String(CURRENT_SCHEMA_VERSION));
      expect(db.prepare("SELECT id,custody_mode,source_project_id FROM artifact_version ORDER BY id").all()).toEqual([
        { id: "artifact-version:collision-a", custody_mode: "git", source_project_id: "prj_fixture" },
        { id: "artifact-version:collision-b", custody_mode: "git", source_project_id: "prj_fixture" },
        { id: "artifact-version:git", custody_mode: "git", source_project_id: "prj_fixture" },
        { id: "artifact-version:managed", custody_mode: "managed", source_project_id: null },
      ]);
      fs.unlinkSync(path.join(tempDir, "managed"));
      fs.writeFileSync(path.join(repo, "report.md"), "changed");
      expect(readArtifactBytesFull(db, "artifact-version:git")).toMatchObject({ ok: true, bytes: Buffer.from("committed bytes") });
      expect(readArtifactBytesFull(db, "artifact-version:managed")).toMatchObject({ ok: true, bytes: Buffer.from("stored bytes") });
      expect(git(repo, "rev-parse", `refs/mandible/artifacts/${commit}`)).toBe(commit);
      expect(db.prepare("SELECT project_id FROM project_artifact_associations WHERE target_id='artifact-version:managed' AND role='historical-source-access'").get())
        .toEqual({ project_id: "prj_fixture" });
      expect(db.prepare("SELECT COUNT(*) n FROM artifact_source WHERE reconciliation_reason IS NOT NULL").get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT COUNT(*) n FROM artifact_source_move").get()).toEqual({ n: 4 });
      const receipts = path.join(tempDir, "repairs", "artifact-recovery");
      const receiptName = fs.readdirSync(receipts).find((name) => name.endsWith(".receipt.json"))!;
      const receipt = JSON.parse(fs.readFileSync(path.join(receipts, receiptName), "utf8"));
      expect(receipt.artifacts.every((row: { metadata_json: string }) => row.metadata_json === metadata)).toBe(true);
      expect(receipt.sources).toHaveLength(4);
      const sources = JSON.parse(fs.readFileSync(path.join(receipts, `${receiptName}.sources.json`), "utf8"));
      expect(sources.decisions.filter((row: { basis: string }) => row.basis === "collision-managed")).toHaveLength(2);
      for (const id of ["artifact:collision-a", "artifact:collision-b"]) {
        expect(JSON.parse((db.prepare("SELECT source_json FROM artifact_source WHERE artifact_id=?").get(id) as { source_json: string }).source_json))
          .toEqual({ kind: "managed", key: id });
      }
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(() => migrate(db)).not.toThrow();
    } finally {
      db.close();
    }
  });
});

describe("v188 reminder attribution", () => {
  it("preserves existing reminder events while admitting truthful local attribution", () => {
    const db = migrateFixtureThrough(187);
    try {
      const project = addProject(db, { project_key: "reminder-upgrade", display_name: "Reminder upgrade" });
      const operator = setupOperator(db, { slug: "operator", display_name: "Operator" });
      db.transaction(() => {
        db.prepare(`INSERT INTO managed_tasks (id, project_id, kind, lifecycle, active_revision_id, created_by_user_id, created_at, updated_at)
          VALUES ('reminder', ?, 'mandible-reminder', 'armed', 'revision', ?, 1, 1)`).run(project.id, operator.id);
        db.prepare(`INSERT INTO managed_task_revisions (id, task_id, revision_no, schema_id, payload_json, payload_digest, created_by_user_id, created_at)
          VALUES ('revision', 'reminder', 1, 'mandible-reminder@1', ?, ?, ?, 1)`)
          .run('{"schema":"mandible-reminder@1","effect":{"kind":"inbox_occurrence"}}', "a".repeat(64), operator.id);
      })();
      const event = db.prepare(`INSERT INTO managed_task_events
        (id, task_id, revision_id, project_id, event_type, actor_user_id, evidence_method, occurred_at)
        VALUES (?, 'reminder', 'revision', ?, ?, ?, ?, ?)`);
      event.run("old-event", project.id, "created", operator.id, "api_token", 1);

      migrate(db);

      expect(db.prepare("SELECT evidence_method FROM managed_task_events WHERE id = 'old-event'").get()).toEqual({ evidence_method: "api_token" });
      event.run("local-event", project.id, "cancelled", operator.id, "session_claim", 2);
      expect(db.prepare("SELECT evidence_method FROM managed_task_events WHERE id = 'local-event'").get()).toEqual({ evidence_method: "session_claim" });
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("Spaces source cutover", () => {
  it("reopens a lossless native document and keeps the pre-cutover online backup", () => {
    const fixture = migrateFixtureThrough(248);
    const database = path.join(tempDir, "spaces.db");
    const legacySpace = createSpace(fixture, { title: "Legacy canvas", default_renderer: "canvas" });
    createSpace(fixture, { title: "Empty board", default_renderer: "board" });
    fixture.prepare(`INSERT INTO space_items
      (id,space_id,ref_type,ref_id,created_at,updated_at)
      VALUES ('live-item',?,'issue','retained-issue',1,2)`).run(legacySpace.id);
    const insert = fixture.prepare(`INSERT INTO space_blocks
      (id,space_id,parent_id,block_type,item_id,item_snapshot_json,sort_key,markdown,metadata_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,3,9)`);
    const markdown = "  original\r\n::::issue{}\r\n```\r\n::::\n\n\r";
    insert.run("legacy-parent", legacySpace.id, null, "heading", null, null, "aaaa", markdown, '{"view":{"zoom":2}}');
    insert.run("legacy-child", legacySpace.id, "legacy-parent", "reference", "live-item", "{}", "000z", "", "{}");
    insert.run("legacy-detached", legacySpace.id, "legacy-child", "issue_embed", null, '{"ref_id":"gone"}', "zz", markdown, "{}");
    fixture.prepare("UPDATE space_blocks SET parent_id='legacy-detached' WHERE id='legacy-parent'").run();
    expect(() => convertSpaceDocuments(fixture, "apply")).toThrow("cyclic parent");
    expect(fixture.prepare("SELECT parent_id FROM space_blocks WHERE id='legacy-parent'").get()).toEqual({ parent_id: "legacy-detached" });
    fixture.prepare("UPDATE space_blocks SET parent_id=NULL WHERE id='legacy-parent'").run();
    const legacy = readLegacySpaceBlocks(fixture, legacySpace.id);
    const frozen = exportDocument(spaceDocTree(getSpace(fixture, legacySpace.id)!, legacy));
    expect(convertSpaceDocuments(fixture, "dry-run")).toMatchObject({ spaces: 2, blocks: 3, liveEmbeds: 1 });
    expect(readLegacySpaceBlocks(fixture, legacySpace.id)).toEqual(legacy);
    expect(fixture.prepare("SELECT name FROM sqlite_schema WHERE name='space_documents'").get()).toBeUndefined();
    fs.writeFileSync(database, fixture.serialize());
    fixture.close();

    const upgraded = openDb(database);
    const backup = path.join(tempDir, "backups", fs.readdirSync(path.join(tempDir, "backups")).find((name) => name.startsWith("before-spaces-text-"))!);
    const before = new SqliteDatabase(backup, { readonly: true });
    try {
      expect(schemaVersion(before)).toBe("248");
      expect(readLegacySpaceBlocks(before, legacySpace.id)).toEqual(legacy);
      expect(serializeSpaceDocument(upgraded, legacySpace.id)).toBe(frozen);
      expect(listSpaceBlocks(upgraded, legacySpace.id)).toEqual(legacy);
      expect(resolveId(upgraded, "space_block", "legacy-ch", { scope: legacySpace.id })).toEqual({ ok: true, id: "legacy-child" });
      expect(() => upgraded.exec("DELETE FROM space_items WHERE id='live-item'")).toThrow("FOREIGN KEY");
      expect(listDocumentHistory(upgraded, legacySpace.id).find(entry => entry.kind === "pre-text-storage")?.content).toBe(frozen);
    } finally {
      before.close();
      upgraded.close();
    }

    const reopened = openDb(database);
    try {
      expect(getSpaceDocument(reopened, legacySpace.id).generation).toBe(0);
      expect(fs.readdirSync(path.join(tempDir, "backups")).filter((name) => name.startsWith("before-spaces-text-"))).toHaveLength(1);
    } finally {
      reopened.close();
    }
  });
});

describe("v190 managed document publications", () => {
  it("separates clean, managed-only, Git-only, divergent and unreachable legacy documents", async () => {
    const db = migrateFixtureThrough(189);
    try {
      const repo = path.join(tempDir, "repo");
      const commit = makeRepo(repo, { "doc.md": "published" });
      db.prepare("INSERT INTO ledger_projects (id,project_key,display_name,remote_identity,created_at,updated_at) VALUES ('p','fixture','Fixture','local:fixture',1,1)").run();
      db.prepare("INSERT INTO ledger_project_checkouts (id,project_id,root,name,default_branch,created_at,updated_at) VALUES ('c','p',?,'fixture','main',1,1)").run(repo);
      const unexported = createSpace(db, { project_id: "p", title: "Unexported", default_renderer: "document" });
      const addLegacy = db.prepare(`INSERT INTO space_blocks
        (id,space_id,block_type,sort_key,markdown,metadata_json,created_at,updated_at)
        VALUES (?,?,'paragraph','a',?,?,1,2)`);
      addLegacy.run("unexported-block", unexported.id, "original", "{}");
      const snapshots = new Map<string, string>();
      for (const kind of ["clean", "managed-only", "git-only", "both", "unreachable"]) {
        const document = createSpace(db, { project_id: "p", title: kind, default_renderer: "document" });
        const managedChanged = kind === "managed-only" || kind === "both";
        addLegacy.run(`${kind}-block`, document.id, managedChanged ? "managed change" : "published", JSON.stringify({ fixture: kind }));
        const worktree = path.join(repo, ".git", "mandible-docs-worktrees", `docs_${kind}`);
        if (kind !== "unreachable") {
          fs.mkdirSync(worktree, { recursive: true });
          fs.writeFileSync(path.join(worktree, "doc.md"), kind === "git-only" || kind === "both" ? "Git change" : "published");
          fs.writeFileSync(path.join(worktree, "unique-ignored"), "retained");
        }
        db.prepare(`INSERT INTO space_exports (id,space_id,repo_id,branch,path,authority,status,last_export_commit,created_at,updated_at)
          VALUES (?,?,'c',?,'doc.md','repo','conflict',?,1,1)`).run(kind, document.id, `docs/${kind}`, commit);
        snapshots.set(document.id, exportDocument(spaceDocTree(document, readLegacySpaceBlocks(db, document.id))));
      }

      migrate(db, 248);
      const preparedContent = exportDocument(spaceDocTree(unexported, readLegacySpaceBlocks(db, unexported.id)));
      const issue = insertRawLedgerIssue(db, { id: "legacy-proposal-issue", projectId: "p" });
      db.prepare(`INSERT INTO space_publications
        (id,space_id,source_revision,snapshot_ref,content,repo_id,path,issue_id,message,state,created_at)
        VALUES ('prior-prepared',?,?,?,?,'c','new.md',?,'Prepared under v1','prepared',3)`)
        .run(unexported.id, sha256(preparedContent), "legacy-snapshot", preparedContent, issue);
      migrate(db);

      const proposal = path.join(tempDir, "retained-proposal");
      fs.mkdirSync(proposal);
      const retry = await executePublication(db, unexported.id, "prior-prepared", {
        createWorktree: () => proposal,
        commit: () => { throw new Error("fixture signing stopped"); },
        submit: () => { throw new Error("must not submit"); },
      });
      expect(retry).toMatchObject({ ok: false, error: { message: "fixture signing stopped" } });
      expect(fs.readFileSync(path.join(proposal, "new.md"), "utf8")).toBe(preparedContent);
      expect(getPublication(db, unexported.id, "prior-prepared")).toMatchObject({
        snapshot_ref: "legacy-snapshot", source_revision: sha256(preparedContent), source_history_id: null, state: "prepared",
      });

      for (const [id, content] of snapshots) {
        const history = listDocumentHistory(db, id);
        expect(history.find((entry) => entry.kind === "managed-before-migration")?.content).toBe(content);
        expect(history.find((entry) => entry.kind === "published-git")?.content).toBe("published");
        expect(serializeSpaceDocument(db, id)).toBe(content);
        const kind = (db.prepare("SELECT title FROM spaces WHERE id=?").get(id) as { title: string }).title;
        expect(history.find((entry) => entry.kind === "checkout-file")?.content)
          .toBe(kind === "unreachable" ? null : kind === "git-only" || kind === "both" ? "Git change" : "published");
        if (kind !== "unreachable") {
          expect(fs.readFileSync(path.join(repo, ".git", "mandible-docs-worktrees", `docs_${kind}`, "unique-ignored"), "utf8")).toBe("retained");
        }
      }
      expect(listDocumentHistory(db, unexported.id).map(entry => entry.kind)).toEqual(["pre-text-storage"]);
      const before = db.prepare("SELECT * FROM space_document_history ORDER BY id").all();
      migrate(db);
      expect(db.prepare("SELECT * FROM space_document_history ORDER BY id").all()).toEqual(before);
    } finally {
      db.close();
    }
  });
});

describe("v197 issue priority", () => {
  it("converts unknown priority to normal, keeps search rows, records events, and rejects unknown afterwards", () => {
    const db = migrateFixtureThrough(196);
    try {
      insertRawLedgerProject(db, { id: "priority-project", name: "Priority" });
      insertRawLedgerIssue(db, { id: "issue-gap", projectId: "priority-project", priority: "unknown" });
      insertRawLedgerIssue(db, { id: "issue-unknown", projectId: "priority-project", title: "Quokka unknown", priority: "unknown" });
      insertRawLedgerIssue(db, { id: "issue-high", projectId: "priority-project", title: "Wombat high", priority: "high" });
      db.prepare("DELETE FROM ledger_issues WHERE id = 'issue-gap'").run();
      const rowidsBefore = db.prepare("SELECT id, rowid FROM ledger_issues ORDER BY id").all();

      migrate(db);

      expect(db.prepare("SELECT id, priority, updated_at FROM ledger_issues ORDER BY id").all()).toEqual([
        { id: "issue-high", priority: "high", updated_at: 1 },
        { id: "issue-unknown", priority: "normal", updated_at: 1 },
      ]);
      expect(db.prepare("SELECT id, rowid FROM ledger_issues ORDER BY id").all()).toEqual(rowidsBefore);
      expect(db.prepare(`SELECT i.id FROM issue_search JOIN ledger_issues i ON i.rowid = issue_search.rowid
        WHERE issue_search MATCH 'quokka'`).all()).toEqual([{ id: "issue-unknown" }]);
      expect(db.prepare(`SELECT e.entity_id, json_extract(e.payload_json, '$.patch.priority') AS priority, l.sequence
        FROM ledger_events e JOIN ledger_change_log l ON l.event_id = e.id
        WHERE e.actor_id = 'schema-migration-v197'`).all())
        .toEqual([{ entity_id: "issue-unknown", priority: "normal", sequence: 1 }]);
      expect(db.prepare("SELECT next_sequence FROM ledger_change_feed_state WHERE project_id = 'priority-project'").get())
        .toEqual({ next_sequence: 2 });
      insertRawLedgerIssue(db, { id: "issue-default", projectId: "priority-project", title: "Default" });
      expect(db.prepare("SELECT priority FROM ledger_issues WHERE id = 'issue-default'").get()).toEqual({ priority: "normal" });
      expect(db.prepare("SELECT 1 FROM issue_search WHERE issue_search MATCH 'default'").all()).toHaveLength(1);
      expect(() => db.prepare("UPDATE ledger_issues SET priority = 'unknown' WHERE id = 'issue-high'").run())
        .toThrow(/CHECK constraint failed/);
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("v199 roundless legacy Briefings", () => {
  it("archives only roundless Briefings held in v1 custody and records one event for each", () => {
    const db = migrateFixtureThrough(198);
    try {
      const briefing = db.prepare(`INSERT INTO briefings
        (id, briefing_key, title, latest_round_id, round_count, created_at, updated_at, archived_at)
        VALUES (?, ?, ?, NULL, 0, 1, 1, ?)`);
      const custody = db.prepare(`INSERT INTO briefing_legacy_custody
        (id, briefing_id, source_profile, disposition, reason, packet_json, packet_digest, created_at)
        VALUES (?, ?, 'mandible-briefing.v1', 'sealed_verified', 'sealed', '{}', ?, 2)`);
      briefing.run("briefing:sealed", "legacy:sealed", "arxiv-scan", null);
      custody.run("custody-sealed", "briefing:sealed", "a".repeat(64));
      briefing.run("briefing:archived", "legacy:archived", "task-health", 5);
      custody.run("custody-archived", "briefing:archived", "b".repeat(64));
      briefing.run("quiet-feed", "quiet-feed", "Quiet feed", null);

      migrate(db);

      const rows = db.prepare("SELECT id, archived_at FROM briefings ORDER BY id").all() as Array<{ id: string; archived_at: number | null }>;
      expect(rows.map((row) => [row.id, row.archived_at === null ? null : row.archived_at > 5 ? "migrated" : row.archived_at]))
        .toEqual([["briefing:archived", 5], ["briefing:sealed", "migrated"], ["quiet-feed", null]]);
      expect(db.prepare(`SELECT entity_type, entity_id, event_type, actor_type,
          json_extract(payload_json, '$.legacy_custody_id') AS custody_id, occurred_at
        FROM ledger_events WHERE actor_id = 'schema-migration-v199'`).all())
        .toEqual([{ entity_type: "briefing", entity_id: "briefing:sealed", event_type: "briefing.archived",
          actor_type: "system", custody_id: "custody-sealed",
          occurred_at: rows.find((row) => row.id === "briefing:sealed")?.archived_at }]);
      expect(db.prepare("SELECT COUNT(*) AS n FROM briefing_legacy_custody").get()).toEqual({ n: 2 });
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("v200 derived in-progress worker status", () => {
  it("clears stored in_progress to none with one event each and keeps explicit statuses", () => {
    const db = migrateFixtureThrough(199);
    try {
      insertRawLedgerProject(db, { id: "status-project", name: "status-project" });
      for (const [id, status] of [["issue-stale", "in_progress"], ["issue-done", "done"]]) {
        insertRawLedgerIssue(db, { id, projectId: "status-project" });
        db.prepare("UPDATE ledger_issues SET worker_status = ? WHERE id = ?").run(status, id);
      }

      migrate(db);

      expect(db.prepare("SELECT id, worker_status FROM ledger_issues ORDER BY id").all())
        .toEqual([{ id: "issue-done", worker_status: "done" }, { id: "issue-stale", worker_status: "none" }]);
      expect(db.prepare(`SELECT entity_id, event_type, json_extract(payload_json, '$.previous_worker_status') AS previous
        FROM ledger_events WHERE actor_id = 'schema-migration-v200'`).all())
        .toEqual([{ entity_id: "issue-stale", event_type: "issue.worker_status.updated", previous: "in_progress" }]);
    } finally {
      db.close();
    }
  });
});

describe("v271 session issue links", () => {
  it("drops the link table and keeps the issues it named", () => {
    const db = migrateFixtureThrough(270);
    try {
      const project = addProject(db, { project_key: "mandible", display_name: "Mandible" });
      const issue = new LedgerStore(db).createIssue({ ...SYSTEM_ACTOR, project_id: project.id, title: "Linked" });
      db.prepare("INSERT INTO ledger_session_issue_links (session_id, issue_id, created_at) VALUES ('s', ?, 1)").run(issue.id);

      migrate(db);

      expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%session_issue%'").all()).toEqual([]);
      expect(db.prepare("SELECT id FROM ledger_issues").all()).toEqual([{ id: issue.id }]);
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("v204 session issue links", () => {
  it("rekeys links to the provider session, deletes projection rows, and carries resolvable legacy links", () => {
    const THREAD = "01a072f2-0e05-7a91-abcd-df4dc6a64e62";
    const CLAUDE = "4be0c2a1-6b44-4a43-9d2e-0d6f1c9a7e21";
    const db = migrateFixtureThrough(203);
    try {
      const project = addProject(db, { project_key: "mandible", display_name: "Mandible" });
      const store = new LedgerStore(db);
      const first = store.createIssue({ ...SYSTEM_ACTOR, project_id: project.id, title: "First" });
      const second = store.createIssue({ ...SYSTEM_ACTOR, project_id: project.id, title: "Second" });
      const insertSession = db.prepare("INSERT INTO sessions (id, app, status, agent_type, conversation_id) VALUES (?, ?, 'ended', ?, ?)");
      insertSession.run(`codex-${THREAD}`, "codex", "provider-session", THREAD);
      insertSession.run("wrap-1", "claude", null, CLAUDE);
      insertSession.run("hook-1", "claude", null, null);
      const insertLink = db.prepare("INSERT INTO ledger_session_issue_links (session_id, issue_id, created_at) VALUES (?, ?, 1)");
      for (const session of [`codex-${THREAD}`, "wrap-1", "hook-1"]) insertLink.run(session, first.id);
      const insertLegacy = db.prepare("INSERT INTO session_issues (session_id, issue_id, repo_id, created_at) VALUES (?, ?, 'mandible', 2)");
      insertLegacy.run("wrap-1", second.id.slice(0, 7));
      insertLegacy.run("wrap-1", "0000000");

      migrate(db, 204);

      expect(db.prepare("SELECT session_id, issue_id FROM ledger_session_issue_links ORDER BY session_id, issue_id").all())
        .toEqual([
          { session_id: THREAD, issue_id: first.id },
          { session_id: CLAUDE, issue_id: first.id },
          { session_id: CLAUDE, issue_id: second.id },
          { session_id: "hook-1", issue_id: first.id },
        ].sort((a, b) => a.session_id.localeCompare(b.session_id) || a.issue_id.localeCompare(b.issue_id)));
      expect(db.prepare("SELECT id FROM sessions ORDER BY id").all()).toEqual([{ id: "hook-1" }, { id: "wrap-1" }]);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('session_issues', 'session_projects')").all()).toEqual([]);
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("v212 failed execution state", () => {
  it("reclassifies a completed non-zero execution as failed with one revision whose digest matches the current row", () => {
    const db = migrateFixtureThrough(211);
    try {
      const signingFailure = "Confirm user presence for key ED25519-SK SHA256:abc\nCouldn't sign message: incorrect passphrase supplied to decrypt private key?\n" +
        "\u001b[31mSigned commit creation failed; no ref or worktree was changed.\u001b[0m \u2502 \u00e9";
      const insert = db.prepare(`INSERT INTO auth_requests (id, command, title, status, created_at, updated_at, expires_at, exit_code, output, error)
        VALUES (?, 'mandible auth merge feature/x --into main', ?, 'completed', 1, 2, 3, ?, ?, ?)`);
      insert.run("failed-request", "Failed merge", 1, signingFailure, signingFailure);
      insert.run("merged-request", "Merged", 0, "merged", null);
      for (const id of ["failed-request", "merged-request"]) {
        appendAuthLifecycleEvent(db, { requestId: id, eventType: "completed", priorStatus: "executing", nextStatus: "completed", occurredAt: 2,
          historyShape: "v212" });
      }
      // Delivery and acknowledgement change the row without a lifecycle revision.
      db.prepare("UPDATE auth_requests SET delivered_at = 5, acknowledged_by = 'session-1', updated_at = 6 WHERE id = 'failed-request'").run();
      const before = listAuthLifecycleEvents(db, "failed-request");

      migrate(db);

      expect(db.prepare("SELECT id, status FROM auth_requests ORDER BY id").all())
        .toEqual([{ id: "failed-request", status: "failed" }, { id: "merged-request", status: "completed" }]);
      const events = listAuthLifecycleEvents(db, "failed-request");
      expect(events.slice(0, 1)).toEqual(before);
      expect(events[1]).toMatchObject({
        revision: 2, event_type: "revised", prior_status: "completed", next_status: "failed", authority_path: "legacy",
      });
      expect(JSON.parse(events[1].snapshot_json).request.status).toBe("failed");
      expect(events.at(-1)!.snapshot_sha256).toBe(authSnapshotDigest(authRequestSnapshot(db, "failed-request")));
      expect(listAuthLifecycleEvents(db, "merged-request").map((event) => event.next_status)).not.toContain("failed");
      expect(listAuthExecutionAttempts(db, "failed-request")).toEqual([{
        revision: 1, occurred_at: 2, result: "failed", exit_code: 1,
        failure_reason: "signing failed: user presence not confirmed; no ref changed",
      }]);
      appendAuthLifecycleEvent(db, { requestId: "failed-request", eventType: "failed", priorStatus: "executing", nextStatus: "failed", occurredAt: 3 });
      expect(() => db.prepare("UPDATE auth_request_lifecycle_events SET reason = 'x'").run()).toThrow("immutable");
      expect(() => db.prepare("DELETE FROM auth_request_lifecycle_events").run()).toThrow("immutable");
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("v238 delivery column retirement", () => {
  it("rebases the snapshot only where compare-and-swap held, keeping frozen approvals and every historical digest", () => {
    const db = migrateFixtureThrough(237);
    try {
      const insert = db.prepare(`INSERT INTO auth_requests (id, command, title, status, created_at, updated_at, expires_at,
        target_session_id, conversation_id, acknowledged_by) VALUES (?, 'mandible auth merge feature/x --into main', ?, ?, 1, 2, 3, 'old-session', 'old-conversation', ?)`);
      const record = (id: string, nextStatus: string) => {
        const snapshot = authRequestSnapshot(db, id, AUTH_SNAPSHOT_SHAPE_V221);
        db.prepare(`INSERT INTO auth_request_lifecycle_events (id, auth_request_id, revision, event_type, next_status,
          snapshot_json, snapshot_sha256, occurred_at) VALUES (?, ?, 1, 'submitted', ?, ?, ?, 1)`)
          .run(`${id}-receipt`, id, nextStatus, snapshot, authSnapshotDigest(snapshot));
      };
      insert.run("pending-request", "Pending", "pending", null);
      record("pending-request", "pending");
      insert.run("executing-request", "Executing", "executing", null);
      record("executing-request", "executing");
      insert.run("drifted-request", "Drifted", "completed", null);
      record("drifted-request", "completed");
      db.prepare("UPDATE auth_requests SET delivered_at = 5, acknowledged_by = 'session-1' WHERE id = 'drifted-request'").run();
      const before = db.prepare("SELECT * FROM auth_request_lifecycle_events ORDER BY auth_request_id, revision").all();

      migrate(db, 238);

      const after = db.prepare("SELECT * FROM auth_request_lifecycle_events ORDER BY auth_request_id, revision").all() as Array<{ snapshot_json: string; snapshot_sha256: string }>;
      for (const event of after) expect(sha256(event.snapshot_json)).toBe(event.snapshot_sha256);
      for (const event of before) expect(after).toContainEqual(event);
      const pending = listAuthLifecycleEvents(db, "pending-request");
      expect(pending).toHaveLength(2);
      expect(pending[1]).toMatchObject({ revision: 2, event_type: "revised", prior_status: "pending", next_status: "pending", authority_path: "legacy" });
      expect(pending[1].snapshot_sha256).toBe(authSnapshotDigest(authRequestSnapshot(db, "pending-request", AUTH_SNAPSHOT_SHAPE_V238)));
      expect(listAuthLifecycleEvents(db, "executing-request")).toHaveLength(1);
      expect(listAuthLifecycleEvents(db, "drifted-request")).toHaveLength(1);
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("v240 delegation removal", () => {
  const credential = (db: Db, id: string, type: string) => db.prepare(`INSERT INTO user_credentials (id, user_id, type, fingerprint, created_at)
    VALUES (?, (SELECT id FROM users LIMIT 1), ?, ?, 1)`).run(id, type, `fp-${id}`);

  it("revokes delegated credentials, drops delegation state and rebases pending snapshots", () => {
    const db = migrateFixtureThrough(239);
    try {
      setupOperator(db, { slug: "owner", display_name: "Owner" });
      credential(db, "delegated", "delegated_ssh_key");
      credential(db, "recipient", "yubikey_recipient");
      db.prepare(`INSERT INTO auth_requests (id, command, title, status, created_at, updated_at, expires_at)
        VALUES ('pending-request', 'mandible auth merge feature/x --into main', 'Pending', 'pending', 1, 2, 3)`).run();
      const snapshot = authRequestSnapshot(db, "pending-request", AUTH_SNAPSHOT_SHAPE_V238);
      db.prepare(`INSERT INTO auth_request_lifecycle_events (id, auth_request_id, revision, event_type, next_status,
        snapshot_json, snapshot_sha256, occurred_at) VALUES ('receipt', 'pending-request', 1, 'submitted', 'pending', ?, ?, 1)`)
        .run(snapshot, authSnapshotDigest(snapshot));

      migrate(db);

      expect(db.prepare("SELECT id, status FROM user_credentials WHERE id IN ('delegated', 'recipient') ORDER BY id").all())
        .toEqual([{ id: "delegated", status: "revoked" }, { id: "recipient", status: "revoked" }]);
      expect(db.prepare(`SELECT name FROM sqlite_master WHERE name IN
        ('auth_clearances', 'auth_clearance_uses', 'delegated_signing_leases', 'delegated_signing_runtime_bindings')`).all()).toEqual([]);
      const pending = listAuthLifecycleEvents(db, "pending-request");
      expect(pending).toHaveLength(2);
      expect(pending[1].snapshot_sha256).toBe(authSnapshotDigest(authRequestSnapshot(db, "pending-request")));
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("refuses to migrate a request approved under a delegated lease", () => {
    const db = migrateFixtureThrough(239);
    try {
      db.prepare(`INSERT INTO auth_requests (id, command, title, status, created_at, updated_at, expires_at, approval_lease_id)
        VALUES ('leased', 'mandible auth merge feature/x --into main', 'Leased', 'completed', 1, 2, 3, 'lease')`).run();
      expect(() => migrate(db)).toThrow("delegated_history_would_be_lost");
      expect(db.prepare("SELECT approval_lease_id FROM auth_requests WHERE id = 'leased'").get()).toEqual({ approval_lease_id: "lease" });
    } finally {
      db.close();
    }
  });
});

it("v248 preserves frozen UTF-16 quotes and target evidence from populated briefing rounds", () => {
  const db = migrateFixtureThrough(247);
  try {
    setSetting(db, "artifact_root", tempDir);
    const user = createUser(db, { slug: "review-operator", display_name: "Review operator", kind: "human" });
    const text = "A 😀 retained quote.\r\n";
    const { artifact_version: version } = recordArtifactVersion(db, {
      source_kind: "managed", series_key: "historical-review", logical_name: "review.md", content: "\uFEFF" + text,
    });
    db.prepare(`INSERT INTO briefings
      (id, briefing_key, title, logical_artifact_id, latest_round_id, round_count, created_at, updated_at)
      VALUES ('briefing', 'historical', 'Historical', ?, 'round', 1, 1, 1)`).run(version.artifact_id);
    db.prepare("INSERT INTO briefing_members (briefing_id, user_id, created_at) VALUES ('briefing', ?, 1)").run(user.id);
    db.prepare(`INSERT INTO briefing_rounds (id, briefing_id, ordinal, artifact_version_id, comparison_base_artifact_version_id, profile, binding_digest, created_at)
      VALUES ('round', 'briefing', 1, ?, ?, 'mandible-briefing.v3', ?, 1)`).run(version.id, version.id, sha256("[]"));
    db.prepare(`INSERT INTO briefing_annotation_events (id, round_id, briefing_id, operation, annotation_kind,
      start_offset, end_offset, quote, body, actor_user_id, created_at)
      VALUES ('annotation', 'round', 'briefing', 'set', 'comment', 2, 4, '😀', 'Keep the original quote.', ?, 2)`).run(user.id);
    db.prepare(`INSERT INTO briefing_submissions (id, round_id, briefing_id, ordinal, actor_user_id, created_at)
      VALUES ('submission', 'round', 'briefing', 1, ?, 3)`).run(user.id);
    db.prepare(`INSERT INTO briefing_submission_annotations (submission_id, round_id, actor_user_id, annotation_event_id, position)
      VALUES ('submission', 'round', ?, 'annotation', 0)`).run(user.id);
    db.prepare(`INSERT INTO briefing_annotation_events (id, round_id, briefing_id, operation, retracts_event_id, actor_user_id, created_at)
      VALUES ('later-retraction', 'round', 'briefing', 'retract', 'annotation', ?, 4)`).run(user.id);

    migrate(db);
    const review = readBriefing(db, "briefing", { actorUserId: user.id, operator: true, submissionId: "submission" });
    expect(review?.selected_round).toMatchObject({
      id: "round",
      binding: { status: "valid" },
      document: { source: text, utf8_bom: true, comparison_base: { artifact_version_id: version.id } },
      annotations: [],
      selected_submission_overlay: { ordinal: 1, annotations: [
        { annotation_event_id: "annotation", start_offset: 2, end_offset: 4, quote: "😀", body: "Keep the original quote." },
      ] },
    });
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    db.close();
  }
});

describe("one version behind head", () => {
  it("the ledger change feed refuses to read until the database is migrated", () => {
    const db = migrateFixtureThrough(CURRENT_SCHEMA_VERSION - 1);
    try {
      const project = addProject(db, { project_key: "alpha" });
      expect(() => readLedgerChangeFeed(db, { project_id: project.id, project_key: project.project_key }))
        .toThrowError(expect.objectContaining({ code: "database_schema_mismatch" }));
      migrate(db);
      expect(readLedgerChangeFeed(db, { project_id: project.id, project_key: project.project_key }))
        .toMatchObject({ changes: [] });
    } finally {
      db.close();
    }
  });
});

describe("reading-window preview version collision", () => {
  // These two published preview lineages predate main's v230 ACL retirement.
  // Replay their actual forward statements from v229, preserving their original version numbers.
  function previewDatabase(version: 230 | 231): Db {
    const db = migrateFixtureThrough(229);
    db.transaction(() => {
      for (const name of ["conversation_position_spaces", ...(version === 231 ? ["chat_stream_width_preference"] : [])]) {
        for (const statement of MIGRATIONS.find(item => item.name === name)!.statements) db.exec(statement);
      }
      db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(version));
    })();
    return db;
  }

  it.each([230, 231] as const)("converges preview v%s without losing source positions, preferences or global grants", version => {
    const db = previewDatabase(version);
    const fresh = new SqliteDatabase();
    try {
      migrate(fresh);
      const user = setupOperator(db, { slug: "preview-owner", display_name: "Owner" });
      db.prepare("INSERT INTO user_settings VALUES (?, ?, ?, 8, 123)")
        .run(user.id, version === 231 ? "chat_stream_max_width_px" : "managed_chat_defaults", version === 231 ? "0" : "{}");
      db.exec("INSERT INTO conversations (id, source, source_path, source_hash, source_mtime, started_at, session_id) VALUES ('chat', 'codex', '/chat', 'hash', 0, '2026-11-02', 'native')");
      db.exec("INSERT INTO conversation_sources (id, conversation_id, provider, native_session_id, parser_format, parser_version, normalization_version, created_at, updated_at, position_space_id, position_count, position_fingerprint, position_fingerprint_version, publication_revision) VALUES ('source', 'chat', 'codex', 'native', 'codex-jsonl', '1', '1', 1, 1, 'space', 17, 'fingerprint', 2, 9)");
      db.exec("INSERT INTO permission_grants VALUES ('global', 'user', 'owner', 'global', NULL, 'backup', 123)");
      const source = db.prepare("SELECT * FROM conversation_sources").all();
      const preferences = db.prepare("SELECT * FROM user_settings").all();
      migrate(db);
      expect(schemaVersion(db)).toBe(String(CURRENT_SCHEMA_VERSION));
      expect(sqliteMaster(db)).toEqual(sqliteMaster(fresh));
      expect(tableInfo(db)).toEqual(tableInfo(fresh));
      expect(db.prepare("SELECT * FROM conversation_sources").all()).toEqual(source);
      expect(db.prepare("SELECT * FROM user_settings").all()).toEqual(preferences);
      expect(db.prepare("SELECT * FROM permission_grants").all()).toEqual([{ id: "global", subject_type: "user", subject_id: "owner", permission: "backup", created_at: 123 }]);
      expect(db.pragma("foreign_key_check")).toEqual([]);
      const snapshot = db.serialize();
      migrate(db);
      expect(db.serialize().equals(snapshot)).toBe(true);
    } finally { db.close(); fresh.close(); }
  });
});

it("admits stream width without altering existing preference revisions", () => {
  const db = migrateFixtureThrough(231);
  try {
    const operator = setupOperator(db, { slug: "stream-width-operator", display_name: "Operator" });
    db.prepare("INSERT INTO user_settings (user_id, key, value, revision, updated_at) VALUES (?, 'managed_chat_defaults', '{}', 8, 123)").run(operator.id);
    migrate(db);
    expect(db.prepare("SELECT key, value, revision, updated_at FROM user_settings WHERE user_id = ?").all(operator.id))
      .toEqual([{ key: 'managed_chat_defaults', value: '{}', revision: 8, updated_at: 123 }]);
    db.prepare("INSERT INTO user_settings (user_id, key, value, revision, updated_at) VALUES (?, 'chat_stream_max_width_px', '840', 1, 456)").run(operator.id);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally { db.close(); }
});

it("leaves preference keys to the contract without altering existing rows", () => {
  const db = migrateFixtureThrough(261);
  try {
    const operator = setupOperator(db, { slug: "shortcut-operator", display_name: "Operator" });
    db.prepare("INSERT INTO user_settings (user_id, key, value, revision, updated_at) VALUES (?, 'app_rail_order', '[]', 4, 123)").run(operator.id);
    expect(() => db.prepare("INSERT INTO user_settings (user_id, key, value, revision, updated_at) VALUES (?, 'shortcut_overrides', '{}', 1, 456)").run(operator.id)).toThrow();
    migrate(db);
    db.prepare("INSERT INTO user_settings (user_id, key, value, revision, updated_at) VALUES (?, 'shortcut_overrides', '{}', 1, 456)").run(operator.id);
    expect(db.prepare("SELECT key, value, revision, updated_at FROM user_settings WHERE user_id = ? ORDER BY key").all(operator.id)).toEqual([
      { key: 'app_rail_order', value: '[]', revision: 4, updated_at: 123 },
      { key: 'shortcut_overrides', value: '{}', revision: 1, updated_at: 456 },
    ]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally { db.close(); }
});

it("preserves current preference bytes and revisions while admitting managed Chat defaults", () => {
  const db = migrateFixtureThrough(207);
  try {
    const operator = setupOperator(db, { slug: "chat-defaults-operator", display_name: "Operator" });
    db.prepare("INSERT INTO user_settings (user_id, key, value, revision, updated_at) VALUES (?, 'app_rail_order', ?, 7, 123)")
      .run(operator.id, '["chat","issues"]');
    migrate(db);
    expect(db.prepare("SELECT value, revision, updated_at FROM user_settings WHERE user_id = ? AND key = 'app_rail_order'").get(operator.id))
      .toEqual({ value: '["chat","issues"]', revision: 7, updated_at: 123 });
    db.prepare("INSERT INTO user_settings (user_id, key, value, revision, updated_at) VALUES (?, 'managed_chat_defaults', '{}', 1, 456)")
      .run(operator.id);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally { db.close(); }
});

it("preserves pending review bytes and lifecycle history when prerequisite sets are introduced", () => {
  const db = migrateFixtureThrough(220);
  try {
    db.prepare(`INSERT INTO auth_requests
      (id, command, title, status, created_at, updated_at, expires_at, depends_on_id,
       merge_head_sha, merge_candidate_tree_sha, merge_candidate_pin_sha, commit_message)
      VALUES ('pending-preserved', 'echo reviewed', 'Reviewed request', 'pending', 1, 2, 9999999999999,
        'auth:legacy-short-ref', 'head', 'tree', 'pin', 'Reviewed message')`).run();
    const snapshot = authRequestSnapshot(db, "pending-preserved", AUTH_SNAPSHOT_SHAPE_V220);
    const digest = authSnapshotDigest(snapshot);
    db.prepare(`INSERT INTO auth_request_lifecycle_events
      (id, auth_request_id, revision, event_type, prior_status, next_status, snapshot_json, snapshot_sha256, authority_path, occurred_at)
      VALUES ('preserved-event', 'pending-preserved', 1, 'submitted', NULL, 'pending', ?, ?, 'system', 2)`).run(snapshot, digest);
    const row = db.prepare("SELECT * FROM auth_requests WHERE id = 'pending-preserved'").get() as Record<string, unknown>;
    const history = db.prepare("SELECT * FROM auth_request_lifecycle_events WHERE auth_request_id = 'pending-preserved'").all();
    migrate(db, 221);
    const { depends_on_ids, ...after } = db.prepare("SELECT * FROM auth_requests WHERE id = 'pending-preserved'").get() as Record<string, unknown>;
    expect(depends_on_ids).toBeNull();
    expect(after).toEqual(row);
    expect(authRequestSnapshot(db, "pending-preserved", AUTH_SNAPSHOT_SHAPE_V221)).toBe(snapshot);
    expect(authSnapshotDigest(authRequestSnapshot(db, "pending-preserved", AUTH_SNAPSHOT_SHAPE_V221))).toBe(digest);
    expect(db.prepare("SELECT * FROM auth_request_lifecycle_events WHERE auth_request_id = 'pending-preserved'").all()).toEqual(history);
  } finally { db.close(); }
});

it("migrates responsibility without changing reviewed candidates, approval evidence or lifecycle digests", () => {
  const db = migrateFixtureThrough(225);
  try {
    const operator = setupOperator(db, { slug: "responsibility-migration-operator" });
    db.prepare("INSERT INTO work_units (id, issue_id, repo_id, state, created_at, owner_user_id, provider, provider_session_id, custody_generation) VALUES ('reviewed-unit', 'issue', 'repo', 'committed', 1, ?, 'codex', 'responsible-session', 7)").run(operator.id);
    db.prepare(`INSERT INTO auth_requests (id, type, command, title, status, created_at, updated_at, expires_at,
      requested_by_user_id, approved_by_user_id, session_id, custody_work_unit_id,
      merge_preflight_base_sha, merge_head_sha, merge_candidate_tree_sha, merge_candidate_pin_sha)
      VALUES ('reviewed-request', 'merge', 'reviewed command', 'Reviewed candidate', 'executing', 1, 2, 9999999999999,
        ?, ?, 'responsible-session', 'reviewed-unit', ?, ?, ?, ?)`)
      .run(operator.id, operator.id, 'a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40), 'd'.repeat(40));
    appendAuthLifecycleEvent(db, { requestId: "reviewed-request", eventType: "executing", priorStatus: "approved", nextStatus: "executing", occurredAt: 2 });
    const request = db.prepare("SELECT * FROM auth_requests WHERE id = 'reviewed-request'").get();
    const history = listAuthLifecycleEvents(db, "reviewed-request");
    const reviewed = authRequestSnapshot(db, "reviewed-request");
    migrate(db, 227);
    expect(db.prepare("SELECT * FROM auth_requests WHERE id = 'reviewed-request'").get()).toEqual(request);
    expect(authRequestSnapshot(db, "reviewed-request")).toBe(reviewed);
    expect(listAuthLifecycleEvents(db, "reviewed-request")).toEqual(history);
    expect(history.at(-1)!.snapshot_sha256).toBe(authSnapshotDigest(reviewed));
    expect(db.prepare("SELECT owner_user_id, responsibility_session_id, custody_generation FROM work_units WHERE id = 'reviewed-unit'").get())
      .toEqual({ owner_user_id: operator.id, responsibility_session_id: 'responsible-session', custody_generation: 7 });
  } finally { db.close(); }
});

it("preserves historical token receipts while admitting truthful local attribution in the one-time migration", () => {
  const db = migrateFixtureThrough(228);
  try {
    const user = createUser(db, { slug: "publisher", kind: "agent", display_name: "Publisher" });
    const insert = () => db.prepare(`INSERT INTO briefing_collection_sharing_receipts
      (id, operation, target_kind, target_id, subject_kind, subject_id, owner_kind, owner_id,
        reason, actor_user_id, evidence_method, credential_id, created_at)
      VALUES (?, 'share', 'group', 'group', 'briefing', 'briefing', 'group', 'owner', 'share report', ?, ?, NULL, 1)`);
    insert().run("historical", user.id, "api_token");
    const before = db.prepare("SELECT * FROM briefing_collection_sharing_receipts WHERE id = 'historical'").get();
    migrate(db);
    expect(db.prepare("SELECT * FROM briefing_collection_sharing_receipts WHERE id = 'historical'").get()).toEqual(before);
    insert().run("local", user.id, "session_claim");
    expect(db.prepare("SELECT evidence_method FROM briefing_collection_sharing_receipts WHERE id = 'local'").get()).toEqual({ evidence_method: "session_claim" });
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(() => db.prepare("UPDATE briefing_collection_sharing_receipts SET reason = 'changed'").run()).toThrow();
  } finally { db.close(); }
});

it("retires project ACL schema and rows while preserving global capability IDs and all authored history", () => {
  const db = migrateFixtureThrough(229);
  try {
    const operator = setupOperator(db, { slug: "acl-operator", display_name: "Operator" });
    const agent = createUser(db, { slug: "acl-agent", kind: "agent", display_name: "Agent" });
    const first = addProject(db, { project_key: "acl-first" });
    const second = addProject(db, { project_key: "acl-second" });
    db.prepare("UPDATE ledger_projects SET restricted = 1 WHERE id = ?").run(first.id);
    db.prepare("INSERT INTO user_groups (id, slug, display_name, kind, created_at, updated_at) VALUES ('acl-team', 'acl-team', 'Team', 'custom', 1, 1)").run();
    db.prepare("INSERT INTO user_group_members (group_id, user_id, created_at) VALUES ('acl-team', ?, 1)").run(agent.id);
    const grant = db.prepare(`INSERT INTO permission_grants
      (id, subject_type, subject_id, resource_type, resource_id, permission, created_at) VALUES (?, ?, ?, ?, ?, ?, 1)`);
    grant.run("project-direct", "user", agent.id, "project", first.id, "admin");
    grant.run("project-group", "group", "acl-team", "project", second.id, "read");
    grant.run("global-direct", "user", agent.id, "global", null, "spawn_console");
    grant.run("global-group", "group", "acl-team", "global", null, "backup");
    const store = new LedgerStore(db);
    const issue = store.createIssue({ project_id: first.id, title: "Authored history", body: "Preserved",
      kind: "bug", attribution: { user_id: operator.id, evidence_method: "local_default" } });
    store.addComment(issue.id, { body: "Historical comment", attribution: { user_id: agent.id, evidence_method: "session_claim" } });
    const projectRows = db.prepare("SELECT id, display_name, project_key, created_at, updated_at FROM ledger_projects ORDER BY id").all();
    const tables = ["ledger_issues", "ledger_comments", "ledger_body_revisions", "ledger_events", "users", "user_groups", "user_group_members",
      "work_unit_custody_events", "auth_request_lifecycle_events"];
    // v246 adds the remainder columns to issues; the authored history is the rest of each row.
    const authored = (row: unknown) => { const { remainder: _r, remainder_set_at: _a, ...rest } = row as Record<string, unknown>; return rest; };
    const history = () => Object.fromEntries(tables.map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(authored)]));
    const before = history();
    const violations = db.pragma("foreign_key_check");
    migrate(db);
    expect(history()).toEqual(before);
    expect(db.prepare("SELECT id, display_name, project_key, created_at, updated_at FROM ledger_projects ORDER BY id").all()).toEqual(projectRows);
    expect(db.prepare("SELECT * FROM permission_grants ORDER BY id").all()).toEqual([
      { id: "global-direct", subject_type: "user", subject_id: agent.id, permission: "spawn_console", created_at: 1 },
      { id: "global-group", subject_type: "group", subject_id: "acl-team", permission: "backup", created_at: 1 },
    ]);
    expect(tableInfo(db, "ledger_projects").some(column => column.name === "restricted")).toBe(false);
    expect(db.pragma("foreign_key_check")).toEqual(violations);
    const fresh = openDb(":memory:");
    try { expect(sqliteMaster(db)).toEqual(sqliteMaster(fresh)); } finally { fresh.close(); }
  } finally { db.close(); }
});

it("rolls back the complete ACL retirement if removing a referenced restriction column fails", () => {
  const db = migrateFixtureThrough(229);
  try {
    const project = addProject(db, { project_key: "acl-rollback" });
    db.prepare("INSERT INTO permission_grants (id, subject_type, subject_id, resource_type, resource_id, permission, created_at) VALUES ('retained-project-grant', 'group', 'team', 'project', ?, 'read', 1)").run(project.id);
    db.exec("CREATE VIEW fixture_restriction_dependency AS SELECT restricted FROM ledger_projects");
    const before = sqliteMaster(db);
    const grants = db.prepare("SELECT * FROM permission_grants").all();
    expect(() => migrate(db)).toThrow();
    expect(schemaVersion(db)).toBe("229");
    expect(sqliteMaster(db)).toEqual(before);
    expect(db.prepare("SELECT * FROM permission_grants").all()).toEqual(grants);
    expect(db.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
  } finally { db.close(); }
});

describe("v242 operator authority path", () => {
  it("rebuilds lifecycle events with every row and both immutability triggers, admitting operator in place of operator_recovery", () => {
    const db = migrateFixtureThrough(241);
    try {
      const agent = createUser(db, { slug: "lifecycle-agent", display_name: "Agent", kind: "agent" });
      db.prepare(`INSERT INTO auth_requests (id, command, title, status, created_at, updated_at, expires_at)
        VALUES ('held-request', 'printf held', 'Held request', 'pending', 1, 2, 3)`).run();
      appendAuthLifecycleEvent(db, { requestId: "held-request", eventType: "submitted", priorStatus: null, nextStatus: "pending", occurredAt: 2,
        actor: { user_id: agent.id, evidence_method: "session_claim", session_id: "agent:codex:t1", authority_path: "custodian" } });
      appendAuthLifecycleEvent(db, { requestId: "held-request", eventType: "revised", priorStatus: "pending", nextStatus: "pending", occurredAt: 3,
        actor: { user_id: agent.id, evidence_method: "legacy", authority_path: "legacy" } });
      const rows = () => db.prepare("SELECT * FROM auth_request_lifecycle_events ORDER BY rowid").all();
      const before = rows();
      expect(before).toHaveLength(2);

      migrate(db);

      expect(rows()).toEqual(before.map(row => ({ ...row as object, review_submission_id: null, head_moved_from_sha: null, head_moved_to_sha: null })));
      appendAuthLifecycleEvent(db, { requestId: "held-request", eventType: "withdrawn", priorStatus: "pending", nextStatus: "withdrawn", occurredAt: 4,
        actor: { user_id: agent.id, evidence_method: "local_socket", authority_path: "operator" } });
      expect(() => db.prepare(`INSERT INTO auth_request_lifecycle_events (id, auth_request_id, revision, event_type, next_status, snapshot_json,
        snapshot_sha256, authority_path, occurred_at) VALUES ('x', 'held-request', 9, 'revised', 'pending', '{}', ?, 'operator_recovery', 5)`)
        .run("0".repeat(64))).toThrow("CHECK constraint failed");
      expect(() => db.prepare("UPDATE auth_request_lifecycle_events SET reason = 'x'").run()).toThrow("immutable");
      expect(() => db.prepare("DELETE FROM auth_request_lifecycle_events").run()).toThrow("immutable");
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally { db.close(); }
  });
});

describe("v257 antigravity provider", () => {
  it("deletes Gemini CLI conversations with their dependents and leaves no gemini row or constraint", () => {
    const db = migrateFixtureThrough(256);
    try {
      const conversation = (id: string, source: string, parent: { id: string; source: string; session: string } | null = null) =>
        db.prepare(`INSERT INTO conversations (id, source, source_path, source_hash, source_mtime, started_at, session_id, tags,
          parent_conversation_id, parent_source, parent_session_id) VALUES (?, ?, ?, 'h', 1, '2026-01-01T00:00:00Z', ?, '[]', ?, ?, ?)`)
          .run(id, source, `/home/u/${source}/${id}.json`, `${id}-session`, parent?.id ?? null, parent?.source ?? null, parent?.session ?? null);
      conversation("gem", "gemini");
      conversation("kept", "codex");
      conversation("child", "claude_code", { id: "gem", source: "gemini", session: "gem-session" });
      db.prepare("UPDATE conversations SET notes = 'kept note', starred = 1 WHERE id = 'kept'").run();
      for (const [id, conversationId, provider] of [["src-gem", "gem", "gemini"], ["src-kept", "kept", "codex"]]) {
        db.prepare(`INSERT INTO conversation_sources (id, conversation_id, provider, native_session_id, parser_format, parser_version,
          normalization_version, created_at, updated_at) VALUES (?, ?, ?, ?, 'provider-jsonl', '1', '1', 1, 1)`).run(id, conversationId, provider, `${conversationId}-session`);
        db.prepare(`INSERT INTO conversation_source_versions (id, source_id, content_sha256, byte_length, generation, parser_format,
          parser_version, normalization_version, created_at) VALUES (?, ?, ?, 1, 'sealed_sha256', 'provider-jsonl', '1', '1', 1)`).run(`${id}-v`, id, "a".repeat(64));
        db.prepare(`INSERT INTO conversation_source_aliases (id, source_id, root_kind, root_path, relative_path, path, alias_kind,
          first_seen_at, last_seen_at) VALUES (?, ?, 'provider', '/home/u', ?, ?, 'active', 1, 1)`).run(`${id}-a`, id, `${conversationId}.json`, `/home/u/${conversationId}.json`);
      }
      db.prepare("INSERT INTO conversation_archive_states (conversation_id, archived_at) VALUES ('gem', 1), ('kept', 1)").run();
      const gemini = createUser(db, { slug: "gemini", kind: "agent", display_name: "Gemini" });
      for (const [type, value] of [["app_name", "gemini"], ["provider_session_env", "GEMINI_SESSION_ID"]]) {
        db.prepare(`INSERT INTO user_bindings (id, user_id, binding_type, value, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)`)
          .run(`binding-${value}`, gemini.id, type, value);
      }
      const kept = db.prepare("SELECT * FROM conversations WHERE id = 'kept'").get();

      migrate(db, 257);

      expect(db.prepare("SELECT id FROM conversations ORDER BY id").all()).toEqual([{ id: "child" }, { id: "kept" }]);
      expect(db.prepare("SELECT * FROM conversations WHERE id = 'kept'").get()).toEqual(kept);
      expect(db.prepare("SELECT parent_conversation_id, parent_source, parent_session_id FROM conversations WHERE id = 'child'").get())
        .toEqual({ parent_conversation_id: null, parent_source: null, parent_session_id: null });
      expect(db.prepare("SELECT id FROM conversation_sources").all()).toEqual([{ id: "src-kept" }]);
      expect(db.prepare("SELECT source_id FROM conversation_source_versions").all()).toEqual([{ source_id: "src-kept" }]);
      expect(db.prepare("SELECT source_id FROM conversation_source_aliases").all()).toEqual([{ source_id: "src-kept" }]);
      expect(db.prepare("SELECT conversation_id FROM conversation_archive_states").all()).toEqual([{ conversation_id: "kept" }]);
      expect(db.prepare("SELECT id, slug, display_name FROM users WHERE kind = 'agent'").all())
        .toEqual([{ id: gemini.id, slug: "antigravity", display_name: "Antigravity" }]);
      expect(db.prepare("SELECT value FROM user_bindings WHERE user_id = ? ORDER BY value").all(gemini.id))
        .toEqual([{ value: "ANTIGRAVITY_CONVERSATION_ID" }, { value: "antigravity" }]);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE instr(sql, 'gemini') > 0").all()).toEqual([]);
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(db.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
    } finally { db.close(); }
  });
});

describe("v260 verbatim message bodies", () => {
  it("strips the stored one-line prefix, so status shows the body and a collect frames it once", () => {
    const db = migrateFixtureThrough(259);
    try {
      const row = db.prepare(`INSERT INTO notifications (id, subject_kind, subject_id, recipient_kind, recipient_provider, recipient_id,
        responsible_agent_ref, sender_agent_ref, raised_at, delivered_at, digest, text) VALUES (?, 'message', ?, 'session', 'codex', 't1',
        'agent:codex:t1', ?, ?, ?, 'd', ?)`);
      const delivered = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa", owed = "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      row.run(delivered, delivered, "agent:claude:s1:s1", 1, 2, "Mandible: message 11111111 from agent:claude:s1:s1: Rebase first");
      row.run(owed, owed, null, 3, null, "Mandible: message 22222222 from a shell: Mandible: message 00000000 from x: quoted");

      migrate(db);

      expect(getMessage(db, "11111111")).toMatchObject({ ok: true, value: { text: "Rebase first" } });
      expect(getMessage(db, "22222222")).toMatchObject({ ok: true, value: { text: "Mandible: message 00000000 from x: quoted" } });
      const notices = new NoticeLog(db, () => null, () => null).collect({ provider: "codex", session_id: "t1" });
      expect(notices).toEqual([{ id: owed,
        text: "Mandible: message 22222222 from a shell:\nMandible: message 00000000 from x: quoted\nMandible: end of message 22222222" }]);
    } finally { db.close(); }
  });
});

describe("v273 branches kept for a preview in use", () => {
  it("renames the reason in a merge's recorded removals and in the report a notice told", () => {
    const db = migrateFixtureThrough(272);
    try {
      const branches = (reason: string) => JSON.stringify({ remove_merged_branches: { state: "done",
        output: { branches: [{ branch: "feature/preview_running", result: "kept", reason }] } } });
      const basis = (reason: string) => JSON.stringify({ open: false, items: [`branch:feature/preview_running:kept:${reason}`] });
      db.prepare(`INSERT INTO auth_requests (id, command, title, status, created_at, updated_at, expires_at, merge_finalizer_state)
        VALUES ('merge', 'merge', 'merge', 'completed', 1, 1, 1, ?)`).run(branches("preview_running"));
      db.prepare(`INSERT INTO notifications (id, subject_kind, subject_id, recipient_kind, recipient_provider, recipient_id,
        responsible_agent_ref, raised_at, delivered_at, text, basis)
        VALUES ('notice', 'auth_request', 'merge', 'session', 'codex', 't1', 'agent:codex:t1', 1, 2, 'told', ?)`).run(basis("preview_running"));

      migrate(db);

      expect(db.prepare("SELECT merge_finalizer_state FROM auth_requests").get()).toEqual({ merge_finalizer_state: branches("preview_in_use") });
      expect(db.prepare("SELECT basis FROM notifications").get()).toEqual({ basis: basis("preview_in_use") });
    } finally { db.close(); }
  });
});

describe("v276 review submission attestation", () => {
  it("marks every existing submission legacy and refuses a new one that names no attestation", () => {
    const db = migrateFixtureThrough(275);
    try {
      setSetting(db, "artifact_root", tempDir);
      const user = createUser(db, { slug: "review-operator", display_name: "Review operator", kind: "human" });
      const { artifact_version: version } = recordArtifactVersion(db, { source_kind: "managed", series_key: "attested", logical_name: "r.md", content: "Text.\n" });
      const published = publishBriefingFromArtifactVersion(db, { profile: "mandible-briefing.v3", title: "Attested",
        artifact_version_ref: version.id, responder_user_ids: [user.id] });
      const insert = db.prepare(`INSERT INTO briefing_submissions (id, round_id, briefing_id, ordinal, actor_user_id, created_at)
        VALUES (?, ?, ?, ?, ?, 1)`);
      insert.run("before", published.round_id, published.briefing_id, 1, user.id);
      migrate(db);
      expect(db.prepare("SELECT attestation_kind FROM briefing_submissions WHERE id = 'before'").get()).toEqual({ attestation_kind: "legacy" });
      expect(() => insert.run("after", published.round_id, published.briefing_id, 2, user.id)).toThrow(/must be attested/);
    } finally {
      db.close();
    }
  });
});

describe("v274 per-project protected branches", () => {
  it("keeps protection only where a merge into the branch completed, finding the project by root, moved root or repo name", () => {
    const db = migrateFixtureThrough(273);
    try {
      const project = db.prepare(`INSERT INTO ledger_projects (id, display_name, project_key, created_at, updated_at) VALUES (?, ?, ?, 1, 1)`);
      const checkout = db.prepare(`INSERT INTO ledger_project_checkouts (id, project_id, root, name, default_branch, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'main', 1, 1)`);
      for (const key of ["tool", "lab", "site", "idle"]) project.run(`prj_${key}`, key === "site" ? "site.example" : key, key);
      checkout.run("chk_tool", "prj_tool", "/dev/tool", "tool");
      checkout.run("chk_lab", "prj_lab", "/dev/lab", "lab");
      checkout.run("chk_site", "prj_site", "/www/site.example", "site.example");
      checkout.run("chk_idle", "prj_idle", "/dev/idle", "idle");
      const request = db.prepare(`INSERT INTO auth_requests (id, type, command, title, status, repo, base_branch, cwd, target_repo_root, created_at, updated_at, expires_at)
        VALUES (?, ?, 'merge', 'merge', ?, ?, ?, ?, ?, 1, 1, 1)`);
      request.run("by-root", "merge", "completed", "tool", "main", null, "/dev/tool");
      request.run("by-moved-root", "merge", "completed", "lab", "develop", null, "/old/Projects/lab");
      request.run("by-worktree-cwd", "merge", "completed", "feature__x", "main", "/old/Projects/lab/worktrees/develop", null);
      request.run("by-repo", "merge", "completed", "site.example", "main", null, null);
      request.run("pending", "merge", "pending", "idle", "main", null, "/dev/idle");
      request.run("commit", "commit", "completed", "idle", "main", "/dev/idle", "/dev/idle");
      db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('protected_branches', 'main,develop', 1) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();

      migrate(db);

      expect(db.prepare("SELECT project_id, branch FROM project_protected_branches ORDER BY project_id, branch").all()).toEqual([
        { project_id: "prj_lab", branch: "develop" },
        { project_id: "prj_lab", branch: "main" },
        { project_id: "prj_site", branch: "main" },
        { project_id: "prj_tool", branch: "main" },
      ]);
      expect(db.prepare("SELECT value FROM settings WHERE key = 'protected_branches'").get()).toBeUndefined();
    } finally { db.close(); }
  });
});

describe("v263 app-wide sidebar group limit", () => {
  it("moves Chat's group limit to the setting every sidebar reads", () => {
    const db = migrateFixtureThrough(262);
    try {
      db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('conversations.sidebar_group_limit', '12', 1)").run();

      migrate(db);

      expect(db.prepare("SELECT key, value FROM settings WHERE key LIKE '%group_limit'").all())
        .toEqual([{ key: "sidebar.group_limit", value: "12" }]);
    } finally { db.close(); }
  });
});

describe("v270 current source alias", () => {
  it("marks the alias at each conversation's source path current and retires the column", () => {
    const db = migrateFixtureThrough(269);
    try {
      const conversation = db.prepare(`INSERT INTO conversations (id, source, source_path, source_hash, source_mtime, started_at, session_id)
        VALUES (?, 'codex', ?, 'h', 0, '2026-01-01T00:00:00Z', ?)`);
      const alias = db.prepare(`INSERT INTO conversation_source_aliases (id, source_id, root_kind, root_path, relative_path, path,
        alias_kind, availability, first_seen_at, last_seen_at) VALUES (?, ?, 'provider', '/', ?, ?, 'active', ?, 1, ?)`);
      conversation.run("moved", "/codex/archived.jsonl", "moved-session");
      conversation.run("shell", "mandible://chat/shell", "");
      db.prepare(`INSERT INTO conversation_sources (id, conversation_id, provider, native_session_id, parser_format,
        parser_version, normalization_version, created_at, updated_at) VALUES ('moved-source', 'moved', 'codex', 'moved-session', 'f', '1', '1', 1, 1)`).run();
      // The former path was seen last; the current path is the one the row names.
      alias.run("current", "moved-source", "codex/archived.jsonl", "/codex/archived.jsonl", "available", 1);
      alias.run("former", "moved-source", "codex/active.jsonl", "/codex/active.jsonl", "missing", 2);

      migrate(db);

      expect(db.prepare("SELECT conversation_id, path FROM conversation_current_paths ORDER BY conversation_id").all())
        .toEqual([{ conversation_id: "moved", path: "/codex/archived.jsonl" }]);
      expect(db.prepare("SELECT 1 FROM pragma_table_info('conversations') WHERE name = 'source_path'").get()).toBeUndefined();
      expect(() => db.prepare("UPDATE conversation_source_aliases SET is_current = 1 WHERE id = 'former'").run()).toThrow(/UNIQUE/);
      expect(() => alias.run("copy", "moved-source", "codex/archived.jsonl", "/codex/archived.jsonl", "available", 3)).toThrow(/UNIQUE/);
    } finally { db.close(); }
  });
});

describe("v269 one row per conversation identity", () => {
  const ANCESTOR = "0a000000-0000-4000-8000-00000000000a";
  const THREAD = "0b000000-0000-4000-8000-00000000000b";
  const ORIGIN = "0c000000-0000-4000-8000-00000000000c";
  const FORK = "0d000000-0000-4000-8000-00000000000d";
  const SESSION = "0e000000-0000-4000-8000-00000000000e";

  function seed(db: Db) {
    const conversation = db.prepare(`INSERT INTO conversations (id, source, source_path, source_hash, source_mtime, started_at,
      session_id, agent_id, block_count, starred, tags, notes, parent_conversation_id, updated_at)
      VALUES (@id, @source, @path, 'h', 0, '2026-01-01T00:00:00Z', @session, @agent, @blocks, @starred, @tags, @notes, @parent, @updated)`);
    const source = db.prepare(`INSERT INTO conversation_sources (id, conversation_id, provider, native_session_id, parser_format,
      parser_version, normalization_version, availability, created_at, updated_at) VALUES (?, ?, ?, ?, 'f', '1', '1', ?, 1, 1)`);
    const alias = db.prepare(`INSERT INTO conversation_source_aliases (id, source_id, root_kind, root_path, relative_path, path,
      alias_kind, availability, first_seen_at, last_seen_at) VALUES (?, ?, 'provider', '/', ?, ?, 'provider', 'available', 1, 1)`);
    const version = db.prepare(`INSERT INTO conversation_source_versions (id, source_id, content_sha256, byte_length, generation,
      parser_format, parser_version, normalization_version, created_at) VALUES (?, ?, ?, 1, 'sealed_sha256', 'f', '1', '1', 1)`);
    const row = (id: string, input: { source?: string; path: string; session: string; agent?: string; blocks?: number;
      starred?: number; tags?: string; notes?: string; parent?: string; updated?: string; availability?: string; sha?: string }) => {
      const provider = input.source ?? "codex";
      conversation.run({ id, source: provider, path: input.path, session: input.session, agent: input.agent ?? null,
        blocks: input.blocks ?? 1, starred: input.starred ?? 0, tags: input.tags ?? "[]", notes: input.notes ?? null,
        parent: input.parent ?? null, updated: input.updated ?? "2026-01-01 00:00:00" });
      if (!input.availability) return;
      source.run(`${id}-source`, id, provider, input.session, input.availability);
      if (input.availability === "available") alias.run(`${id}-alias`, `${id}-source`, input.path.slice(1), input.path);
      version.run(`${id}-version`, `${id}-source`, input.sha ?? `${id}-sha`);
    };
    // A Codex thread's correct row, and the stale row indexed under its embedded ancestor's id at the same path.
    row("ancestor", { path: "/codex/ancestor.jsonl", session: ANCESTOR, availability: "available" });
    row("thread", { path: "/codex/thread.jsonl", session: THREAD, availability: "available", tags: '["a"]' });
    row("stale", { path: "/codex/thread.jsonl", session: ANCESTOR, availability: "missing", starred: 1, tags: '["b"]', notes: "kept" });
    row("child", { path: "/codex/child.jsonl", session: "child-session", parent: "stale", availability: "available" });
    // A Claude fork stored under its origin's session id.
    row("origin", { source: "claude_code", path: `/claude/p/${ORIGIN}.jsonl`, session: ORIGIN, availability: "available" });
    row("fork", { source: "claude_code", path: `/claude/p/${FORK}.jsonl`, session: ORIGIN, availability: "available" });
    db.prepare(`INSERT INTO conversation_control_state (conversation_id, provider, provider_session_id, owner_kind, controller_state,
      turn_state, updated_at) VALUES ('fork', 'claude_code', ?, 'none', 'stopped', 'none', 1)`).run(ORIGIN);
    db.prepare(`INSERT INTO conversation_provider_usage (conversation_id, generation, provider_session_id, provider_record_id, snapshot_json,
      observed_at) VALUES ('fork', 1, ?, 'record', '{}', 1)`).run(ORIGIN);
    // One subagent transcript under two project directories, with identical bytes.
    row("sub", { source: "claude_code", path: `/claude/p/${SESSION}/subagents/agent-x.jsonl`, session: SESSION, agent: "x",
      blocks: 5, availability: "available", sha: "same" });
    row("sub-copy", { source: "claude_code", path: `/claude/q/${SESSION}/subagents/agent-x.jsonl`, session: SESSION, agent: "x",
      blocks: 3, availability: "available", sha: "same" });
    // A row an earlier repair retired but kept, with control history.
    row("kept", { source: "claude_code", path: "mandible-preserved://conversation/kept", session: SESSION, agent: "x", availability: "missing" });
    db.prepare(`INSERT INTO conversation_identity_aliases (alias_id, canonical_id, proof_json, created_at) VALUES ('kept', 'sub', '{}', 1)`).run();
    db.prepare(`INSERT INTO conversation_control_journal (id, conversation_id, revision, generation, event_kind, event_json, created_at)
      VALUES ('entry', 'kept', 1, 1, 'controller-acquired', '{}', 1)`).run();
    // Creation shells whose provider session is not yet known.
    row("shell-1", { path: "mandible://chat/shell-1", session: "" });
    row("shell-2", { path: "mandible://chat/shell-2", session: "" });
  }

  it("folds every further row of an identity into one, keeping user metadata, children and locators", () => {
    const db = migrateFixtureThrough(268);
    try {
      seed(db);
      migrate(db);

      expect(db.prepare("SELECT id FROM conversations ORDER BY id").all().map((row: any) => row.id))
        .toEqual(["ancestor", "child", "fork", "origin", "shell-1", "shell-2", "sub", "thread"]);
      for (const [retired, survivor] of [["stale", "thread"], ["sub-copy", "sub"], ["kept", "sub"]]) {
        expect(resolveConversationId(db, retired)).toBe(survivor);
      }
      expect(db.prepare("SELECT starred, tags, notes FROM conversations WHERE id = 'thread'").get())
        .toEqual({ starred: 1, tags: '["a","b"]', notes: "kept" });
      expect(db.prepare("SELECT parent_conversation_id FROM conversations WHERE id = 'child'").get())
        .toEqual({ parent_conversation_id: "thread" });
      expect(db.prepare("SELECT session_id, forked_from_session_id FROM conversations WHERE id IN ('origin', 'fork') ORDER BY id").all())
        .toEqual([{ session_id: FORK, forked_from_session_id: ORIGIN }, { session_id: ORIGIN, forked_from_session_id: null }]);
      expect(db.prepare("SELECT native_session_id FROM conversation_sources WHERE conversation_id = 'fork'").get())
        .toEqual({ native_session_id: FORK });
      for (const table of ["conversation_control_state", "conversation_provider_usage"]) {
        expect(db.prepare(`SELECT provider_session_id FROM ${table} WHERE conversation_id = 'fork'`).get()).toEqual({ provider_session_id: FORK });
      }
      expect(db.prepare(`SELECT alias.path FROM conversation_source_aliases alias JOIN conversation_sources source ON source.id = alias.source_id
        WHERE source.conversation_id = 'sub' ORDER BY alias.path`).all().map((row: any) => row.path))
        .toEqual([`/claude/p/${SESSION}/subagents/agent-x.jsonl`, `/claude/q/${SESSION}/subagents/agent-x.jsonl`]);
      expect(db.prepare(`SELECT content_sha256 FROM conversation_source_versions version JOIN conversation_sources source
        ON source.id = version.source_id WHERE source.conversation_id = 'sub' ORDER BY content_sha256`).all())
        .toEqual([{ content_sha256: "kept-sha" }, { content_sha256: "same" }]);
      expect(db.prepare("SELECT conversation_id FROM conversation_control_journal").all()).toEqual([{ conversation_id: "sub" }]);
      expect(db.pragma("foreign_key_check")).toEqual([]);

      expect(() => db.prepare(`INSERT INTO conversations (id, source, source_hash, source_mtime, started_at, session_id)
        VALUES ('again', 'codex', 'h', 0, 'now', ?)`).run(THREAD)).toThrow(/UNIQUE/);
      expect(() => db.prepare("UPDATE conversation_control_journal SET conversation_id = 'thread'").run()).toThrow("immutable");
    } finally {
      db.close();
    }
  });
});
