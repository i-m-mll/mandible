import type { Db } from "./db.js";

/**
 * SQL selecting `(work_unit_id, session_key)` for every session a work unit
 * records as having held it: each side of its responsibility transfers, its
 * current responsibility, its assignment, and the worker and claimant sessions
 * of units claimed before custody was recorded. Keys are stored session
 * aliases; a reader normalizes them with `summarizeSessionKey` or matches them
 * against `sessionAliasIds`.
 */
export const WORK_UNIT_HOLDERS_SQL = `
  SELECT id AS work_unit_id, responsibility_session_id AS session_key FROM work_units WHERE responsibility_session_id IS NOT NULL
  UNION SELECT id, assigned_session_id FROM work_units WHERE assigned_session_id IS NOT NULL
  UNION SELECT id, COALESCE(json_extract(assignment_target_json, '$.agent_ref'), json_extract(assignment_target_json, '$.session_id'))
    FROM work_units WHERE assignment_target_json IS NOT NULL
  UNION SELECT id, worker_provider_session_id FROM work_units WHERE worker_provider_session_id IS NOT NULL
  UNION SELECT id, provider_session_id FROM work_units WHERE provider_session_id IS NOT NULL
  UNION SELECT entity_id, prior_session_id FROM responsibility_events WHERE entity_kind = 'work_unit' AND prior_session_id IS NOT NULL
  UNION SELECT entity_id, new_session_id FROM responsibility_events WHERE entity_kind = 'work_unit' AND new_session_id IS NOT NULL`;

/** The stored session keys that held each of `workUnitIds`. */
export function workUnitHolderKeys(db: Db, workUnitIds: readonly string[]): Map<string, string[]> {
  const holders = new Map<string, string[]>(workUnitIds.map((id) => [id, []]));
  if (workUnitIds.length === 0) return holders;
  const rows = db.prepare(`SELECT work_unit_id, session_key FROM (${WORK_UNIT_HOLDERS_SQL})
    WHERE session_key != '' AND work_unit_id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(workUnitIds)) as Array<{ work_unit_id: string; session_key: string }>;
  for (const row of rows) holders.get(row.work_unit_id)!.push(row.session_key);
  return holders;
}
