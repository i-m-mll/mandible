import type { Migration } from "./db-migrations.js";
import { OVERVIEW_ITEM_SCHEMA } from "./session-overview/schema.js";

const REVIEW_ROUNDS_COLUMNS = "id, owner_kind, briefing_round_id, request_id, standing_document_key";

export const OVERVIEW_ITEM_MIGRATIONS: readonly Migration[] = [
  {
    version: 286,
    name: "session_overview_items",
    backup: "session-overview-items",
    requires_foreign_keys_off: true,
    statements: [
      OVERVIEW_ITEM_SCHEMA.items,
      // Widening the owner CHECK rebuilds review_rounds; its dependents reference it by name.
      "PRAGMA legacy_alter_table = ON",
      OVERVIEW_ITEM_SCHEMA.reviewRounds("review_rounds__v286"),
      `INSERT INTO review_rounds__v286 (${REVIEW_ROUNDS_COLUMNS}) SELECT ${REVIEW_ROUNDS_COLUMNS} FROM review_rounds`,
      "DROP TABLE review_rounds",
      "ALTER TABLE review_rounds__v286 RENAME TO review_rounds",
      ...OVERVIEW_ITEM_SCHEMA.reviewRoundObjects,
      "PRAGMA legacy_alter_table = OFF",
      "DROP TRIGGER review_response_binding_owner",
      OVERVIEW_ITEM_SCHEMA.responseBindingOwner,
    ],
  },
];
