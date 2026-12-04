// @vitest-environment node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import SqliteDatabase from "../src/sqlite.js";
import { openOperationalLogStore } from "../src/operational-log-db.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";

it("preserves operational records across bookkeeping retirement and readonly export", () => {
  const dir = fs.mkdtempSync(path.join(testRuntimeRoot, "operational-export-"));
  const canonicalPath = path.join(dir, "mandible.db");
  let store = openOperationalLogStore(canonicalPath)!;
  try {
    const insert = store.db.prepare("INSERT INTO daemon_log (id, ts, level, event) VALUES (?, ?, 'info', ?)");
    insert.run("other", 1, "other_event");
    insert.run("selected", 2, "selected_event");
    store.db.exec("CREATE TABLE operational_log_copy_state (source_path TEXT PRIMARY KEY, copied_rows INTEGER NOT NULL)");
    store.db.prepare("INSERT INTO operational_log_copy_state VALUES (?, ?)").run(canonicalPath, 2);
    const records = store.db.prepare("SELECT * FROM daemon_log ORDER BY id").all();
    const output = execFileSync(process.execPath, [
      "src/cli/operational-logs.ts", "export", "--canonical-db", canonicalPath,
      "--log-db", store.dbPath, "--event", "selected_event",
    ], { encoding: "utf8", timeout: 10_000 });
    expect(output.trim().split("\n").map(line => JSON.parse(line).id)).toEqual(["selected"]);
    expect(store.db.prepare("SELECT COUNT(*) AS count FROM daemon_log").get()).toEqual({ count: 2 });
    expect(store.db.prepare("SELECT copied_rows FROM operational_log_copy_state").get()).toEqual({ copied_rows: 2 });
    store.close();
    store = openOperationalLogStore(canonicalPath)!;
    expect(store.db.prepare("SELECT * FROM daemon_log ORDER BY id").all()).toEqual(records);
    expect(store.db.prepare("SELECT name FROM sqlite_master WHERE name = 'operational_log_copy_state'").get()).toBeUndefined();
    expect(fs.existsSync(canonicalPath)).toBe(false);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("opens a store created before the request rename", () => {
  const dir = fs.mkdtempSync(path.join(testRuntimeRoot, "operational-legacy-"));
  const logPath = path.join(dir, "operational-logs.db");
  const legacy = new SqliteDatabase(logPath);
  legacy.exec(`
    CREATE TABLE daemon_log (
      id TEXT PRIMARY KEY, ts INTEGER NOT NULL, level TEXT NOT NULL, event TEXT NOT NULL,
      subsystem TEXT NOT NULL DEFAULT 'daemon', fields_json TEXT NOT NULL DEFAULT '{}',
      issue_id TEXT, auth_request_id TEXT, artifact_id TEXT, session_id TEXT, repo_id TEXT
    );
    CREATE INDEX idx_daemon_log_auth_request
      ON daemon_log(auth_request_id, ts DESC) WHERE auth_request_id IS NOT NULL;
    INSERT INTO daemon_log (id, ts, level, event, auth_request_id) VALUES ('old', 1, 'info', 'old_event', 'r1');
  `);
  legacy.close();
  const store = openOperationalLogStore(path.join(dir, "mandible.db"), { dbPath: logPath })!;
  try {
    store.db.prepare("INSERT INTO daemon_log (id, ts, level, event, request_id) VALUES ('new', 2, 'info', 'new_event', 'r2')").run();
    expect(store.db.prepare("SELECT id, request_id FROM daemon_log ORDER BY ts").all()).toEqual([
      { id: "old", request_id: "r1" },
      { id: "new", request_id: "r2" },
    ]);
    expect(store.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'idx_daemon_log_%request'").all())
      .toEqual([{ name: "idx_daemon_log_request" }]);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
