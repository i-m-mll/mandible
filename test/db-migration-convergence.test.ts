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
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
import { unpackLedgerBackup } from "../src/ledger-backups.js";
import { checkHealth } from "../src/lifecycle.js";
import { readLedgerChangeFeed } from "../src/ledger/change-feed.js";
import { getDefaultMetadataBackupPath, getLegacyMetadataBackupPath, resolveMetadataBackupPath } from "../src/ledger/backup.js";
import { planMaintenanceIssueRepair } from "../src/ledger/maintenance-issue-repair.js";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import { branchCoverage } from "../src/protection-anchors.js";
import { buildProtectedBranchGuardProjection, writeProtectedBranchGuardProjection } from "../src/protected-branch-guard.js";
import { searchLedgerIssues } from "../src/ledger/issue-search.js";
import { loadProjectIssueSet } from "../src/ledger/issue-predicate-context.js";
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

const GUARD_SCRIPT = fileURLToPath(new URL("../hooks/git/reference-transaction", import.meta.url));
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

describe("migration run backups", () => {
  it("a run with flagged migrations, one needing foreign keys off, takes one backup of where it started; a run without takes none", async () => {
    const ledgerPath = path.join(tempDir, "ledger.db");
    const backups = path.join(tempDir, "backups");
    const db = new SqliteDatabase(ledgerPath).exec(FLOOR_FIXTURE);
    try {
      migrate(db, 281);
      const [backup, ...others] = fs.readdirSync(backups);
      expect(others).toEqual([]);
      expect(backup).toMatch(new RegExp(`^before-migration-v${MINIMUM_SUPPORTED_SCHEMA_VERSION}-to-v281-.*\\.db\\.zst$`));
      const unpacked = path.join(tempDir, "unpacked.db");
      await unpackLedgerBackup(path.join(backups, backup!), unpacked);
      const copy = new SqliteDatabase(unpacked, { readonly: true });
      try { expect(schemaVersion(copy)).toBe(String(MINIMUM_SUPPORTED_SCHEMA_VERSION)); } finally { copy.close(); }

      migrate(db, 282);
      expect(fs.readdirSync(backups)).toEqual([backup]);
    } finally {
      db.close();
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
      expect(db.prepare("SELECT entity_kind, entity_id, tag, source FROM entity_tags").all())
        .toEqual([{ entity_kind: "issue", entity_id: "issue", tag: "landed", source: "request_queue" }]);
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

describe("v283 issue labels to tags", () => {
  it("keeps every label, its membership history, staged label actions and saved label predicates as tags", () => {
    const db = migrateFixtureThrough(282);
    try {
      db.exec(`
        INSERT INTO ledger_projects (id, display_name, created_at, updated_at, project_key) VALUES ('project', 'Project', 1, 1, 'project');
        INSERT INTO ledger_issues (id, short_id, project_id, title, status, source, created_at, updated_at) VALUES ('issue', 'abc1234', 'project', 'Issue', 'open', 'mandible', 1, 1);
        INSERT INTO tag_aliases (alias, tag, created_at) VALUES ('frontend', 'ui', 1);
        INSERT INTO ledger_labels (issue_id, label, source, created_at, deleted_at) VALUES
          ('issue', 'UI', 'mandible', 5, NULL),
          ('issue', 'ui', 'agent', 3, 4),
          ('issue', 'Frontend', 'agent', 2, 6),
          ('issue', 'feature', 'mandible', 4, NULL),
          ('issue', 'mandible:status:done', 'mandible', 4, NULL),
          ('issue', 'needs-review', 'mandible', 10, 20);
        INSERT INTO ledger_events (id, entity_type, entity_id, event_type, actor_type, source, payload_json, occurred_at, observed_at) VALUES
          ('added', 'issue', 'issue', 'label.updated', 'system', 'mandible', '{"label":"needs-review","present":true}', 10, 10),
          ('removed', 'issue', 'issue', 'label.updated', 'system', 'mandible', '{"label":"needs-review","present":false}', 20, 20);
        INSERT INTO requests (id, command, title, status, created_at, updated_at, expires_at, repo, base_branch, head_branch, type, requested_by_user_id, issue_ids)
          VALUES ('request', 'mandible request merge', 'Merge', 'pending', 10, 10, 1000, 'project', 'main', 'feature/x', 'merge', '00000000000000000000000000', '["issue"]');
        INSERT INTO request_actions (id, request_id, ordinal, kind, target_issue_ref, payload, state, staged_at, updated_at) VALUES
          ('add', 'request', 0, 'label_add', 'issue', '{"label":"Shipped"}', 'staged', 10, 10),
          ('rm', 'request', 1, 'label_rm', 'issue', '{"label":"needs-review"}', 'staged', 10, 10),
          ('comment', 'request', 2, 'comment_add', 'issue', '{"body":"Landed."}', 'staged', 10, 10);
        INSERT INTO spaces (id, project_id, title, default_renderer, metadata_json, created_at, updated_at) VALUES ('space', 'project', 'Board', 'board',
          '{"spacesBoard":{"columns":[{"key":"review","chips":[{"field":"label","values":["needs-review"],"negated":true}],"scope":{"type":"not","predicate":{"type":"label","name":"needs-review"}}}]}}', 1, 1);
      `);
      const violationsBefore = db.pragma("foreign_key_check");
      migrate(db);
      expect(db.pragma("foreign_key_check")).toEqual(violationsBefore);

      expect(db.prepare("SELECT tag, source, created_at, deleted_at FROM entity_tags WHERE entity_kind = 'issue' AND entity_id = 'issue' ORDER BY tag").all()).toEqual([
        { tag: "feature", source: "mandible", created_at: 4, deleted_at: expect.any(Number) },
        { tag: "mandible:status:done", source: "mandible", created_at: 4, deleted_at: expect.any(Number) },
        { tag: "needs-review", source: "mandible", created_at: 10, deleted_at: 20 },
        { tag: "ui", source: "agent", created_at: 2, deleted_at: null },
      ]);
      expect(loadProjectIssueSet(db, "project").tagHistory.intervalsForTag("needs-review"))
        .toEqual([{ issue_id: "issue", tag: "needs-review", start: 10, end: 20, degraded: false }]);
      expect(db.prepare("SELECT kind, payload FROM request_actions ORDER BY ordinal").all()).toEqual([
        { kind: "tag_add", payload: '{"tag":"shipped"}' },
        { kind: "tag_rm", payload: '{"tag":"needs-review"}' },
        { kind: "comment_add", payload: '{"body":"Landed."}' },
      ]);
      expect(JSON.parse((db.prepare("SELECT metadata_json FROM spaces WHERE id = 'space'").get() as { metadata_json: string }).metadata_json)).toEqual({
        spacesBoard: { columns: [{ key: "review", chips: [{ field: "tag", values: ["needs-review"], negated: true }], scope: { type: "not", predicate: { type: "tag", name: "needs-review" } } }] },
      });
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'ledger_labels'").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("refuses to rewrite a label action that a request lifecycle snapshot digest covers", () => {
    const db = migrateFixtureThrough(282);
    try {
      db.exec(`
        INSERT INTO requests (id, command, title, status, created_at, updated_at, expires_at, type, requested_by_user_id)
          VALUES ('snapshotted', 'mandible request merge', 'Merge', 'pending', 10, 10, 1000, 'merge', '00000000000000000000000000');
        INSERT INTO request_lifecycle_events (id, request_id, revision, event_type, next_status, snapshot_json, snapshot_sha256, occurred_at)
          VALUES ('submitted', 'snapshotted', 1, 'submitted', 'pending', '{}', '${"0".repeat(64)}', 10);
        INSERT INTO request_actions (id, request_id, ordinal, kind, target_issue_ref, payload, state, staged_at, updated_at)
          VALUES ('add', 'snapshotted', 0, 'label_add', 'issue', '{"label":"shipped"}', 'staged', 10, 10);
      `);
      expect(() => migrate(db)).toThrow(/Migration v283 .*refused: requests snapsho /);
      expect(schemaVersion(db)).toBe("282");
      expect(db.prepare("SELECT kind FROM request_actions").all()).toEqual([{ kind: "label_add" }]);
    } finally {
      db.close();
    }
  });
});


describe("v284 conversation tags move to the tag store", () => {
  it("carries every stored element, live when it is a tag and soft-deleted otherwise, and drops the column", () => {
    const db = migrateFixtureThrough(283);
    try {
      const insert = db.prepare(
        `INSERT INTO conversations (id, source, source_hash, source_mtime, started_at, session_id, tags, updated_at_ms)
         VALUES (?, 'codex', 'h', 0, '2026-01-01', ?, ?, ?)`,
      );
      insert.run("tagged", "s1", JSON.stringify(["Timeline", "timeline", " Search Flow ", "open", "a:b", ""]), 1_000);
      insert.run("untagged", "s2", "[]", 2_000);
      db.prepare("INSERT INTO tag_aliases (alias, tag, created_at) VALUES ('search-flow', 'search', 0)").run();
      migrate(db);
      expect(db.prepare("SELECT entity_kind, entity_id, tag, created_at, deleted_at FROM entity_tags ORDER BY tag").all()).toEqual([
        { entity_kind: "conversation", entity_id: "tagged", tag: "a:b", created_at: 1_000, deleted_at: 1_000 },
        { entity_kind: "conversation", entity_id: "tagged", tag: "open", created_at: 1_000, deleted_at: 1_000 },
        { entity_kind: "conversation", entity_id: "tagged", tag: "search", created_at: 1_000, deleted_at: null },
        { entity_kind: "conversation", entity_id: "tagged", tag: "timeline", created_at: 1_000, deleted_at: null },
      ]);
      expect(db.prepare("SELECT name FROM pragma_table_info('conversations') WHERE name = 'tags'").all()).toEqual([]);
    } finally {
      db.close();
    }
  });
});
describe("v286 bundle members are briefings", () => {
  it("keeps every Briefing member in its place and drops the tracked rows", () => {
    const db = migrateFixtureThrough(285);
    try {
      db.prepare("INSERT INTO ledger_projects (id, display_name, created_at, updated_at, project_key) VALUES ('p', 'P', 0, 0, 'p')").run();
      const briefing = db.prepare("INSERT INTO briefings (id, briefing_key, title, created_at, updated_at) VALUES (?, ?, ?, 0, 0)");
      for (const id of ["b1", "b2", "b3"]) briefing.run(id, id, id);
      db.prepare("INSERT INTO briefing_bundles (id, name, created_at, updated_at) VALUES ('bundle', 'Bundle', 0, 0)").run();
      const member = db.prepare(`INSERT INTO briefing_bundle_members (bundle_id, briefing_id, tracked_project_id, tracked_path,
        layout_position, entry_kind, subgroup_name, subgroup_position, created_at) VALUES ('bundle', ?, ?, ?, ?, ?, ?, ?, 0)`);
      member.run("b2", null, null, 0, "briefing", null, 0);
      member.run(null, "p", "docs/a.md", 1, "briefing", null, 0);
      member.run("b1", null, null, 2, "subgroup", "S", 0);
      member.run(null, "p", "docs/b.md", 2, "subgroup", "S", 1);
      member.run("b3", null, null, 2, "subgroup", "S", 2);
      migrate(db);
      expect(db.prepare(`SELECT briefing_id, layout_position, entry_kind, subgroup_name, subgroup_position
        FROM briefing_bundle_members ORDER BY layout_position, subgroup_position`).all()).toEqual([
        { briefing_id: "b2", layout_position: 0, entry_kind: "briefing", subgroup_name: null, subgroup_position: 0 },
        { briefing_id: "b1", layout_position: 2, entry_kind: "subgroup", subgroup_name: "S", subgroup_position: 0 },
        { briefing_id: "b3", layout_position: 2, entry_kind: "subgroup", subgroup_name: "S", subgroup_position: 2 },
      ]);
    } finally {
      db.close();
    }
  });
});

describe("v287 review rounds gain the overview item owner", () => {
  it("keeps every existing round and the rows that reference it", () => {
    const db = migrateFixtureThrough(286);
    try {
      db.prepare("INSERT INTO review_rounds (id, owner_kind, standing_document_key) VALUES ('round-1', 'standing_document', 'doc')").run();
      db.prepare(`INSERT INTO review_document_bindings (id, round_id, position, document_key, source_json)
        VALUES ('binding-1', 'round-1', 0, 'doc', '{"kind":"request_description","text":"x"}')`).run();
      migrate(db);
      expect(db.prepare("SELECT id, owner_kind, standing_document_key, agenda_item_id FROM review_rounds").all())
        .toEqual([{ id: "round-1", owner_kind: "standing_document", standing_document_key: "doc", agenda_item_id: null }]);
      expect(db.prepare("SELECT id, round_id FROM review_document_bindings").all()).toEqual([{ id: "binding-1", round_id: "round-1" }]);
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(() => db.prepare("DELETE FROM review_rounds").run()).toThrow(/immutable/);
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

describe("v290 protected branch anchors", () => {
  // Issue 60e5e03 — each row carries the repository it was read from, so the listing never passes through the registry again.
  it("gives each rule one row per registered checkout: the checkout's repository, and its branch's first commit there or no anchor", () => {
    const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const repository = (name: string) => {
      const dir = path.join(tempDir, name);
      fs.mkdirSync(dir);
      run(dir, "init", "-q", "-b", "main");
      for (const message of ["first", "second"]) {
        run(dir, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", `${name} ${message}`);
      }
      return dir;
    };
    const one = repository("one");
    const two = repository("two");
    const db = migrateFixtureThrough(289);
    try {
      const alpha = addProject(db, { project_key: "alpha" }, 1);
      for (const root of [one, two, path.join(tempDir, "gone")]) addOrUpdateCheckout(db, "alpha", { root }, 2);
      const insert = db.prepare("INSERT INTO project_protected_branches (project_id, branch, created_at) VALUES (?, ?, 7)");
      insert.run(alpha.id, "main");
      insert.run(alpha.id, "release");
      migrate(db);
      const root = (dir: string) => run(dir, "rev-list", "--max-parents=0", "main");
      const common = (dir: string) => fs.realpathSync.native(path.join(dir, ".git"));
      const byRepository = (a: { repository: string }, b: { repository: string }) => a.repository.localeCompare(b.repository);
      expect(db.prepare("SELECT branch, repository, anchor_sha, protected_tip_sha, created_at FROM project_protected_branches ORDER BY branch, repository").all()).toEqual([
        ...[one, two].map((dir) => ({ branch: "main", repository: common(dir), anchor_sha: root(dir), protected_tip_sha: null, created_at: 7 })).sort(byRepository),
        ...[one, two].map((dir) => ({ branch: "release", repository: common(dir), anchor_sha: null, protected_tip_sha: null, created_at: 7 })).sort(byRepository),
      ]);
    } finally {
      db.close();
    }
  });

  // Issue 60e5e03 (review 41f0e626 T2; d58db8cd U4) — the upgrade decides per checkout.
  it("lists a checkout Git cannot name beside a sibling that gave a row, and lists a stale root's enclosing repository without an anchor", () => {
    const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const repository = (name: string) => {
      const dir = path.join(tempDir, name);
      fs.mkdirSync(dir);
      run(dir, "init", "-q", "-b", "main");
      run(dir, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", name);
      return dir;
    };
    const named = repository("named");
    const unnamed = repository("unnamed");
    const config = path.join(unnamed, ".git/config");
    const goodConfig = fs.readFileSync(config, "utf8");
    fs.writeFileSync(config, `${goodConfig}[broken\n`);
    const outer = repository("outer");
    const stale = path.join(outer, "stale-worktree");
    fs.mkdirSync(stale);
    const db = migrateFixtureThrough(289);
    try {
      const gamma = addProject(db, { project_key: "gamma" }, 1);
      for (const root of [named, unnamed]) addOrUpdateCheckout(db, "gamma", { root }, 2);
      const delta = addProject(db, { project_key: "delta" }, 1);
      addOrUpdateCheckout(db, "delta", { root: stale }, 2);
      const insert = db.prepare("INSERT INTO project_protected_branches (project_id, branch, created_at) VALUES (?, 'main', 7)");
      insert.run(gamma.id);
      insert.run(delta.id);
      migrate(db);
      expect(db.prepare("SELECT repository, anchor_sha FROM project_protected_branches WHERE project_id = ? ORDER BY repository").all(gamma.id)).toEqual([
        { repository: fs.realpathSync.native(path.join(named, ".git")), anchor_sha: run(named, "rev-list", "--max-parents=0", "main") },
        { repository: fs.realpathSync.native(path.join(unnamed, ".git")), anchor_sha: null },
      ]);
      expect(db.prepare("SELECT repository, anchor_sha FROM project_protected_branches WHERE project_id = ?").all(delta.id))
        .toEqual([{ repository: fs.realpathSync.native(path.join(outer, ".git")), anchor_sha: null }]);
      expect([named, unnamed].map((root) => branchCoverage(db, root, "main").kind)).toEqual(["protected", "not_confirmed"]);
      fs.writeFileSync(config, goodConfig);
      expect(branchCoverage(db, unnamed, "main")).toEqual({ kind: "not_confirmed", reason: "listed" });
      expect(branchCoverage(db, outer, "main")).toEqual({ kind: "not_confirmed", reason: "listed" });
      // No unsigned anchor reaches the hook: an unsigned commit lands on the enclosing repository's main, and not on the named one's.
      const home = path.join(tempDir, "home");
      writeProtectedBranchGuardProjection(path.join(home, "git-guard"), buildProtectedBranchGuardProjection(db));
      const hooks = path.join(tempDir, "hooks");
      fs.mkdirSync(hooks);
      fs.symlinkSync(GUARD_SCRIPT, path.join(hooks, "reference-transaction"));
      const commit = (cwd: string) => spawnSync("git", ["-c", `core.hooksPath=${hooks}`, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com",
        "commit", "-q", "--allow-empty", "-m", "unsigned"], { cwd, encoding: "utf8", env: { ...process.env, MANDIBLE_HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
      expect(commit(outer)).toMatchObject({ status: 0, stderr: "" });
      expect(commit(named).stderr).toContain("refusing to move protected branch 'main'");
    } finally {
      db.close();
    }
  });

  // Issue 60e5e03 (review d58db8cd U4) — a bare repository registered by its Git directory keeps its anchor; a root below its toplevel keeps its gate.
  it("protects a bare registered root, and lists a root registered below its toplevel without an anchor", () => {
    const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const source = path.join(tempDir, "source");
    fs.mkdirSync(source);
    run(source, "init", "-q", "-b", "main");
    run(source, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "first");
    const bare = path.join(tempDir, "bare.git");
    run(tempDir, "clone", "-q", "--bare", source, bare);
    const enclosing = path.join(tempDir, "enclosing");
    fs.mkdirSync(enclosing);
    run(enclosing, "init", "-q", "-b", "main");
    run(enclosing, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "other history");
    const below = path.join(enclosing, "below");
    fs.mkdirSync(below);
    const db = migrateFixtureThrough(289);
    try {
      const epsilon = addProject(db, { project_key: "epsilon" }, 1);
      addOrUpdateCheckout(db, "epsilon", { root: bare }, 2);
      const zeta = addProject(db, { project_key: "zeta" }, 1);
      addOrUpdateCheckout(db, "zeta", { root: below }, 2);
      const insert = db.prepare("INSERT INTO project_protected_branches (project_id, branch, created_at) VALUES (?, 'main', 7)");
      insert.run(epsilon.id);
      insert.run(zeta.id);
      migrate(db);
      const rows = db.prepare("SELECT repository, anchor_sha FROM project_protected_branches WHERE project_id = ?");
      expect(rows.all(epsilon.id)).toEqual([{ repository: fs.realpathSync.native(bare), anchor_sha: run(source, "rev-list", "--max-parents=0", "main") }]);
      expect(rows.all(zeta.id)).toEqual([{ repository: fs.realpathSync.native(path.join(enclosing, ".git")), anchor_sha: null }]);
      expect(branchCoverage(db, bare, "main").kind).toBe("protected");
      expect(branchCoverage(db, enclosing, "main")).toEqual({ kind: "not_confirmed", reason: "listed" });
    } finally {
      db.close();
    }
  });

  // Issue 60e5e03 — a checkout the upgrade cannot read leaves its rule without an anchor, and the branch there stays gated.
  it("starts with a shallow, an unreadable and an absent checkout, and leaves their branch not confirmed", () => {
    const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const source = path.join(tempDir, "source");
    fs.mkdirSync(source);
    run(source, "init", "-q", "-b", "main");
    for (const message of ["first", "second"]) {
      run(source, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", message);
    }
    const shallow = path.join(tempDir, "shallow");
    run(tempDir, "clone", "-q", "--depth", "1", `file://${source}`, shallow);
    const unreadable = path.join(tempDir, "unreadable");
    fs.mkdirSync(unreadable);
    fs.writeFileSync(path.join(unreadable, ".git"), "gitdir: /nonexistent\n");
    const absent = path.join(tempDir, "absent");
    const db = migrateFixtureThrough(289);
    try {
      const beta = addProject(db, { project_key: "beta" }, 1);
      for (const root of [shallow, unreadable, absent]) addOrUpdateCheckout(db, "beta", { root }, 2);
      db.prepare("INSERT INTO project_protected_branches (project_id, branch, created_at) VALUES (?, 'main', 7)").run(beta.id);
      migrate(db);
      expect(db.prepare("SELECT repository, anchor_sha FROM project_protected_branches WHERE project_id = ?").all(beta.id))
        .toEqual([{ repository: fs.realpathSync.native(path.join(shallow, ".git")), anchor_sha: null }]);
      for (const root of [shallow, unreadable, absent]) expect([root, branchCoverage(db, root, "main").kind]).toEqual([root, "not_confirmed"]);
    } finally {
      db.close();
    }
  });
});

describe("v293 classified base audits", () => {
  it("classifies stored legacy findings as the audit does now, and leaves classified audits alone", () => {
    const sha = (n: number) => String(n).repeat(40);
    const db = migrateFixtureThrough(292);
    try {
      db.prepare("INSERT INTO users (id, slug, kind, display_name, created_at, updated_at) VALUES ('u1', 'colleague', 'human', 'Colleague', 1, 1)").run();
      db.prepare(`INSERT INTO user_credentials (id, user_id, type, fingerprint, label, created_at, custody)
        VALUES ('c1', 'u1', 'ssh_key', 'SHA256:known', 'laptop', 1, 'external')`).run();
      const request = db.prepare(`INSERT INTO requests (id, command, title, created_at, updated_at, expires_at, type, status, exit_code, base_branch, output)
        VALUES (?, 'mandible auth merge', ?, 1, 1, 9, 'merge', 'completed', 0, ?, ?)`);
      const marker = (merged: string) => `MANDIBLE_MERGE_RESULT ${JSON.stringify({ merge_sha: merged })}\n`;
      request.run("audited", "Audited", "main", marker(sha(9)));
      request.run("recorder", "Recorded the merge", "main", marker(sha(1)));
      request.run("missing", "Recorded the missing merge", "main", marker(sha(6)));
      request.run("other-branch", "Recorded into another branch", "release", marker(sha(5)));
      request.run("classified", "Already classified", "main", "");
      const audit = (unexpected: unknown[], missing_merges: unknown[]) => JSON.stringify({
        status: "unexpected", base_sha: sha(8), baseline_sha: null, checked_commits: unexpected.length, truncated: false,
        unexpected, missing_merges, error: null, checked_at: 1,
      });
      const legacy = (n: number, reason: string, signer: string | null) => ({ sha: sha(n), subject: `commit ${n}`, signer, reason });
      const insert = db.prepare("INSERT INTO request_base_audits (request_id, base_sha, result_json, checked_at) VALUES (?, ?, ?, 1)");
      insert.run("audited", sha(8), audit([
        legacy(1, "other_signer", "SHA256:agent"),
        legacy(2, "other_signer", "SHA256:known"),
        legacy(3, "other_signer", "SHA256:stranger"),
        legacy(4, "unsigned", null),
        legacy(5, "invalid_signature", "SHA256:bad"),
      ], [sha(6)]));
      const classified = audit([{ sha: sha(7), subject: "commit 7", kind: "unsigned" }], [{ sha: sha(6), request_id: "missing" }]);
      insert.run("classified", sha(8), classified);
      migrate(db);
      const stored = (id: string) => (db.prepare("SELECT result_json FROM request_base_audits WHERE request_id = ?").get(id) as { result_json: string }).result_json;
      expect(JSON.parse(stored("audited"))).toMatchObject({
        unexpected: [
          { sha: sha(1), subject: "commit 1", kind: "unapproved_merge", request_id: "recorder" },
          { sha: sha(2), kind: "known_signer", fingerprint: "SHA256:known", signer: "Colleague (laptop)" },
          { sha: sha(3), kind: "unknown_signer", fingerprint: "SHA256:stranger" },
          { sha: sha(4), kind: "unsigned" },
          { sha: sha(5), kind: "invalid_signature", fingerprint: "SHA256:bad" },
        ],
        missing_merges: [{ sha: sha(6), request_id: "missing" }],
      });
      expect(JSON.parse(stored("audited")).unexpected.filter((commit: object) => "reason" in commit)).toEqual([]);
      expect(stored("classified")).toBe(classified);
    } finally {
      db.close();
    }
  });
});

describe("v294 session wakes record sent and answered", () => {
  it("turns a woken wake into a sent one, its clearing time into its answer, and keeps failures and attempts in flight", () => {
    const db = migrateFixtureThrough(293);
    try {
      const insert = db.prepare(`INSERT INTO session_wakes (id, provider, session_id, attempted_at, finished_at, outcome, error, cleared_at)
        VALUES (?, 'claude', 's1', ?, ?, ?, ?, ?)`);
      insert.run("answered", 1, 2, "woken", null, 3);
      insert.run("unanswered", 4, 5, "woken", null, null);
      insert.run("failed", 6, 7, "entry_point_failed", "exited 1", null);
      insert.run("in-flight", 8, null, null, null, null);
      migrate(db);
      expect(db.prepare("SELECT id, outcome, error, finished_at, answered_at FROM session_wakes ORDER BY attempted_at").all()).toEqual([
        { id: "answered", outcome: "sent", error: null, finished_at: 2, answered_at: 3 },
        { id: "unanswered", outcome: "sent", error: null, finished_at: 5, answered_at: null },
        { id: "failed", outcome: "entry_point_failed", error: "exited 1", finished_at: 7, answered_at: null },
        { id: "in-flight", outcome: null, error: null, finished_at: null, answered_at: null },
      ]);
    } finally {
      db.close();
    }
  });
});

describe("v295 agendas", () => {
  it("gives each session with items one agenda that keeps its numbers, item ids, rounds and notices", () => {
    const db = migrateFixtureThrough(294);
    try {
      const item = db.prepare(`INSERT INTO session_overview_items (id, provider, provider_session_id, ordinal, kind, title, body,
        author_agent_ref, created_at, updated_at, closed_at, outcome, closed_by_kind) VALUES (?, ?, ?, ?, ?, ?, '', 'agent:claude:s:s', ?, ?, ?, ?, ?)`);
      item.run("item-a1", "claude", "session-a", 1, "ask", "First", 10, 10, null, null, null);
      item.run("item-a3", "claude", "session-a", 3, "note", "Third", 30, 31, 32, "done", "user");
      item.run("item-b1", "codex", "session-b", 1, "wait", "Theirs", 20, 20, null, null, null);
      db.prepare("INSERT INTO review_rounds (id, owner_kind, overview_item_id) VALUES ('round-a1', 'overview_item', 'item-a1')").run();
      db.prepare(`INSERT INTO review_document_bindings (id, round_id, position, document_key, source_json)
        VALUES ('round-a1:0', 'round-a1', 0, 'item', '{"kind":"overview_item_text","text":"# First"}')`).run();
      db.prepare(`INSERT INTO notifications (id, subject_kind, subject_id, recipient_kind, recipient_provider, recipient_id,
        responsible_agent_ref, raised_at, text) VALUES ('notice-1', 'overview_close', 'item-a3', 'session', 'claude', 'session-a',
        'agent:claude:session-a:session-a', 1, 'closed')`).run();
      migrate(db);

      const agendas = db.prepare(`SELECT a.provider, a.provider_session_id, a.since, g.name, g.last_ordinal, g.created_at
        FROM agenda_attachments a JOIN agendas g ON g.id = a.agenda_id ORDER BY a.seq`).all();
      expect(agendas).toEqual([
        { provider: "claude", provider_session_id: "session-a", since: 10, name: null, last_ordinal: 3, created_at: 10 },
        { provider: "codex", provider_session_id: "session-b", since: 20, name: null, last_ordinal: 1, created_at: 20 },
      ]);
      expect(db.prepare(`SELECT i.id, a.provider_session_id, i.ordinal, i.outcome FROM agenda_items i
        JOIN agenda_attachments a ON a.agenda_id = i.agenda_id ORDER BY i.id`).all()).toEqual([
        { id: "item-a1", provider_session_id: "session-a", ordinal: 1, outcome: null },
        { id: "item-a3", provider_session_id: "session-a", ordinal: 3, outcome: "done" },
        { id: "item-b1", provider_session_id: "session-b", ordinal: 1, outcome: null },
      ]);
      expect(db.prepare("SELECT id, owner_kind, agenda_item_id FROM review_rounds").all())
        .toEqual([{ id: "round-a1", owner_kind: "agenda_item", agenda_item_id: "item-a1" }]);
      expect(db.prepare("SELECT source_json FROM review_document_bindings WHERE round_id = 'round-a1'").all())
        .toEqual([{ source_json: '{"kind":"agenda_item_text","text":"# First"}' }]);
      expect(() => db.prepare("UPDATE review_document_bindings SET position = 0").run()).toThrow(/immutable/);
      expect(db.prepare("SELECT subject_kind FROM notifications").all()).toEqual([{ subject_kind: "agenda_close" }]);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'session_overview_items'").all()).toEqual([]);
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("v296 agenda rules and pins", () => {
  it("keeps every item an agent's, unpinned, with its review round", () => {
    const db = migrateFixtureThrough(295);
    try {
      db.prepare("INSERT INTO agendas (id, name, last_ordinal, created_at) VALUES ('agenda-a', NULL, 1, 1)").run();
      db.prepare(`INSERT INTO agenda_items (id, agenda_id, ordinal, kind, title, body, author_agent_ref, created_at, updated_at)
        VALUES ('item-a1', 'agenda-a', 1, 'ask', 'First', '', 'agent:claude:s:s', 1, 2)`).run();
      db.prepare("INSERT INTO review_rounds (id, owner_kind, agenda_item_id) VALUES ('round-a1', 'agenda_item', 'item-a1')").run();
      migrate(db);

      expect(db.prepare("SELECT id, title, author_kind, author_agent_ref, pinned_at, updated_at FROM agenda_items").all())
        .toEqual([{ id: "item-a1", title: "First", author_kind: "agent", author_agent_ref: "agent:claude:s:s", pinned_at: null, updated_at: 2 }]);
      expect(db.prepare("SELECT agenda_item_id FROM review_rounds").all()).toEqual([{ agenda_item_id: "item-a1" }]);
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("v300 backup destination follows the durable default", () => {
  const legacy = () => getLegacyMetadataBackupPath();
  const durable = () => getDefaultMetadataBackupPath();
  const store = (db: Db, value: string) =>
    db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('backup.destination', ?, 1)").run(value);
  const destination = (db: Db) => (db.prepare("SELECT value FROM settings WHERE key = 'backup.destination'").get() as { value: string } | undefined)?.value;
  const write = (file: string, text: string, mtimeSeconds: number) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    fs.utimesSync(file, mtimeSeconds, mtimeSeconds);
  };
  afterEach(() => {
    fs.rmSync(path.dirname(legacy()), { recursive: true, force: true });
    fs.rmSync(path.dirname(durable()), { recursive: true, force: true });
  });

  it("clears the legacy default and moves the newer legacy file to the durable path", () => {
    const db = migrateFixtureThrough(299);
    try {
      store(db, legacy());
      write(legacy(), "new", 2_000);
      write(durable(), "old", 1_000);
      migrate(db);
      expect(destination(db)).toBeUndefined();
      expect(resolveMetadataBackupPath(destination(db))).toBe(durable());
      expect(fs.readFileSync(durable(), "utf8")).toBe("new");
      expect(fs.existsSync(legacy())).toBe(false);
    } finally {
      db.close();
    }
  });

  it("keeps a durable file that is not older than the legacy one", () => {
    const db = migrateFixtureThrough(299);
    try {
      store(db, legacy());
      write(legacy(), "old", 1_000);
      write(durable(), "new", 2_000);
      migrate(db);
      expect(destination(db)).toBeUndefined();
      expect(fs.readFileSync(durable(), "utf8")).toBe("new");
      expect(fs.readFileSync(legacy(), "utf8")).toBe("old");
    } finally {
      db.close();
    }
  });

  it("leaves a custom destination and the legacy file alone", () => {
    const db = migrateFixtureThrough(299);
    try {
      const custom = path.join(tempDir, "custom", "backup.sql");
      store(db, custom);
      write(legacy(), "legacy", 2_000);
      migrate(db);
      expect(destination(db)).toBe(custom);
      expect(fs.existsSync(legacy())).toBe(true);
      expect(fs.existsSync(durable())).toBe(false);
    } finally {
      db.close();
    }
  });
});
