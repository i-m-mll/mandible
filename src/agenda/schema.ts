/** The triggers that refuse updates and deletes of a table's rows. */
export const immutable = (table: string, what: string) => [
  `CREATE TRIGGER ${table}_immutable_update\n      BEFORE UPDATE ON ${table} BEGIN\n        SELECT RAISE(ABORT, '${what} are immutable');\n      END`,
  `CREATE TRIGGER ${table}_immutable_delete\n      BEFORE DELETE ON ${table} BEGIN\n        SELECT RAISE(ABORT, '${what} are immutable');\n      END`,
];

/**
 * An agenda's items. An agent authors any kind; the user authors only rules,
 * which are the user's standing instructions for the work. A pinned item comes
 * first within its group.
 */
const agendaItemsTable = (name: string) => `CREATE TABLE ${name} (
    id TEXT PRIMARY KEY,
    agenda_id TEXT NOT NULL REFERENCES agendas(id) ON DELETE RESTRICT,
    ordinal INTEGER NOT NULL CHECK(ordinal > 0),
    kind TEXT NOT NULL CHECK(kind IN ('ask', 'wait', 'note', 'rule')),
    title TEXT NOT NULL CHECK(trim(title) != ''),
    body TEXT NOT NULL,
    author_kind TEXT NOT NULL CHECK(author_kind IN ('agent', 'user')),
    author_agent_ref TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    pinned_at INTEGER,
    closed_at INTEGER,
    outcome TEXT,
    closed_by_kind TEXT CHECK(closed_by_kind IN ('agent', 'user')),
    closed_by_agent_ref TEXT,
    UNIQUE(agenda_id, ordinal),
    CHECK((author_kind = 'agent' AND author_agent_ref IS NOT NULL AND author_agent_ref != '')
      OR (author_kind = 'user' AND author_agent_ref IS NULL AND kind = 'rule')),
    CHECK((closed_at IS NULL AND outcome IS NULL AND closed_by_kind IS NULL AND closed_by_agent_ref IS NULL)
      OR (closed_at IS NOT NULL AND outcome IS NOT NULL AND trim(outcome) != ''
        AND ((closed_by_kind = 'agent' AND closed_by_agent_ref IS NOT NULL AND closed_by_agent_ref != '')
          OR (closed_by_kind = 'user' AND closed_by_agent_ref IS NULL))))
  )`;

/**
 * Agendas, the sessions attached to them, their items, the items' moves, and
 * the review round owner that reviews one version of an item.
 *
 * A session writes to the agenda of its latest attachment, and an agenda's
 * holder is the session whose latest attachment names it, most recent first:
 * both are derived from the append-only attachments, never stored. An
 * agenda's counter numbers its items, so a number an item left with is never
 * given to another item.
 */
export const AGENDA_SCHEMA = {
  tables: [
    `CREATE TABLE agendas (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE CHECK(name IS NULL OR (length(name) BETWEEN 1 AND 64 AND name NOT GLOB '*[^a-z0-9._-]*'
      AND substr(name, 1, 1) GLOB '[a-z0-9]')),
    last_ordinal INTEGER NOT NULL CHECK(last_ordinal >= 0),
    created_at INTEGER NOT NULL
  )`,
    `CREATE TABLE agenda_attachments (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL CHECK(provider IN ('claude', 'codex', 'antigravity')),
    provider_session_id TEXT NOT NULL CHECK(provider_session_id != ''),
    agenda_id TEXT NOT NULL REFERENCES agendas(id) ON DELETE RESTRICT,
    since INTEGER NOT NULL
  )`,
    agendaItemsTable("agenda_items"),
    `CREATE TABLE agenda_item_moves (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id TEXT NOT NULL REFERENCES agenda_items(id) ON DELETE RESTRICT,
    from_agenda_id TEXT NOT NULL REFERENCES agendas(id) ON DELETE RESTRICT,
    from_ordinal INTEGER NOT NULL CHECK(from_ordinal > 0),
    to_agenda_id TEXT NOT NULL REFERENCES agendas(id) ON DELETE RESTRICT,
    to_ordinal INTEGER NOT NULL CHECK(to_ordinal > 0),
    moved_by_kind TEXT NOT NULL CHECK(moved_by_kind IN ('agent', 'user')),
    moved_by_agent_ref TEXT,
    moved_at INTEGER NOT NULL,
    UNIQUE(from_agenda_id, from_ordinal),
    CHECK(from_agenda_id != to_agenda_id),
    CHECK((moved_by_kind = 'agent' AND moved_by_agent_ref IS NOT NULL AND moved_by_agent_ref != '')
      OR (moved_by_kind = 'user' AND moved_by_agent_ref IS NULL))
  )`,
  ],
  agendaItems: agendaItemsTable,
  /**
   * A signed agenda accepts only submissions the operator signed. Only a named
   * agenda is signed, and the property is fixed when the agenda is created.
   */
  signed: [
    "ALTER TABLE agendas ADD COLUMN signed INTEGER NOT NULL DEFAULT 0 CHECK(signed IN (0, 1) AND (signed = 0 OR name IS NOT NULL))",
    `CREATE TRIGGER agendas_signed_immutable
      BEFORE UPDATE OF signed ON agendas WHEN NEW.signed IS NOT OLD.signed BEGIN
        SELECT RAISE(ABORT, 'An agenda is signed or not from its creation');
      END`,
    `CREATE TRIGGER agenda_signed_submissions
      BEFORE INSERT ON briefing_submissions
      WHEN NEW.attestation_kind != 'operator_statement' AND EXISTS (
        SELECT 1 FROM review_rounds r JOIN agenda_items i ON i.id = r.agenda_item_id JOIN agendas a ON a.id = i.agenda_id
          WHERE r.id = NEW.round_id AND a.signed = 1
      ) BEGIN
        SELECT RAISE(ABORT, 'A signed agenda accepts only signed submissions');
      END`,
  ],
  objects: [
    "CREATE INDEX idx_agenda_attachments_session ON agenda_attachments(provider, provider_session_id, seq)",
    "CREATE INDEX idx_agenda_attachments_agenda ON agenda_attachments(agenda_id, seq)",
    ...immutable("agenda_attachments", "Agenda attachments"),
    "CREATE INDEX idx_agenda_item_moves_item ON agenda_item_moves(item_id, seq)",
    ...immutable("agenda_item_moves", "Agenda item moves"),
  ],
  reviewRounds: (name: string) => `CREATE TABLE ${name} (
    id TEXT NOT NULL PRIMARY KEY,
    owner_kind TEXT NOT NULL CHECK(owner_kind IN ('briefing', 'request_revision', 'standing_document', 'agenda_item')),
    briefing_round_id TEXT UNIQUE REFERENCES briefing_rounds(id) ON DELETE RESTRICT,
    request_id TEXT REFERENCES requests(id) ON DELETE RESTRICT,
    standing_document_key TEXT,
    agenda_item_id TEXT REFERENCES agenda_items(id) ON DELETE RESTRICT,
    CHECK((owner_kind = 'briefing' AND briefing_round_id IS id AND request_id IS NULL AND standing_document_key IS NULL
        AND agenda_item_id IS NULL)
      OR (owner_kind = 'request_revision' AND briefing_round_id IS NULL AND request_id IS NOT NULL AND standing_document_key IS NULL
        AND agenda_item_id IS NULL)
      OR (owner_kind = 'standing_document' AND briefing_round_id IS NULL AND request_id IS NULL
        AND standing_document_key IS NOT NULL AND standing_document_key != '' AND agenda_item_id IS NULL)
      OR (owner_kind = 'agenda_item' AND briefing_round_id IS NULL AND request_id IS NULL AND standing_document_key IS NULL
        AND agenda_item_id IS NOT NULL))
  )`,
  /** An answer without a briefing belongs to a request narrative's or an agenda item's text binding. */
  responseBindingOwner: `CREATE TRIGGER review_response_binding_owner
    BEFORE INSERT ON briefing_response_events
    WHEN NEW.briefing_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM review_document_bindings b JOIN review_rounds r ON r.id = b.round_id
        WHERE b.id = NEW.document_binding_id AND r.id = NEW.round_id
          AND ((r.owner_kind = 'request_revision' AND json_extract(b.source_json, '$.kind') = 'request_narrative')
            OR (r.owner_kind = 'agenda_item' AND json_extract(b.source_json, '$.kind') = 'agenda_item_text'))
          AND substr(NEW.directive_instance_id, 1, length(b.id) + 1) = b.id || ':'
    ) BEGIN
      SELECT RAISE(ABORT, 'Response requires a request narrative or agenda item binding');
    END`,
  reviewRoundObjects: [
    ...immutable("review_rounds", "Review round bindings"),
    "CREATE INDEX idx_review_rounds_request ON review_rounds(request_id)",
    "CREATE INDEX idx_review_rounds_standing_document ON review_rounds(standing_document_key) WHERE standing_document_key IS NOT NULL",
    "CREATE INDEX idx_review_rounds_agenda_item ON review_rounds(agenda_item_id) WHERE agenda_item_id IS NOT NULL",
  ],
} as const;
