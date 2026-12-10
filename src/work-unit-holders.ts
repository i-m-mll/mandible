import type { Db } from "./db.js";

/**
 * Each place a work unit records a session as having held it: each side of
 * its responsibility transfers, its current responsibility, its assignment,
 * and the worker and claimant sessions of units claimed before custody was
 * recorded. `key` and `where` qualify columns with the prefix they are given;
 * each key expression, under its `where`, has an index in `WORK_UNIT_HOLDER_INDEXES`.
 */
const HOLDER_SOURCES: ReadonlyArray<{ table: string; id: string; key: (q: string) => string; where?: (q: string) => string }> = [
  { table: "work_units", id: "id", key: (q) => `${q}responsibility_session_id` },
  { table: "work_units", id: "id", key: (q) => `${q}assigned_session_id` },
  {
    table: "work_units", id: "id",
    key: (q) => `COALESCE(json_extract(${q}assignment_target_json, '$.agent_ref'), json_extract(${q}assignment_target_json, '$.session_id'))`,
    where: (q) => `${q}assignment_target_json IS NOT NULL`,
  },
  { table: "work_units", id: "id", key: (q) => `${q}worker_provider_session_id` },
  { table: "work_units", id: "id", key: (q) => `${q}provider_session_id` },
  { table: "responsibility_events", id: "entity_id", key: (q) => `${q}prior_session_id`, where: (q) => `+${q}entity_kind = 'work_unit'` },
  { table: "responsibility_events", id: "entity_id", key: (q) => `${q}new_session_id`, where: (q) => `+${q}entity_kind = 'work_unit'` },
];

/** One index per holder key, so a keyed lookup reads only the units its keys hold. */
export const WORK_UNIT_HOLDER_INDEXES = [
  "CREATE INDEX idx_work_units_responsibility_session ON work_units(responsibility_session_id) WHERE responsibility_session_id IS NOT NULL",
  "CREATE INDEX idx_work_units_assigned_session ON work_units(assigned_session_id) WHERE assigned_session_id IS NOT NULL",
  "CREATE INDEX idx_work_units_assignment_holder ON work_units(COALESCE(json_extract(assignment_target_json, '$.agent_ref'), json_extract(assignment_target_json, '$.session_id'))) WHERE assignment_target_json IS NOT NULL",
  "CREATE INDEX idx_work_units_worker_session ON work_units(worker_provider_session_id) WHERE worker_provider_session_id IS NOT NULL",
  "CREATE INDEX idx_work_units_claimant_session ON work_units(provider_session_id) WHERE provider_session_id IS NOT NULL",
  "CREATE INDEX idx_responsibility_events_prior_session ON responsibility_events(prior_session_id) WHERE prior_session_id IS NOT NULL",
  "CREATE INDEX idx_responsibility_events_new_session ON responsibility_events(new_session_id) WHERE new_session_id IS NOT NULL",
];

const sourceWhere = (source: typeof HOLDER_SOURCES[number]) => source.where ? `${source.where("h.")} AND ` : "";

/**
 * SQL selecting `(work_unit_id, session_key)` for every session a work unit
 * records as having held it. Keys are stored session aliases; a reader
 * normalizes them with `summarizeSessionKey` or matches them against
 * `sessionAliasIds`.
 */
export const WORK_UNIT_HOLDERS_SQL = HOLDER_SOURCES.map((source) =>
  `SELECT h.${source.id} AS work_unit_id, ${source.key("h.")} AS session_key FROM ${source.table} h
    WHERE ${sourceWhere(source)}${source.key("h.")} IS NOT NULL`).join("\n  UNION ");

/**
 * SQL selecting, as `work_unit_id`, every work unit held under a key in the
 * JSON array bound at `keysParam` or starting with a prefix in the JSON array
 * bound at `prefixesParam`, through each key's index.
 */
export function workUnitsHeldBySql(keysParam: string, prefixesParam: string): string {
  return HOLDER_SOURCES.flatMap((source) => [
    `SELECT h.${source.id} AS work_unit_id FROM json_each(${keysParam}) k
      CROSS JOIN ${source.table} h ON ${sourceWhere(source)}${source.key("h.")} = k.value`,
    `SELECT h.${source.id} AS work_unit_id FROM json_each(${prefixesParam}) p
      CROSS JOIN ${source.table} h ON ${sourceWhere(source)}${source.key("h.")} >= p.value AND ${source.key("h.")} < p.value || char(1114111)`,
  ]).join("\n  UNION ");
}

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
