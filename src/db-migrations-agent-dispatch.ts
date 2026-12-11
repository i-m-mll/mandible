import type { Migration } from "./db-migrations.js";

/**
 * A dispatch event: who started which session for which subject, in which
 * provider's app, and how the start ended. `started` carries the session id,
 * `composed` none (the Claude app has the prompt in its composer), `failed`
 * the error and, when a thread was already created, its id.
 */
export const agentDispatchEventsTable = (name: string) => `CREATE TABLE ${name} (
  id TEXT PRIMARY KEY,
  subject_kind TEXT NOT NULL CHECK(subject_kind IN ('issue','incident','agenda_items')),
  issue_id TEXT,
  incident_id TEXT REFERENCES operational_incidents(id) ON DELETE RESTRICT,
  incident_telemetry_sha256 TEXT CHECK(incident_telemetry_sha256 IS NULL OR length(incident_telemetry_sha256) = 64),
  agenda_item_ids TEXT CHECK(agenda_item_ids IS NULL OR (json_valid(agenda_item_ids)
    AND json_type(agenda_item_ids) = 'array' AND json_array_length(agenda_item_ids) > 0)),
  actor_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  provider TEXT NOT NULL CHECK(provider IN ('claude','codex')),
  instruction TEXT, cwd TEXT NOT NULL,
  prompt_path TEXT, prompt_sha256 TEXT,
  status TEXT NOT NULL CHECK(status IN ('dispatching','started','composed','failed')),
  session_id TEXT, error TEXT,
  created_at INTEGER NOT NULL, settled_at INTEGER,
  CHECK((subject_kind = 'issue' AND issue_id IS NOT NULL AND incident_id IS NULL AND agenda_item_ids IS NULL AND instruction IS NOT NULL)
     OR (subject_kind = 'incident' AND incident_id IS NOT NULL AND incident_telemetry_sha256 IS NOT NULL
         AND issue_id IS NULL AND agenda_item_ids IS NULL AND instruction IS NOT NULL)
     OR (subject_kind = 'agenda_items' AND agenda_item_ids IS NOT NULL AND issue_id IS NULL AND incident_id IS NULL
         AND instruction IS NULL))
)`;

export const AGENT_DISPATCH_EVENT_INDEXES = [
  "CREATE INDEX idx_agent_dispatch_events_issue\n         ON agent_dispatch_events(issue_id, created_at DESC)",
  "CREATE INDEX idx_agent_dispatch_events_incident\n        ON agent_dispatch_events(incident_id, created_at DESC)",
] as const;

const KEPT_COLUMNS = `id, subject_kind, issue_id, incident_id, incident_telemetry_sha256, actor_user_id, provider, instruction, cwd,
  prompt_path, prompt_sha256, session_id, error, created_at, settled_at`;

/**
 * Dispatch starts sessions in the provider's app instead of a claude-spawn
 * tmux server: the handle and attach command go, a `dispatched` event becomes
 * `started`, and agenda items become a subject.
 */
export const AGENT_DISPATCH_STARTERS_MIGRATION: Migration = {
  version: 299,
  name: "agent_dispatch_starters",
  backup: true,
  requires_foreign_keys_off: true,
  statements: [
    // Incident workflow events reference agent_dispatch_events by name.
    "PRAGMA legacy_alter_table = ON",
    agentDispatchEventsTable("agent_dispatch_events__v299"),
    `INSERT INTO agent_dispatch_events__v299 (${KEPT_COLUMNS}, status)
      SELECT ${KEPT_COLUMNS}, CASE status WHEN 'dispatched' THEN 'started' ELSE status END FROM agent_dispatch_events`,
    "DROP TABLE agent_dispatch_events",
    "ALTER TABLE agent_dispatch_events__v299 RENAME TO agent_dispatch_events",
    "PRAGMA legacy_alter_table = OFF",
    ...AGENT_DISPATCH_EVENT_INDEXES,
  ],
};
