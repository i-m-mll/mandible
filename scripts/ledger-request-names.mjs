/**
 * The request tables' names in one ledger, chosen by the schema version it
 * records. Migration 277 renamed the `auth_*` request tables and their
 * `auth_request_id` columns. A new release's scripts, and the source modules
 * they import, read the installation ledger while it is still at the
 * predecessor's schema (acceptance, arm, pre-drain) and again after the new
 * daemon has migrated it. `bun run check` fails once
 * MINIMUM_SUPPORTED_SCHEMA_VERSION reaches REQUEST_RENAME_SCHEMA_VERSION; then
 * this module is deleted and its callers name the tables directly.
 */
export const REQUEST_RENAME_SCHEMA_VERSION = 277;

const renamed = Object.freeze({
  requests: 'requests',
  request_actions: 'request_actions',
  request_lifecycle_events: 'request_lifecycle_events',
  request_hook_executions: 'request_hook_executions',
  request_candidate_acceptances: 'request_candidate_acceptances',
  request_go_live_supersessions: 'request_go_live_supersessions',
  request_id: 'request_id',
  /** Every column of a table that carries the request column, with that column under its current name. */
  withRequestId: '*',
});

const predecessor = Object.freeze({
  requests: 'auth_requests',
  request_actions: 'auth_request_actions',
  request_lifecycle_events: 'auth_request_lifecycle_events',
  request_hook_executions: 'auth_hook_executions',
  request_candidate_acceptances: 'auth_candidate_acceptances',
  request_go_live_supersessions: 'auth_go_live_supersessions',
  request_id: 'auth_request_id',
  withRequestId: '*, auth_request_id AS request_id',
});

/** @param {{ prepare(sql: string): { get(...params: unknown[]): unknown } }} db */
export function ledgerRequestNames(db) {
  const row = /** @type {{ value: string } | undefined} */ (db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get());
  const version = Number(row?.value);
  if (!Number.isInteger(version)) throw new Error('The ledger records no schema version.');
  return version < REQUEST_RENAME_SCHEMA_VERSION ? predecessor : renamed;
}
