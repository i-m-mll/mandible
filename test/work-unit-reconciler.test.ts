import SqliteDatabase from "../src/sqlite.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setDb, type Db } from "../src/db.js";
import { createRequestCheckRepo, git } from "./helpers/request-queue-fixtures.js";
import type { Logger } from "../src/types.js";
import { resolveSessionAlias, type SessionAliasResolution } from "../src/session-liveness.js";
import { computeWorkUnitLiveness, mapWorkUnitRow, type WorkUnitSessionResolver } from "../src/work-unit-utils.js";
import { WorkUnitReconciler } from "../src/work-unit-reconciler.js";
import { seedCurrentPath } from "./helpers/conversation-path.js";
import { withLossyRefReads } from "./helpers/lossy-ref-reads.js";

let db: Db;
let logs: Array<{ level: string; event: string; data: Record<string, unknown> | undefined }>;

beforeEach(() => {
  db = new SqliteDatabase(":memory:");
  db.exec(`
    CREATE TABLE ledger_events (id TEXT PRIMARY KEY,entity_type TEXT,entity_id TEXT,event_type TEXT,
      actor_id TEXT,actor_type TEXT,actor_user_id TEXT,evidence_method TEXT,evidence_id TEXT,
      source TEXT,payload_json TEXT,occurred_at INTEGER,observed_at INTEGER);
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL
    );

    CREATE TABLE work_units (
      id TEXT PRIMARY KEY,
      issue_id TEXT NOT NULL DEFAULT '',
      repo_id TEXT NOT NULL DEFAULT '',
      branch TEXT,
      state TEXT NOT NULL,
      assigned_session_id TEXT,
      assignment_target_json TEXT,
      legacy_assignment_target_json TEXT,
      provider TEXT,
      provider_session_id TEXT,
      worker_provider TEXT,
      worker_provider_session_id TEXT,
      worker_agent_ref TEXT,
      activated_at INTEGER,
      request_id TEXT,
      resolved_at INTEGER,
      landed_commit TEXT,
      created_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TRIGGER fixture_active_assignment AFTER INSERT ON work_units WHEN NEW.assigned_session_id IS NOT NULL
    BEGIN UPDATE work_units SET assignment_target_json = json_object('kind', 'alias', 'session_id', NEW.assigned_session_id) WHERE id = NEW.id; END;

    CREATE TABLE branches (
      repo_root TEXT NOT NULL DEFAULT '',
      branch TEXT NOT NULL,
      ahead_default INTEGER DEFAULT 0,
      PRIMARY KEY (repo_root, branch)
    );

    CREATE TABLE worker_thread_archives (
      work_unit_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      archived_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      next_retry_at INTEGER,
      PRIMARY KEY (work_unit_id, thread_id)
    );

    CREATE TABLE ledger_issue_checkpoints (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT 0
    );
  `);
  setDb(db);
  logs = [];
});

afterEach(() => {
  db.close();
});

describe("work unit reconciler", () => {
  it("runs a reconciliation sweep immediately on start", async () => {
    db.prepare("INSERT INTO sessions (id, status) VALUES ('session-1', 'dead')").run();
    db.prepare(
      "INSERT INTO work_units (id, state, assigned_session_id) VALUES ('wu-1', 'open', 'session-1')",
    ).run();

    const activeReconciler = reconciler();
    activeReconciler.start();
    await activeReconciler.stop();

    const row = db.prepare("SELECT assigned_session_id FROM work_units WHERE id = 'wu-1'")
      .get() as { assigned_session_id: string | null };
    expect(row.assigned_session_id).toBeNull();
  });

  it("clears dead session assignments without changing the work unit state", async () => {
    db.prepare("INSERT INTO sessions (id, status) VALUES (?, ?)").run("sess-dead", "dead");
    db.prepare(
      "INSERT INTO work_units (id, state, assigned_session_id) VALUES (?, ?, ?)",
    ).run("wu-open", "open", "sess-dead");

    await reconciler().reconcile();

    expect(db.prepare("SELECT state, assigned_session_id FROM work_units WHERE id = ?").get("wu-open"))
      .toEqual({
        state: "open",
        assigned_session_id: null,
      });
    expect(logs[0]).toMatchObject({
      level: "info",
      event: "work_unit_reconcile",
      data: { dead_sessions_cleared: 1 },
    });
  });

  it("rolls back a whole dead-session pass if one row fails", async () => {
    db.prepare("INSERT INTO sessions (id, status) VALUES ('session-1', 'dead')").run();
    db.prepare(
      "INSERT INTO work_units (id, state, assigned_session_id) VALUES ('wu-1', 'open', 'session-1')",
    ).run();
    db.prepare(
      "INSERT INTO work_units (id, state, assigned_session_id) VALUES ('wu-2', 'open', 'session-1')",
    ).run();
    db.exec(`
      CREATE TRIGGER abort_wu_2_dead_session_clear
      BEFORE UPDATE OF assigned_session_id ON work_units
      WHEN OLD.id = 'wu-2'
      BEGIN
        SELECT RAISE(ABORT, 'simulated crash');
      END;
    `);

    await reconciler().reconcile();

    const rows = db.prepare(
      "SELECT id, assigned_session_id FROM work_units ORDER BY id",
    ).all() as Array<{ id: string; assigned_session_id: string | null }>;
    expect(rows).toEqual([
      { id: "wu-1", assigned_session_id: "session-1" },
      { id: "wu-2", assigned_session_id: "session-1" },
    ]);
  });

  it("clears a finished Codex thread holder with no session row and keeps one holding its writer lock", async () => {
    db.exec(`
      CREATE TABLE conversations (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT, is_sidechain INTEGER DEFAULT 0, parent_conversation_id TEXT, parent_source TEXT, parent_session_id TEXT, opening_lineage TEXT, opening_line TEXT,
        cwd TEXT, branch TEXT, updated_at TEXT,
        ended_at TEXT, source_mtime REAL
      );
      CREATE TABLE conversation_sources (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, provider TEXT NOT NULL, native_session_id TEXT NOT NULL,
        parser_format TEXT, parser_version TEXT, normalization_version TEXT, availability TEXT, created_at INTEGER, updated_at INTEGER,
        UNIQUE(conversation_id, provider)
      );
      CREATE TABLE conversation_source_aliases (
        id TEXT PRIMARY KEY, source_id TEXT NOT NULL, root_kind TEXT, root_path TEXT, relative_path TEXT, path TEXT NOT NULL UNIQUE,
        alias_kind TEXT, availability TEXT, first_seen_at INTEGER, last_seen_at INTEGER,
        is_current INTEGER NOT NULL DEFAULT 0 CHECK(is_current IN (0, 1))
      );
      CREATE UNIQUE INDEX idx_conversation_source_aliases_current ON conversation_source_aliases(source_id) WHERE is_current = 1;
      CREATE VIEW conversation_current_paths AS
        SELECT source.conversation_id, alias.source_id, alias.id AS alias_id, alias.path, alias.availability
          FROM conversation_source_aliases alias
          JOIN conversation_sources source ON source.id = alias.source_id
         WHERE alias.is_current = 1;
    `);
    const liveThread = "019a0000-0000-7000-8000-00000000000a";
    const finishedThread = "019a0000-0000-7000-8000-00000000000b";
    const unknownThread = "019a0000-0000-7000-8000-00000000000c";
    const conversation = db.prepare(
      "INSERT INTO conversations (id, source, session_id) VALUES (?, 'codex', ?)",
    );
    for (const [id, thread] of [["conv-live", liveThread], ["conv-finished", finishedThread]]) {
      conversation.run(id, thread);
      seedCurrentPath(db, id, `/rollouts/${thread}.jsonl`);
    }
    const unit = db.prepare(
      "INSERT INTO work_units (id, state, provider, assigned_session_id) VALUES (?, 'committed', 'codex', ?)",
    );
    unit.run("wu-live", liveThread);
    unit.run("wu-finished", finishedThread);
    unit.run("wu-unknown", unknownThread);

    await reconciler((database, id) => resolveSessionAlias(database, id, {
      readCodexTaskLiveness: (_sourcePath, threadId) => ({
        status: threadId === liveThread ? "live" : "not_live",
      }),
    })).reconcile();

    expect(db.prepare("SELECT id, state, assigned_session_id FROM work_units ORDER BY id").all()).toEqual([
      { id: "wu-finished", state: "committed", assigned_session_id: null },
      { id: "wu-live", state: "committed", assigned_session_id: liveThread },
      { id: "wu-unknown", state: "committed", assigned_session_id: unknownThread },
    ]);
    expect(logs[0]).toMatchObject({
      event: "work_unit_reconcile",
      data: { dead_sessions_cleared: 1, unknown_holders: 1 },
    });
  });

  it("abandons committed work only when Git confirms its branch is gone", async () => {
    const repo = createRequestCheckRepo();
    git(repo, ["branch", "feature/not-yet-scanned"]);
    const insert = db.prepare(
      "INSERT INTO work_units (id, state, branch, repo_id, request_id) VALUES (?, 'committed', ?, ?, ?)",
    );
    insert.run("wu-gone", "feature/deleted", repo, null);
    insert.run("wu-uncached", "feature/not-yet-scanned", repo, null);
    insert.run("wu-request", "feature/deleted", repo, "request-1");
    insert.run("wu-unresolvable", "feature/deleted", "no-such-repo", null);

    await reconciler().reconcile();

    expect(db.prepare("SELECT id, state FROM work_units ORDER BY id").all()).toEqual([
      { id: "wu-gone", state: "abandoned" },
      { id: "wu-request", state: "committed" },
      { id: "wu-uncached", state: "committed" },
      { id: "wu-unresolvable", state: "committed" },
    ]);
  });

  it.each(["empty", "truncated"] as const)("keeps committed work whose branch exists when a branch read is %s", async (loss) => {
    const repo = createRequestCheckRepo();
    git(repo, ["branch", "feature/exists"]);
    db.prepare("INSERT INTO work_units (id, state, branch, repo_id) VALUES ('wu-exists', 'committed', 'feature/exists', ?)").run(repo);

    await withLossyRefReads(loss, () => reconciler().reconcile());

    expect(db.prepare("SELECT state FROM work_units WHERE id = 'wu-exists'").get()).toEqual({ state: "committed" });
    expect(logs.map(entry => entry.event)).toContain("work_unit_branch_read_failed");
  });

  it("does not abandon a deleted branch while its exact provider task is live", async () => {
    const repo = createRequestCheckRepo();
    db.prepare(
      `INSERT INTO work_units (
        id, state, branch, repo_id, provider, provider_session_id, worker_provider_session_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "wu-live-provider",
      "committed",
      "feature/deleted",
      repo,
      "codex",
      "desktop-task",
      "desktop-task",
    );

    db.prepare("UPDATE work_units SET assignment_target_json = ? WHERE id = 'wu-live-provider'")
      .run(JSON.stringify({ kind: "native", agent_ref: "agent:codex:desktop-task" }));
    db.prepare("INSERT INTO work_units(id,state,branch,repo_id,provider,assigned_session_id) VALUES ('wu-legacy-claude','committed','feature/deleted',?,'claude','enclosing')").run(repo);
    db.prepare("UPDATE work_units SET assignment_target_json = NULL WHERE id = 'wu-legacy-claude'").run();
    db.prepare("INSERT INTO work_units(id,state,branch,repo_id,legacy_assignment_target_json) VALUES ('wu-legacy-ambient','committed','feature/deleted',?,?)")
      .run(repo, JSON.stringify({ kind: "native", provider: "claude", session_id: "enclosing" }));
    await new WorkUnitReconciler(() => undefined, {
      resolveSession: (_database, id) => id === "agent:codex:desktop-task" ? liveCodexResolution(id) : null,
    }).reconcile();

    expect(db.prepare("SELECT state FROM work_units WHERE id = ?").get("wu-live-provider"))
      .toEqual({ state: "committed" });
    expect(db.prepare("SELECT state FROM work_units WHERE id = 'wu-legacy-claude'").get()).toEqual({ state: "committed" });
    expect(db.prepare("SELECT state FROM work_units WHERE id = 'wu-legacy-ambient'").get()).toEqual({ state: "committed" });
  });

  it("projects work-unit liveness from the same exact provider identity", () => {
    const workUnit = mapWorkUnitRow({
      assignment_target_json: JSON.stringify({ kind: "native", agent_ref: "agent:codex:desktop-task" }),
      id: "wu-live-provider",
      issue_id: "issue",
      repo_id: "repo",
      branch: "feature/provider",
      kind: "solo",
      state: "committed",
      provider: "codex",
      provider_session_id: "desktop-task",
      worker_provider_session_id: "desktop-task",
    });
    const liveness = computeWorkUnitLiveness(db, workUnit, undefined, (_database, id) => liveCodexResolution(id));

    expect(liveness).toEqual({
      state: "live",
      agent_session_id: "agent:codex:desktop-task",
      agent_status: "active",
      is_processing: false,
      last_activity: Date.parse("2026-09-05T19:01:00Z"),
    });
  });

  it("resolves a deleted branch from a successful same-project request alias instead of abandoning it", async () => {
    const repo = createRequestCheckRepo();
    db.exec(`
      CREATE TABLE ledger_projects (
        id TEXT PRIMARY KEY, project_key TEXT NOT NULL, display_name TEXT NOT NULL,
        remote_identity TEXT NOT NULL, upstream_identity TEXT NOT NULL,
        namespace_policy TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE ledger_project_checkouts (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, work_repo_id TEXT,
        root TEXT NOT NULL, name TEXT NOT NULL, default_branch TEXT NOT NULL,
        remote_url TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE ledger_issues (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL,
        deleted_at INTEGER
      );
      CREATE TABLE requests (
        id TEXT PRIMARY KEY, type TEXT NOT NULL, head_branch TEXT,
        repo TEXT, cwd TEXT, target_repo_root TEXT, status TEXT NOT NULL,
        exit_code INTEGER, created_at INTEGER NOT NULL, resolved_at INTEGER,
        merge_finalized_at INTEGER, output TEXT NOT NULL DEFAULT ''
      );
      INSERT INTO ledger_projects VALUES (
        'project-dotfiles', 'dotfiles', 'dotfiles', 'example/dotfiles', '',
        'remote', 1, 1
      );
      INSERT INTO ledger_project_checkouts VALUES (
        'checkout-dotfiles', 'project-dotfiles', '.dotfiles', '${repo}',
        '.dotfiles', 'main', '', 1, 1
      );
      INSERT INTO work_units (
        id, issue_id, repo_id, branch, state, created_at
      ) VALUES (
        'wu-delivered', 'dot123', 'dotfiles', 'feature/dot123', 'committed', 10
      );
      INSERT INTO requests VALUES (
        'request-dotfiles', 'merge', 'feature/dot123', '.dotfiles',
        '${repo}', '${repo}', 'completed', 0, 20, 30, 40, ''
      );
    `);

    await reconciler().reconcile();

    expect(db.prepare(
      "SELECT state, request_id, resolved_at FROM work_units WHERE id = 'wu-delivered'",
    ).get()).toEqual({
      state: "resolved",
      request_id: "request-dotfiles",
      resolved_at: 30,
    });
  });

  it("auto-commits only the repository whose same-named branch is ahead", async () => {
    db.prepare("INSERT INTO branches (repo_root, branch, ahead_default) VALUES ('repo-b', 'feature/shared', 2)").run();
    const insert = db.prepare("INSERT INTO work_units (id, repo_id, branch, state) VALUES (?, ?, 'feature/shared', 'open')");
    insert.run('open-a', 'repo-a');
    insert.run('open-b', 'repo-b');
    await reconciler().reconcile();
    expect(db.prepare("SELECT id, state FROM work_units ORDER BY id").all()).toEqual([
      { id: 'open-a', state: 'open' }, { id: 'open-b', state: 'committed' },
    ]);
  });

  it("auto-commits open work units whose branch is ahead of default", async () => {
    db.prepare("INSERT INTO branches (branch, ahead_default) VALUES (?, ?)").run("feature/ahead", 2);
    db.prepare("INSERT INTO branches (branch, ahead_default) VALUES (?, ?)").run("feature/even", 0);
    db.prepare(
      "INSERT INTO work_units (id, state, branch) VALUES (?, ?, ?)",
    ).run("wu-ahead", "open", "feature/ahead");
    db.prepare(
      "INSERT INTO work_units (id, state, branch) VALUES (?, ?, ?)",
    ).run("wu-even", "open", "feature/even");

    await reconciler().reconcile();

    expect(db.prepare("SELECT state, activated_at FROM work_units WHERE id = ?").get("wu-ahead"))
      .toEqual({
        state: "committed",
        activated_at: expect.any(Number),
      });
    expect(db.prepare("SELECT state, activated_at FROM work_units WHERE id = ?").get("wu-even"))
      .toEqual({
        state: "open",
        activated_at: null,
      });
  });

  it("logs and swallows reconciliation failures", async () => {
    db.prepare("DROP TABLE work_units").run();

    await expect(reconciler().reconcile()).resolves.toBeUndefined();
    expect(logs[0]).toMatchObject({
      level: "warn",
      event: "work_unit_reconcile_failed",
    });
  });
});

function reconciler(resolveSession?: WorkUnitSessionResolver): WorkUnitReconciler {
  const logger: Logger = (level, event, data) => {
    logs.push({ level, event, data });
  };
  return new WorkUnitReconciler(logger, { resolveSession });
}

function liveCodexResolution(id: string): SessionAliasResolution {
  return {
    supplied_id: id,
    mandible_session_id: null,
    console_session_id: null,
    provider_session_id: id,
    provider: "codex",
    mandible_status: null,
    console_status: null,
    last_activity: "2026-09-05T19:01:00Z",
    liveness: "live",
  };
}
