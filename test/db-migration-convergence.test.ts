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
import { startDaemon } from "../src/index.js";
import { checkHealth } from "../src/lifecycle.js";
import { readLedgerChangeFeed } from "../src/ledger/change-feed.js";
import { planMaintenanceIssueRepair } from "../src/ledger/maintenance-issue-repair.js";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import { searchLedgerIssues } from "../src/ledger/issue-search.js";
import { signedCommitObject } from "../src/commit-object.js";
import { verifyReviewSubmission } from "../src/feedback/review-attestation.js";
import { verifyApprovedMerge, type ApprovedMergeRequest } from "../src/request-signature-verification.js";
import { getAttributionEvidence } from "../src/users/store.js";
import { requestSnapshot, requestSnapshotDigest } from "../src/request-snapshot.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";
import {
  builtinRequestHooks,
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

describe("v277-v278 request names", () => {
  const SEED = fs.readFileSync(path.join(process.cwd(), "test", "fixtures", "request-rename-v276-seed.sql"), "utf8");

  it("keeps every request, its history and its references reachable under the new names", async () => {
    const db = migrateFixtureThrough(MINIMUM_SUPPORTED_SCHEMA_VERSION);
    try {
      db.exec(SEED);
      const violationsBefore = db.pragma("foreign_key_check");
      migrate(db);
      expect(schemaVersion(db)).toBe(String(CURRENT_SCHEMA_VERSION));
      expect(db.pragma("foreign_key_check")).toEqual(violationsBefore);

      const latest = db.prepare("SELECT snapshot_sha256 FROM request_lifecycle_events WHERE request_id = 'request' ORDER BY revision DESC LIMIT 1").get() as { snapshot_sha256: string };
      expect(requestSnapshotDigest(requestSnapshot(db, "request"))).toBe(latest.snapshot_sha256);

      expect(db.prepare("SELECT id, request_id FROM request_actions").all()).toEqual([{ id: "action", request_id: "request" }]);
      expect(db.prepare("SELECT id, request_type FROM request_hooks WHERE id = 'hook'").all()).toEqual([{ id: "hook", request_type: "merge" }]);
      expect(db.prepare("SELECT id, request_id FROM request_hook_executions").all()).toEqual([{ id: "execution", request_id: "request" }]);
      expect(db.prepare("SELECT request_id, issue_id, source FROM ledger_request_issue_links").all())
        .toEqual([{ request_id: "request", issue_id: "issue", source: "request_queue" }]);
      expect(db.prepare("SELECT id, entity_type, event_type, source, json_extract(payload_json, '$.request_id') AS request_id FROM ledger_events ORDER BY id").all()).toEqual([
        { id: "closed", entity_type: "issue", event_type: "issue.closed", source: "request_queue", request_id: null },
        { id: "linked", entity_type: "request", event_type: "request.issue_linked", source: "request_queue", request_id: "request" },
      ]);
      expect(db.prepare("SELECT id, source FROM ledger_comments").all()).toEqual([{ id: "comment", source: "request_queue" }]);
      expect(db.prepare("SELECT label, source FROM ledger_labels").all()).toEqual([{ label: "landed", source: "request_queue" }]);
      expect(db.prepare("SELECT id, subject_kind FROM notifications").all()).toEqual([{ id: "notification", subject_kind: "request" }]);
      expect(db.prepare("SELECT id, permission FROM permission_grants").all()).toEqual([{ id: "grant", permission: "approve_request" }]);
      expect(db.prepare("SELECT rowid, id FROM ledger_issues ORDER BY rowid").all()).toEqual([{ rowid: 1, id: "issue" }, { rowid: 42, id: "sparse" }]);
      expect(searchLedgerIssues(db, { expression: '"Sparse"*', projectIds: ["project"], status: "all", limit: 5 }).map(({ id }) => id)).toEqual(["sparse"]);

      const signed = db.prepare("SELECT id, approved_by_user_id, execution_evidence_id FROM requests WHERE id = 'signed-request'").get() as ApprovedMergeRequest;
      const approval = getAttributionEvidence(db, signed.execution_evidence_id!)!;
      const repo = path.join(tempDir, "repo");
      execFileSync("git", ["init", "-q", repo]);
      const commitSha = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
        cwd: repo, encoding: "utf8",
        input: signedCommitObject(Buffer.from(approval.details.commit_payload as string), approval.details.signature as string),
      }).trim();
      expect(await verifyApprovedMerge(db, repo, signed, commitSha)).toMatchObject({ verified: true, credential_id: "credential", user_id: "operator" });
      expect(await verifyReviewSubmission(db, "submission")).toMatchObject({ state: "signed", credential_id: "credential" });

      expect(db.prepare("SELECT key, value FROM settings WHERE key LIKE 'request%' ORDER BY key").all()).toEqual([
        { key: "request.auto_return_to_overview_on_success", value: "false" },
        { key: "request.auto_show_console_on_approval", value: "false" },
        { key: "request.retain_finalized_selection", value: "true" },
        { key: "request_hooks.path", value: "/usr/bin:/bin" },
      ]);
    } finally {
      db.close();
    }
  });
});

describe("v279 unfinished trash removals", () => {
  it("marks unfinished only the active entries whose branch removal never completed", () => {
    const db = migrateFixtureThrough(278);
    try {
      addProject(db, { project_key: "alpha" }, 1);
      const checkout = addOrUpdateCheckout(db, "alpha", { root: "/repo", name: "repo", default_branch: "main" }, 2).checkout;
      const insert = db.prepare(
        `INSERT INTO trash_entries (id, project_id, checkout_id, repo_root, branch, reason, actor, snapshot_ref, snapshot_oid,
           original_oid, retention_days, state, created_at, expires_at, outcome_json)
         VALUES (?, ?, ?, '/repo', ?, 'merged', 'test', ?, 'oid', 'oid', 30, ?, 1, 2, ?)`,
      );
      const rows: Array<[id: string, state: string, outcome: Record<string, unknown>]> = [
        ["stranded", "active", { worktree_removed: false, branch_removed: false }],
        ["no-outcome", "active", {}],
        ["removed", "active", { worktree_removed: true, branch_removed: true }],
        ["restored", "restored", { branch_removed: false }],
        ["failed", "remove_failed", { branch_removed: false }],
      ];
      for (const [id, state, outcome] of rows) {
        insert.run(id, checkout.project_id, checkout.id, `feature/${id}`, `refs/mandible/trash/${id}`, state, JSON.stringify(outcome));
      }
      migrate(db);
      expect(Object.fromEntries((db.prepare("SELECT id, state FROM trash_entries").all() as Array<{ id: string; state: string }>)
        .map(({ id, state }) => [id, state]))).toEqual({
        stranded: "remove_failed", "no-outcome": "remove_failed", removed: "active", restored: "restored", failed: "remove_failed",
      });
    } finally {
      db.close();
    }
  });
});

describe("v280 annotation kind", () => {
  it("gives kind annotation to unknown issues whose first comment carries interface notes, and keeps rowids", () => {
    const db = migrateFixtureThrough(279);
    try {
      const projectId = addProject(db, { project_key: "alpha" }, 1).id;
      const issue = db.prepare(
        "INSERT INTO ledger_issues (id, short_id, project_id, title, status, kind, created_at, updated_at) VALUES (?, ?, ?, ?, 'open', ?, 1, 1)",
      );
      const comment = db.prepare(
        "INSERT INTO ledger_comments (id, issue_id, ordinal, body, author_actor_type, source, created_at, deleted_at) VALUES (?, ?, ?, 'b', 'mandible_user', 'mandible', 1, ?)",
      );
      const note = db.prepare(
        `INSERT INTO interface_notes (id, comment_id, text, target_json, pin_json, created_at, updated_at)
         VALUES (?, ?, 'n', '{}', json_object('id', ?), 1, 1)`,
      );
      const rows: Array<[id: string, kind: string, comments: Array<[ordinal: number, notes: boolean, deleted?: boolean]>]> = [
        ["filed", "unknown", [[1, true], [2, false]]],
        ["after-deleted", "unknown", [[1, false, true], [2, true]]],
        ["later-notes", "unknown", [[1, false], [2, true]]],
        ["triaged", "bug", [[1, true]]],
        ["plain", "unknown", []],
      ];
      for (const [id, kind, comments] of rows) {
        issue.run(id, id.slice(0, 7), projectId, id, kind);
        for (const [ordinal, notes, deleted] of comments) {
          comment.run(`${id}-${ordinal}`, id, ordinal, deleted ? 2 : null);
          if (notes) note.run(`${id}-${ordinal}-note`, `${id}-${ordinal}`, `${id}-${ordinal}-note`);
        }
      }
      const rowids = db.prepare("SELECT id, rowid FROM ledger_issues ORDER BY id").all();
      migrate(db);
      expect(db.prepare("SELECT id, rowid FROM ledger_issues ORDER BY id").all()).toEqual(rowids);
      expect(Object.fromEntries((db.prepare("SELECT id, kind FROM ledger_issues").all() as Array<{ id: string; kind: string }>)
        .map(({ id, kind }) => [id, kind]))).toEqual({
        filed: "annotation", "after-deleted": "annotation", "later-notes": "unknown", triaged: "bug", plain: "unknown",
      });
    } finally {
      db.close();
    }
  });
});

describe("v281 one maintenance issue per project", () => {
  it("plans every change by project without writing, then keeps the oldest log, folds later logs into it and makes the rest features", () => {
    const db = migrateFixtureThrough(280);
    try {
      const project = (key: string) => addProject(db, { project_key: key }, 1).id;
      const [alpha, beta, gamma] = ["alpha", "beta", "gamma"].map(project);
      const issue = db.prepare(
        `INSERT INTO ledger_issues (id, short_id, project_id, title, status, resolution, kind, created_at, updated_at, closed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const rows: Array<[id: string, project: string, title: string, resolution: string | null, kind: string]> = [
        ["first", alpha, "Repo maintenance", "delivered", "maintenance"],
        ["second", alpha, "Repo maintenance", null, "maintenance"],
        ["chore", alpha, "Retire the archive", "delivered", "maintenance"],
        ["other", alpha, "Unrelated", null, "bug"],
        ["log", beta, "Repo maintenance", null, "maintenance"],
        ["later", beta, " maintenance ", "duplicate", "maintenance"],
        ["slot", gamma, "Declare output types", null, "maintenance"],
      ];
      rows.forEach(([id, projectId, title, resolution, kind], index) => issue.run(
        id, id, projectId, title, resolution ? "closed" : "open", resolution, kind, index + 1, index + 1, resolution ? index + 1 : null,
      ));
      const issues = () => Object.fromEntries((db.prepare("SELECT id, kind, status, resolution FROM ledger_issues").all() as
        Array<{ id: string; kind: string; status: string; resolution: string | null }>).map(({ id, ...rest }) => [id, rest]));
      const before = issues();

      const plan = planMaintenanceIssueRepair(db);
      expect(issues()).toEqual(before);
      expect(plan.rows.map(({ project, issue, change, ...rest }) => [project, issue, change, "of" in rest ? rest.of : null])).toEqual([
        ["alpha", "first", "reopen_log", null],
        ["alpha", "second", "duplicate_log", "first"],
        ["alpha", "chore", "feature", null],
        ["beta", "later", "duplicate_log", "log"],
        ["gamma", "slot", "feature", null],
      ]);
      expect(plan.logs.map(({ project, issue }) => [project, issue])).toEqual([["alpha", "first"], ["beta", "log"]]);

      migrate(db);
      expect(issues()).toEqual({
        first: { kind: "maintenance", status: "open", resolution: null },
        second: { kind: "tracker", status: "closed", resolution: "duplicate" },
        chore: { kind: "feature", status: "closed", resolution: "delivered" },
        other: before.other,
        log: before.log,
        later: { kind: "tracker", status: "closed", resolution: "duplicate" },
        slot: { kind: "feature", status: "open", resolution: null },
      });
      expect(db.prepare(
        "SELECT source_issue_id, target_issue_id FROM ledger_relationship_edges WHERE link_type = 'duplicate_of' AND deleted_at IS NULL ORDER BY source_issue_id",
      ).all()).toEqual([{ source_issue_id: "later", target_issue_id: "log" }, { source_issue_id: "second", target_issue_id: "first" }]);

      expect(() => issue.run("third", "third", alpha, "Repo maintenance", "open", null, "maintenance", 9, 9, null)).toThrow();
      expect(() => db.prepare("UPDATE ledger_issues SET status = 'closed', resolution = 'wontfix' WHERE id = 'first'").run()).toThrow("stays open");
      expect(() => db.prepare("UPDATE ledger_issues SET kind = 'maintenance' WHERE id = 'slot'").run()).toThrow("keeps its kind");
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
