/** Session overview items, and the review round owner that reviews one version of an item. */
export const OVERVIEW_ITEM_SCHEMA = {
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
