import { readSnapshot } from "./snapshot.js";
import { conversationSidebar, conversationSearch, conversationList } from "./conversation-queries.js";
import { issueSummaries } from "./issues.js";
import { issueDetail } from "./issue-detail.js";
import { agendaItems, agendaReview, overview } from "./overview.js";
import { requestCheckTarget } from "./request-check.js";
import { requestHistoryRoute, requestQueueRoute } from "./request-history.js";
import { artifactSeries } from "./artifacts.js";
import { graphPayload } from "./graph.js";
import { briefingsList } from "./briefings.js";
import { listLineageGaps } from "../conversation-lineage.js";
import type { Db } from "../db.js";
import { searchLedgerIssues } from "../ledger/issue-search.js";
import { buildProjectTimelineProjection } from "../ledger/timeline-projection.js";

function diagnosticsDelay(db: Db, { ms }: { ms: number }): { elapsed_ms: number; iterations: number } {
  if (!Number.isFinite(ms) || ms < 0) throw new Error("diagnostics_delay ms must be finite and nonnegative");
  const statement = db.prepare(`WITH RECURSIVE work(n) AS (
    VALUES(1) UNION ALL SELECT n + 1 FROM work WHERE n < 10000
  ) SELECT sum(n) FROM work`);
  const started = performance.now();
  let iterations = 0;
  while (performance.now() - started < ms) {
    statement.get();
    iterations += 10000;
  }
  return { elapsed_ms: performance.now() - started, iterations };
}

/** Add pure ledger reads here; the transport derives its closed protocol from this registry. */
export const ledgerReads = {
  briefings_list: briefingsList,
  lineage_gaps: listLineageGaps,
  graph_payload: graphPayload,
  artifact_series: artifactSeries,
  request_history: requestHistoryRoute,
  request_queue: requestQueueRoute,
  request_check_target: requestCheckTarget,
  issue_summaries: issueSummaries,
  issue_detail: issueDetail,
  overview,
  agenda_items: agendaItems,
  agenda_review: agendaReview,
  issue_search: searchLedgerIssues,
  timeline_projection: buildProjectTimelineProjection,
  diagnostics_delay: diagnosticsDelay,
};

/** Async source reads run on one dedicated worker; their full-text scans, which own the search cache connection, run on another. */
export const conversationReads = {
  conversation_list: conversationList,
  conversation_sidebar: conversationSidebar,
  conversation_search: conversationSearch,
};
const reads = { ...ledgerReads, ...conversationReads };
export function isConversationRead(kind: LedgerReadKind): kind is keyof typeof conversationReads {
  return Object.hasOwn(conversationReads, kind);
}

export type LedgerReadKind = keyof typeof reads;
export type LedgerReadParams<K extends LedgerReadKind> = Parameters<typeof reads[K]>[1];
export type LedgerReadResult<K extends LedgerReadKind> = Awaited<ReturnType<typeof reads[K]>>;

/**
 * Every synchronous read phase runs in one deferred snapshot. Conversation queries
 * use the same helper for each phase before or after an await; no transaction may
 * remain open across an await. Statements that must agree (counts and pages,
 * access checks and rows) share a phase. A query without awaits has one phase.
 * Reader statements otherwise interleave with commits on the main connection.
 * Deferred never takes the write lock, so inline reads are safe there too.
 */
export function runLedgerRead<K extends LedgerReadKind>(db: Db, kind: K, params: LedgerReadParams<K>): LedgerReadResult<K> | Promise<LedgerReadResult<K>> {
  if (isConversationRead(kind)) {
    const read = conversationReads[kind] as (db: Db, params: LedgerReadParams<K>) => Promise<LedgerReadResult<K>>;
    return read(db, params);
  }
  const read = reads[kind] as (db: Db, params: LedgerReadParams<K>) => LedgerReadResult<K>;
  return readSnapshot(db, () => read(db, params));
}

export type LedgerReadRequest = {
  [K in LedgerReadKind]: { id: number; kind: K; params: LedgerReadParams<K> };
}[LedgerReadKind];

export type LedgerReadResponse =
  | { id: number; ok: true; value: LedgerReadResult<LedgerReadKind> }
  | { id: number; ok: false; message: string };
