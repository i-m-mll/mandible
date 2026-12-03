import type { Db } from "./db.js";
import type { Migration } from "./db-migrations.js";

/**
 * The v277 and v278 migrations of issue 4501b79, which renamed "auth" (a
 * Mandible request) to "request". They name the v276 objects and values, so
 * this file is kept verbatim by the residual-name lint (scripts/retired-names.mjs)
 * and is deleted when the schema floor passes v278.
 */

const RENAMED_TABLES: ReadonlyArray<readonly [string, string]> = [
  ["auth_base_audits", "request_base_audits"],
  ["auth_candidate_acceptances", "request_candidate_acceptances"],
  ["auth_go_live_supersessions", "request_go_live_supersessions"],
  ["auth_hook_alerts", "request_hook_alerts"],
  ["auth_hook_executions", "request_hook_executions"],
  ["auth_hooks", "request_hooks"],
  ["auth_request_actions", "request_actions"],
  ["auth_request_lifecycle_events", "request_lifecycle_events"],
  ["auth_request_merge_succeeded_facts", "request_merge_succeeded_facts"],
  ["auth_request_responsibility", "request_responsibility"],
  ["auth_requests", "requests"],
  ["ledger_auth_issue_links", "ledger_request_issue_links"],
];

/** Columns by their table's v277 name. */
const RENAMED_COLUMNS: ReadonlyArray<readonly [table: string, from: string, to: string]> = [
  ...[
    "request_base_audits",
    "request_candidate_acceptances",
    "request_go_live_supersessions",
    "request_hook_alerts",
    "request_hook_executions",
    "request_actions",
    "request_lifecycle_events",
    "request_merge_succeeded_facts",
    "request_responsibility",
    "briefing_group_dispositions",
    "ledger_request_issue_links",
    "operational_incident_workflow_events",
    "review_rounds",
    "space_publications",
    "work_unit_custody_events",
    "work_units",
  ].map((table) => [table, "auth_request_id", "request_id"] as const),
  ["request_hooks", "auth_type", "request_type"],
];

/** SQLite carries index and trigger names through a rename unchanged, so they are recreated. */
const RETIRED_INDEXES_AND_TRIGGERS: ReadonlyArray<readonly ["INDEX" | "TRIGGER", string]> = [
  ["INDEX", "idx_auth_candidate_acceptances_request"],
  ["INDEX", "idx_auth_hook_alerts_open"],
  ["INDEX", "idx_auth_hook_executions_runnable"],
  ["INDEX", "idx_auth_hooks_repo_type"],
  ["INDEX", "idx_auth_merge_succeeded_project"],
  ["INDEX", "idx_auth_request_actions_request_ordinal"],
  ["INDEX", "idx_auth_request_actions_state"],
  ["INDEX", "idx_auth_request_lifecycle_events_request"],
  ["INDEX", "idx_auth_requests_activity"],
  ["INDEX", "idx_auth_requests_approved_by_user"],
  ["INDEX", "idx_auth_requests_created"],
  ["INDEX", "idx_auth_requests_execution_evidence"],
  ["INDEX", "idx_auth_requests_history"],
  ["INDEX", "idx_auth_requests_queue"],
  ["INDEX", "idx_auth_requests_repo_branch"],
  ["INDEX", "idx_auth_requests_requested_by_user"],
  ["INDEX", "idx_auth_requests_status_created"],
  ["INDEX", "idx_auth_requests_target_repo"],
  ["INDEX", "idx_ledger_auth_issue_issue"],
  ["INDEX", "idx_operational_incident_workflow_auth"],
  ["INDEX", "idx_review_rounds_auth_request"],
  ["INDEX", "space_publication_auth_request_unique"],
  ["TRIGGER", "auth_change_report_counts_immutable_update"],
  ["TRIGGER", "auth_change_report_immutable_update"],
  ["TRIGGER", "auth_change_report_insert_consistent"],
  ["TRIGGER", "auth_lifecycle_review_submission_attestation"],
  ["TRIGGER", "auth_publication_reference_immutable"],
  ["TRIGGER", "auth_request_lifecycle_events_immutable_delete"],
  ["TRIGGER", "auth_request_lifecycle_events_immutable_update"],
  ["TRIGGER", "auth_request_narrative_immutable"],
  ["TRIGGER", "space_publication_auth_binding_immutable"],
];

const RENAMED_INDEXES_AND_TRIGGERS: readonly string[] = [
  "CREATE INDEX idx_ledger_request_issue_issue ON ledger_request_issue_links(issue_id)",
  "CREATE INDEX idx_operational_incident_workflow_request ON operational_incident_workflow_events(request_id) WHERE request_id IS NOT NULL",
  "CREATE INDEX idx_request_actions_request_ordinal ON request_actions(request_id, ordinal)",
  "CREATE INDEX idx_request_actions_state ON request_actions(state, request_id)",
  "CREATE INDEX idx_request_candidate_acceptances_request ON request_candidate_acceptances(request_id, started_at)",
  "CREATE INDEX idx_request_hook_alerts_open ON request_hook_alerts(acknowledged_at, created_at DESC)",
  "CREATE INDEX idx_request_hook_executions_runnable ON request_hook_executions(state, updated_at)",
  "CREATE INDEX idx_request_hooks_repo_type ON request_hooks(repo_pattern, request_type)",
  "CREATE INDEX idx_request_lifecycle_events_request ON request_lifecycle_events(request_id, revision)",
  "CREATE INDEX idx_request_merge_succeeded_project ON request_merge_succeeded_facts( project_id, base_branch, canonical_message, completed_at, request_id )",
  "CREATE INDEX idx_requests_activity ON requests(id, updated_at, resolved_at, title, status)",
  "CREATE INDEX idx_requests_approved_by_user ON requests(approved_by_user_id) WHERE approved_by_user_id IS NOT NULL",
  "CREATE INDEX idx_requests_created ON requests(created_at, id, title, status, repo, head_branch, issue_references, issue_closures, issue_ids, issues)",
  "CREATE INDEX idx_requests_execution_evidence ON requests(execution_evidence_id) WHERE execution_evidence_id IS NOT NULL",
  "CREATE INDEX idx_requests_history ON requests(resolved_at DESC) WHERE status IN ('completed', 'failed', 'rejected', 'withdrawn', 'superseded', 'dismissed', 'returned')",
  "CREATE INDEX idx_requests_queue ON requests(status, skipped_at, created_at)",
  "CREATE INDEX idx_requests_repo_branch ON requests(repo, head_branch)",
  "CREATE INDEX idx_requests_requested_by_user ON requests(requested_by_user_id) WHERE requested_by_user_id IS NOT NULL",
  "CREATE INDEX idx_requests_status_created ON requests(status, created_at)",
  "CREATE INDEX idx_requests_target_repo ON requests(target_repo_root) WHERE target_repo_root IS NOT NULL",
  "CREATE INDEX idx_review_rounds_request ON review_rounds(request_id)",
  "CREATE UNIQUE INDEX space_publication_request_unique ON space_publications(request_id) WHERE request_id IS NOT NULL",
  "CREATE TRIGGER request_change_report_counts_immutable_update BEFORE UPDATE OF files_changed, additions, deletions ON requests WHEN OLD.change_report_json IS NOT NULL AND ( OLD.files_changed IS NOT NEW.files_changed OR OLD.additions IS NOT NEW.additions OR OLD.deletions IS NOT NEW.deletions ) BEGIN SELECT RAISE(ABORT, 'captured request headline counts are immutable'); END",
  "CREATE TRIGGER request_change_report_immutable_update BEFORE UPDATE OF change_report_json ON requests WHEN OLD.change_report_json IS NOT NEW.change_report_json BEGIN SELECT RAISE(ABORT, 'request change reports are immutable'); END",
  "CREATE TRIGGER request_change_report_insert_consistent BEFORE INSERT ON requests WHEN NEW.change_report_json IS NOT NULL AND ( NEW.files_changed IS NOT json_extract(NEW.change_report_json, '$.totals.files') OR NEW.additions IS NOT json_extract(NEW.change_report_json, '$.totals.additions') OR NEW.deletions IS NOT json_extract(NEW.change_report_json, '$.totals.deletions') ) BEGIN SELECT RAISE(ABORT, 'request change report totals must own headline counts'); END",
  "CREATE TRIGGER request_lifecycle_events_immutable_delete BEFORE DELETE ON request_lifecycle_events BEGIN SELECT RAISE(ABORT, 'request lifecycle events are immutable'); END",
  "CREATE TRIGGER request_lifecycle_events_immutable_update BEFORE UPDATE ON request_lifecycle_events BEGIN SELECT RAISE(ABORT, 'request lifecycle events are immutable'); END",
  "CREATE TRIGGER request_lifecycle_review_submission_attestation BEFORE INSERT ON request_lifecycle_events WHEN NEW.review_submission_id IS NOT NULL BEGIN SELECT CASE WHEN NEW.event_type IN ('returned', 'approved') AND NOT EXISTS (SELECT 1 FROM briefing_submissions s WHERE s.id = NEW.review_submission_id AND s.attestation_kind IN ('operator_statement', 'merge_commit')) THEN RAISE(ABORT, 'A returned or approved request must reference a signed review submission') WHEN NEW.event_type = 'revised' AND NOT EXISTS (SELECT 1 FROM briefing_submissions s WHERE s.id = NEW.review_submission_id AND s.attestation_kind = 'checkpoint') THEN RAISE(ABORT, 'A revised request must reference a checkpoint review submission') END; END",
  "CREATE TRIGGER request_narrative_immutable BEFORE UPDATE OF narrative ON requests WHEN OLD.narrative IS NOT NEW.narrative BEGIN SELECT RAISE(ABORT, 'Request narratives are immutable'); END",
  "CREATE TRIGGER request_publication_reference_immutable BEFORE UPDATE OF space_publication_id ON requests WHEN NEW.space_publication_id IS NOT OLD.space_publication_id BEGIN SELECT RAISE(ABORT, 'publication request reference is immutable'); END",
  "CREATE TRIGGER space_publication_request_binding_immutable BEFORE UPDATE OF request_id,branch,worktree,commit_sha,version_ref,state ON space_publications WHEN OLD.request_id IS NOT NULL AND (NEW.branch IS NOT OLD.branch OR NEW.worktree IS NOT OLD.worktree OR NEW.commit_sha IS NOT OLD.commit_sha OR NEW.version_ref IS NOT OLD.version_ref OR NEW.state IS NOT OLD.state OR (NEW.request_id IS NOT OLD.request_id AND NOT EXISTS ( SELECT 1 FROM requests successor JOIN requests predecessor ON predecessor.id=OLD.request_id WHERE successor.id=NEW.request_id AND successor.supersedes_request_id=OLD.request_id AND successor.space_publication_id=OLD.id AND predecessor.status='pending' ))) BEGIN SELECT RAISE(ABORT, 'publication request binding requires exact pending supersession'); END",
];

const SOURCE = "CASE source WHEN 'auth_queue' THEN 'request_queue' ELSE source END";
const REMEDIATION_STATE = (column: string) =>
  `CASE ${column} WHEN 'awaiting_auth' THEN 'awaiting_request' WHEN 'auth_expired' THEN 'request_expired' ELSE ${column} END`;

/** The value each renamed column takes when its table is copied; other columns copy unchanged. */
const RENAMED_VALUES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  ledger_body_revisions: { source: SOURCE },
  ledger_comments: { source: SOURCE },
  ledger_commit_issue_links: { source: SOURCE },
  ledger_events: {
    source: SOURCE,
    entity_type: "CASE entity_type WHEN 'auth_request' THEN 'request' ELSE entity_type END",
    event_type: "CASE WHEN event_type LIKE 'auth\\_request.%' ESCAPE '\\' THEN 'request.' || substr(event_type, 14) ELSE event_type END",
    payload_json: "CASE entity_type WHEN 'auth_request' THEN replace(payload_json, '\"auth_request_id\":', '\"request_id\":') ELSE payload_json END",
  },
  ledger_issue_checkpoints: { source: SOURCE },
  ledger_issues: { source: SOURCE },
  ledger_relationship_edges: { source: SOURCE },
  ledger_request_issue_links: { source: SOURCE },
  notifications: { subject_kind: "CASE subject_kind WHEN 'auth_request' THEN 'request' ELSE subject_kind END" },
  operational_incident_workflow_events: {
    from_remediation_state: REMEDIATION_STATE("from_remediation_state"),
    to_remediation_state: REMEDIATION_STATE("to_remediation_state"),
  },
  operational_incidents: { remediation_state: REMEDIATION_STATE("remediation_state") },
  permission_grants: { permission: "CASE permission WHEN 'approve_auth' THEN 'approve_request' ELSE permission END" },
};

interface RebuiltTable {
  table: string;
  /** The v278 table under a temporary name. */
  create: string;
  /** Named, because some ledgers order these columns differently from the baseline. */
  columns: readonly string[];
  /** The table's indexes and triggers, which DROP TABLE takes with it. */
  dependents: readonly string[];
}

/** Tables whose CHECK constraints or defaults name a renamed value, at their v278 shape. */
const REBUILT_TABLES: readonly RebuiltTable[] = [
  {
    table: "ledger_body_revisions",
    create: "CREATE TABLE ledger_body_revisions__v278 ( id TEXT PRIMARY KEY, entity_type TEXT NOT NULL CHECK(entity_type IN ('issue_body','issue_work_notes','comment_body')), entity_id TEXT NOT NULL, issue_id TEXT NOT NULL REFERENCES ledger_issues(id) ON DELETE CASCADE, project_id TEXT NOT NULL REFERENCES ledger_projects(id) ON DELETE RESTRICT, revision_no INTEGER NOT NULL, event_id TEXT UNIQUE REFERENCES ledger_events(id) ON DELETE SET NULL, actor_id TEXT, actor_type TEXT NOT NULL CHECK(actor_type IN ('mandible_user','agent','system','external_adapter')), source TEXT NOT NULL CHECK(source IN ('mandible','git_bug','request_queue','session','work_unit','import','system')), reason TEXT NOT NULL DEFAULT 'edit' CHECK(reason IN ('create','edit','import_snapshot','external_update','normalize','migration_snapshot','restore')), occurred_at INTEGER NOT NULL, observed_at INTEGER NOT NULL, base_revision_id TEXT REFERENCES ledger_body_revisions(id) ON DELETE SET NULL, base_hash TEXT, new_hash TEXT NOT NULL, snapshot_body TEXT NOT NULL, patch_format TEXT, patch_text TEXT, metadata_json TEXT NOT NULL DEFAULT '{}', redacted_at INTEGER, redacted_by_actor_id TEXT, redaction_reason TEXT, actor_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT, evidence_method TEXT, evidence_id TEXT REFERENCES attribution_evidence(id) ON DELETE SET NULL, redacted_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT, UNIQUE(entity_type, entity_id, revision_no) )",
    columns: ["id","entity_type","entity_id","issue_id","project_id","revision_no","event_id","actor_id","actor_type","source","reason","occurred_at","observed_at","base_revision_id","base_hash","new_hash","snapshot_body","patch_format","patch_text","metadata_json","redacted_at","redacted_by_actor_id","redaction_reason","actor_user_id","evidence_method","evidence_id","redacted_by_user_id"],
    dependents: [
      "CREATE INDEX idx_ledger_body_revisions_entity ON ledger_body_revisions(entity_type, entity_id, revision_no)",
      "CREATE INDEX idx_ledger_body_revisions_event ON ledger_body_revisions(event_id) WHERE event_id IS NOT NULL",
      "CREATE INDEX idx_ledger_body_revisions_issue ON ledger_body_revisions(issue_id, occurred_at)",
    ],
  },
  {
    table: "ledger_comments",
    create: "CREATE TABLE ledger_comments__v278 ( id TEXT PRIMARY KEY, issue_id TEXT NOT NULL REFERENCES ledger_issues(id) ON DELETE CASCADE, ordinal INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL, author_actor_id TEXT, author_actor_type TEXT NOT NULL CHECK(author_actor_type IN ('mandible_user','agent','system','external_adapter')), author_display TEXT NOT NULL DEFAULT '', source TEXT NOT NULL CHECK(source IN ('mandible','git_bug','request_queue','session','work_unit','import','system')), created_at INTEGER NOT NULL, updated_at INTEGER, deleted_at INTEGER , author_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT, evidence_method TEXT, evidence_id TEXT REFERENCES attribution_evidence(id) ON DELETE SET NULL)",
    columns: ["id","issue_id","ordinal","body","author_actor_id","author_actor_type","author_display","source","created_at","updated_at","deleted_at","author_user_id","evidence_method","evidence_id"],
    dependents: [
      "CREATE INDEX idx_ledger_comments_author_user ON ledger_comments(author_user_id) WHERE author_user_id IS NOT NULL",
      "CREATE INDEX idx_ledger_comments_issue_activity ON ledger_comments(issue_id, created_at, deleted_at, updated_at)",
      "CREATE UNIQUE INDEX idx_ledger_comments_issue_ordinal ON ledger_comments(issue_id, ordinal) WHERE ordinal > 0",
      "CREATE TRIGGER issue_search_comment_insert AFTER INSERT ON ledger_comments BEGIN UPDATE issue_search SET comments = COALESCE((SELECT group_concat(body, char(10) ORDER BY created_at) FROM ledger_comments WHERE issue_id = NEW.issue_id AND deleted_at IS NULL), '') WHERE rowid = (SELECT rowid FROM ledger_issues WHERE id = NEW.issue_id); END",
      "CREATE TRIGGER issue_search_comment_update AFTER UPDATE OF body, deleted_at ON ledger_comments BEGIN UPDATE issue_search SET comments = COALESCE((SELECT group_concat(body, char(10) ORDER BY created_at) FROM ledger_comments WHERE issue_id = NEW.issue_id AND deleted_at IS NULL), '') WHERE rowid = (SELECT rowid FROM ledger_issues WHERE id = NEW.issue_id); END",
      "CREATE TRIGGER issue_search_comment_delete AFTER DELETE ON ledger_comments BEGIN UPDATE issue_search SET comments = COALESCE((SELECT group_concat(body, char(10) ORDER BY created_at) FROM ledger_comments WHERE issue_id = OLD.issue_id AND deleted_at IS NULL), '') WHERE rowid = (SELECT rowid FROM ledger_issues WHERE id = OLD.issue_id); END",
    ],
  },
  {
    table: "ledger_commit_issue_links",
    create: "CREATE TABLE ledger_commit_issue_links__v278 ( commit_sha TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES ledger_projects(id) ON DELETE RESTRICT, issue_id TEXT NOT NULL REFERENCES ledger_issues(id) ON DELETE RESTRICT, link_type TEXT NOT NULL DEFAULT 'fixed_by', source TEXT NOT NULL DEFAULT 'request_queue', created_at INTEGER NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (commit_sha, issue_id, link_type) )",
    columns: ["commit_sha","project_id","issue_id","link_type","source","created_at","metadata_json"],
    dependents: [
      "CREATE INDEX idx_ledger_commit_issue_issue ON ledger_commit_issue_links(issue_id)",
    ],
  },
  {
    table: "ledger_events",
    create: "CREATE TABLE ledger_events__v278 ( id TEXT PRIMARY KEY, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, event_type TEXT NOT NULL, actor_id TEXT, actor_type TEXT NOT NULL CHECK(actor_type IN ('mandible_user','agent','system','external_adapter')), source TEXT NOT NULL CHECK(source IN ('mandible','git_bug','request_queue','session','work_unit','import','system')), payload_json TEXT NOT NULL DEFAULT '{}', occurred_at INTEGER NOT NULL, observed_at INTEGER NOT NULL , actor_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT, evidence_method TEXT, evidence_id TEXT REFERENCES attribution_evidence(id) ON DELETE SET NULL)",
    columns: ["id","entity_type","entity_id","event_type","actor_id","actor_type","source","payload_json","occurred_at","observed_at","actor_user_id","evidence_method","evidence_id"],
    dependents: [
      "CREATE INDEX idx_ledger_events_actor_user ON ledger_events(actor_user_id) WHERE actor_user_id IS NOT NULL",
      "CREATE INDEX idx_ledger_events_entity ON ledger_events(entity_type, entity_id, occurred_at)",
      "CREATE INDEX idx_ledger_events_occurred ON ledger_events(occurred_at DESC)",
      "CREATE INDEX idx_ledger_events_payload_issue ON ledger_events(json_extract(payload_json, '$.issue_id'), event_type) WHERE entity_type != 'issue'",
      "CREATE INDEX idx_ledger_events_issue_type ON ledger_events(entity_id, event_type) WHERE entity_type = 'issue'",
      "CREATE INDEX idx_ledger_events_issue_label ON ledger_events(json_extract(payload_json, '$.label'), entity_id, occurred_at, observed_at) WHERE entity_type = 'issue' AND event_type = 'label.updated'",
    ],
  },
  {
    table: "ledger_issue_checkpoints",
    create: "CREATE TABLE ledger_issue_checkpoints__v278 ( id TEXT PRIMARY KEY, issue_id TEXT NOT NULL REFERENCES ledger_issues(id) ON DELETE CASCADE, kind TEXT NOT NULL, payload_json TEXT NOT NULL, author_actor_id TEXT, author_actor_type TEXT NOT NULL CHECK(author_actor_type IN ('mandible_user','agent','system','external_adapter')), author_display TEXT NOT NULL DEFAULT '', source TEXT NOT NULL CHECK(source IN ('mandible','git_bug','request_queue','session','work_unit','import','system')), created_at INTEGER NOT NULL , author_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT, evidence_method TEXT, evidence_id TEXT REFERENCES attribution_evidence(id) ON DELETE SET NULL)",
    columns: ["id","issue_id","kind","payload_json","author_actor_id","author_actor_type","author_display","source","created_at","author_user_id","evidence_method","evidence_id"],
    dependents: [
      "CREATE INDEX idx_ledger_issue_checkpoints_issue_created ON ledger_issue_checkpoints(issue_id, created_at DESC)",
      "CREATE INDEX idx_ledger_issue_checkpoints_issue_kind_created ON ledger_issue_checkpoints(issue_id, kind, created_at DESC)",
    ],
  },
  {
    table: "ledger_issues",
    create: "CREATE TABLE ledger_issues__v278 ( id TEXT PRIMARY KEY, short_id TEXT NOT NULL DEFAULT '', project_id TEXT NOT NULL REFERENCES ledger_projects(id) ON DELETE RESTRICT, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', work_notes TEXT NOT NULL DEFAULT '', status TEXT NOT NULL CHECK(status IN ('open','closed')), resolution TEXT CHECK(resolution IN ('delivered','duplicate','wontfix') OR resolution IS NULL), kind TEXT NOT NULL DEFAULT 'unknown' CHECK(kind IN ('bug','feature','maintenance','experiment','tracker','umbrella','unknown')), priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')), author_actor_id TEXT, author_actor_type TEXT NOT NULL DEFAULT 'external_adapter' CHECK(author_actor_type IN ('mandible_user','agent','system','external_adapter')), author_display TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'mandible' CHECK(source IN ('mandible','git_bug','request_queue','session','work_unit','import','system')), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER, deleted_at INTEGER , worker_status TEXT NOT NULL DEFAULT 'none' CHECK(worker_status IN ('none','in_progress','done','blocked','pivot-needed')), author_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT, evidence_method TEXT, evidence_id TEXT REFERENCES attribution_evidence(id) ON DELETE SET NULL, remainder TEXT CHECK(remainder IS NULL OR length(trim(remainder)) > 0), remainder_set_at INTEGER, CHECK((status = 'open' AND resolution IS NULL) OR (status = 'closed' AND resolution IS NOT NULL)))",
    columns: ["id","short_id","project_id","title","body","work_notes","status","resolution","kind","priority","author_actor_id","author_actor_type","author_display","source","created_at","updated_at","closed_at","deleted_at","worker_status","author_user_id","evidence_method","evidence_id","remainder","remainder_set_at"],
    dependents: [
      "CREATE INDEX idx_ledger_issues_graph_summary ON ledger_issues(updated_at, created_at, id, short_id, project_id, title, status) WHERE deleted_at IS NULL",
      "CREATE INDEX idx_ledger_issues_project_summary ON ledger_issues(project_id, created_at, short_id, id, title, status, resolution, kind, priority, deleted_at)",
      "CREATE INDEX idx_ledger_issues_author_user ON ledger_issues(author_user_id) WHERE author_user_id IS NOT NULL",
      "CREATE INDEX idx_ledger_issues_kind ON ledger_issues(kind)",
      "CREATE UNIQUE INDEX idx_ledger_issues_project_short_id ON ledger_issues(project_id, short_id) WHERE short_id != ''",
      "CREATE INDEX idx_ledger_issues_project_status_updated ON ledger_issues(project_id, status, updated_at DESC)",
      "CREATE TRIGGER issue_search_issue_insert AFTER INSERT ON ledger_issues BEGIN INSERT INTO issue_search(rowid, title, body, comments) VALUES (NEW.rowid, NEW.title, NEW.body, ''); END",
      "CREATE TRIGGER issue_search_issue_update AFTER UPDATE OF title, body ON ledger_issues BEGIN UPDATE issue_search SET title = NEW.title, body = NEW.body WHERE rowid = NEW.rowid; END",
      "CREATE TRIGGER issue_search_issue_delete AFTER DELETE ON ledger_issues BEGIN DELETE FROM issue_search WHERE rowid = OLD.rowid; END",
    ],
  },
  {
    table: "ledger_relationship_edges",
    create: "CREATE TABLE ledger_relationship_edges__v278 ( id TEXT PRIMARY KEY, source_entity_type TEXT NOT NULL CHECK(source_entity_type IN ('issue','comment')), source_entity_id TEXT NOT NULL, source_project_id TEXT NOT NULL REFERENCES ledger_projects(id) ON DELETE RESTRICT, source_issue_id TEXT NOT NULL REFERENCES ledger_issues(id) ON DELETE CASCADE, target_entity_type TEXT NOT NULL CHECK(target_entity_type IN ('issue','comment')), target_entity_id TEXT NOT NULL, target_project_id TEXT NOT NULL REFERENCES ledger_projects(id) ON DELETE RESTRICT, target_issue_id TEXT NOT NULL REFERENCES ledger_issues(id) ON DELETE CASCADE, link_type TEXT NOT NULL CHECK(link_type IN ('parent_child','blocks','duplicate_of','related','references','fixed_by','caused_by','implements','tests')), provenance TEXT NOT NULL DEFAULT 'manual' CHECK(provenance IN ('manual','imported','derived','system')), note TEXT, action_id TEXT NOT NULL, actor_id TEXT, actor_type TEXT NOT NULL CHECK(actor_type IN ('mandible_user','agent','system','external_adapter')), source TEXT NOT NULL CHECK(source IN ('mandible','git_bug','request_queue','session','work_unit','import','system')), metadata_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER, actor_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT, evidence_method TEXT, evidence_id TEXT REFERENCES attribution_evidence(id) ON DELETE SET NULL, UNIQUE(source_entity_type, source_entity_id, target_entity_type, target_entity_id, link_type) )",
    columns: ["id","source_entity_type","source_entity_id","source_project_id","source_issue_id","target_entity_type","target_entity_id","target_project_id","target_issue_id","link_type","provenance","note","action_id","actor_id","actor_type","source","metadata_json","created_at","updated_at","deleted_at","actor_user_id","evidence_method","evidence_id"],
    dependents: [
      "CREATE INDEX idx_ledger_relationship_edges_action ON ledger_relationship_edges(action_id)",
      "CREATE INDEX idx_ledger_relationship_edges_source ON ledger_relationship_edges(source_entity_type, source_entity_id, deleted_at)",
      "CREATE INDEX idx_ledger_relationship_edges_source_issue ON ledger_relationship_edges(source_issue_id, deleted_at)",
      "CREATE INDEX idx_ledger_relationship_edges_target ON ledger_relationship_edges(target_entity_type, target_entity_id, deleted_at)",
      "CREATE INDEX idx_ledger_relationship_edges_target_issue ON ledger_relationship_edges(target_issue_id, deleted_at)",
    ],
  },
  {
    table: "ledger_request_issue_links",
    create: "CREATE TABLE ledger_request_issue_links__v278 ( request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE, issue_id TEXT NOT NULL REFERENCES ledger_issues(id) ON DELETE RESTRICT, link_type TEXT NOT NULL DEFAULT 'references', source TEXT NOT NULL DEFAULT 'request_queue', created_at INTEGER NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (request_id, issue_id, link_type) )",
    columns: ["request_id","issue_id","link_type","source","created_at","metadata_json"],
    dependents: [
      "CREATE INDEX idx_ledger_request_issue_issue ON ledger_request_issue_links(issue_id)",
    ],
  },
  {
    table: "notifications",
    create: "CREATE TABLE notifications__v278 ( id TEXT PRIMARY KEY, subject_kind TEXT NOT NULL, subject_id TEXT NOT NULL, recipient_kind TEXT NOT NULL CHECK(recipient_kind IN ('session','user')), recipient_provider TEXT, recipient_id TEXT NOT NULL, responsible_agent_ref TEXT, raised_at INTEGER NOT NULL, delivered_at INTEGER, text TEXT, review_submission_id TEXT REFERENCES briefing_submissions(id) ON DELETE RESTRICT, sender_agent_ref TEXT CHECK(sender_agent_ref IS NULL OR subject_kind = 'message'), basis TEXT CHECK(basis IS NULL OR subject_kind = 'request'), CHECK((recipient_kind = 'session') = (recipient_provider IS NOT NULL)), CHECK((recipient_kind = 'session') = (responsible_agent_ref IS NOT NULL)), CHECK(recipient_kind = 'session' OR text IS NOT NULL), CHECK(delivered_at IS NULL OR text IS NOT NULL) )",
    columns: ["id","subject_kind","subject_id","recipient_kind","recipient_provider","recipient_id","responsible_agent_ref","raised_at","delivered_at","text","review_submission_id","sender_agent_ref","basis"],
    dependents: [
      "CREATE INDEX idx_notifications_undelivered ON notifications(recipient_provider, recipient_id) WHERE delivered_at IS NULL AND recipient_kind = 'session'",
      "CREATE INDEX idx_notifications_subject ON notifications(subject_kind, subject_id, raised_at)",
      "CREATE INDEX idx_notifications_raised ON notifications(raised_at)",
      "CREATE INDEX idx_notifications_undelivered_messages ON notifications(responsible_agent_ref) WHERE delivered_at IS NULL AND subject_kind = 'message'",
    ],
  },
  {
    table: "operational_incident_workflow_events",
    create: "CREATE TABLE operational_incident_workflow_events__v278 ( id TEXT PRIMARY KEY, incident_id TEXT NOT NULL REFERENCES operational_incidents(id) ON DELETE RESTRICT, kind TEXT NOT NULL CHECK(kind IN ( 'attention_acknowledged', 'operator_closed', 'prepare_fix_confirmed', 'dispatch_failed', 'remediation_transition' )), authority TEXT NOT NULL CHECK(authority IN ('user','server')), actor_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT, from_attention_state TEXT CHECK(from_attention_state IS NULL OR from_attention_state IN ('unacknowledged','acknowledged')), to_attention_state TEXT CHECK(to_attention_state IS NULL OR to_attention_state IN ('unacknowledged','acknowledged')), from_remediation_state TEXT CHECK(from_remediation_state IS NULL OR from_remediation_state IN ( 'none','triaging','fix_prepared','awaiting_request','request_expired', 'awaiting_deploy','awaiting_verification','complete' )), to_remediation_state TEXT CHECK(to_remediation_state IS NULL OR to_remediation_state IN ( 'none','triaging','fix_prepared','awaiting_request','request_expired', 'awaiting_deploy','awaiting_verification','complete' )), agent_dispatch_event_id TEXT REFERENCES agent_dispatch_events(id) ON DELETE RESTRICT, request_id TEXT, deploy_ref TEXT, verification_run_id TEXT, reason TEXT, metadata_json TEXT CHECK(metadata_json IS NULL OR json_valid(metadata_json)), created_at INTEGER NOT NULL, CHECK(authority != 'user' OR actor_user_id IS NOT NULL) )",
    columns: ["id","incident_id","kind","authority","actor_user_id","from_attention_state","to_attention_state","from_remediation_state","to_remediation_state","agent_dispatch_event_id","request_id","deploy_ref","verification_run_id","reason","metadata_json","created_at"],
    dependents: [
      "CREATE INDEX idx_operational_incident_workflow_incident ON operational_incident_workflow_events(incident_id, created_at, id)",
      "CREATE INDEX idx_operational_incident_workflow_dispatch ON operational_incident_workflow_events(agent_dispatch_event_id) WHERE agent_dispatch_event_id IS NOT NULL",
      "CREATE INDEX idx_operational_incident_workflow_request ON operational_incident_workflow_events(request_id) WHERE request_id IS NOT NULL",
    ],
  },
  {
    table: "operational_incidents",
    create: "CREATE TABLE operational_incidents__v278 ( id TEXT PRIMARY KEY, executor TEXT NOT NULL, task TEXT NOT NULL, condition TEXT NOT NULL CHECK(condition IN ( 'failed_permanent', 'timeout', 'circuit_open', 'publish_stale', 'publish_quarantined', 'containment_blocked' )), first_seen INTEGER NOT NULL, observation_state TEXT NOT NULL CHECK(observation_state IN ('active','recovered')), attention_state TEXT NOT NULL DEFAULT 'unacknowledged' CHECK(attention_state IN ('unacknowledged','acknowledged')), remediation_state TEXT NOT NULL DEFAULT 'none' CHECK(remediation_state IN ( 'none', 'triaging', 'fix_prepared', 'awaiting_request', 'request_expired', 'awaiting_deploy', 'awaiting_verification', 'complete' )), latest_event_seq INTEGER NOT NULL CHECK(latest_event_seq IN (1,2)), latest_observed_at INTEGER NOT NULL, latest_event_id TEXT NOT NULL, latest_telemetry_json TEXT NOT NULL CHECK(json_valid(latest_telemetry_json)), latest_telemetry_sha256 TEXT NOT NULL CHECK(length(latest_telemetry_sha256) = 64), provenance TEXT NOT NULL DEFAULT 'executor_asserted_unverified' CHECK(provenance = 'executor_asserted_unverified'), posted_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT, recovered_at INTEGER, recovery_run_id TEXT, acknowledged_at INTEGER, acknowledged_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT, resolved_at INTEGER, resolution_kind TEXT CHECK(resolution_kind IS NULL OR resolution_kind IN ('successful_run','operator_closure')), operator_closed_at INTEGER, operator_closed_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(executor, task, condition, first_seen), CHECK( (observation_state = 'active' AND recovered_at IS NULL AND recovery_run_id IS NULL) OR (observation_state = 'recovered' AND recovered_at IS NOT NULL AND recovery_run_id IS NOT NULL) ), CHECK( (attention_state = 'unacknowledged' AND acknowledged_at IS NULL AND acknowledged_by_user_id IS NULL) OR (attention_state = 'acknowledged' AND acknowledged_at IS NOT NULL AND acknowledged_by_user_id IS NOT NULL) ), CHECK( (resolution_kind IS NULL AND resolved_at IS NULL) OR (resolution_kind IS NOT NULL AND resolved_at IS NOT NULL) ), CHECK( resolution_kind != 'successful_run' OR observation_state = 'recovered' ), CHECK( resolution_kind != 'operator_closure' OR (operator_closed_at IS NOT NULL AND operator_closed_by_user_id IS NOT NULL) ), CHECK( (resolved_at IS NULL AND remediation_state != 'complete') OR (resolved_at IS NOT NULL AND remediation_state = 'complete') ) )",
    columns: ["id","executor","task","condition","first_seen","observation_state","attention_state","remediation_state","latest_event_seq","latest_observed_at","latest_event_id","latest_telemetry_json","latest_telemetry_sha256","provenance","posted_by_user_id","recovered_at","recovery_run_id","acknowledged_at","acknowledged_by_user_id","resolved_at","resolution_kind","operator_closed_at","operator_closed_by_user_id","created_at","updated_at"],
    dependents: [
      "CREATE INDEX idx_operational_incidents_queue ON operational_incidents( resolved_at, observation_state, attention_state, first_seen DESC, id )",
      "CREATE INDEX idx_operational_incidents_task_history ON operational_incidents(executor, task, condition, first_seen DESC)",
      "CREATE INDEX idx_operational_incidents_badge ON operational_incidents(attention_state, first_seen DESC) WHERE resolved_at IS NULL AND observation_state = 'active' AND attention_state = 'unacknowledged'",
    ],
  },
  {
    table: "permission_grants",
    create: "CREATE TABLE permission_grants__v278 ( id TEXT PRIMARY KEY, subject_type TEXT NOT NULL CHECK(subject_type IN ('user','group')), subject_id TEXT NOT NULL, permission TEXT NOT NULL CHECK(permission IN ('approve_request','spawn_console','change_settings','backup','open_path','ask.create')), created_at INTEGER NOT NULL )",
    columns: ["id","subject_type","subject_id","permission","created_at"],
    dependents: [
      "CREATE INDEX idx_permission_grants_subject ON permission_grants(subject_type, subject_id)",
      "CREATE UNIQUE INDEX uq_permission_grants_global ON permission_grants(subject_type, subject_id, permission)",
    ],
  },

];

function rebuildStatements({ table, create, columns, dependents }: RebuiltTable): string[] {
  const values = RENAMED_VALUES[table] ?? {};
  for (const column of Object.keys(values)) {
    if (!columns.includes(column)) throw new Error(`v278 renames ${table}.${column}, which the table does not have`);
  }
  return [
    create,
    // Rowids are kept: issue search, event cursors and notification sequences are keyed by them.
    `INSERT INTO ${table}__v278 (rowid, ${columns.join(", ")}) SELECT rowid, ${columns.map((column) => values[column] ?? column).join(", ")} FROM ${table}`,
    `DROP TABLE ${table}`,
    `ALTER TABLE ${table}__v278 RENAME TO ${table}`,
    ...dependents,
  ];
}

const RENAMED_SETTINGS: ReadonlyArray<readonly [string, string]> = [
  ["auth_hooks.path", "request_hooks.path"],
  ["auth.auto_show_console_on_approval", "request.auto_show_console_on_approval"],
  ["auth.auto_return_to_overview_on_success", "request.auto_return_to_overview_on_success"],
  ["auth.retain_finalized_selection", "request.retain_finalized_selection"],
];

function assertNoRetiredValues(db: Db): void {
  const residue = db.prepare(`
    SELECT 'ledger_events' AS at, COUNT(*) AS n FROM ledger_events
     WHERE source = 'auth_queue' OR entity_type = 'auth_request' OR event_type LIKE 'auth\\_request.%' ESCAPE '\\'
        OR (entity_type = 'request' AND json_extract(payload_json, '$.auth_request_id') IS NOT NULL)
    UNION ALL SELECT 'ledger_labels', COUNT(*) FROM ledger_labels WHERE source = 'auth_queue'
    UNION ALL SELECT 'settings', COUNT(*) FROM settings WHERE key IN (${RENAMED_SETTINGS.map(([from]) => `'${from}'`).join(", ")})
  `).all() as Array<{ at: string; n: number }>;
  const found = residue.filter(({ n }) => n > 0);
  if (found.length > 0) throw new Error(`v278 left retired values in ${found.map(({ at, n }) => `${at} (${n})`).join(", ")}`);
}

export const REQUEST_RENAME_MIGRATIONS: readonly Migration[] = [
  {
    version: 277,
    name: "request_schema_names",
    backup: "request-schema-names",
    statements: [
      ...RETIRED_INDEXES_AND_TRIGGERS.map(([kind, name]) => `DROP ${kind} ${name}`),
      ...RENAMED_TABLES.map(([from, to]) => `ALTER TABLE ${from} RENAME TO ${to}`),
      ...RENAMED_COLUMNS.map(([table, from, to]) => `ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`),
      ...RENAMED_INDEXES_AND_TRIGGERS,
    ],
  },
  {
    version: 278,
    name: "request_row_values",
    backup: "request-row-values",
    requires_foreign_keys_off: true,
    statements: [
      // Each swap renames a copy into the place of a dropped table that other
      // tables' triggers name; the modern rename refuses that intermediate schema.
      "PRAGMA legacy_alter_table = ON",
      ...REBUILT_TABLES.flatMap(rebuildStatements),
      "PRAGMA legacy_alter_table = OFF",
      "UPDATE ledger_labels SET source = 'request_queue' WHERE source = 'auth_queue'",
      ...RENAMED_SETTINGS.map(([from, to]) => `UPDATE settings SET key = '${to}' WHERE key = '${from}'`),
    ],
    apply: assertNoRetiredValues,
  },
];
