import { conversationAgentRef, conversationExecutionIdentity } from "./conversation-agent-identity.js";
import { parseExactAgentRef } from "./ambient-provider-identity.js";
import type { Db } from "./db.js";
import { columnExists } from "./db-introspection.js";
import { currentPathSql } from "./conversations/current-path.js";
import { CONVERSATION_IDENTITY_AGENT_KEY_SQL } from "./conversations/identity.js";

import { CONVERSATION_SOURCE_TO_PROVIDER } from "./provider-identities.js";
export { CONVERSATION_SOURCE_TO_PROVIDER, PROVIDER_TO_CONVERSATION_SOURCE } from "./provider-identities.js";

export type ProviderSessionIngestion =
  | {
    status: "ingested";
    agent_ref: string | null;
    provider: string;
    provider_session_id: string;
    /** The transcript's current path; null for a creation shell without one. */
    source_path: string | null;
    cwd: string | null;
    branch: string | null;
    updated_at: string | null;
    /** ISO time of the transcript's last indexed block, else its file mtime. */
    last_activity: string | null;
  }
  | { status: "not_yet_ingested"; provider_session_id: string }
  | { status: "ambiguous"; provider_session_id: string; sources: string[] }
  | { status: "unsupported"; provider_session_id: string; source: string };

interface IngestionRow {
  alias: string;
  session_id: string;
  agent_id: string | null;
  source: string;
  source_path: string | null;
  cwd: string | null;
  branch: string | null;
  updated_at: string | null;
  ended_at: string | null;
  source_mtime: number | null;
}

/**
 * Resolve exact provider tasks from Mandible's normalized transcript index, in
 * batched indexed queries. Each id is a session's own provider id, or the agent id
 * of an in-session child (a Claude subagent), whose transcript carries its
 * parent's session id.
 */
export function resolveProviderSessionIngestions(
  db: Db,
  providerSessionIds: Iterable<string>,
): Map<string, ProviderSessionIngestion> {
  const ids = [...new Set(providerSessionIds)];
  // Migration v223 resolves assignments before v270 gives conversations a current alias.
  const pathColumn = columnExists(db, "conversation_source_aliases", "is_current") ? currentPathSql("c") : "NULL";
  const select = (alias: string, where: string, keys: string[]) => db.prepare(`
    SELECT c.${alias} AS alias, c.session_id, c.agent_id, c.source, ${pathColumn} AS source_path, c.cwd, c.branch, c.updated_at, c.ended_at, c.source_mtime
      FROM conversations c
     WHERE c.${alias} IN (SELECT value FROM json_each(?))${where}
     ORDER BY c.updated_at DESC, c.id ASC
  `).all(JSON.stringify(keys)) as IngestionRow[];
  const bare = ids.filter(id => !parseExactAgentRef(id));
  const rowsById = groupRows(select("session_id", " AND (source != 'claude_code' OR agent_id IS NULL OR agent_id = session_id)", bare));
  const exactTargets = ids.flatMap(alias => {
    const identity = parseExactAgentRef(alias);
    if (!identity) return [];
    return identity.provider === "claude"
      ? [{ alias, source: "claude_code", session_id: identity.session_id,
        agent_key: identity.agent_id === identity.session_id ? "" : identity.agent_id }]
      : [{ alias, source: identity.provider, session_id: identity.agent_id, agent_key: "" }];
  });
  if (exactTargets.length) {
    const exactRows = db.prepare(`SELECT json_extract(target.value, '$.alias') AS alias,
      c.session_id, c.agent_id, c.source, ${pathColumn} AS source_path, c.cwd, c.branch, c.updated_at, c.ended_at, c.source_mtime
      FROM json_each(?) target JOIN conversations c ON c.source = json_extract(target.value, '$.source')
      AND c.session_id = json_extract(target.value, '$.session_id') AND c.session_id != ''
      AND ${CONVERSATION_IDENTITY_AGENT_KEY_SQL} = json_extract(target.value, '$.agent_key')
      ORDER BY c.updated_at DESC, c.id ASC`).all(JSON.stringify(exactTargets)) as IngestionRow[];
    for (const [id, rows] of groupRows(exactRows)) rowsById.set(id, rows);
  }
  const children = bare;
  if (children.length > 0 && columnExists(db, "conversations", "parent_session_id")) {
    // Unary plus keeps the planner on idx_conv_agent rather than scanning every Claude conversation by source.
    for (const [id, rows] of groupRows(select("agent_id", " AND +source = 'claude_code' AND agent_id != session_id", children)))
      rowsById.set(id, [...(rowsById.get(id) ?? []), ...rows]);
  }
  return new Map(ids.map((id) => [id, ingestionFromRows(id, rowsById.get(id) ?? [])]));
}

function groupRows(rows: IngestionRow[]): Map<string, IngestionRow[]> {
  const groups = new Map<string, IngestionRow[]>();
  for (const row of rows) {
    const group = groups.get(row.alias);
    if (group) group.push(row);
    else groups.set(row.alias, [row]);
  }
  return groups;
}

function ingestionFromRows(id: string, rows: IngestionRow[]): ProviderSessionIngestion {
  if (rows.length === 0) return { status: "not_yet_ingested", provider_session_id: id };

  const sources = [...new Set(rows.map((row) => row.source))].sort();
  if (sources.length !== 1) {
    return { status: "ambiguous", provider_session_id: id, sources };
  }
  const source = sources[0];
  const provider = CONVERSATION_SOURCE_TO_PROVIDER[source];
  if (!provider) return { status: "unsupported", provider_session_id: id, source };
  const refs = new Set(rows.map(conversationAgentRef));
  if (refs.size !== 1) return { status: "ambiguous", provider_session_id: id, sources };
  const meta = rows.find((row) => row.cwd || row.branch) ?? rows[0];
  return {
    status: "ingested",
    agent_ref: [...refs][0],
    provider,
    provider_session_id: conversationExecutionIdentity(meta)!.agent_id!,
    source_path: meta.source_path,
    cwd: meta.cwd,
    branch: meta.branch,
    updated_at: meta.updated_at,
    last_activity: transcriptLastActivity(rows),
  };
}

function transcriptLastActivity(rows: Array<{ ended_at: string | null; source_mtime: number | null }>): string | null {
  const times = rows.map((row) => {
    const ended = row.ended_at ? Date.parse(row.ended_at) : NaN;
    return Number.isFinite(ended) ? ended : Number(row.source_mtime);
  }).filter((time) => Number.isFinite(time) && time > 0);
  return times.length > 0 ? new Date(Math.max(...times)).toISOString() : null;
}
