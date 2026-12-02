import { ledgerOriginColumnSql } from "../ledger-origin-schema.js";

const briefingOwner = `
    owner_kind TEXT NOT NULL CHECK(owner_kind IN ('briefing')),
    briefing_round_id TEXT UNIQUE REFERENCES briefing_rounds(id) ON DELETE RESTRICT,
    CHECK(owner_kind = 'briefing' AND briefing_round_id IS id)
`;

const reviewRoundTable = (owner: string) => `CREATE TABLE review_rounds (
    id TEXT NOT NULL PRIMARY KEY,
    ${owner}
  )`;

const requestAwareOwner = `
    owner_kind TEXT NOT NULL CHECK(owner_kind IN ('briefing', 'request_revision')),
    briefing_round_id TEXT UNIQUE REFERENCES briefing_rounds(id) ON DELETE RESTRICT,
    auth_request_id TEXT REFERENCES auth_requests(id) ON DELETE RESTRICT,
    CHECK((owner_kind = 'briefing' AND briefing_round_id IS id AND auth_request_id IS NULL)
      OR (owner_kind = 'request_revision' AND briefing_round_id IS NULL AND auth_request_id IS NOT NULL))
`;

const roundTriggers = ['UPDATE', 'DELETE'].map((operation) => `CREATE TRIGGER review_rounds_immutable_${operation.toLowerCase()}
      BEFORE ${operation} ON review_rounds BEGIN
        SELECT RAISE(ABORT, 'Review round bindings are immutable');
      END`);

const REVIEW_ROUND_V248 = [
  reviewRoundTable(briefingOwner),
  ...roundTriggers,
  `CREATE TABLE review_document_bindings (
    id TEXT NOT NULL PRIMARY KEY,
    round_id TEXT NOT NULL REFERENCES review_rounds(id) ON DELETE RESTRICT,
    position INTEGER NOT NULL CHECK(position >= 0),
    document_key TEXT NOT NULL CHECK(document_key != ''),
    source_json TEXT NOT NULL CHECK(json_valid(source_json) AND json_type(source_json) = 'object'),
    comparison_target_json TEXT CHECK(comparison_target_json IS NULL OR
      (json_valid(comparison_target_json) AND json_type(comparison_target_json) = 'object')),
    artifact_version_id TEXT GENERATED ALWAYS AS (
      CASE WHEN json_extract(source_json, '$.kind') = 'artifact_version'
        THEN json_extract(source_json, '$.artifact_version_id') END
    ) VIRTUAL REFERENCES artifact_version(id) ON DELETE RESTRICT,
    comparison_artifact_version_id TEXT GENERATED ALWAYS AS (
      CASE WHEN json_extract(comparison_target_json, '$.kind') = 'artifact_version'
        THEN json_extract(comparison_target_json, '$.artifact_version_id') END
    ) VIRTUAL REFERENCES artifact_version(id) ON DELETE RESTRICT,
    UNIQUE(round_id, position),
    UNIQUE(round_id, document_key),
    UNIQUE(id, round_id)
  )`,
  `CREATE INDEX idx_review_document_bindings_artifact
    ON review_document_bindings(artifact_version_id)`,
  `CREATE INDEX idx_review_document_bindings_comparison
    ON review_document_bindings(comparison_artifact_version_id)`,
  ...['review_document_bindings'].flatMap((table) =>
    ['UPDATE', 'DELETE'].map((operation) => `CREATE TRIGGER ${table}_immutable_${operation.toLowerCase()}
      BEFORE ${operation} ON ${table} BEGIN
        SELECT RAISE(ABORT, 'Review round bindings are immutable');
      END`)),
] as const;

export const REVIEW_EVIDENCE_SCHEMA_SQL = [
  `CREATE TABLE briefing_annotation_events (
    id TEXT PRIMARY KEY,
    round_id TEXT NOT NULL,
    briefing_id TEXT,
    document_binding_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK(operation IN ('set','retract')),
    annotation_kind TEXT CHECK(annotation_kind IS NULL OR annotation_kind IN ('comment','suggest_replacement')),
    start_offset INTEGER,
    end_offset INTEGER,
    quote TEXT,
    body TEXT,
    replacement_text TEXT,
    retracts_event_id TEXT,
    actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    created_at INTEGER NOT NULL,
    ${ledgerOriginColumnSql},
    UNIQUE(id, round_id, document_binding_id, actor_user_id),
    FOREIGN KEY(round_id, briefing_id) REFERENCES briefing_rounds(id, briefing_id) ON DELETE RESTRICT,
    FOREIGN KEY(briefing_id, actor_user_id) REFERENCES briefing_members(briefing_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY(document_binding_id, round_id) REFERENCES review_document_bindings(id, round_id) ON DELETE RESTRICT,
    FOREIGN KEY(retracts_event_id, round_id, document_binding_id, actor_user_id)
      REFERENCES briefing_annotation_events(id, round_id, document_binding_id, actor_user_id) ON DELETE RESTRICT,
    CHECK((operation = 'set' AND annotation_kind IS NOT NULL AND start_offset IS NOT NULL AND start_offset >= 0
      AND end_offset IS NOT NULL AND end_offset > start_offset AND quote IS NOT NULL AND quote != ''
      AND retracts_event_id IS NULL)
      OR (operation = 'retract' AND annotation_kind IS NULL AND start_offset IS NULL AND end_offset IS NULL
      AND quote IS NULL AND body IS NULL AND replacement_text IS NULL AND retracts_event_id IS NOT NULL)),
    CHECK(operation != 'set'
      OR (annotation_kind = 'comment' AND body IS NOT NULL AND trim(body) != '' AND replacement_text IS NULL)
      OR (annotation_kind = 'suggest_replacement' AND replacement_text IS NOT NULL AND (body IS NULL OR trim(body) != '')))
  )`,
  `CREATE UNIQUE INDEX uq_briefing_annotation_retraction
    ON briefing_annotation_events(retracts_event_id) WHERE operation = 'retract'`,
  `CREATE TRIGGER trg_briefing_annotation_retraction_identity
    BEFORE INSERT ON briefing_annotation_events WHEN NEW.operation = 'retract'
    BEGIN
      SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM briefing_annotation_events target
         WHERE target.id = NEW.retracts_event_id AND target.operation = 'set'
           AND target.round_id = NEW.round_id AND target.document_binding_id = NEW.document_binding_id
           AND target.actor_user_id = NEW.actor_user_id
      ) THEN RAISE(ABORT, 'review annotation retraction target mismatch') END;
    END`,
  `CREATE INDEX idx_briefing_annotation_events_round_actor
    ON briefing_annotation_events(round_id, actor_user_id, created_at DESC)`,
  `CREATE TABLE briefing_submissions (
    id TEXT PRIMARY KEY,
    round_id TEXT NOT NULL REFERENCES review_rounds(id) ON DELETE RESTRICT,
    briefing_id TEXT,
    ordinal INTEGER NOT NULL CHECK(ordinal > 0),
    supersedes_submission_id TEXT,
    actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    created_at INTEGER NOT NULL,
    ${ledgerOriginColumnSql},
    UNIQUE(round_id, ordinal),
    UNIQUE(id, round_id, actor_user_id),
    FOREIGN KEY(round_id, briefing_id) REFERENCES briefing_rounds(id, briefing_id) ON DELETE RESTRICT,
    FOREIGN KEY(briefing_id, actor_user_id) REFERENCES briefing_members(briefing_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY(supersedes_submission_id, round_id, actor_user_id)
      REFERENCES briefing_submissions(id, round_id, actor_user_id) ON DELETE RESTRICT
  )`,
  `CREATE UNIQUE INDEX uq_briefing_submission_superseded_once_actor
    ON briefing_submissions(supersedes_submission_id, actor_user_id)
    WHERE supersedes_submission_id IS NOT NULL`,
  `CREATE INDEX idx_briefing_submissions_round_actor
    ON briefing_submissions(round_id, actor_user_id, ordinal DESC)`,
  ...['briefing_annotation_events', 'briefing_submissions'].flatMap((table) =>
    ['INSERT', 'UPDATE'].map((operation) => `CREATE TRIGGER ${table}_owner_${operation.toLowerCase()}
      BEFORE ${operation} ON ${table} WHEN EXISTS (
        SELECT 1 FROM review_rounds r WHERE r.id = NEW.round_id AND r.owner_kind = 'briefing'
      ) AND NEW.briefing_id IS NULL BEGIN
        SELECT RAISE(ABORT, 'Briefing review evidence requires its owner');
      END`)),
  `CREATE TABLE briefing_submission_annotations (
    submission_id TEXT NOT NULL,
    round_id TEXT NOT NULL,
    document_binding_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    annotation_event_id TEXT NOT NULL,
    position INTEGER NOT NULL CHECK(position >= 0),
    PRIMARY KEY(submission_id, annotation_event_id),
    FOREIGN KEY(submission_id, round_id, actor_user_id)
      REFERENCES briefing_submissions(id, round_id, actor_user_id) ON DELETE RESTRICT,
    FOREIGN KEY(annotation_event_id, round_id, document_binding_id, actor_user_id)
      REFERENCES briefing_annotation_events(id, round_id, document_binding_id, actor_user_id) ON DELETE RESTRICT
  )`,
  `CREATE TRIGGER trg_briefing_submission_annotation_set_only
    BEFORE INSERT ON briefing_submission_annotations
    BEGIN
      SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM briefing_annotation_events event
         WHERE event.id = NEW.annotation_event_id AND event.operation = 'set'
           AND event.round_id = NEW.round_id AND event.document_binding_id = NEW.document_binding_id
           AND event.actor_user_id = NEW.actor_user_id
      ) THEN RAISE(ABORT, 'review frozen annotation must reference matching set event') END;
    END`,
  `CREATE TABLE review_submission_targets (
    submission_id TEXT NOT NULL,
    round_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    document_binding_id TEXT NOT NULL,
    comparison_target_json TEXT CHECK(comparison_target_json IS NULL OR
      (json_valid(comparison_target_json) AND json_type(comparison_target_json) = 'object')),
    comparison_artifact_version_id TEXT GENERATED ALWAYS AS (
      CASE WHEN json_extract(comparison_target_json, '$.kind') = 'artifact_version'
        THEN json_extract(comparison_target_json, '$.artifact_version_id') END
    ) VIRTUAL REFERENCES artifact_version(id) ON DELETE RESTRICT,
    PRIMARY KEY(submission_id, document_binding_id),
    FOREIGN KEY(submission_id, round_id, actor_user_id)
      REFERENCES briefing_submissions(id, round_id, actor_user_id) ON DELETE RESTRICT,
    FOREIGN KEY(document_binding_id, round_id)
      REFERENCES review_document_bindings(id, round_id) ON DELETE RESTRICT
  )`,
  ...['UPDATE', 'DELETE'].map((operation) => `CREATE TRIGGER review_submission_targets_immutable_${operation.toLowerCase()}
    BEFORE ${operation} ON review_submission_targets BEGIN
      SELECT RAISE(ABORT, 'Review submission targets are immutable');
    END`),
  `CREATE INDEX idx_review_submission_targets_artifact
    ON review_submission_targets(comparison_artifact_version_id)`,
] as const;

export const REVIEW_ROUND_MIGRATION_SQL = [
  ...REVIEW_ROUND_V248,
  `INSERT INTO review_rounds (id, owner_kind, briefing_round_id) SELECT id, 'briefing', id FROM briefing_rounds`,
  `INSERT INTO review_document_bindings (id, round_id, position, document_key, source_json, comparison_target_json)
    SELECT r.id, r.id, 0, r.briefing_id,
      json_object('kind', 'artifact_version', 'artifact_version_id', r.artifact_version_id),
      CASE WHEN r.comparison_base_artifact_version_id IS NOT NULL THEN
        json_object('kind', 'artifact_version', 'artifact_version_id', r.comparison_base_artifact_version_id) END
    FROM briefing_rounds r`,
  `CREATE TEMP TABLE old_review_annotations AS SELECT rowid AS original_rowid, * FROM briefing_annotation_events`,
  `CREATE TEMP TABLE old_review_submissions AS SELECT * FROM briefing_submissions`,
  `CREATE TEMP TABLE old_review_membership AS SELECT * FROM briefing_submission_annotations`,
  `DROP TABLE briefing_submission_annotations`,
  `DROP TABLE briefing_annotation_events`,
  `DROP TABLE briefing_submissions`,
  ...REVIEW_EVIDENCE_SCHEMA_SQL,
  `INSERT INTO briefing_annotation_events
    (id, round_id, briefing_id, document_binding_id, operation, annotation_kind, start_offset, end_offset,
     quote, body, replacement_text, retracts_event_id, actor_user_id, created_at, request_origin_json)
    SELECT id, round_id, briefing_id, round_id, operation, annotation_kind, start_offset, end_offset,
     quote, body, replacement_text, retracts_event_id, actor_user_id, created_at, request_origin_json
    FROM old_review_annotations ORDER BY original_rowid`,
  `INSERT INTO briefing_submissions
    (id, round_id, briefing_id, ordinal, supersedes_submission_id, actor_user_id, created_at, request_origin_json)
    SELECT id, round_id, briefing_id, ordinal, supersedes_submission_id, actor_user_id, created_at, request_origin_json
    FROM old_review_submissions`,
  `INSERT INTO briefing_submission_annotations
    (submission_id, round_id, document_binding_id, actor_user_id, annotation_event_id, position)
    SELECT submission_id, round_id, round_id, actor_user_id, annotation_event_id, position FROM old_review_membership`,
  `INSERT INTO review_submission_targets
    (submission_id, round_id, actor_user_id, document_binding_id, comparison_target_json)
    SELECT s.id, s.round_id, s.actor_user_id, b.id, b.comparison_target_json
    FROM briefing_submissions s JOIN review_document_bindings b ON b.round_id = s.round_id`,
  `DROP TABLE old_review_annotations`,
  `DROP TABLE old_review_submissions`,
  `DROP TABLE old_review_membership`,
] as const;

const requestRoundIndex = "CREATE INDEX idx_review_rounds_auth_request ON review_rounds(auth_request_id)";

export const REQUEST_REVIEW_ROUND_MIGRATION_SQL = [
  "CREATE TEMP TABLE old_review_rounds AS SELECT id, owner_kind, briefing_round_id FROM review_rounds",
  "DROP TABLE review_rounds",
  reviewRoundTable(requestAwareOwner),
  `INSERT INTO review_rounds (id, owner_kind, briefing_round_id)
    SELECT id, owner_kind, briefing_round_id FROM old_review_rounds`,
  "DROP TABLE old_review_rounds",
  ...roundTriggers,
  requestRoundIndex,
];

export const REVIEW_THREAD_SCHEMA_SQL = [
  `CREATE TABLE review_thread_events (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    comment_id TEXT NOT NULL REFERENCES briefing_annotation_events(id) ON DELETE RESTRICT,
    round_id TEXT NOT NULL REFERENCES review_rounds(id) ON DELETE RESTRICT,
    operation TEXT NOT NULL,
    body TEXT,
    actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    actor_role TEXT NOT NULL CHECK(actor_role IN ('requester', 'operator')),
    actor_session_id TEXT,
    created_at INTEGER NOT NULL,
    ${ledgerOriginColumnSql},
    CHECK((actor_role = 'requester' AND actor_session_id IS NOT NULL AND operation IN ('reply', 'address'))
      OR (actor_role = 'operator' AND actor_session_id IS NULL AND operation IN ('reply', 'resolve', 'reopen'))),
    CHECK((operation = 'reply' AND body IS NOT NULL AND trim(body) != '')
      OR (operation != 'reply' AND body IS NULL))
  )`,
  "CREATE INDEX idx_review_thread_events_comment ON review_thread_events(comment_id)",
  `CREATE TRIGGER review_thread_events_comment_only BEFORE INSERT ON review_thread_events
    WHEN NOT EXISTS (SELECT 1 FROM briefing_annotation_events
      WHERE id = NEW.comment_id AND operation = 'set' AND annotation_kind = 'comment')
    BEGIN SELECT RAISE(ABORT, 'Review thread events require a root comment'); END`,
  ...["UPDATE", "DELETE"].map(operation => `CREATE TRIGGER review_thread_events_immutable_${operation.toLowerCase()}
    BEFORE ${operation} ON review_thread_events
    BEGIN SELECT RAISE(ABORT, 'Review thread events are immutable'); END`),
];

const standingOwner = `
    owner_kind TEXT NOT NULL CHECK(owner_kind IN ('briefing', 'request_revision', 'standing_document')),
    briefing_round_id TEXT UNIQUE REFERENCES briefing_rounds(id) ON DELETE RESTRICT,
    auth_request_id TEXT REFERENCES auth_requests(id) ON DELETE RESTRICT,
    standing_document_key TEXT,
    CHECK((owner_kind = 'briefing' AND briefing_round_id IS id AND auth_request_id IS NULL AND standing_document_key IS NULL)
      OR (owner_kind = 'request_revision' AND briefing_round_id IS NULL AND auth_request_id IS NOT NULL AND standing_document_key IS NULL)
      OR (owner_kind = 'standing_document' AND briefing_round_id IS NULL AND auth_request_id IS NULL
        AND standing_document_key IS NOT NULL AND standing_document_key != ''))
`;

const standingIndex = "CREATE INDEX idx_review_rounds_standing_document ON review_rounds(standing_document_key) WHERE standing_document_key IS NOT NULL";
const standingNoteColumns = [
  "standing_note_root_id TEXT REFERENCES briefing_annotation_events(id) ON DELETE RESTRICT",
  "standing_note_resolved INTEGER NOT NULL DEFAULT 0 CHECK(standing_note_resolved IN (0, 1))",
  "standing_note_draft_origin TEXT CHECK(standing_note_draft_origin IS NULL OR json_type(standing_note_draft_origin) = 'object')",
] as const;

export const STANDING_REVIEW_ROUND_SCHEMA_SQL = [
  reviewRoundTable(standingOwner),
  ...REVIEW_ROUND_V248.slice(1),
  requestRoundIndex,
  standingIndex,
];

export const STANDING_NOTE_SCHEMA_SQL = [
  ...standingNoteColumns.map((column) => `ALTER TABLE briefing_annotation_events ADD COLUMN ${column}`),
  "ALTER TABLE artifact_drafts ADD COLUMN standing_notes_json TEXT NOT NULL DEFAULT '[]' CHECK(json_type(standing_notes_json) = 'array')",
  "CREATE INDEX idx_standing_note_revision ON briefing_annotation_events(standing_note_root_id) WHERE standing_note_root_id IS NOT NULL",
  `CREATE TRIGGER briefing_submissions_no_standing_document BEFORE INSERT ON briefing_submissions
    WHEN EXISTS (SELECT 1 FROM review_rounds WHERE id = NEW.round_id AND owner_kind = 'standing_document')
    BEGIN SELECT RAISE(ABORT, 'Standing notes do not belong to submissions'); END`,
  `CREATE TRIGGER standing_note_revision_owner BEFORE INSERT ON briefing_annotation_events
    WHEN NEW.standing_note_root_id IS NOT NULL OR NEW.standing_note_resolved != 0
    BEGIN
      SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM briefing_annotation_events root JOIN review_rounds r ON r.id = root.round_id
        WHERE root.id = NEW.standing_note_root_id AND root.standing_note_root_id IS NULL
          AND r.owner_kind = 'standing_document' AND root.operation = 'set' AND NEW.operation = 'set'
          AND root.annotation_kind = 'comment' AND NEW.annotation_kind = 'comment'
          AND root.round_id = NEW.round_id AND root.document_binding_id = NEW.document_binding_id
          AND root.actor_user_id = NEW.actor_user_id AND root.start_offset = NEW.start_offset
          AND root.end_offset = NEW.end_offset AND root.quote = NEW.quote
          AND root.standing_note_draft_origin IS NEW.standing_note_draft_origin
      ) THEN RAISE(ABORT, 'Standing note revision must retain the original author and range') END;
    END`,
];

export const STANDING_REVIEW_ROUND_MIGRATION_SQL = [
  "CREATE TEMP TABLE old_standing_review_rounds AS SELECT id, owner_kind, briefing_round_id, auth_request_id FROM review_rounds",
  "DROP TABLE review_rounds",
  reviewRoundTable(standingOwner),
  `INSERT INTO review_rounds(id, owner_kind, briefing_round_id, auth_request_id)
    SELECT id, owner_kind, briefing_round_id, auth_request_id FROM old_standing_review_rounds`,
  "DROP TABLE old_standing_review_rounds",
  ...roundTriggers,
  requestRoundIndex,
  standingIndex,
  ...STANDING_NOTE_SCHEMA_SQL,
];

/**
 * Every submission records how it is attested (issue 53bfdde), and a request's
 * lifecycle event references a submission of the matching kind: a return or an
 * approval a signed one, a freeze (`revised`) a checkpoint. The column's
 * default is `legacy`, which marks the submissions that predate attestation and
 * which no insert may take, so a submission that does not name its attestation
 * is refused: as strict as a column with no default, without rebuilding a table
 * that eight others reference.
 */
export const REVIEW_SUBMISSION_ATTESTATION_SCHEMA_SQL = [
  `ALTER TABLE briefing_submissions ADD COLUMN attestation_kind TEXT NOT NULL DEFAULT 'legacy'
    CHECK(attestation_kind IN ('operator_statement','merge_commit','checkpoint','legacy'))`,
  "ALTER TABLE briefing_submissions ADD COLUMN attestation_evidence_id TEXT REFERENCES attribution_evidence(id) ON DELETE RESTRICT",
  "ALTER TABLE briefing_submissions ADD COLUMN attestation_commit_sha TEXT",
  `CREATE UNIQUE INDEX uq_briefing_submissions_attestation_evidence
    ON briefing_submissions(attestation_evidence_id) WHERE attestation_evidence_id IS NOT NULL`,
  `CREATE TRIGGER briefing_submissions_attestation_insert
    BEFORE INSERT ON briefing_submissions BEGIN
      SELECT CASE
        WHEN NEW.attestation_kind = 'legacy' THEN RAISE(ABORT, 'A review submission must be attested')
        WHEN NOT ((NEW.attestation_kind = 'operator_statement' AND NEW.attestation_evidence_id IS NOT NULL AND NEW.attestation_commit_sha IS NULL)
          OR (NEW.attestation_kind = 'merge_commit' AND NEW.attestation_evidence_id IS NOT NULL AND NEW.attestation_commit_sha IS NOT NULL)
          OR (NEW.attestation_kind = 'checkpoint' AND NEW.attestation_evidence_id IS NULL AND NEW.attestation_commit_sha IS NULL))
          THEN RAISE(ABORT, 'Review submission attestation is malformed')
        WHEN NEW.attestation_evidence_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM attribution_evidence e WHERE e.id = NEW.attestation_evidence_id AND e.evidence_method = 'credential_signature')
          THEN RAISE(ABORT, 'A signed review submission requires its signature evidence')
        WHEN NEW.attestation_kind <> 'operator_statement' AND EXISTS (
          SELECT 1 FROM review_rounds r WHERE r.id = NEW.round_id AND r.owner_kind = 'briefing')
          THEN RAISE(ABORT, 'A briefing submission must be signed by the operator')
      END;
    END`,
  `CREATE TRIGGER auth_lifecycle_review_submission_attestation
    BEFORE INSERT ON auth_request_lifecycle_events WHEN NEW.review_submission_id IS NOT NULL BEGIN
      SELECT CASE
        WHEN NEW.event_type IN ('returned', 'approved') AND NOT EXISTS (SELECT 1 FROM briefing_submissions s
          WHERE s.id = NEW.review_submission_id AND s.attestation_kind IN ('operator_statement', 'merge_commit'))
          THEN RAISE(ABORT, 'A returned or approved request must reference a signed review submission')
        WHEN NEW.event_type = 'revised' AND NOT EXISTS (SELECT 1 FROM briefing_submissions s
          WHERE s.id = NEW.review_submission_id AND s.attestation_kind = 'checkpoint')
          THEN RAISE(ABORT, 'A revised request must reference a checkpoint review submission')
      END;
    END`,
  `CREATE TRIGGER briefing_submissions_attestation_immutable
    BEFORE UPDATE OF attestation_kind, attestation_evidence_id, attestation_commit_sha ON briefing_submissions
    WHEN OLD.attestation_kind IS NOT NEW.attestation_kind OR OLD.attestation_evidence_id IS NOT NEW.attestation_evidence_id
      OR OLD.attestation_commit_sha IS NOT NEW.attestation_commit_sha
    BEGIN SELECT RAISE(ABORT, 'Review submission attestations are immutable'); END`,
] as const;
