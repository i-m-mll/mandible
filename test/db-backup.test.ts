/** @vitest-environment node */
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import SqliteDatabase from "../src/sqlite.ts";
import { runStorageSlice } from "../scripts/storage-pass.mjs";
import { ledgerBackupStorage } from "../scripts/ledger-backup-retention.mjs";

const DAY = 24 * 60 * 60 * 1000;
const open: SqliteDatabase[] = [];
afterEach(() => { while (open.length) open.pop()!.close(); });

/** A private ledger whose last row is only in the WAL; the writer stays open so nothing checkpoints it away. */
function ledger() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-db-backup-"));
  const db = path.join(home, "mandible.db");
  const writer = new SqliteDatabase(db);
  open.push(writer);
  writer.pragma("journal_mode = WAL");
  writer.exec("create table note(body text)");
  writer.prepare("insert into note values (?)").run("checkpointed");
  writer.pragma("wal_checkpoint(TRUNCATE)");
  writer.prepare("insert into note values (?)").run("in-wal");
  return { home, db };
}

function dbCommand({ home, db }: { home: string; db: string }, ...args: string[]) {
  return spawnSync(process.execPath, ["src/cli/db-read.ts", ...args], {
    encoding: "utf8", timeout: 30_000, env: { ...process.env, HOME: home, MANDIBLE_HOME: home, MANDIBLE_DB: db },
  });
}

function backup(setup: { home: string; db: string }, label: string) {
  return dbCommand(setup, "backup", label, "--json");
}

describe("mandible db backup", () => {
  it("copies the WAL into a compressed backup that unpacks to a database, and that the storage pass keeps for a week and then removes", async () => {
    const setup = ledger();
    expect(fs.statSync(`${setup.db}-wal`).size).toBeGreaterThan(0);
    const run = backup(setup, "label-dedup");
    expect(run.status, run.stderr).toBe(0);
    const result = JSON.parse(run.stdout) as { file: string; taken_at: string; removed_after: string };
    expect(path.dirname(result.file)).toBe(path.join(setup.home, "backups"));

    const unpacked = path.join(setup.home, "unpacked.db");
    const unpack = dbCommand(setup, "unpack", result.file, unpacked);
    expect(unpack.status, unpack.stderr).toBe(0);
    expect(dbCommand(setup, "unpack", result.file, unpacked).status).not.toBe(0);
    const copy = new SqliteDatabase(unpacked, { readonly: true });
    open.push(copy);
    expect(copy.prepare("select body from note order by rowid").all()).toEqual([{ body: "checkpointed" }, { body: "in-wal" }]);
    copy.close();
    open.pop();

    const takenAt = Date.parse(result.taken_at);
    expect(Date.parse(result.removed_after) - takenAt).toBe(7 * DAY);
    const pass = async (now: number) => (await runStorageSlice(
      [ledgerBackupStorage(path.dirname(result.file), { apply: true, now: () => now })], { until: Infinity },
    )).rows.map(({ file, action }: { file: string; action: string }) => [file, action]);
    expect(await pass(takenAt + 6 * DAY)).toEqual([[result.file, "retain"]]);
    expect(await pass(takenAt + 8 * DAY)).toEqual([[result.file, "disposed"]]);
    expect(fs.existsSync(result.file)).toBe(false);
  });

  it("with --output, replaces the file at the path with an uncompressed copy including the WAL, retaining nothing", () => {
    const setup = ledger();
    const output = path.join(setup.home, "export", "mandible.db");
    fs.mkdirSync(path.dirname(output));
    fs.writeFileSync(output, "previous export");
    const run = dbCommand(setup, "backup", "--output", output, "--json");
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout).file).toBe(output);
    const copy = new SqliteDatabase(output, { readonly: true });
    open.push(copy);
    expect(copy.prepare("select body from note order by rowid").all()).toEqual([{ body: "checkpointed" }, { body: "in-wal" }]);
    expect(fs.readdirSync(path.dirname(output))).toEqual(["mandible.db"]);
    expect(fs.existsSync(path.join(setup.home, "backups"))).toBe(false);
  });

  it("with --output into a missing directory, fails with a message and writes nothing", () => {
    const setup = ledger();
    const run = dbCommand(setup, "backup", "--output", path.join(setup.home, "missing", "mandible.db"));
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/^Error: .*missing/m);
    expect(fs.existsSync(path.join(setup.home, "missing"))).toBe(false);
  });

  it("refuses a label that is not lowercase hyphenated words, writing nothing", () => {
    const setup = ledger();
    for (const label of ["../escape", "Label", "two words", "trailing-"]) {
      const run = backup(setup, label);
      expect(run.status).not.toBe(0);
    }
    expect(fs.existsSync(path.join(setup.home, "backups"))).toBe(false);
  });
});
