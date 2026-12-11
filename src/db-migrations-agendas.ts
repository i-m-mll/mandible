import { randomUUID } from "node:crypto";
import type { Db } from "./db.js";
import type { Migration } from "./db-migrations.js";
import { AGENDA_SCHEMA, immutable } from "./agenda/schema.js";

/** The v287 shapes, frozen: session overview items keyed on the provider session, and their review round owner. */
const V287 = {
  items: `CREATE TABLE session_overview_items (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL CHECK(provider IN ('claude', 'codex', 'antigravity')),
    provider_session_id TEXT NOT NULL CHECK(provider_session_id != ''),
    ordinal INTEGER NOT NULL CHECK(ordinal > 0),
    kind TEXT NOT NULL CHECK(kind IN ('ask', 'wait', 'note')),
    title TEXT NOT NULL CHECK(trim(title) != ''),
    body TEXT NOT NULL,
    author_agent_ref TEXT NOT NULL CHECK(author_agent_ref != ''),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER,
    outcome TEXT,
    closed_by_kind TEXT CHECK(closed_by_kind IN ('agent', 'user')),
    closed_by_agent_ref TEXT,
    UNIQUE(provider, provider_session_id, ordinal),
    CHECK((closed_at IS NULL AND outcome IS NULL AND closed_by_kind IS NULL AND closed_by_agent_ref IS NULL)
      OR (closed_at IS NOT NULL AND outcome IS NOT NULL AND trim(outcome) != ''
        AND ((closed_by_kind = 'agent' AND closed_by_agent_ref IS NOT NULL AND closed_by_agent_ref != '')
          OR (closed_by_kind = 'user' AND closed_by_agent_ref IS NULL))))
  )`,
  reviewRounds: (name: string) => `CREATE TABLE ${name} (
    id TEXT NOT NULL PRIMARY KEY,
    owner_kind TEXT NOT NULL CHECK(owner_kind IN ('briefing', 'request_revision', 'standing_document', 'overview_item')),
    briefing_round_id TEXT UNIQUE REFERENCES briefing_rounds(id) ON DELETE RESTRICT,
    request_id TEXT REFERENCES requests(id) ON DELETE RESTRICT,
    standing_document_key TEXT,
    overview_item_id TEXT REFERENCES session_overview_items(id) ON DELETE RESTRICT,
    CHECK((owner_kind = 'briefing' AND briefing_round_id IS id AND request_id IS NULL AND standing_document_key IS NULL
        AND overview_item_id IS NULL)
      OR (owner_kind = 'request_revision' AND briefing_round_id IS NULL AND request_id IS NOT NULL AND standing_document_key IS NULL
        AND overview_item_id IS NULL)
      OR (owner_kind = 'standing_document' AND briefing_round_id IS NULL AND request_id IS NULL
        AND standing_document_key IS NOT NULL AND standing_document_key != '' AND overview_item_id IS NULL)
      OR (owner_kind = 'overview_item' AND briefing_round_id IS NULL AND request_id IS NULL AND standing_document_key IS NULL
        AND overview_item_id IS NOT NULL))
  )`,
  /** An answer without a briefing belongs to a request narrative's or an overview item's text binding. */
  responseBindingOwner: `CREATE TRIGGER review_response_binding_owner
    BEFORE INSERT ON briefing_response_events
    WHEN NEW.briefing_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM review_document_bindings b JOIN review_rounds r ON r.id = b.round_id
        WHERE b.id = NEW.document_binding_id AND r.id = NEW.round_id
          AND ((r.owner_kind = 'request_revision' AND json_extract(b.source_json, '$.kind') = 'request_narrative')
            OR (r.owner_kind = 'overview_item' AND json_extract(b.source_json, '$.kind') = 'overview_item_text'))
          AND substr(NEW.directive_instance_id, 1, length(b.id) + 1) = b.id || ':'
    ) BEGIN
      SELECT RAISE(ABORT, 'Response requires a request narrative or overview item binding');
    END`,
  reviewRoundObjects: [
    "CREATE TRIGGER review_rounds_immutable_update\n      BEFORE UPDATE ON review_rounds BEGIN\n        SELECT RAISE(ABORT, 'Review round bindings are immutable');\n      END",
    "CREATE TRIGGER review_rounds_immutable_delete\n      BEFORE DELETE ON review_rounds BEGIN\n        SELECT RAISE(ABORT, 'Review round bindings are immutable');\n      END",
    "CREATE INDEX idx_review_rounds_request ON review_rounds(request_id)",
    "CREATE INDEX idx_review_rounds_standing_document ON review_rounds(standing_document_key) WHERE standing_document_key IS NOT NULL",
    "CREATE INDEX idx_review_rounds_overview_item ON review_rounds(overview_item_id) WHERE overview_item_id IS NOT NULL",
  ],
} as const;

/** The v295 agenda item shape, frozen: every item authored by an agent, and no pin. */
const V295_AGENDA_ITEMS = `CREATE TABLE agenda_items (
    id TEXT PRIMARY KEY,
    agenda_id TEXT NOT NULL REFERENCES agendas(id) ON DELETE RESTRICT,
    ordinal INTEGER NOT NULL CHECK(ordinal > 0),
    kind TEXT NOT NULL CHECK(kind IN ('ask', 'wait', 'note', 'rule')),
    title TEXT NOT NULL CHECK(trim(title) != ''),
    body TEXT NOT NULL,
    author_agent_ref TEXT NOT NULL CHECK(author_agent_ref != ''),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER,
    outcome TEXT,
    closed_by_kind TEXT CHECK(closed_by_kind IN ('agent', 'user')),
    closed_by_agent_ref TEXT,
    UNIQUE(agenda_id, ordinal),
    CHECK((closed_at IS NULL AND outcome IS NULL AND closed_by_kind IS NULL AND closed_by_agent_ref IS NULL)
      OR (closed_at IS NOT NULL AND outcome IS NOT NULL AND trim(outcome) != ''
        AND ((closed_by_kind = 'agent' AND closed_by_agent_ref IS NOT NULL AND closed_by_agent_ref != '')
          OR (closed_by_kind = 'user' AND closed_by_agent_ref IS NULL))))
  )`;

const REVIEW_ROUNDS_COLUMNS = "id, owner_kind, briefing_round_id, request_id, standing_document_key";
const ITEM_COLUMNS = `ordinal, kind, title, body, author_agent_ref, created_at, updated_at, closed_at, outcome, closed_by_kind,
  closed_by_agent_ref`;

/** The overview items of v287, keyed on their provider session. */
export const SESSION_OVERVIEW_ITEMS_MIGRATION: Migration = {
  version: 287,
  name: "session_overview_items",
  backup: true,
  requires_foreign_keys_off: true,
  statements: [
    V287.items,
    // Widening the owner CHECK rebuilds review_rounds; its dependents reference it by name.
    "PRAGMA legacy_alter_table = ON",
    V287.reviewRounds("review_rounds__v287"),
    `INSERT INTO review_rounds__v287 (${REVIEW_ROUNDS_COLUMNS}) SELECT ${REVIEW_ROUNDS_COLUMNS} FROM review_rounds`,
    "DROP TABLE review_rounds",
    "ALTER TABLE review_rounds__v287 RENAME TO review_rounds",
    ...V287.reviewRoundObjects,
    "PRAGMA legacy_alter_table = OFF",
    "DROP TRIGGER review_response_binding_owner",
    V287.responseBindingOwner,
  ],
};

/**
 * Gives each session that has overview items one agenda, attached since its
 * first item and numbered on from its last, and moves the items onto it with
 * their ids, so their review rounds and submissions stay theirs.
 */
function moveItemsOntoAgendas(db: Db): void {
  const sessions = db.prepare(`SELECT provider, provider_session_id, MIN(created_at) AS since, MAX(ordinal) AS last_ordinal
    FROM session_overview_items GROUP BY provider, provider_session_id ORDER BY since, provider, provider_session_id`)
    .all() as Array<{ provider: string; provider_session_id: string; since: number; last_ordinal: number }>;
  const agenda = db.prepare("INSERT INTO agendas (id, name, last_ordinal, created_at) VALUES (?, NULL, ?, ?)");
  const attach = db.prepare("INSERT INTO agenda_attachments (provider, provider_session_id, agenda_id, since) VALUES (?, ?, ?, ?)");
  const items = db.prepare(`INSERT INTO agenda_items (id, agenda_id, ${ITEM_COLUMNS})
    SELECT id, ?, ${ITEM_COLUMNS} FROM session_overview_items WHERE provider = ? AND provider_session_id = ?`);
  for (const session of sessions) {
    const id = randomUUID();
    agenda.run(id, session.last_ordinal, session.since);
    attach.run(session.provider, session.provider_session_id, id, session.since);
    items.run(id, session.provider, session.provider_session_id);
  }
  for (const statement of [
    "PRAGMA legacy_alter_table = ON",
    AGENDA_SCHEMA.reviewRounds("review_rounds__v295"),
    `INSERT INTO review_rounds__v295 (${REVIEW_ROUNDS_COLUMNS}, agenda_item_id)
      SELECT id, CASE owner_kind WHEN 'overview_item' THEN 'agenda_item' ELSE owner_kind END, briefing_round_id, request_id,
        standing_document_key, overview_item_id FROM review_rounds`,
    "DROP TABLE review_rounds",
    "ALTER TABLE review_rounds__v295 RENAME TO review_rounds",
    ...AGENDA_SCHEMA.reviewRoundObjects,
    "PRAGMA legacy_alter_table = OFF",
    "DROP TABLE session_overview_items",
    // An item's binding source kind is renamed with its owner kind; the bindings are otherwise immutable.
    "DROP TRIGGER review_document_bindings_immutable_update",
    `UPDATE review_document_bindings SET source_json = json_set(source_json, '$.kind', 'agenda_item_text')
      WHERE json_extract(source_json, '$.kind') = 'overview_item_text'`,
    immutable("review_document_bindings", "Review round bindings")[0],
    "DROP TRIGGER review_response_binding_owner",
    AGENDA_SCHEMA.responseBindingOwner,
    `UPDATE notifications SET subject_kind = 'agenda_' || substr(subject_kind, length('overview_') + 1)
      WHERE subject_kind IN ('overview_submission', 'overview_close', 'overview_reopen')`,
  ]) db.exec(statement);
}

/** Session overview items become agenda items, on one agenda per session. */
export const AGENDAS_MIGRATION: Migration = {
  version: 295,
  name: "agendas",
  backup: true,
  requires_foreign_keys_off: true,
  statements: [
    ...AGENDA_SCHEMA.tables.map((statement) => statement === AGENDA_SCHEMA.agendaItems("agenda_items") ? V295_AGENDA_ITEMS : statement),
    ...AGENDA_SCHEMA.objects,
  ],
  apply: moveItemsOntoAgendas,
};

const V295_ITEM_COLUMNS = `id, agenda_id, ordinal, kind, title, body, created_at, updated_at, closed_at, outcome, closed_by_kind,
  closed_by_agent_ref`;

/** Agenda items gain the user as an author, for rules, and a pin; every existing item was an agent's. */
export const AGENDA_RULES_PINS_MIGRATION: Migration = {
  version: 296,
  name: "agenda_rules_pins",
  backup: true,
  requires_foreign_keys_off: true,
  statements: [
    // Review rounds and item moves reference agenda_items by name.
    "PRAGMA legacy_alter_table = ON",
    AGENDA_SCHEMA.agendaItems("agenda_items__v296"),
    `INSERT INTO agenda_items__v296 (${V295_ITEM_COLUMNS}, author_kind, author_agent_ref)
      SELECT ${V295_ITEM_COLUMNS}, 'agent', author_agent_ref FROM agenda_items`,
    "DROP TABLE agenda_items",
    "ALTER TABLE agenda_items__v296 RENAME TO agenda_items",
    "PRAGMA legacy_alter_table = OFF",
  ],
};
