import path from "node:path";
import { getDb } from "../db.js";
import { tableExists } from "../db-introspection.js";
import {
  buildLedgerIssueProjection,
  countLedgerGraphIssues,
  getLedgerGraphFilterOptions,
} from "../ledger/graph-adapter.js";
import { getIndexedGraphCount } from "../provider-artifacts.js";
import type {
  GraphEdge,
  GraphMode,
  GraphNode,
  GraphPayload,
  GraphQueryParams,
} from "../types.js";
import { graphSpecForMode, parseSince } from "./spec.js";
import { selectGraphForDisplay } from "./selection.js";
import { parseJsonObject } from "../row-coerce.js";

// Bug: 7a141c3 — graph API implementation
// Bug: 50c4afb — typed graph modes for the React Flow graph workspace
// Bug: 22a54d4 — ledger/session/request/work-unit projection moved out of the HTTP route module

function msToIso(ms: number): string {
  return new Date(ms).toISOString();
}

function upsertNode(nodes: Map<string, GraphNode>, node: GraphNode): void {
  nodes.set(node.id, { ...nodes.get(node.id), ...node });
}

function upsertEdge(edges: Map<string, GraphEdge>, edge: GraphEdge): void {
  if (edge.source === edge.target) return;
  edges.set(edge.id, edge);
}


/**
 * The issue nodes whose human id (the third `:` part of the node id) starts
 * with a ref, in the order of the node set, found by binary search over the
 * human ids in sorted order.
 */
class IssueHumanIdIndex {
  private sorted: ReadonlyArray<{ humanId: string; nodeId: string; order: number }> | null = null;

  constructor(private readonly issueNodeIds: Iterable<string>) {}

  private entries(): ReadonlyArray<{ humanId: string; nodeId: string; order: number }> {
    if (this.sorted) return this.sorted;
    const entries: Array<{ humanId: string; nodeId: string; order: number }> = [];
    let order = 0;
    for (const nodeId of this.issueNodeIds) {
      const humanId = nodeId.split(":")[2];
      if (humanId) entries.push({ humanId, nodeId, order });
      order += 1;
    }
    return this.sorted = entries.sort((a, b) => (a.humanId < b.humanId ? -1 : a.humanId > b.humanId ? 1 : a.order - b.order));
  }

  nodesWithPrefix(ref: string): string[] {
    const entries = this.entries();
    let low = 0;
    let high = entries.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (entries[mid].humanId < ref) low = mid + 1;
      else high = mid;
    }
    const matches: Array<{ nodeId: string; order: number }> = [];
    for (let index = low; index < entries.length && entries[index].humanId.startsWith(ref); index += 1) {
      matches.push(entries[index]);
    }
    return matches.sort((a, b) => a.order - b.order).map((match) => match.nodeId);
  }

  firstWithPrefix(ref: string): string | null {
    return this.nodesWithPrefix(ref)[0] ?? null;
  }
}

function issueNodeIdFromOperationalMetadata(
  issueNodeIds: Set<string>,
  humanIds: IssueHumanIdIndex,
  metadataJson: string | null | undefined,
): string | null {
  const metadata = parseJsonObject(metadataJson);
  const repoId = typeof metadata.repo_id === "string" ? metadata.repo_id : "";
  const issueRef = typeof metadata.legacy_issue_id === "string" ? metadata.legacy_issue_id : "";
  if (!issueRef) return null;

  if (repoId) {
    const exact = `issue:${repoId}:${issueRef}`;
    if (issueNodeIds.has(exact)) return exact;
  }

  return humanIds.firstWithPrefix(issueRef);
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  return Array.from(new Set(values.filter((value): value is string => Boolean(value))));
}

function activeRepoFilters(params: GraphQueryParams): string[] {
  return params.repos && params.repos.length > 0 ? params.repos : params.repo ? [params.repo] : [];
}

function activeBranchFilters(params: GraphQueryParams): string[] {
  return params.branches && params.branches.length > 0
    ? params.branches
    : params.branch ? [params.branch] : [];
}

function candidateMatchesFilter(candidate: string | null | undefined, filter: string): boolean {
  if (!candidate) return false;
  return candidate === filter || path.basename(filter) === candidate || filter.endsWith(`/${candidate}`);
}

function matchesRepoFilter(candidates: Array<string | null | undefined>, params: GraphQueryParams): boolean {
  const filters = activeRepoFilters(params);
  if (filters.length === 0) return true;
  return filters.some((filter) => candidates.some((candidate) => candidateMatchesFilter(candidate, filter)));
}

function addInClause(
  query: string,
  column: string,
  key: string,
  values: string[],
  bindings: Record<string, unknown>,
): string {
  if (values.length === 0) return query;
  const placeholders = values.map((value, index) => {
    const bindingKey = `${key}${index}`;
    bindings[bindingKey] = value;
    return `:${bindingKey}`;
  });
  return `${query} AND ${column} IN (${placeholders.join(", ")})`;
}

export function repoCandidatesFromCwd(cwd: string | null): string[] {
  if (!cwd) return [];
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  const worktreesIndex = parts.lastIndexOf("worktrees");
  const candidates = [path.basename(cwd)];
  if (worktreesIndex > 0) {
    candidates.push(parts[worktreesIndex - 1]);
  }
  return uniqueStrings(candidates);
}

function getLedgerIssueNodes(
  params: GraphQueryParams,
): {
  nodes: Map<string, GraphNode>;
  issueNodeIds: Set<string>;
  issueNodeIdByLedgerId: Map<string, string>;
  edges: GraphEdge[];
  detail: (nodes: readonly GraphNode[]) => GraphNode[];
} | null {
  const projection = buildLedgerIssueProjection(getDb(), params);
  if (!projection) return null;
  return {
    nodes: new Map(projection.nodes.map((node) => [node.id, node])),
    issueNodeIds: projection.issueNodeIds,
    issueNodeIdByLedgerId: projection.issueNodeIdByLedgerId,
    edges: projection.edges,
    detail: projection.detail,
  };
}

interface SessionRow {
  id: string;
  status: string | null;
  branch: string | null;
  cwd: string | null;
  app: string | null;
  agent_type: string | null;
  created_at: string;
  parent_id: string | null;
}

function getSessionRows(params: GraphQueryParams, sinceIso: string | null, limit: number): SessionRow[] {
  const db = getDb();
  let query = `
    SELECT id, status, branch, cwd, app, agent_type, created_at, parent_id
      FROM sessions
     WHERE 1=1
  `;
  const bindings: Record<string, unknown> = {};
  if (sinceIso !== null) {
    query += ` AND created_at >= :sinceIso`;
    bindings.sinceIso = sinceIso;
  }
  query = addInClause(query, "branch", "branch", activeBranchFilters(params), bindings);
  query += ` ORDER BY created_at DESC LIMIT :limit`;
  bindings.limit = limit;

  try {
    return db.prepare(query).all(bindings) as SessionRow[];
  } catch {
    return [];
  }
}

function addSessionNodesAndEdges(
  sessionRows: SessionRow[],
  params: GraphQueryParams,
  nodes: Map<string, GraphNode>,
  edges: Map<string, GraphEdge>,
): Set<string> {
  const sessionNodeIds = new Set<string>();
  for (const session of sessionRows) {
    const repoCandidates = repoCandidatesFromCwd(session.cwd);
    const repo = repoCandidates[0];
    if (!matchesRepoFilter(repoCandidates, params)) continue;
    const nodeId = `session:${session.id}`;
    sessionNodeIds.add(nodeId);
    upsertNode(nodes, {
      id: nodeId,
      type: "session",
      label: session.agent_type ?? session.app ?? "session",
      status: session.status ?? undefined,
      branch: session.branch ?? undefined,
      repo,
      active: session.status === "active",
      created_at: session.created_at,
      actions: [{ id: "open-session", label: "Open Session", kind: "navigate", target: nodeId }],
    });
  }

  for (const session of sessionRows) {
    if (!session.parent_id) continue;
    const childId = `session:${session.id}`;
    const parentId = `session:${session.parent_id}`;
    if (sessionNodeIds.has(childId) && sessionNodeIds.has(parentId)) {
      upsertEdge(edges, {
        id: `session_parent:${session.id}:${session.parent_id}`,
        source: childId,
        target: parentId,
        type: "session_parent",
        edge_class: "lifecycle",
        provenance: "sessions",
      });
    }
  }

  return sessionNodeIds;
}

interface RequestRow {
  id: string;
  title: string;
  status: string | null;
  repo: string | null;
  head_branch: string | null;
  issue_references: string | null;
  issue_closures: string | null;
  issue_ids: string | null;
  issues: string | null;
  created_at: number;
}

function getRequestRows(params: GraphQueryParams, sinceMs: number | null, limit: number): RequestRow[] {
  const db = getDb();
  let query = `
    SELECT id, title, status, repo, head_branch,
           issue_references, issue_closures, issue_ids, issues, created_at
      FROM requests
     WHERE 1=1
  `;
  const bindings: Record<string, unknown> = {};
  if (sinceMs !== null) {
    query += ` AND created_at >= :sinceMs`;
    bindings.sinceMs = sinceMs;
  }
  query = addInClause(query, "repo", "repo", activeRepoFilters(params), bindings);
  query = addInClause(query, "head_branch", "branch", activeBranchFilters(params), bindings);
  query += ` ORDER BY created_at DESC LIMIT :limit`;
  bindings.limit = limit;

  try {
    return db.prepare(query).all(bindings) as RequestRow[];
  } catch {
    return [];
  }
}

function addRequestNodesAndEdges(
  requestRows: RequestRow[],
  issueNodeIds: Set<string>,
  humanIds: IssueHumanIdIndex,
  issueNodeIdByLedgerId: Map<string, string>,
  nodes: Map<string, GraphNode>,
  edges: Map<string, GraphEdge>,
): Set<string> {
  const requestNodeIds = new Set<string>();
  for (const request of requestRows) {
    const nodeId = `request:${request.id}`;
    requestNodeIds.add(nodeId);
    upsertNode(nodes, {
      id: nodeId,
      type: "request",
      label: request.title,
      status: request.status ?? undefined,
      repo: request.repo ?? undefined,
      branch: request.head_branch ?? undefined,
      created_at: new Date(request.created_at).toISOString(),
      actions: [{ id: "open-request", label: "Open Request", kind: "navigate", target: nodeId }],
    });
  }

  for (const request of requestRows) {
    const refs = new Set<string>();
    try {
      for (const field of [request.issue_references, request.issue_closures, request.issues]) {
        const parsed = field ? JSON.parse(field) : [];
        if (Array.isArray(parsed)) parsed.forEach((ref) => typeof ref === "string" && refs.add(ref));
      }
    } catch {
      // ignore legacy malformed issue values
    }

    for (const ref of refs) {
      for (const issueNodeId of humanIds.nodesWithPrefix(ref)) {
        const requestNodeId = `request:${request.id}`;
        if (requestNodeIds.has(requestNodeId)) {
          upsertEdge(edges, {
            id: `request_issue:${request.id}:${issueNodeId}`,
            source: requestNodeId,
            target: issueNodeId,
            type: "request_issue",
            edge_class: "lifecycle",
            provenance: "requests",
          });
        }
      }
    }
  }

  if (tableExists(getDb(), "ledger_request_issue_links")) {
    const requestIds = Array.from(requestNodeIds);
    if (requestIds.length > 0) {
      const placeholders = requestIds.map((_, index) => `:request${index}`);
      const bindings = Object.fromEntries(requestIds.map((id, index) => [`request${index}`, id]));
      const rows = getDb().prepare(
        `SELECT request_id, issue_id AS ledger_issue_id, metadata_json
         FROM ledger_request_issue_links
         WHERE request_id IN (${placeholders.join(", ")})`
      ).all(bindings) as Array<{
        request_id: string;
        ledger_issue_id: string;
        metadata_json: string;
      }>;
      for (const row of rows) {
        const issueNodeId = issueNodeIdByLedgerId.get(row.ledger_issue_id)
          ?? issueNodeIdFromOperationalMetadata(issueNodeIds, humanIds, row.metadata_json);
        if (!issueNodeId) continue;
        upsertEdge(edges, {
          id: `ledger_request_issue:${row.request_id}:${row.ledger_issue_id}`,
          source: `request:${row.request_id}`,
          target: issueNodeId,
          type: "request_issue",
          edge_class: "lifecycle",
          provenance: "ledger_request_issue_links",
        });
      }
    }
  }

  return requestNodeIds;
}

function addWorkUnits(
  params: GraphQueryParams,
  nodes: Map<string, GraphNode>,
  edges: Map<string, GraphEdge>,
  issueNodeIdByLedgerId: Map<string, string>,
  limit: number,
): void {
  interface WorkUnitRow {
    id: string;
    issue_id: string;
    repo_id: string;
    branch: string | null;
    kind: string;
    state: string;
    assigned_session_id: string | null;
    request_id: string | null;
    ledger_issue_id: string | null;
    created_at: number;
  }
  const bindings: Record<string, unknown> = { limit };
  let query = `
    SELECT id, issue_id, repo_id, branch, kind, state, assigned_session_id,
           request_id, ledger_issue_id, created_at
      FROM work_units
     WHERE 1=1
  `;
  query = addInClause(query, "repo_id", "repo", activeRepoFilters(params), bindings);
  query = addInClause(query, "branch", "branch", activeBranchFilters(params), bindings);
  query += ` ORDER BY created_at DESC LIMIT :limit`;

  let rows: WorkUnitRow[];
  try {
    rows = getDb().prepare(query).all(bindings) as WorkUnitRow[];
  } catch {
    rows = [];
  }

  for (const work of rows) {
    const nodeId = `work_unit:${work.id}`;
    upsertNode(nodes, {
      id: nodeId,
      type: "work_unit",
      label: work.branch ?? work.issue_id,
      status: work.state,
      repo: work.repo_id,
      repo_id: work.repo_id,
      branch: work.branch ?? undefined,
      created_at: new Date(work.created_at).toISOString(),
      summary: { kind: work.kind, issue_id: work.issue_id },
      detail: { ...work },
    });
    const issueId = work.ledger_issue_id
      ? issueNodeIdByLedgerId.get(work.ledger_issue_id) ?? `issue:${work.repo_id}:${work.issue_id}`
      : `issue:${work.repo_id}:${work.issue_id}`;
    if (nodes.has(issueId)) {
      upsertEdge(edges, {
        id: `issue_has_work_unit:${issueId}:${nodeId}`,
        source: issueId,
        target: nodeId,
        type: "issue_has_work_unit",
        edge_class: "lifecycle",
        provenance: "work_units",
      });
    }
    if (work.assigned_session_id) {
      const sessionId = `session:${work.assigned_session_id}`;
      if (nodes.has(sessionId)) {
        upsertEdge(edges, {
          id: `session_work_unit:${sessionId}:${nodeId}`,
          source: sessionId,
          target: nodeId,
          type: "session_issue",
          edge_class: "lifecycle",
          provenance: "work_units",
        });
      }
    }
    if (work.request_id) {
      const requestId = `request:${work.request_id}`;
      if (nodes.has(requestId)) {
        upsertEdge(edges, {
          id: `request_work_unit:${requestId}:${nodeId}`,
          source: requestId,
          target: nodeId,
          type: "request_references_issue",
          edge_class: "lifecycle",
          provenance: "work_units",
        });
      }
    }
  }
}

function emptyLedgerIssueProjection(): {
  nodes: Map<string, GraphNode>;
  issueNodeIds: Set<string>;
  issueNodeIdByLedgerId: Map<string, string>;
  edges: GraphEdge[];
  detail: (nodes: readonly GraphNode[]) => GraphNode[];
} {
  return {
    nodes: new Map(),
    issueNodeIds: new Set(),
    issueNodeIdByLedgerId: new Map(),
    edges: [],
    detail: (nodes) => [...nodes],
  };
}

export function buildOperationalGraph(
  params: GraphQueryParams,
): ReturnType<typeof selectGraphForDisplay> {
  const spec = params.spec ?? graphSpecForMode(params.mode ?? "issue");
  const sinceMs = params.since ? parseSince(params.since) : null;
  const sinceIso = sinceMs !== null ? msToIso(sinceMs) : null;
  const limit = spec.limit;
  const edges = new Map<string, GraphEdge>();
  const ledgerProjection = getLedgerIssueNodes(params) ?? emptyLedgerIssueProjection();
  const {
    nodes,
    issueNodeIds,
    issueNodeIdByLedgerId,
    edges: ledgerEdges,
    detail,
  } = ledgerProjection;
  for (const edge of ledgerEdges) {
    upsertEdge(edges, edge);
  }
  const includeSessions = spec.node_types.includes("session");
  const includeRequests = spec.node_types.includes("request");
  const includeWorkUnits = spec.node_types.includes("work_unit");
  const sessionRows = includeSessions ? getSessionRows(params, sinceIso, limit) : [];
  const requestRows = includeRequests ? getRequestRows(params, sinceMs, limit) : [];
  addSessionNodesAndEdges(sessionRows, params, nodes, edges);
  const humanIds = new IssueHumanIdIndex(issueNodeIds);
  addRequestNodesAndEdges(requestRows, issueNodeIds, humanIds, issueNodeIdByLedgerId, nodes, edges);
  if (includeWorkUnits) {
    addWorkUnits(params, nodes, edges, issueNodeIdByLedgerId, limit);
  }

  const selected = selectGraphForDisplay(Array.from(nodes.values()), Array.from(edges.values()), spec);
  return { ...selected, nodes: detail(selected.nodes) };
}

function normalizeRepoOption(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const basename = trimmed.includes("/") ? path.basename(trimmed) : trimmed;
  if (/^(feature|codex|bugfix|fix|chore|topic)(\/|__)/.test(basename)) return undefined;
  if (["develop", "dev", "main", "master", "test", "worktrees"].includes(basename.toLowerCase())) {
    return undefined;
  }
  return basename;
}

export function graphFilterOptions(): GraphPayload["filters"] {
  const repos = new Set<string>();
  const branches = new Set<string>();
  const db = getDb();
  const addRepo = (value: string | null | undefined): void => {
    const normalized = normalizeRepoOption(value);
    if (normalized) repos.add(normalized);
  };

  const ledgerFilters = getLedgerGraphFilterOptions(db);
  for (const repo of ledgerFilters.repos) addRepo(repo);
  for (const branch of ledgerFilters.branches) branches.add(branch);

  try {
    const rows = db.prepare("SELECT DISTINCT repo, head_branch FROM requests").all() as Array<{
      repo: string | null;
      head_branch: string | null;
    }>;
    for (const row of rows) {
      addRepo(row.repo);
      if (row.head_branch) branches.add(row.head_branch);
    }
  } catch {
    // requests can be absent in older local databases.
  }

  try {
    const rows = db.prepare("SELECT DISTINCT repo_id, branch FROM work_units").all() as Array<{
      repo_id: string | null;
      branch: string | null;
    }>;
    for (const row of rows) {
      addRepo(row.repo_id);
      if (row.branch) branches.add(row.branch);
    }
  } catch {
    // work_units can be absent before the work queue schema is initialized.
  }

  try {
    const knownRepoValues = Array.from(repos);
    const rows = db.prepare("SELECT DISTINCT cwd, branch FROM sessions").all() as Array<{
      cwd: string | null;
      branch: string | null;
    }>;
    for (const row of rows) {
      for (const candidate of repoCandidatesFromCwd(row.cwd)) {
        const normalized = normalizeRepoOption(candidate);
        if (!normalized) continue;
        const knownRepo = knownRepoValues.some((repo) => {
          return candidateMatchesFilter(normalized, repo) || candidateMatchesFilter(repo, normalized);
        });
        if (knownRepo) repos.add(normalized);
      }
      if (row.branch) branches.add(row.branch);
    }
  } catch {
    // sessions can be absent in older local databases.
  }

  return {
    repos: Array.from(repos).sort((a, b) => a.localeCompare(b)),
    branches: Array.from(branches).sort((a, b) => a.localeCompare(b)),
  };
}

export function graphModeCounts(): Record<GraphMode, number> {
  const db = getDb();
  const issueCount = countLedgerGraphIssues(db, "all") ?? 0;
  const sessionCount = countTableRows("sessions");
  const requestCount = countTableRows("requests");
  const workCount = countTableRows("work_units");
  return {
    activity: issueCount + sessionCount + requestCount,
    issue: issueCount,
    work: workCount,
    provenance: getIndexedGraphCount(db, "provenance"),
    "provider-lineage": getIndexedGraphCount(db, "provider-lineage"),
    "artifact-lineage": getIndexedGraphCount(db, "artifact-lineage"),
  };
}

const COUNT_TABLE_ALLOWLIST = new Set(["sessions", "requests", "work_units"]);

function countTableRows(table: string): number {
  if (!COUNT_TABLE_ALLOWLIST.has(table)) return 0;
  if (!tableExists(getDb(), table)) return 0;
  try {
    return (getDb().prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
  } catch {
    return 0;
  }
}
