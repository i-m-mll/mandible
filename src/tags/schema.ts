import { TAGGABLE_KINDS } from "./tag.js";

/**
 * The head shape of the tag tables, generated from `TAGGABLE_KINDS`. Adding a
 * kind changes this shape, so the migration convergence test fails until a
 * migration widens the stored CHECK to match.
 */
export const TAG_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE entity_tags (
    entity_kind TEXT NOT NULL CHECK(entity_kind IN (${TAGGABLE_KINDS.map((kind) => `'${kind}'`).join(", ")})),
    entity_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'mandible',
    created_at INTEGER NOT NULL,
    deleted_at INTEGER,
    PRIMARY KEY (entity_kind, entity_id, tag)
  )`,
  "CREATE INDEX idx_entity_tags_tag ON entity_tags(tag) WHERE deleted_at IS NULL",
  `CREATE TABLE tag_aliases (
    alias TEXT PRIMARY KEY,
    tag TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
];
