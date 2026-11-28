#!/usr/bin/env bun

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import SqliteDatabase from "../src/sqlite.ts";
import { conversationStructureCachePath } from "../src/conversations/structure-cache-path.ts";
import { userSchema } from "./sqlite-user-schema.mjs";
import { PREVIEW_SPACE_MARGIN_BYTES, assertStageFits, sqliteFamilyBytes } from "./preview-space-policy.mjs";

// Issue 24f0316 — the ledger database lives under the durable root.
const { liveDbPath } = createRequire(import.meta.url)("../cli/mandible-paths.cjs");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_SOURCE = liveDbPath();
const REQUIRED_PROJECTED_TABLES = new Set(["conversations"]);
const CONVERSATION_WINDOW_MS = 7 * DAY_MS;

export function projectDatabaseSnapshot(options) {
  const sourcePath = path.resolve(expandHome(options.source ?? DEFAULT_SOURCE));
  const outputPath = path.resolve(expandHome(options.output));
  const manifestPath = path.resolve(expandHome(options.manifest ?? `${outputPath}.manifest.json`));
  const stagingDir = options.stagingDir ? path.resolve(options.stagingDir) : path.dirname(outputPath);
  if (options.stagingDir) fs.mkdirSync(stagingDir, { recursive: true });
  const partialPath = path.join(stagingDir, `${path.basename(outputPath)}.partial-${process.pid}`);
  const partialManifestPath = path.join(stagingDir, `${path.basename(manifestPath)}.partial-${process.pid}`);
  const partialStructureCachePath = `${partialPath}.conversation-structure.db`;

  if (!fs.existsSync(sourcePath)) throw new Error(`Source database does not exist: ${sourcePath}`);
  if (!options.replace && fs.existsSync(outputPath)) {
    throw new Error(`Output already exists (pass --replace to overwrite): ${outputPath}`);
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  removeDatabaseArtifacts(partialPath);
  removeDatabaseArtifacts(conversationStructureCachePath("", partialStructureCachePath));
  removeIfExists(partialManifestPath);

  let db = null;
  const startedAt = Date.now();
  try {
    db = new SqliteDatabase(partialPath);
    db.pragma("journal_mode = OFF");
    db.pragma("synchronous = OFF");
    db.pragma("temp_store = MEMORY");
    db.pragma("foreign_keys = OFF");
    // The source schema is only ever referenced by SELECT statements inside the
    // single read transaction below. Every convergence write happens later,
    // after DETACH, against the private partial copy.
    db.prepare("ATTACH DATABASE ? AS source").run(sourcePath);
    db.exec("BEGIN DEFERRED");

    const schema = userSchema(db, "source");
    requireProjectedTables(schema.tables);
    const sourceTableNames = new Set(schema.tables.map((table) => table.name));
    const sourcePragmas = readSourcePragmas(db);
    const sourceForeignKeyViolations = normalizedForeignKeyViolations(db, "source");
    const cutoffMs = resolveCutoffMs(db, options.cutoffMs);
    const windows = {
      cutoff_ms: cutoffMs,
      conversations_after_ms: Math.max(0, cutoffMs - CONVERSATION_WINDOW_MS),
    };

    db.pragma(`page_size = ${sourcePragmas.page_size}`);
    if (sourcePragmas.application_id !== 0) db.pragma(`application_id = ${sourcePragmas.application_id}`);
    db.pragma(`user_version = ${sourcePragmas.user_version}`);

    for (const table of schema.tables) db.exec(table.sql);
    const conversationReferences = classifyConversationReferences(db);
    selectConversationProjection(db, windows, conversationReferences.pinning);
    const projectedTables = ["conversations", ...conversationReferences.owned.keys()];

    const space = estimateAndCheckSpace(db, outputPath, options);
    const boundBytes = sqliteFamilyBytes(sourcePath) + PREVIEW_SPACE_MARGIN_BYTES;
    db.pragma(`main.max_page_count = ${Math.ceil(boundBytes / sourcePragmas.page_size)}`);
    const copied = {};
    try {
      for (const table of schema.tables) {
        copied[table.name] = copyTable(db, table.name, conversationReferences.owned);
      }
    } catch (error) {
      if (error?.code === "SQLITE_FULL" && fs.statSync(partialPath).size + sourcePragmas.page_size > boundBytes) {
        throw new Error(`Projected snapshot exceeded its source-size bound: bound=${boundBytes}`);
      }
      throw error;
    }
    copySqliteSequence(db, schema.tables);

    for (const index of schema.indexes) db.exec(index.sql);
    for (const view of schema.views) db.exec(view.sql);
    for (const trigger of schema.triggers) db.exec(trigger.sql);
    db.exec("COMMIT");
    db.prepare("DETACH DATABASE source").run();

    db.close();
    db = null;
    const titleConvergence = convergeProjectedConversationTitles(partialPath, partialStructureCachePath);
    // Title convergence may rebuild the disposable source-coordinate cache.
    // A projected database does not own that cache, so never publish it with
    // the snapshot or leave it behind when a candidate succeeds.
    removeDatabaseArtifacts(conversationStructureCachePath("", partialStructureCachePath));
    db = new SqliteDatabase(partialPath);
    db.pragma("foreign_keys = ON");

    const quickCheck = db.pragma("quick_check", { simple: true });
    if (quickCheck !== "ok") throw new Error(`Projected database quick_check failed: ${quickCheck}`);
    const foreignKeyViolations = normalizedForeignKeyViolations(db, "main");
    const inheritedViolationKeys = new Set(sourceForeignKeyViolations.map((violation) => violation.signature));
    const introducedViolations = foreignKeyViolations
      .filter((violation) => !inheritedViolationKeys.has(violation.signature));
    if (introducedViolations.length > 0) {
      throw new Error(`Projected database introduced ${introducedViolations.length} foreign-key violation(s)`);
    }

    const outputCounts = readProjectedCounts(db, projectedTables);
    db.close();
    db = null;

    fsyncFile(partialPath);
    const manifest = {
      version: 1,
      kind: "mandible-projected-database",
      source: {
        path: sourcePath,
        size_bytes: fs.statSync(sourcePath).size,
        page_size: sourcePragmas.page_size,
        page_count: sourcePragmas.page_count,
        user_version: sourcePragmas.user_version,
        application_id: sourcePragmas.application_id,
      },
      projection: {
        cutoff_ms: windows.cutoff_ms,
        conversations: {
          active_after_ms: windows.conversations_after_ms,
          preserve_starred: true,
          preserve_session_overrides: true,
          preserve_declared_foreign_keys: true,
          conversation_owned_tables: [...conversationReferences.owned.keys()],
          preserve_newest_per_source_project: true,
          preserve_parent_closure: true,
          whole_conversations: true,
          title_convergence: titleConvergence,
        },
      },
      tables: {
        copied_rows: copied,
        projected_counts: outputCounts,
        complete_table_count: schema.tables.length
          - projectedTables.filter((name) => sourceTableNames.has(name)).length,
      },
      schema: {
        tables: schema.tables.length,
        indexes: schema.indexes.length,
        views: schema.views.length,
        triggers: schema.triggers.length,
      },
      safety: {
        source_transaction: "single-read-snapshot",
        integrity: "ok",
        foreign_key_violations: foreignKeyViolations.length,
        inherited_foreign_key_violations: foreignKeyViolations.length,
        introduced_foreign_key_violations: introducedViolations.length,
        space,
      },
      output: {
        path: outputPath,
        manifest_path: manifestPath,
        size_bytes: fs.statSync(partialPath).size,
      },
      duration_ms: Date.now() - startedAt,
    };

    fs.writeFileSync(partialManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    fsyncFile(partialManifestPath);
    fs.renameSync(partialPath, outputPath);
    fs.renameSync(partialManifestPath, manifestPath);
    return manifest;
  } catch (error) {
    if (db) {
      try {
        if (db.inTransaction) db.exec("ROLLBACK");
      } catch {
        // Preserve the original error.
      }
      try {
        db.close();
      } catch {
        // Preserve the original error.
      }
    }
    removeDatabaseArtifacts(partialPath);
    removeDatabaseArtifacts(conversationStructureCachePath("", partialStructureCachePath));
    removeIfExists(partialManifestPath);
    throw error;
  }
}

function convergeProjectedConversationTitles(dbPath, structureCachePath) {
  const entrypoint = fileURLToPath(new URL(
    "../src/cli/projected-conversation-convergence.ts",
    import.meta.url,
  ));
  if (!fs.existsSync(entrypoint)) {
    throw new Error(`Projected conversation convergence entrypoint does not exist: ${entrypoint}`);
  }
  const result = spawnSync(process.execPath, [entrypoint, "--db", dbPath, "--json"], {
    cwd: path.dirname(fileURLToPath(import.meta.url)),
    encoding: "utf8",
    env: {
      ...process.env,
      MANDIBLE_CONVERSATION_STRUCTURE_DB: structureCachePath,
    },
  });
  if (result.status !== 0) {
    throw new Error(
      `Projected conversation convergence failed: ${result.stderr.trim() || `exit ${result.status}`}`,
    );
  }
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(
      `Projected conversation convergence returned invalid JSON: ${error instanceof Error ? error.message : error}`,
    );
  }
}

function requireProjectedTables(tables) {
  const names = new Set(tables.map((table) => table.name));
  const missing = [...REQUIRED_PROJECTED_TABLES].filter((name) => !names.has(name));
  if (missing.length > 0) {
    throw new Error(`Source database is missing projected table(s): ${missing.join(", ")}`);
  }
}

function readSourcePragmas(db) {
  return {
    page_size: Number(db.pragma("source.page_size", { simple: true })),
    page_count: Number(db.pragma("source.page_count", { simple: true })),
    user_version: Number(db.pragma("source.user_version", { simple: true })),
    application_id: Number(db.pragma("source.application_id", { simple: true })),
  };
}

function resolveCutoffMs(db, explicit) {
  if (explicit !== undefined && explicit !== null) return explicit;
  return Number(db.prepare("SELECT MAX(source_mtime) AS cutoff_ms FROM source.conversations").get().cutoff_ms ?? 0);
}

function selectConversationProjection(db, windows, pinningReferences) {
  db.exec("CREATE TEMP TABLE selected_conversation_ids (id TEXT PRIMARY KEY)");
  const insert = db.prepare(
    `INSERT OR IGNORE INTO selected_conversation_ids(id)
     SELECT id FROM source.conversations WHERE source_mtime >= @conversations_after_ms OR starred = 1`,
  );
  insert.run(windows);

  db.prepare(
    `INSERT OR IGNORE INTO selected_conversation_ids(id)
     SELECT c.id
       FROM source.conversations c
       JOIN source.sessions s ON s.conversation_id = c.id
      WHERE s.status = 'active'
         OR COALESCE(s.pinned, 0) = 1
         OR COALESCE(unixepoch(s.updated_at) * 1000, 0) >= @conversations_after_ms`,
  ).run(windows);

  db.prepare(
    `INSERT OR IGNORE INTO selected_conversation_ids(id)
     SELECT id
       FROM (
         SELECT id,
                ROW_NUMBER() OVER (
                  PARTITION BY source, COALESCE(project_path, '')
                  ORDER BY source_mtime DESC, id DESC
                ) AS rank
           FROM source.conversations
       )
      WHERE rank = 1`,
  ).run();

  for (const reference of pinningReferences) {
    db.exec(
      `INSERT OR IGNORE INTO selected_conversation_ids(id)
       SELECT DISTINCT c.id
         FROM source.${quoteIdentifier(reference.table)} r
         JOIN source.conversations c ON c.id = r.${quoteIdentifier(reference.column)}
        WHERE r.${quoteIdentifier(reference.column)} IS NOT NULL`,
    );
  }

  const addParents = db.prepare(
    `INSERT OR IGNORE INTO selected_conversation_ids(id)
     SELECT parent.id
       FROM source.conversations child
       JOIN selected_conversation_ids selected ON selected.id = child.id
       JOIN source.conversations parent ON parent.id = child.parent_conversation_id`,
  );
  while (addParents.run().changes > 0) {
    // Reach the complete transitive parent closure.
  }
}

/**
 * A table that references a conversation (directly or through another such
 * table) with ON DELETE CASCADE is owned by that conversation: its rows follow
 * the conversation selection. Any other declared reference pins the referenced
 * conversation into the selection. Parent links are closed separately.
 */
function classifyConversationReferences(db) {
  const tables = db.prepare(
    `SELECT name FROM source.sqlite_master
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
      ORDER BY name`,
  ).all().map(({ name }) => name);
  const foreignKeys = new Map(tables.map((name) => [name, groupForeignKeys(db, name)]));
  const owned = new Map();
  for (let grew = true; grew;) {
    grew = false;
    for (const [name, keys] of foreignKeys) {
      if (name === "conversations" || owned.has(name)) continue;
      const cascading = keys.filter((key) => key.onDelete === "CASCADE"
        && (key.parent === "conversations" || owned.has(key.parent)));
      const composite = cascading.find((key) => key.composite);
      if (composite) throw new Error(`Cannot project composite foreign key on ${name} referencing ${composite.parent}`);
      if (cascading.length > 0) {
        owned.set(name, cascading);
        grew = true;
      }
    }
  }
  const pinning = [];
  for (const [name, keys] of foreignKeys) {
    if (name === "conversations" || owned.has(name)) continue;
    for (const key of keys) {
      if (key.composite && (key.parent === "conversations" || owned.has(key.parent))) {
        throw new Error(`Cannot project composite foreign key on ${name} referencing ${key.parent}`);
      }
      if (key.parent === "conversations") pinning.push({ table: name, column: key.column });
      else if (owned.has(key.parent)) {
        throw new Error(`Cannot project ${name}.${key.column}: it references conversation-owned table ${key.parent} without ON DELETE CASCADE`);
      }
    }
  }
  return { owned, pinning };
}

function groupForeignKeys(db, tableName) {
  const byId = new Map();
  for (const row of db.pragma(`source.foreign_key_list(${quoteIdentifier(tableName)})`)) {
    byId.set(row.id, [...(byId.get(row.id) ?? []), row]);
  }
  return [...byId.values()].map(([row, ...rest]) => ({
    column: row.from, parent: row.table, parentColumn: row.to ?? "rowid", onDelete: row.on_delete, composite: rest.length > 0,
  }));
}

function ownedRowPredicate(owned, tableName, alias) {
  return owned.get(tableName).map((key) => {
    const column = `${alias}.${quoteIdentifier(key.column)}`;
    if (key.parent === "conversations") {
      return `(${column} IS NULL OR ${column} IN (SELECT id FROM selected_conversation_ids))`;
    }
    const parentAlias = `${alias}_p`;
    return `(${column} IS NULL OR ${column} IN (SELECT ${parentAlias}.${quoteIdentifier(key.parentColumn)}
      FROM source.${quoteIdentifier(key.parent)} ${parentAlias}
      WHERE ${ownedRowPredicate(owned, key.parent, parentAlias)}))`;
  }).join(" AND ");
}

function estimateAndCheckSpace(db, outputPath, options = {}) {
  let canonicalPhysicalBytes;
  try {
    canonicalPhysicalBytes = Number(db.prepare(
      `SELECT COALESCE(SUM(pgsize), 0) AS bytes
         FROM dbstat('source') stats
         LEFT JOIN source.sqlite_master objects ON objects.name = stats.name
        WHERE stats.aggregate = TRUE
          AND stats.name NOT LIKE 'sqlite_%'
          AND COALESCE(objects.tbl_name, stats.name)
              != 'conversations'`,
    ).get().bytes);
  } catch {
    canonicalPhysicalBytes = fs.statSync(db.prepare("PRAGMA source.database_list").all()
      .find((row) => row.name === "source").file).size;
  }
  return {
    ...assertStageFits({
      stage: "projected snapshot",
      directory: path.dirname(outputPath),
      requiredBytes: Math.ceil(canonicalPhysicalBytes + PREVIEW_SPACE_MARGIN_BYTES),
      floorBytes: options.freeSpaceFloorBytes,
    }),
    canonical_physical_bytes: canonicalPhysicalBytes,
  };
}

function copyTable(db, tableName, owned) {
  const columns = visibleColumns(db, tableName);
  const columnList = columns.map((column) => quoteIdentifier(column.name)).join(", ");
  const target = quoteIdentifier(tableName);
  let sql = `INSERT INTO ${target} (${columnList}) SELECT ${columnList} FROM source.${target} AS r`;

  if (owned.has(tableName)) sql += ` WHERE ${ownedRowPredicate(owned, tableName, "r")}`;
  if (tableName === "conversations") {
    sql += ` WHERE id IN (SELECT id FROM selected_conversation_ids)
             ORDER BY source_mtime, id`;
  } else {
    const primaryKey = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk);
    if (primaryKey.length > 0) {
      sql += ` ORDER BY ${primaryKey.map((column) => quoteIdentifier(column.name)).join(", ")}`;
    }
  }

  const statement = db.prepare(sql);
  return statement.run().changes;
}

function visibleColumns(db, tableName) {
  return db.pragma(`source.table_xinfo(${quoteIdentifier(tableName)})`)
    .filter((column) => Number(column.hidden ?? 0) === 0);
}

function copySqliteSequence(db, tables) {
  const hasSequence = db.prepare(
    "SELECT 1 AS present FROM source.sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'",
  ).get();
  if (!hasSequence) return;
  const tableNames = new Set(tables.map((table) => table.name));
  const rows = db.prepare("SELECT name, seq FROM source.sqlite_sequence ORDER BY name").all();
  const insert = db.prepare("INSERT OR REPLACE INTO sqlite_sequence(name, seq) VALUES (?, ?)");
  for (const row of rows) {
    if (tableNames.has(row.name)) insert.run(row.name, row.seq);
  }
}

function readProjectedCounts(db, tables) {
  return Object.fromEntries(tables.map((name) => [
    name,
    Number(db.prepare(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(name)}`).get().count),
  ]));
}

function normalizedForeignKeyViolations(db, schemaName) {
  const violations = db.pragma(`${schemaName}.foreign_key_check`);
  return violations.map((violation) => {
    const columns = db.pragma(`${schemaName}.table_info(${quoteIdentifier(violation.table)})`);
    const primaryKey = columns.filter((column) => Number(column.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk));
    let identity;
    if (primaryKey.length > 0) {
      const selected = primaryKey.map((column) => quoteIdentifier(column.name)).join(", ");
      identity = db.prepare(
        `SELECT ${selected} FROM ${schemaName}.${quoteIdentifier(violation.table)} WHERE rowid = ?`,
      ).get(violation.rowid) ?? { rowid: violation.rowid };
    } else {
      identity = { rowid: violation.rowid };
    }
    const normalized = {
      table: violation.table,
      parent: violation.parent,
      fkid: Number(violation.fkid),
      identity,
    };
    return { ...normalized, signature: JSON.stringify(normalized) };
  });
}

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function fsyncFile(filePath) {
  const fd = fs.openSync(filePath, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function removeIfExists(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if (!error || error.code !== "ENOENT") throw error;
  }
}

function removeDatabaseArtifacts(dbPath) {
  for (const candidate of [dbPath, `${dbPath}-journal`, `${dbPath}-wal`, `${dbPath}-shm`]) {
    removeIfExists(candidate);
  }
}

function expandHome(value) {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

function parseArgs(argv) {
  const options = {
    cutoffMs: null,
    help: false,
    json: false,
    manifest: null,
    output: null,
    replace: false,
    source: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--free-space-floor-bytes":
        options.freeSpaceFloorBytes = Number(requireValue(argv, ++index, arg));
        if (!Number.isSafeInteger(options.freeSpaceFloorBytes) || options.freeSpaceFloorBytes < 0) throw new Error(`Invalid ${arg} value`);
        break;
      case "--staging-dir": options.stagingDir = requireValue(argv, ++index, arg); break;
      case "--source":
        options.source = requireValue(argv, ++index, arg);
        break;
      case "--output":
        options.output = requireValue(argv, ++index, arg);
        break;
      case "--manifest":
        options.manifest = requireValue(argv, ++index, arg);
        break;
      case "--cutoff-ms":
        options.cutoffMs = Number(requireValue(argv, ++index, arg));
        if (!Number.isSafeInteger(options.cutoffMs) || options.cutoffMs < 0) {
          throw new Error(`Invalid --cutoff-ms value: ${argv[index]}`);
        }
        break;
      case "--replace":
        options.replace = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!options.help && !options.output) throw new Error("--output is required");
  return options;
}

function requireValue(argv, index, flag) {
  const value = argv[index];
  if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
  return value;
}

function printUsage() {
  console.log(`Usage: bun scripts/project-db-snapshot.mjs --output PATH [options]

Create a deterministic compact Mandible database projection.

Options:
  --source PATH       Source database. Defaults to ~/.mandible/mandible.db.
  --output PATH       Final projected database path (required).
  --manifest PATH     Projection manifest path. Defaults to OUTPUT.manifest.json.
  --cutoff-ms VALUE   Explicit projection cutoff. Defaults to the source's newest log/conversation time.
  --replace           Atomically replace an existing output and manifest.
  --free-space-floor-bytes BYTES
                      Free space the volume must keep. Defaults to the preview space policy floor.
  --json              Print the manifest as JSON.
  -h, --help          Show this help.
`);
}

async function cli() {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      printUsage();
      return;
    }
    const result = projectDatabaseSnapshot(options);
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`Projected database: ${result.output.path}`);
      console.log(`Manifest: ${result.output.manifest_path}`);
      console.log(`Size: ${result.output.size_bytes} bytes`);
      console.log(`Cutoff: ${result.projection.cutoff_ms}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`project-db-snapshot failed: ${message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await cli();
}
