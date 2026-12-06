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
  reviewRoundObjects: [
    "CREATE TRIGGER review_rounds_immutable_update\n      BEFORE UPDATE ON review_rounds BEGIN\n        SELECT RAISE(ABORT, 'Review round bindings are immutable');\n      END",
    "CREATE TRIGGER review_rounds_immutable_delete\n      BEFORE DELETE ON review_rounds BEGIN\n        SELECT RAISE(ABORT, 'Review round bindings are immutable');\n      END",
    "CREATE INDEX idx_review_rounds_request ON review_rounds(request_id)",
    "CREATE INDEX idx_review_rounds_standing_document ON review_rounds(standing_document_key) WHERE standing_document_key IS NOT NULL",
    "CREATE INDEX idx_review_rounds_overview_item ON review_rounds(overview_item_id) WHERE overview_item_id IS NOT NULL",
  ],
} as const;
