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
 *   2. Delete the migrations at or below the new floor from MIGRATIONS, with
 *      the schema constants, frozen shapes and repair code only they used.
 *   3. Delete every test, here or elsewhere, that starts from a version below
 *      the new floor.
 */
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
import { startDaemon } from "../src/index.js";
import { checkHealth } from "../src/lifecycle.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";
import {
  builtinRequestHooks,
  FLOOR_FIXTURE,
  metaRows,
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

describe("floor to head", () => {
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
      expect(builtinRequestHooks(migrated)).toEqual(builtinRequestHooks(fresh));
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
