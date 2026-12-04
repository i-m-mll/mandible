import type { Db } from "./db.js";
import type { Migration } from "./db-migrations.js";
import { normalizeTagSpelling, parseTag } from "./tags/tag.js";

/**
 * The v281 migration of issue 0887119, which moved issue labels into the tag
 * store. It names the retired `ledger_labels` table, `label.updated` event and
 * `label_add`/`label_rm` request actions, and is deleted when the schema floor
 * passes v281.
 */

const REQUEST_ACTIONS = "CREATE TABLE request_actions (\n        id TEXT PRIMARY KEY,\n        request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE,\n        ordinal INTEGER NOT NULL,\n        kind TEXT NOT NULL CHECK(kind IN ('comment_add','issue_close','issue_keep_open','worker_status_set','tag_add','tag_rm','checkpoint_add','link_add','briefing_group_promote','preview_teardown')),\n        target_issue_ref TEXT NOT NULL,\n        payload TEXT NOT NULL,\n        state TEXT NOT NULL DEFAULT 'staged' CHECK(state IN ('staged','applied','failed','vetoed','skipped_stale','skipped_held')),\n        target_digest TEXT,\n        staged_at INTEGER NOT NULL,\n        updated_at INTEGER NOT NULL,\n        applied_at INTEGER,\n        outcome_detail TEXT,\n        replacement_action_id TEXT REFERENCES request_actions(id) ON DELETE RESTRICT,\n        request_origin_json TEXT\n    CHECK(request_origin_json IS NULL OR (json_valid(request_origin_json) AND json_type(request_origin_json) = 'object'))\n      )";

const REQUEST_ACTION_COLUMNS = [
  "id", "request_id", "ordinal", "kind", "target_issue_ref", "payload", "state", "target_digest",
  "staged_at", "updated_at", "applied_at", "outcome_detail", "replacement_action_id", "request_origin_json",
];

/**
 * A label as a tag value, and whether it may stay live: a label the tag
 * grammar refuses, or that is a value of a closed field, is carried soft-deleted
 * under its normalized spelling so its history survives.
 */
function labelTag(label: string, aliases: ReadonlyMap<string, string>): { tag: string; live: boolean } {
  const parsed = parseTag(label);
  if (!parsed.ok) return { tag: normalizeTagSpelling(label), live: false };
  return { tag: aliases.get(parsed.value) ?? parsed.value, live: true };
}

function copyLabels(db: Db, aliases: ReadonlyMap<string, string>, now: number): void {
  const rows = db.prepare("SELECT issue_id, label, source, created_at, deleted_at FROM ledger_labels ORDER BY issue_id, created_at")
    .all() as Array<{ issue_id: string; label: string; source: string; created_at: number; deleted_at: number | null }>;
  const insert = db.prepare(
    `INSERT INTO entity_tags (entity_kind, entity_id, tag, source, created_at, deleted_at)
     VALUES ('issue', ?, ?, ?, ?, ?)
     ON CONFLICT(entity_kind, entity_id, tag) DO UPDATE SET
       created_at = MIN(entity_tags.created_at, excluded.created_at),
       source = CASE WHEN excluded.created_at < entity_tags.created_at THEN excluded.source ELSE entity_tags.source END,
       deleted_at = CASE
         WHEN entity_tags.deleted_at IS NULL OR excluded.deleted_at IS NULL THEN NULL
         ELSE MAX(entity_tags.deleted_at, excluded.deleted_at)
       END`,
  );
  for (const row of rows) {
    const { tag, live } = labelTag(row.label, aliases);
    insert.run(row.issue_id, tag, row.source, row.created_at, live ? row.deleted_at : row.deleted_at ?? now);
  }
}

function rewriteLabelEvents(db: Db, aliases: ReadonlyMap<string, string>): void {
  const events = db.prepare("SELECT id, entity_id, payload_json FROM ledger_events WHERE event_type = 'label.updated'")
    .all() as Array<{ id: string; entity_id: string; payload_json: string }>;
  const update = db.prepare("UPDATE ledger_events SET event_type = 'tag.updated', payload_json = ? WHERE id = ?");
  for (const event of events) {
    const payload = JSON.parse(event.payload_json) as { label?: unknown; present?: unknown };
    const label = typeof payload.label === "string" ? payload.label : "";
    update.run(JSON.stringify({
      entity_kind: "issue",
      entity_id: event.entity_id,
      tag: labelTag(label, aliases).tag,
      present: payload.present === true,
    }), event.id);
  }
}

function rewriteTagActionPayloads(db: Db, aliases: ReadonlyMap<string, string>): void {
  const actions = db.prepare("SELECT id, payload FROM request_actions WHERE kind IN ('tag_add', 'tag_rm')")
    .all() as Array<{ id: string; payload: string }>;
  const update = db.prepare("UPDATE request_actions SET payload = ? WHERE id = ?");
  for (const action of actions) {
    const payload = JSON.parse(action.payload) as { label?: unknown };
    const label = typeof payload.label === "string" ? payload.label : "";
    update.run(JSON.stringify({ tag: labelTag(label, aliases).tag }), action.id);
  }
}

/** A stored issue predicate or filter chip with `label` renamed to `tag`, recursively. */
function renameLabelPredicates(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(renameLabelPredicates);
  if (!value || typeof value !== "object") return value;
  const record = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, renameLabelPredicates(child)]));
  if (record.type === "label") record.type = "tag";
  if (record.field === "label") record.field = "tag";
  return record;
}

/** Space board columns persist filter chips and the predicate derived from them. */
function rewriteSpacePredicates(db: Db): void {
  const spaces = db.prepare("SELECT id, metadata_json FROM spaces WHERE json_type(metadata_json, '$.spacesBoard.columns') = 'array'")
    .all() as Array<{ id: string; metadata_json: string }>;
  const update = db.prepare("UPDATE spaces SET metadata_json = ? WHERE id = ?");
  for (const space of spaces) {
    const metadata = JSON.parse(space.metadata_json) as { spacesBoard: { columns: unknown[] } };
    metadata.spacesBoard.columns = metadata.spacesBoard.columns.map(renameLabelPredicates) as unknown[];
    const next = JSON.stringify(metadata);
    if (next !== JSON.stringify(JSON.parse(space.metadata_json))) update.run(next, space.id);
  }
}

function moveLabelsToTags(db: Db): void {
  const aliases = new Map((db.prepare("SELECT alias, tag FROM tag_aliases").all() as Array<{ alias: string; tag: string }>)
    .map((row) => [row.alias, row.tag]));
  const now = Date.now();
  copyLabels(db, aliases, now);
  rewriteLabelEvents(db, aliases);
  rewriteTagActionPayloads(db, aliases);
  rewriteSpacePredicates(db);
  db.exec("DROP TABLE ledger_labels");
}

/**
 * Request lifecycle events hash a snapshot of the request's actions, so
 * rewriting a recorded `label_add`/`label_rm` would make those digests stop
 * matching the live request. Refuse rather than break them.
 */
function refuseSnapshottedLabelActions(db: Db): void {
  const rows = db.prepare(
    `SELECT DISTINCT a.request_id FROM request_actions__v280 a
      WHERE a.kind IN ('label_add', 'label_rm')
        AND EXISTS (SELECT 1 FROM request_lifecycle_events e WHERE e.request_id = a.request_id)
      ORDER BY a.request_id`,
  ).all() as Array<{ request_id: string }>;
  if (rows.length === 0) return;
  throw new Error(
    `Migration v281 (issue labels to tags) refused: requests ${rows.map((row) => row.request_id.slice(0, 7)).join(", ")} `
    + "record label_add/label_rm actions that their lifecycle snapshot digests cover, and rewriting them to tag actions "
    + "would break those digests. Nothing was migrated.",
  );
}

export const ISSUE_TAG_MIGRATIONS: readonly Migration[] = [
  {
    version: 281,
    name: "issue_labels_to_tags",
    backup: "issue-labels-to-tags",
    requires_foreign_keys_off: true,
    statements: [
      "DROP INDEX idx_ledger_events_issue_label",
      "ALTER TABLE request_actions RENAME TO request_actions__v280",
      REQUEST_ACTIONS,
      `INSERT INTO request_actions (rowid, ${REQUEST_ACTION_COLUMNS.join(", ")})
       SELECT rowid, ${REQUEST_ACTION_COLUMNS.map((column) => column === "kind"
         ? "CASE kind WHEN 'label_add' THEN 'tag_add' WHEN 'label_rm' THEN 'tag_rm' ELSE kind END"
         : column).join(", ")}
         FROM request_actions__v280`,
    ],
    apply(db) {
      refuseSnapshottedLabelActions(db);
      db.exec("DROP TABLE request_actions__v280");
      db.exec("CREATE INDEX idx_request_actions_request_ordinal\n        ON request_actions(request_id, ordinal)");
      db.exec("CREATE INDEX idx_request_actions_state\n        ON request_actions(state, request_id)");
      moveLabelsToTags(db);
      db.exec(`CREATE INDEX idx_ledger_events_issue_tag
    ON ledger_events(json_extract(payload_json, '$.tag'), entity_id, occurred_at, observed_at)
    WHERE entity_type = 'issue' AND event_type = 'tag.updated'`);
    },
  },
];
