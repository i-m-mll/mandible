import { parseStandingNoteMutation } from "../feedback/standing-notes.js";
import { addSpaceNote, readSpaceReview, updateSpaceNote } from "../feedback/space-review.js";
import { isLocalBlockId } from "../spaces/document-source.js";
import { getSpaceDocument, saveSpaceDocument } from "../spaces/document-store.js";
import * as z from "zod";
import { documentArtifactImportEffects, documentHistoryImportEffects } from "../security/document-import-effects.js";
import { getDb, type Db } from "../db.js";
import { creationTags, detailTags, filterByTag, tagCreated, tagFilter, withTags } from "../tags/entity-payload.js";
import { tagActor } from "./tags.js";
import { entityRefs, resolveCommentRef, resolveId, shortRef } from "../entity-refs.js";
import { authoredReferenceKind, parseIssueRefTarget } from "../ledger/authored-references.js";
import { agendaHolder } from "../agenda/agendas.js";
import { itemRowById, toItem } from "../agenda/items.js";
import { batchTagsByIssue } from "../ledger/issue-projection.js";
import { LedgerStore } from "../ledger/store.js";
import { ENTITY_KINDS, parseAppPath, type EntityKind } from "../app-routes.js";
import {
  canonicalArtifactBlobShortRef,
  canonicalArtifactVersionShortRef,
  canonicalLogicalArtifactShortRef,
  projectArtifactPublicValue,
  resolveArtifactIdentity,
  resolvedArtifactRecord,
  projectArtifactResolution,
} from "../provider-artifacts.js";
import {
  addSpaceItem,
  createSpace,
  createSpaceEdge,
  createSpaceOccurrence,
  deleteSpace,
  deleteSpaceEdge,
  deleteSpaceItem,
  deleteSpaceOccurrence,
  getSpace,
  getSpaceEdge,
  getSpaceItem,
  getSpaceOccurrence,
  listSpaceEdges,
  listSpaceItems,
  listSpaceOccurrences,
  listAllSpaces,
  listSpaces,
  listSpacesGrouped,
  listTopLevelSpaces,
  seedSpaceFromPredicate,
  updateSpace,
  updateSpaceEdge,
  updateSpaceItem,
  updateSpaceOccurrence,
  batchWriteOccurrences,
  type BatchOccurrenceEntry,
} from "../ledger/spaces.js";
import {
  addressSpaceBlock,
  createSpaceBlock,
  deleteSpaceBlock,
  detachItemFromBlocks,
  isBlockType,
  isEmbedBlockType,
  listSpaceBlocks,
  updateSpaceBlock,
  BLOCK_TYPES,
  type BlockItemSnapshot,
  type BlockType,
} from "../ledger/space-blocks.js";
import { SPACE_EVENTS, type SpaceEvent } from "../spaces/events.js";
import { exportUntrackedCopy, serializeSpaceDocument, ExportError } from "../spaces/export.js";
import { preparePublication, executePublication, getPublication, listPublications, importManagedDocument, importHistoryDocument, importGitDocument, type PublicationResult, publicationDestinations } from "../spaces/publication.js";
import { documentHistoryEntry, legacySpaceDraftBases, listDocumentHistory } from "../spaces/history.js";
import { broadcastSpaceEvent } from "../sse.js";
import {
  SPACE_ITEM_REF_TYPES,
  SPACE_OCCURRENCE_RENDERERS,
  SPACE_RENDERERS,
  type ArtifactIdentityCandidate,
  type ResolverMatch,
  type ResolverRefKind,
  type ResolverResult,
  RESOLVER_MATCH_LIMIT,
  type AgendaItemKind,
  type Space,
  type SpaceFactPacket,
  type SpaceItemRefType,
  type SpaceOccurrenceRenderer,
  type SpaceRenderer,
} from "../contracts.js";
import type { RequestLike, ResponseLike, RouteRegistrar } from "../server.js";
import type { TimelineIssuePredicate } from "../types.js";
import { bodyRecord, sendJson } from "./http.js";
import { lookupBriefingId, shortBriefingRef } from "../feedback/briefings.js";
import { ClientAuthzError, requireOperator } from "../client-auth/authz.js";
import { briefingReadViewer } from "./briefing.js";
import { resolveProjectRef } from "../ledger/project-registry.js";
import { effectiveWorkerStatus, issueProgressByIssue } from "../ledger/issue-work-state.js";
import type { LedgerIssue } from "../ledger/types.js";
import { candidateProjectIds, resolveOperationalIssueRef } from "../ledger/operational-links.js";
import { projectRouteRef } from "../ledger/issue-detail.js";
function pinnedDocumentArtifact(db: Db, ref: string): string {
  const resolution = resolveArtifactIdentity(db, ref, "strict-read");
  if (resolution.status !== "resolved") throw new HttpError(400, `Artifact reference is ${resolution.status}`);
  const pinned = resolution.artifact_version?.id ?? resolution.artifact_blob?.id ?? resolution.logical_artifact?.id;
  if (!pinned) throw new HttpError(400, "Artifact identity is unavailable");
  return pinned;
}
function queryString(req: RequestLike, key: string): string | undefined {
  const value = req.query?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

class HttpError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    super(message);
  }
}

function handleError(res: ResponseLike, error: unknown): void {
  if (error instanceof ClientAuthzError) {
    sendJson(res, error.status, { error: error.message, code: error.code });
    return;
  }
  if (error instanceof HttpError) {
    sendJson(res, error.statusCode, { error: error.message });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  sendJson(res, 400, { error: message });
}

function requireString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, `${key} is required`);
  }
  return value.trim();
}

function optionalString(body: Record<string, unknown>, key: string): string | null | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") throw new HttpError(400, `${key} must be a string`);
  return value;
}

function optionalNumber(body: Record<string, unknown>, key: string): number | null | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new HttpError(400, `${key} must be a finite number`);
  }
  return value;
}

function optionalMetadata(body: Record<string, unknown>): Record<string, unknown> | undefined {
  const value = body.metadata;
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "metadata must be a JSON object");
  }
  return value as Record<string, unknown>;
}

function requireRenderer(value: unknown, key: string): SpaceRenderer {
  if (typeof value !== "string" || !SPACE_RENDERERS.includes(value as SpaceRenderer)) {
    throw new HttpError(400, `${key} must be one of: ${SPACE_RENDERERS.join(", ")}`);
  }
  return value as SpaceRenderer;
}

function requireOccurrenceRenderer(value: unknown): SpaceOccurrenceRenderer {
  if (typeof value !== "string" || !SPACE_OCCURRENCE_RENDERERS.includes(value as SpaceOccurrenceRenderer)) {
    throw new HttpError(400, `renderer must be one of: ${SPACE_OCCURRENCE_RENDERERS.join(", ")}`);
  }
  return value as SpaceOccurrenceRenderer;
}

function requireRefType(value: unknown): SpaceItemRefType {
  if (typeof value !== "string" || !SPACE_ITEM_REF_TYPES.includes(value as SpaceItemRefType)) {
    throw new HttpError(400, `ref_type must be one of: ${SPACE_ITEM_REF_TYPES.join(", ")}`);
  }
  return value as SpaceItemRefType;
}

function loadSpaceOr404(db: Db, ref: string): Space {
  const resolved = resolveId(db, "space", ref);
  if (resolved.ok) return getSpace(db, resolved.id)!;
  if (resolved.error === "ambiguous") throw new HttpError(409, `ambiguous space ref '${ref}'`);
  throw new HttpError(404, "space not found");
}

function resolveSpacesProjectFilter(db: Db, ref: string): string {
  const exactId = db.prepare("SELECT id FROM ledger_projects WHERE id = ?").get(ref) as
    | { id: string }
    | undefined;
  if (exactId) return exactId.id;

  const exactKey = db.prepare("SELECT id FROM ledger_projects WHERE project_key = ?").get(ref) as
    | { id: string }
    | undefined;
  if (exactKey) return exactKey.id;

  if (!ref.startsWith("prj_") || ref.length < 4) {
    throw new HttpError(404, "project not found");
  }
  const rows = db.prepare(
    `SELECT id FROM ledger_projects
      WHERE project_key = '' AND substr(id, 1, length(?)) = ?
      ORDER BY id LIMIT 2`,
  ).all(ref, ref) as Array<{ id: string }>;
  if (rows.length === 0) throw new HttpError(404, "project not found");
  if (rows.length > 1) throw new HttpError(409, `ambiguous project ref '${ref}'`);
  return rows[0].id;
}

function projectExists(db: Db, projectId: string): boolean {
  const row = db.prepare("SELECT 1 FROM ledger_projects WHERE id = ?").get(projectId);
  return !!row;
}

/**
 * Validate that an item ref exists. Cross-project membership is a UNIVERSAL,
 * item-level capability for EVERY Space (issue 812df41): a Space's optional
 * `project_id` only controls where it appears in the sidebar (under that
 * project's header, or top-level when null), never which items it may contain.
 * So `issue`/`comment`/`space` refs from ANY project are accepted for ANY Space
 * — project-scoped and top-level alike — exactly like `artifact`/`external_ref`
 * refs. The only constraint is existence: the ref must resolve to a real row.
 * Space-to-space self links are rejected to avoid canvas nodes that recurse into
 * their own container.
 */
function validateItemRef(
  db: Db,
  space: Space,
  refType: SpaceItemRefType,
  refId: string,
): void {
  if (refType === "artifact" || refType === "external_ref") return;
  if (refType === "space") {
    if (refId === space.id) {
      throw new HttpError(400, "space ref cannot link to its containing space");
    }
    if (!getSpace(db, refId)) {
      throw new HttpError(400, `space ref not found: ${refId}`);
    }
    return;
  }
  if (refType === "issue") {
    const row = db.prepare("SELECT project_id FROM ledger_issues WHERE id = ?").get(refId) as
      | { project_id: string }
      | undefined;
    if (!row) throw new HttpError(400, `issue ref not found: ${refId}`);
    return;
  }
  // comment
  const row = db.prepare(
    `SELECT i.project_id AS project_id
       FROM ledger_comments c
       JOIN ledger_issues i ON i.id = c.issue_id
      WHERE c.id = ?`,
  ).get(refId) as { project_id: string } | undefined;
  if (!row) throw new HttpError(400, `comment ref not found: ${refId}`);
}

// --- unified ref resolver ----------------------------------------------------

function notFound(ref: string, kind: ResolverRefKind, error?: string, detail?: Record<string, unknown>): ResolverResult {
  return { ref, kind, status: "not_found", entity: null, ...(error ? { error } : {}), ...(detail ? { detail } : {}) };
}

type MatchRow = { id: string; title: string | null; updated_at: number };

/** Candidate rows of `ids` from one table, newest first, at most the match limit. */
function newestMatchRows<Row extends MatchRow>(db: Db, select: string, ids: readonly string[]): Row[] {
  return db.prepare(`SELECT * FROM (${select}) WHERE id IN (SELECT value FROM json_each(?))
    ORDER BY updated_at DESC, id LIMIT ${RESOLVER_MATCH_LIMIT}`).all(JSON.stringify(ids)) as Row[];
}

function ambiguous<Row extends MatchRow>(
  ref: string,
  kind: ResolverRefKind,
  total: number,
  rows: readonly Row[],
  toMatch: (row: Row) => ResolverMatch,
): ResolverResult {
  const matches = [...rows]
    .sort((a, b) => b.updated_at - a.updated_at || a.id.localeCompare(b.id))
    .slice(0, RESOLVER_MATCH_LIMIT)
    .map(toMatch);
  return { ref, kind, status: "ambiguous", entity: null, matches, total };
}

/**
 * `context` names the project the ref was written in (a project or repo ref).
 * A bare issue ref resolves there first, and the result says whether the issue
 * belongs to it. `kind` names the entity kind of an app path, whose ref is
 * resolved as that kind without reading a prefix.
 */
function resolveUnifiedRef(db: Db, req: RequestLike, rawRef: string, context?: string, kind?: EntityKind): ResolverResult {
  const ref = rawRef.trim();
  const store = new LedgerStore(db);
  if (kind) return resolveEntityRef(db, req, store, kind, ref, context);

  if (ref.startsWith("mandible://")) {
    return resolveMandibleRef(db, req, store, ref);
  }

  // repo:// refs are repo-relative artifact/file refs — defer to the artifact
  // resolver, which understands repo-relative custody refs.
  if (ref.startsWith("repo://")) {
    const resolution = resolveArtifactIdentity(db, ref, "surface");
    const entity = resolvedArtifactRecord(resolution) as Record<string, unknown> | null;
    const detail = { resolution: projectArtifactResolution(db, resolution) };
    return entity ? { ref, kind: "repo", status: "resolved", entity, detail } : notFound(ref, "repo", undefined, detail);
  }

  // Typed entity prefixes.
  const colon = ref.indexOf(":");
  if (colon > 0) {
    const prefix = ref.slice(0, colon);
    const rest = ref.slice(colon + 1);
    if (prefix === "issue") return resolveIssueRef(db, store, rest, ref, context);
    if (prefix === "comment") return resolveCommentResult(db, rest, ref);
    if (authoredReferenceKind(prefix) === "request") return resolveRequestRef(db, rest, ref);
    if (prefix === "briefing") return resolveBriefingRef(db, req, ref, ref);
    if (prefix === "agenda-item") return resolveAgendaItemRef(db, rest, ref);
    if (prefix === "artifact") return resolveArtifactResult(db, ref);
    if (prefix === "uri" && rest) return resolveArtifactResult(db, rest);
  }

  // Other URI-style artifact schemes are delegated to the artifact resolver so
  // unsupported diagnostics are consistent.
  if (ref.startsWith("sha256:") || ref.includes("://")) {
    return resolveArtifactResult(db, ref);
  }

  // Fall back: try issue ref resolution, then artifact resolution.
  const issue = store.resolveIssueRef(ref);
  if (issue.ok) return resolveIssueRef(db, store, ref, ref, context);
  return resolveArtifactResult(db, ref);
}

function resolveEntityRef(db: Db, req: RequestLike, store: LedgerStore, kind: EntityKind, ref: string, context?: string, displayRef = ref): ResolverResult {
  switch (kind) {
    case "issue":
      return resolveIssueRef(db, store, ref, displayRef, context);
    case "request":
      return resolveRequestRef(db, ref, displayRef);
    case "briefing":
      return resolveBriefingRef(db, req, ref, displayRef);
    case "artifact":
      return resolveArtifactResult(db, ref, "artifact", displayRef);
    case "agenda-item":
      return resolveAgendaItemRef(db, ref, displayRef);
  }
}

/**
 * `mandible:///<kind>/<ref>` deep links and Spaces item refs
 * `mandible://<type>/<id>` both name `<kind>/<ref>` once host and path are
 * joined. Any other app path is reported as a route, not an entity.
 */
function resolveMandibleRef(db: Db, req: RequestLike, store: LedgerStore, ref: string): ResolverResult {
  let url: URL;
  try {
    url = new URL(ref);
  } catch {
    return notFound(ref, "mandible", "invalid mandible ref");
  }
  const pathname = `/${url.host}${url.pathname}`.replace(/^\/+/, "/");
  const route = parseAppPath(pathname);
  if (route.kind === "entity") return resolveEntityRef(db, req, store, route.entity, route.ref, undefined, ref);
  return notFound(ref, "mandible", undefined, {
    route: pathname.slice(1),
    params: Object.fromEntries(url.searchParams.entries()),
  });
}

function resolveIssueRef(
  db: Db,
  store: LedgerStore,
  refValue: string,
  ref: string,
  context?: string,
): ResolverResult {
  // `issue:<id>#<n>` addresses comment ordinal n; `#0` is the description.
  const target = parseIssueRefTarget(refValue.trim());
  const issueRef = target
    ? `${target.project ? `${target.project}/` : ""}${target.issue}`
    : refValue.trim();
  const operational = resolveOperationalIssueRef(db, issueRef, context, { allMatches: true });
  if (!operational.ok) {
    if (operational.error !== "ambiguous") return notFound(ref, "issue", "not_found");
    const ids = operational.matches ?? [];
    const rows = newestMatchRows<MatchRow & Pick<LedgerIssue, "project_id" | "status" | "resolution">>(
      db, "SELECT id, title, updated_at, project_id, status, resolution FROM ledger_issues", ids);
    const progress = issueProgressByIssue(db, rows.map((row) => row.id));
    return ambiguous(ref, "issue", ids.length, rows,
      (row) => ({
        kind: "issue", ref: issueShortRef(db, row.id), title: row.title, updated_at: row.updated_at,
        project: projectRouteRef(db, row.project_id), status: row.status, resolution: row.resolution,
        ...progress.get(row.id)!,
      }));
  }
  if (target?.ordinal) return resolveCommentOrdinal(store, operational.issue_id, String(target.ordinal), ref);
  const issue = store.getIssue(operational.issue_id);
  const entity = {
    ...issue,
    worker_status: effectiveWorkerStatus(db, issue.id),
    tags: batchTagsByIssue(db, [issue.id]).get(issue.id) ?? [],
    project_key: projectRouteRef(db, issue.project_id),
  };
  return {
    ref,
    kind: "issue",
    status: "resolved",
    entity: entity as unknown as Record<string, unknown>,
    ...(context ? { detail: { same_project: candidateProjectIds(db, context).includes(issue.project_id) } } : {}),
  };
}

/** An issue's short id, qualified by its project when the short id alone names another issue too. */
function issueShortRef(db: Db, id: string): string {
  const row = db.prepare("SELECT short_id, project_id FROM ledger_issues WHERE id = ?").get(id) as { short_id: string; project_id: string };
  const global = resolveId(db, "issue", row.short_id);
  return global.ok && global.id === id ? row.short_id : `${projectRouteRef(db, row.project_id)}/${row.short_id}`;
}

function resolveCommentOrdinal(store: LedgerStore, issueId: string, selector: string, ref: string): ResolverResult {
  const comment = /^\d+$/.test(selector) ? store.findCommentByOrdinal(issueId, Number(selector)) : null;
  return comment
    ? { ref, kind: "comment", status: "resolved", entity: comment as unknown as Record<string, unknown> }
    : notFound(ref, "comment", "comment not found");
}

/** An agenda item, with its agenda's holder, whose agenda the item's page opens. */
function resolveAgendaItemRef(db: Db, refValue: string, ref: string): ResolverResult {
  const resolved = resolveId(db, "agenda_item", refValue.trim(), { allMatches: true });
  if (!resolved.ok) {
    return resolved.error === "ambiguous"
      ? ambiguous(ref, "agenda-item", resolved.matches.length,
        newestMatchRows<MatchRow & { kind: AgendaItemKind; closed_at: number | null }>(
          db, "SELECT id, title, updated_at, kind, closed_at FROM agenda_items", resolved.matches),
        (row) => ({
          kind: "agenda-item", ref: shortRef(db, "agenda_item", row.id), title: row.title, updated_at: row.updated_at,
          item_kind: row.kind, status: row.closed_at === null ? "open" : "closed",
        }))
      : notFound(ref, "agenda-item", "not_found");
  }
  const item = toItem(db, itemRowById(db, resolved.id)!);
  return { ref, kind: "agenda-item", status: "resolved", entity: { ...item, holder: agendaHolder(db, item.agenda_id) } };
}

function resolveRequestRef(db: Db, refValue: string, ref: string): ResolverResult {
  const resolved = resolveId(db, "request", refValue.trim(), { allMatches: true });
  if (!resolved.ok) {
    return resolved.error === "ambiguous"
      ? ambiguous(ref, "request", resolved.matches.length,
        newestMatchRows<MatchRow & { repo: string | null; type: string | null; status: string }>(
          db, "SELECT id, title, updated_at, repo, type, status FROM requests", resolved.matches),
        (row) => ({
          kind: "request", ref: shortRef(db, "request", row.id), title: row.title, updated_at: row.updated_at,
          repo: row.repo?.trim() || null, type: row.type, status: row.status,
        }))
      : notFound(ref, "request", "not_found");
  }
  const request = db.prepare(
    `SELECT id, type, title, status, repo, target_repo_root, base_branch, head_branch,
            created_at, approved_at, resolved_at, exit_code
       FROM requests WHERE id = ?`,
  ).get(resolved.id) as Record<string, unknown>;
  const { target_repo_root: _root, ...entity } = request;
  return { ref, kind: "request", status: "resolved", entity: { ...entity, short_id: shortRef(db, "request", request.id as string) } };
}

// A Briefing ref, with or without its `briefing:` prefix, resolves through the
// shared Briefing resolver, which also matches legacy ids stored with the
// prefix. Agents read Briefings as the configured operator, using the retained
// human responder identity.
function resolveBriefingRef(db: Db, req: RequestLike, refValue: string, ref: string): ResolverResult {
  const resolved = lookupBriefingId(db, refValue, briefingReadViewer(db, req), { allMatches: true });
  if (!resolved.ok) {
    return resolved.error === "ambiguous"
      ? ambiguous(ref, "briefing", resolved.matches.length,
        newestMatchRows(db, "SELECT id, title, updated_at FROM briefings", resolved.matches),
        (row) => ({
          kind: "briefing", ref: shortBriefingRef(db, row.id).slice("briefing:".length), title: row.title, updated_at: row.updated_at,
        }))
      : notFound(ref, "briefing", "not_found");
  }
  const briefing = db.prepare(
    `SELECT id, title, description, logical_artifact_id, archived_at, created_at, updated_at
       FROM briefings WHERE id = ?`,
  ).get(resolved.id) as Record<string, unknown>;
  const short = shortBriefingRef(db, resolved.id);
  return { ref, kind: "briefing", status: "resolved", entity: { ...briefing, id: short.slice("briefing:".length), ref: short } };
}

function resolveCommentResult(db: Db, refValue: string, ref: string): ResolverResult {
  const resolved = resolveCommentRef(db, refValue);
  if (!resolved.ok) {
    return notFound(ref, "comment", resolved.error === "ambiguous" ? "ambiguous" : "comment not found");
  }
  const comment = new LedgerStore(db).getComment(resolved.id);
  return { ref, kind: "comment", status: "resolved", entity: comment as unknown as Record<string, unknown> };
}

function resolveArtifactResult(
  db: Db,
  refValue: string,
  kind: ResolverRefKind = "artifact",
  displayRef?: string,
): ResolverResult {
  const trimmed = refValue.trim();
  const ref = displayRef ?? refValue;
  const resolution = /^artifact:sha256:[0-9a-f]{64}$/i.test(trimmed)
    ? resolveArtifactIdentity(db, trimmed, "strict-read")
    : resolveArtifactIdentity(db, trimmed, "surface");
  if (resolution.status === "ambiguous") return ambiguousArtifact(db, ref, kind, resolution.candidates);
  const publicResolution = projectArtifactPublicValue(db, projectArtifactResolution(db, resolution)) as ReturnType<typeof projectArtifactResolution>;
  const detail = { resolution: publicResolution };
  const entity = resolvedArtifactRecord(resolution) ? publicResolution.artifact as Record<string, unknown> | null : null;
  return entity ? { ref, kind, status: "resolved", entity, detail } : notFound(ref, kind, resolution.status, detail);
}

const ARTIFACT_MATCH_SOURCES = {
  artifact: {
    select: `SELECT a.id, COALESCE(a.title, a.logical_name) AS title, a.updated_at, b.role
      FROM artifact a LEFT JOIN artifact_version v ON v.id = a.latest_version_id LEFT JOIN artifact_blob b ON b.id = v.blob_id`,
    shortRef: canonicalLogicalArtifactShortRef,
  },
  artifact_version: {
    select: `SELECT v.id, COALESCE(a.title, a.logical_name) AS title, v.created_at AS updated_at, b.role
      FROM artifact_version v LEFT JOIN artifact a ON a.id = v.artifact_id LEFT JOIN artifact_blob b ON b.id = v.blob_id`,
    shortRef: canonicalArtifactVersionShortRef,
  },
  artifact_blob: {
    select: "SELECT id, NULL AS title, created_at AS updated_at, role FROM artifact_blob",
    shortRef: canonicalArtifactBlobShortRef,
  },
} as const;

function ambiguousArtifact(db: Db, ref: string, kind: ResolverRefKind, candidates: readonly ArtifactIdentityCandidate[]): ResolverResult {
  const types = Object.keys(ARTIFACT_MATCH_SOURCES) as Array<keyof typeof ARTIFACT_MATCH_SOURCES>;
  const typeOf = new Map(candidates.map((candidate) => [candidate.id, candidate.target_type]));
  const rows = types.flatMap((type) => newestMatchRows<MatchRow & { role: string | null }>(db, ARTIFACT_MATCH_SOURCES[type].select,
    candidates.filter((candidate) => candidate.target_type === type).map((candidate) => candidate.id)));
  return ambiguous(ref, kind, candidates.length, rows, (row) => ({
    kind: "artifact", ref: ARTIFACT_MATCH_SOURCES[typeOf.get(row.id)!].shortRef(db, row.id), title: row.title, updated_at: row.updated_at,
    role: row.role,
  }));
}

// --- route registration ------------------------------------------------------

export function registerSpacesRoutes(router: RouteRegistrar): void {
  // Unified resource-ref resolver. Registered before /api/spaces/:id so the
  // literal path is not shadowed by the param route.
  const resolveHandler = (req: RequestLike, res: ResponseLike) => {
    try {
      const ref = queryString(req, "ref") ?? queryString(req, "uri");
      if (!ref) throw new HttpError(400, "ref query parameter required");
      const kind = queryString(req, "kind");
      if (kind !== undefined && !(ENTITY_KINDS as readonly string[]).includes(kind)) {
        throw new HttpError(400, `kind must be one of: ${ENTITY_KINDS.join(", ")}`);
      }
      const db = getDb();
      sendJson(res, 200, { resolution: resolveUnifiedRef(db, req, ref, queryString(req, "project"), kind as EntityKind | undefined) });
    } catch (error) {
      handleError(res, error);
    }
  };
  router.get("/api/spaces/resolve", resolveHandler, { operation: { id: "get:/api/spaces/resolve", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  router.get("/api/refs/resolve", resolveHandler, { operation: { id: "get:/api/refs/resolve", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  // --- spaces CRUD ---
  // List modes (issue 812df41):
  //   ?project_id=<id>  → that project's Spaces (each carries its nullable project_id)
  //   ?scope=top-level  → only top-level / global Spaces (project_id IS NULL)
  //   (neither)         → grouped list: { groups: [...] } with a top-level group
  //                       first, then one group per project. The flat `spaces`
  //                       field (every Space, all groups flattened) is included so
  //                       existing flat-list callers keep working.
  router.get("/api/spaces", (req, res) => {
    try {
      const db = getDb();
      const tag = tagFilter(db, req.query.tag);
      if (!tag.ok) {
        sendJson(res, 400, tag.error);
        return;
      }
      const tagged = (spaces: Space[]) => filterByTag(withTags(db, "space", spaces), tag.value);
      const projectId = queryString(req, "project_id");
      if (projectId) {
        sendJson(res, 200, { spaces: tagged(listSpaces(db, resolveSpacesProjectFilter(db, projectId))) });
        return;
      }
      if (queryString(req, "scope") === "top-level") {
        sendJson(res, 200, { spaces: tagged(listTopLevelSpaces(db)) });
        return;
      }
      const groups = listSpacesGrouped(db, tagged(listAllSpaces(db)));
      sendJson(res, 200, { groups, spaces: groups.flatMap((group) => group.spaces) });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "get:/api/spaces", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  router.post("/api/spaces", (req, res) => {
    try {
      const db = getDb();
      const body = bodyRecord(req);
      // project_id is OPTIONAL (issue 812df41): omitted or null creates a
      // top-level / global Space owned by no project. When present it must
      // resolve to a real project.
      const projectId = optionalString(body, "project_id") ?? null;
      if (projectId !== null && !projectExists(db, projectId)) {
        throw new HttpError(400, "project not found");
      }
      const tags = creationTags(db, body.tags);
      if (!tags.ok) throw new HttpError(400, tags.error.error);
      const { space, tag_writes } = db.transaction(() => {
        const space = createSpace(db, {
          project_id: projectId,
          title: requireString(body, "title"),
          default_renderer: body.default_renderer === undefined
            ? undefined
            : requireRenderer(body.default_renderer, "default_renderer"),
          description: optionalString(body, "description"),
          metadata: optionalMetadata(body),
        });
        const target = { kind: "space" as const, id: space.id, project_id: space.project_id };
        return { space, tag_writes: tagCreated(db, target, tags.value, "mandible", tagActor(db, req)) };
      })();
      emit(SPACE_EVENTS.SPACE_CREATED, space.id);
      sendJson(res, 201, { space: { ...space, ...detailTags(db, "space", space.id) }, tag_writes });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "post:/api/spaces", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow" });

  router.get("/api/spaces/:id", (req, res) => {
    try {
      const db = getDb();
      // Return the full fact packet (space + items/occurrences/edges) per the
      // umbrella plan §5.1 / §589: `GET /api/spaces/:id` is the read surface the
      // renderers (C8 collection, C9a canvas, …) load their model from. The
      // `space` field is preserved for backward compatibility; the additional
      // collections are a superset so existing callers are unaffected.
      const space = loadSpaceOr404(db, req.params.id);
      sendJson(res, 200, {
        space: { ...space, ...detailTags(db, "space", space.id) },
        items: listSpaceItems(db, space.id),
        occurrences: listSpaceOccurrences(db, space.id),
        edges: listSpaceEdges(db, space.id),
      });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "get:/api/spaces/:id", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  router.patch("/api/spaces/:id", (req, res) => {
    try {
      const db = getDb();
      const resolved = loadSpaceOr404(db, req.params.id);
      const body = bodyRecord(req);
      const space = updateSpace(db, resolved.id, {
        title: optionalString(body, "title") ?? undefined,
        default_renderer: body.default_renderer === undefined
          ? undefined
          : requireRenderer(body.default_renderer, "default_renderer"),
        description: optionalString(body, "description"),
        metadata: optionalMetadata(body),
      });
      emit(SPACE_EVENTS.SPACE_UPDATED, resolved.id);
      sendJson(res, 200, { space: space && { ...space, ...detailTags(db, "space", space.id) } });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "patch:/api/spaces/:id", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow" });

  router.delete("/api/spaces/:id", (req, res) => {
    try {
      const db = getDb();
      const space = loadSpaceOr404(db, req.params.id);
      deleteSpace(db, space.id);
      emit(SPACE_EVENTS.SPACE_DELETED, space.id);
      sendJson(res, 200, { ok: true, id: space.id });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "delete:/api/spaces/:id", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow" });

  // --- items ---
  router.post("/api/spaces/:id/items", (req, res) => {
    try {
      const db = getDb();
      const space = loadSpaceOr404(db, req.params.id);
      const body = bodyRecord(req);
      const refType = requireRefType(body.ref_type);
      const refId = requireString(body, "ref_id");
      validateItemRef(db, space, refType, refId);
      const metadata = optionalMetadata(body);
      const result = addSpaceItem(db, space.id, {
        ref_type: refType,
        ref_id: refId,
        ref_uri: optionalString(body, "ref_uri"),
        title: optionalString(body, "title"),
        metadata,
      });
      emit(SPACE_EVENTS.SPACE_ITEM_ADDED, space.id);
      sendJson(res, result.created ? 201 : 200, {
        item: result.item,
        created: result.created,
        already_present: !result.created,
      });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "post:/api/spaces/:id/items", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow" });

  router.patch("/api/spaces/:id/items/:item_id", (req, res) => {
    try {
      const db = getDb();
      const space = loadSpaceOr404(db, req.params.id);
      const existing = getSpaceItem(db, space.id, req.params.item_id);
      if (!existing) {
        throw new HttpError(404, "item not found");
      }
      const body = bodyRecord(req);
      const rawMetadata = optionalMetadata(body);
      const metadata = rawMetadata;
      const item = updateSpaceItem(db, space.id, req.params.item_id, {
        ref_uri: optionalString(body, "ref_uri"),
        title: optionalString(body, "title"),
        metadata,
      });
      emit(SPACE_EVENTS.SPACE_ITEM_UPDATED, space.id);
      sendJson(res, 200, { item });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "patch:/api/spaces/:id/items/:item_id", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow", refs: { params: { item_id: entityRefs.spaceItem } } });

  router.delete("/api/spaces/:id/items/:item_id", (req, res) => {
    try {
      const db = getDb();
      const space = loadSpaceOr404(db, req.params.id);
      if (!deleteSpaceItem(db, space.id, req.params.item_id)) {
        throw new HttpError(404, "item not found");
      }
      emit(SPACE_EVENTS.SPACE_ITEM_REMOVED, space.id);
      sendJson(res, 200, { ok: true, id: req.params.item_id });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "delete:/api/spaces/:id/items/:item_id", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow", refs: { params: { item_id: entityRefs.spaceItem } } });

  // --- occurrences ---
  router.post("/api/spaces/:id/occurrences", (req, res) => {
    try {
      const db = getDb();
      const space = loadSpaceOr404(db, req.params.id);
      const body = bodyRecord(req);
      const occurrence = createSpaceOccurrence(db, space.id, parseOccurrenceInput(db, space.id, body));
      emit(SPACE_EVENTS.SPACE_OCCURRENCE_CREATED, space.id);
      sendJson(res, 201, { occurrence });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "post:/api/spaces/:id/occurrences", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow" });

  router.post("/api/spaces/:id/occurrences/batch", (req, res) => {
    try {
      const db = getDb();
      const space = loadSpaceOr404(db, req.params.id);
      const body = bodyRecord(req);
      const rawEntries = body.occurrences;
      if (!Array.isArray(rawEntries)) {
        throw new HttpError(400, "occurrences must be an array");
      }
      const entries: BatchOccurrenceEntry[] = rawEntries.map((raw) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw new HttpError(400, "each occurrence entry must be an object");
        }
        const entry = raw as Record<string, unknown>;
        const parsed = parseOccurrenceInput(db, space.id, entry);
        const id = optionalString(entry, "id");
        return { ...parsed, id: id ?? undefined };
      });
      const result = batchWriteOccurrences(db, space.id, entries);
      emit(SPACE_EVENTS.SPACE_OCCURRENCE_MOVED, space.id);
      sendJson(res, 200, result);
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "post:/api/spaces/:id/occurrences/batch", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow" });

  router.patch("/api/spaces/:id/occurrences/:occurrence_id", (req, res) => {
    try {
      const db = getDb();
      const space = loadSpaceOr404(db, req.params.id);
      if (!getSpaceOccurrence(db, space.id, req.params.occurrence_id)) {
        throw new HttpError(404, "occurrence not found");
      }
      const occurrence = updateSpaceOccurrence(
        db,
        space.id,
        req.params.occurrence_id,
        parseOccurrenceInput(db, space.id, bodyRecord(req)),
      );
      emit(SPACE_EVENTS.SPACE_OCCURRENCE_UPDATED, space.id);
      sendJson(res, 200, { occurrence });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "patch:/api/spaces/:id/occurrences/:occurrence_id", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow", refs: { params: { occurrence_id: entityRefs.spaceOccurrence } } });

  router.delete("/api/spaces/:id/occurrences/:occurrence_id", (req, res) => {
    try {
      const db = getDb();
      const space = loadSpaceOr404(db, req.params.id);
      if (!deleteSpaceOccurrence(db, space.id, req.params.occurrence_id)) {
        throw new HttpError(404, "occurrence not found");
      }
      emit(SPACE_EVENTS.SPACE_OCCURRENCE_REMOVED, space.id);
      sendJson(res, 200, { ok: true, id: req.params.occurrence_id });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "delete:/api/spaces/:id/occurrences/:occurrence_id", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow", refs: { params: { occurrence_id: entityRefs.spaceOccurrence } } });

  // --- edges ---
  router.post("/api/spaces/:id/edges", (req, res) => {
    try {
      const db = getDb();
      const space = loadSpaceOr404(db, req.params.id);
      const body = bodyRecord(req);
      const source = requireString(body, "source");
      const target = requireString(body, "target");
      requireOccurrenceExists(db, space.id, source, "source");
      requireOccurrenceExists(db, space.id, target, "target");
      const edge = createSpaceEdge(db, space.id, {
        source,
        target,
        label: optionalString(body, "label"),
        style: optionalString(body, "style"),
        metadata: optionalMetadata(body),
      });
      emit(SPACE_EVENTS.SPACE_EDGE_CREATED, space.id);
      sendJson(res, 201, { edge });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "post:/api/spaces/:id/edges", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow" });

  router.patch("/api/spaces/:id/edges/:edge_id", (req, res) => {
    try {
      const db = getDb();
      const space = loadSpaceOr404(db, req.params.id);
      if (!getSpaceEdge(db, space.id, req.params.edge_id)) {
        throw new HttpError(404, "edge not found");
      }
      const body = bodyRecord(req);
      const source = optionalString(body, "source");
      const target = optionalString(body, "target");
      if (source) requireOccurrenceExists(db, space.id, source, "source");
      if (target) requireOccurrenceExists(db, space.id, target, "target");
      const edge = updateSpaceEdge(db, space.id, req.params.edge_id, {
        source: source ?? undefined,
        target: target ?? undefined,
        label: optionalString(body, "label"),
        style: optionalString(body, "style"),
        metadata: optionalMetadata(body),
      });
      emit(SPACE_EVENTS.SPACE_EDGE_UPDATED, space.id);
      sendJson(res, 200, { edge });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "patch:/api/spaces/:id/edges/:edge_id", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow", refs: { params: { edge_id: entityRefs.spaceEdge } } });

  router.delete("/api/spaces/:id/edges/:edge_id", (req, res) => {
    try {
      const db = getDb();
      const space = loadSpaceOr404(db, req.params.id);
      if (!deleteSpaceEdge(db, space.id, req.params.edge_id)) {
        throw new HttpError(404, "edge not found");
      }
      emit(SPACE_EVENTS.SPACE_EDGE_REMOVED, space.id);
      sendJson(res, 200, { ok: true, id: req.params.edge_id });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "delete:/api/spaces/:id/edges/:edge_id", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow", refs: { params: { edge_id: entityRefs.spaceEdge } } });

  // --- seed-from-filter ---
  router.post("/api/spaces/:id/seed", (req, res) => {
    try {
      const db = getDb();
      const space = loadSpaceOr404(db, req.params.id);
      const body = bodyRecord(req);
      const predicate = (body.predicate ?? body.scope) as TimelineIssuePredicate | undefined;
      if (!predicate || typeof predicate !== "object" || Array.isArray(predicate)) {
        throw new HttpError(400, "predicate (or scope) object is required");
      }
      const result = seedSpaceFromPredicate(db, space, {
        predicate,
        with_shelf_occurrences: body.with_shelf_occurrences === true,
        include_artifacts: body.include_artifacts !== false,
      });
      emit(SPACE_EVENTS.SPACE_SEEDED, space.id);
      sendJson(res, 200, result);
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "post:/api/spaces/:id/seed", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow" });

  // --- blocks (C11, issue d2a8e77) ---
  // The document/canvas block tree. Block identity (`id`/`parent`/`sort`/`type`/
  // `item`) agrees with the C12 `spaces-doc.v1` serialization; the helper layer
  // (src/ledger/space-blocks.ts) owns sort-key generation, parent-cycle
  // rejection, the snapshot invariant, and detach/degrade. All mutations emit
  // the frozen `space:block:changed` event.
  router.get("/api/spaces/:id/blocks", (req, res) => {
    try {
      const db = getDb();
      const space = loadSpaceOr404(db, req.params.id);
      sendJson(res, 200, { blocks: listSpaceBlocks(db, space.id) });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "get:/api/spaces/:id/blocks", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  router.post("/api/spaces/:id/blocks", (req, res) => {
    try {
      const db = getDb();
      const space = loadSpaceOr404(db, req.params.id);
      const body = bodyRecord(req);
      const input = parseBlockCreateInput(db, space.id, body);
      const block = createSpaceBlock(db, space.id, input);
      emit(SPACE_EVENTS.SPACE_BLOCK_CHANGED, space.id);
      sendJson(res, 201, { block });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "post:/api/spaces/:id/blocks", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow" });

  router.patch("/api/spaces/:id/blocks/:block_id", (req, res) => {
    try {
      const db = getDb();
      const space = loadSpaceOr404(db, req.params.id);
      const input = parseBlockUpdateInput(db, space.id, bodyRecord(req));
      const block = updateSpaceBlock(db, space.id, resolveSpaceBlock(db, space.id, req.params.block_id), input);
      if (!block) throw new HttpError(404, "block not found");
      emit(SPACE_EVENTS.SPACE_BLOCK_CHANGED, space.id);
      sendJson(res, 200, { block });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "patch:/api/spaces/:id/blocks/:block_id", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow" });

  router.delete("/api/spaces/:id/blocks/:block_id", (req, res) => {
    try {
      const db = getDb();
      const space = loadSpaceOr404(db, req.params.id);
      const id = resolveSpaceBlock(db, space.id, req.params.block_id);
      if (!deleteSpaceBlock(db, space.id, id)) {
        throw new HttpError(404, "block not found");
      }
      emit(SPACE_EVENTS.SPACE_BLOCK_CHANGED, space.id);
      sendJson(res, 200, { ok: true, id });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "delete:/api/spaces/:id/blocks/:block_id", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow" });

  // Detach/degrade: drop the item_id embed from every block in the Space that
  // embeds it (preserving item_snapshot_json as a placeholder) so the item can
  // then be deleted without hitting the ON DELETE RESTRICT guard.
  router.post("/api/spaces/:id/items/:item_id/detach-blocks", (req, res) => {
    try {
      const db = getDb();
      const space = loadSpaceOr404(db, req.params.id);
      if (!getSpaceItem(db, space.id, req.params.item_id)) {
        throw new HttpError(404, "item not found");
      }
      const result = detachItemFromBlocks(db, space.id, req.params.item_id);
      if (result.detached.length > 0) emit(SPACE_EVENTS.SPACE_BLOCK_CHANGED, space.id);
      sendJson(res, 200, result);
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "post:/api/spaces/:id/items/:item_id/detach-blocks", effects: ["ledger:write"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow", refs: { params: { item_id: entityRefs.spaceItem } } });

  router.get("/api/spaces/:id/publications", (req,res)=> {
    try { const db=getDb(), space=loadSpaceOr404(db,req.params.id);

      sendJson(res,200,{
        publications:listPublications(db,space.id),
        history:listDocumentHistory(db,space.id),
        destinations:publicationDestinations(db,space.id),
      });
    } catch(error) { handleExportError(res,error); }
  }, { operation: { id: "get:/api/spaces/:id/publications", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });
  router.post("/api/spaces/:id/publications", (req,res)=> {
    try { const db=getDb(), space=loadSpaceOr404(db,req.params.id), body=bodyRecord(req);

      const publication=publicationValue(preparePublication(db,{ spaceId:space.id,repoId:optionalString(body,"repo_id"),
        path:requireString(body,"path"),issue:requireString(body,"issue"),message:optionalString(body,"message") ?? undefined,
        expectedGeneration:typeof body.expected_generation === "number" ? body.expected_generation : undefined }));
      emit(SPACE_EVENTS.SPACE_BLOCK_CHANGED,space.id);
      sendJson(res,201,publication);
    } catch(error) { handleExportError(res,error); }
  }, { operation: { id: "post:/api/spaces/:id/publications", effects: ["ledger:write", "files:production"], requestSchema: z.object({ repo_id: z.string().trim().min(1).nullish(), path: z.string().trim().min(1), issue: z.string().trim().min(1), message: z.string().optional(), expected_generation: z.number().int().nonnegative().optional() }).strict(), reportingCategory: "spaces" }, fileRpc: "allow" });
  router.post("/api/spaces/:id/publications/:publication_id/submit", async (req,res)=> {
    try { const db=getDb(), space=loadSpaceOr404(db,req.params.id);

      const selected=getPublication(db,space.id,req.params.publication_id);

      pinnedDocumentArtifact(db,selected.snapshot_ref);
      if(selected.version_ref) pinnedDocumentArtifact(db,selected.version_ref);
      const publication=publicationValue(await executePublication(db,space.id,req.params.publication_id));
      emit(SPACE_EVENTS.SPACE_BLOCK_CHANGED,space.id);
      sendJson(res,200,publication);
    } catch(error) { handleExportError(res,error); }
  }, { operation: { id: "post:/api/spaces/:id/publications/:publication_id/submit", effects: ["ledger:write", "files:production", "process:external", "request:protected"], requestSchema: null, reportingCategory: "spaces" }, fileRpc: "allow" });
  router.post("/api/spaces/documents/import", (req,res)=> {
    try { const db=getDb(),body=bodyRecord(req);
      const destination=optionalString(body,"project_id");

      let pinnedRef: string | undefined;
      if (body.ref) pinnedRef=pinnedDocumentArtifact(db,requireString(body,"ref"));
      else {
        const project=resolveProjectRef(db,requireString(body,"project"));
        if(!project.ok) throw new HttpError(400,"Source project is unavailable or ambiguous");

      }
      const space = publicationValue(body.ref ? importManagedDocument(db,{ ref:pinnedRef!,title:requireString(body,"title"),projectId:destination })
        : importGitDocument(db,{project:requireString(body,"project"),commit:requireString(body,"commit"),path:requireString(body,"path"),title:requireString(body,"title"),projectId:optionalString(body,"project_id")}));
      emit(SPACE_EVENTS.SPACE_CREATED,space.id);
      sendJson(res,201,space);
    } catch(error) { handleExportError(res,error); }
  }, { operation: { id: "post:/api/spaces/documents/import", effects: ({ body }) => (body as { ref?: string }).ref ? documentArtifactImportEffects(getDb(), (body as { ref: string }).ref) : ["ledger:read", "ledger:write", "files:production"], requestSchema: z.union([z.object({ ref: z.string().trim().min(1), title: z.string().trim().min(1), project_id: z.string().trim().min(1).nullish() }).strict(), z.object({ project: z.string().trim().min(1), commit: z.string().trim().min(1), path: z.string().trim().min(1), title: z.string().trim().min(1), project_id: z.string().trim().min(1).nullish() }).strict()]), reportingCategory: "spaces" }, fileRpc: "allow" });
  router.post("/api/spaces/:id/history/:history_id/import",(req,res)=> {
    try {const db=getDb(),source=loadSpaceOr404(db,req.params.id),body=bodyRecord(req);

      const entry=documentHistoryEntry(db,source.id,req.params.history_id);
      if(!entry) throw new HttpError(404,"Historical document not found");

      const space=publicationValue(importHistoryDocument(db,source.id,req.params.history_id,requireString(body,"title")));
      emit(SPACE_EVENTS.SPACE_CREATED,space.id);sendJson(res,201,space);
    } catch(error){handleExportError(res,error);}
  }, { operation: { id: "post:/api/spaces/:id/history/:history_id/import", effects: ({ params }) => documentHistoryImportEffects(getDb(), params.id, params.history_id), requestSchema: z.object({ title: z.string().trim().min(1) }).strict(), reportingCategory: "spaces" }, fileRpc: "allow" });
  router.get("/api/spaces/:id/document", (req, res) => {
    try {
      const db = getDb(), space = loadSpaceOr404(db, req.params.id);
      sendJson(res, 200, getSpaceDocument(db, space.id));
    } catch (error) { handleError(res, error); }
  }, { operation: { id: "get:/api/spaces/:id/document", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });
  router.get("/api/spaces/:id/document/legacy-draft-bases", (req, res) => {
    try {
      const db = getDb(), space = loadSpaceOr404(db, req.params.id);
      sendJson(res, 200, { blocks: legacySpaceDraftBases(db, space.id) });
    } catch (error) { handleError(res, error); }
  }, { operation: { id: "get:/api/spaces/:id/document/legacy-draft-bases", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });
  router.patch("/api/spaces/:id/document", (req, res) => {
    try {
      const db = getDb(), space = loadSpaceOr404(db, req.params.id);
      const body = bodyRecord(req);
      if (typeof body.source !== "string" || typeof body.expected_generation !== "number") {
        throw new HttpError(400, "source and expected_generation are required");
      }
      const result = saveSpaceDocument(db, space.id, body.expected_generation, body.source);
      if (!result.ok) {
        sendJson(res, 409, { code: "stale_document", document: result.document });
        return;
      }
      if (result.changed) emit(SPACE_EVENTS.SPACE_BLOCK_CHANGED, space.id);
      sendJson(res, 200, result.document);
    } catch (error) { handleError(res, error); }
  }, { operation: { id: "patch:/api/spaces/:id/document", effects: ["ledger:write"],
    requestSchema: z.object({ source: z.string(), expected_generation: z.number().int().nonnegative() }).strict(),
    reportingCategory: "spaces" }, fileRpc: "allow" });
  router.post("/api/spaces/:id/document/address", (req, res) => {
    try {
      const db = getDb(), space = loadSpaceOr404(db, req.params.id);
      const { expected_generation, start, end } = req.body as Record<"expected_generation" | "start" | "end", number>;
      const result = addressSpaceBlock(db, space.id, expected_generation, { start, end });
      if (!result.ok) {
        sendJson(res, 409, { code: "stale_document", document: result.document });
        return;
      }
      if (result.document.generation !== expected_generation) emit(SPACE_EVENTS.SPACE_BLOCK_CHANGED, space.id);
      sendJson(res, 200, { ...result.document, id: result.id });
    } catch (error) { handleError(res, error); }
  }, { operation: { id: "post:/api/spaces/:id/document/address", effects: ["ledger:write"],
    requestSchema: z.object({ expected_generation: z.number().int().nonnegative(), start: z.number().int().nonnegative(), end: z.number().int().nonnegative() }).strict(), reportingCategory: "spaces" }, fileRpc: "allow" });
  router.get("/api/spaces/:id/document/notes", (req, res) => {
    try {
      const db = getDb(), space = loadSpaceOr404(db, req.params.id);
      sendJson(res, 200, readSpaceReview(db, space.id, req.client_identity?.user_id));
    } catch (error) { handleError(res, error); }
  }, { operation: { id: "get:/api/spaces/:id/document/notes", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });
  router.post("/api/spaces/:id/document/notes", (req, res) => {
    try {
      const db = getDb(), space = loadSpaceOr404(db, req.params.id);
      const { user_id } = requireOperator(db, req);
      const { expected_generation, body, ...range } = req.body as import("../feedback/review-types.js").ReviewRange & {
        expected_generation: number; body: string;
      };
      const result = addSpaceNote(db, space.id, user_id, expected_generation, range, body);
      if (!result.ok) {
        sendJson(res, 409, { code: result.reason, error: result.reason === 'annotation_noop'
          ? 'This note is already saved.' : 'The selected text no longer matches the saved document.' });
        return;
      }
      emit(SPACE_EVENTS.SPACE_DOCUMENT_NOTE_CHANGED, space.id);
      sendJson(res, 201, { id: result.id });
    } catch (error) { handleError(res, error); }
  }, { operation: { id: "post:/api/spaces/:id/document/notes", effects: ["ledger:write"], requestSchema: z.object({
    expected_generation: z.number().int().nonnegative(), start_offset: z.number().int().nonnegative(),
    end_offset: z.number().int().positive(), quote: z.string().min(1), body: z.string().trim().min(1),
  }).strict(), reportingCategory: "spaces" }, fileRpc: "allow" });
  router.patch("/api/spaces/:id/document/notes/:note_id", (req, res) => {
    try {
      const db = getDb(), space = loadSpaceOr404(db, req.params.id);
      const mutation = parseStandingNoteMutation(bodyRecord(req));
      if (!mutation) throw new HttpError(400, "Invalid note mutation");
      const { user_id } = requireOperator(db, req);
      const result = updateSpaceNote(db, space.id, user_id, req.params.note_id, mutation);
      if (!result.ok) throw new HttpError(409, "This note is no longer editable.");
      emit(SPACE_EVENTS.SPACE_DOCUMENT_NOTE_CHANGED, space.id);
      sendJson(res, 200, { id: result.id });
    } catch (error) { handleError(res, error); }
  }, { operation: { id: "patch:/api/spaces/:id/document/notes/:note_id", effects: ["ledger:write"],
    requestSchema: z.discriminatedUnion("kind", [z.object({ kind: z.literal("edit"), body: z.string().trim().min(1) }).strict(),
      z.object({ kind: z.literal("resolve") }).strict(), z.object({ kind: z.literal("retract") }).strict()]),
    reportingCategory: "spaces" }, fileRpc: "allow" });
  router.get("/api/spaces/:id/document/download", (req,res)=> {
    try { const db=getDb(),space=loadSpaceOr404(db,req.params.id);

      const result=serializeSpaceDocument(db,space.id);
      res.header?.("Content-Type","text/markdown; charset=utf-8");
      res.header?.("Content-Disposition",`attachment; filename="space-${space.id}.md"`);
      if (!res.text) throw new HttpError(500,"Download response unavailable");
      res.text(result,"text/markdown; charset=utf-8");
    } catch(error) { handleExportError(res,error); }
  }, { operation: { id: "get:/api/spaces/:id/document/download", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });
  router.post("/api/spaces/:id/document/export", (req,res)=> {
    try { const db=getDb(),space=loadSpaceOr404(db,req.params.id),body=bodyRecord(req);

      sendJson(res,200,exportUntrackedCopy(db,{spaceId:space.id,destPath:requireString(body,"dest_path"),repoId:optionalString(body,"repo_id")}));
    } catch(error) { handleExportError(res,error); }
  }, { operation: { id: "post:/api/spaces/:id/document/export", effects: ["ledger:read", "files:production"], requestSchema: z.object({ dest_path: z.string().trim().min(1), repo_id: z.string().trim().min(1).nullish() }).strict(), reportingCategory: "spaces" }, fileRpc: "allow" });

}

/** Map an {@link ExportError} machine code to a clean HTTP status. */
function handleExportError(res: ResponseLike, error: unknown): void {
  if (error instanceof ExportError) {
    const status =
      error.code === "space_not_found"
        ? 404
        : error.code === "checkout_not_found"
          ? 404
          : error.code === "worktree_dirty" || error.code === "locked" || error.code === "stale_destination" || error.code === "stale_document"
            ? 409
            : error.code === "invalid_path"
              ? 400
              : 500;
    sendJson(res, status, { error: error.message, code: error.code });
    return;
  }
  handleError(res, error);
}

function resolveSpaceBlock(db: Db, spaceId: string, ref: string): string {
  if (isLocalBlockId(ref)) return ref;
  const resolved = resolveId(db, "space_block", ref, { scope: spaceId });
  if (resolved.ok) return resolved.id;
  throw resolved.error === "ambiguous"
    ? new HttpError(409, "block reference is ambiguous")
    : new HttpError(404, "block not found");
}

// --- block input parsing -----------------------------------------------------

function requireBlockType(value: unknown): BlockType {
  if (!isBlockType(value)) {
    throw new HttpError(400, `block_type must be one of: ${BLOCK_TYPES.join(", ")}`);
  }
  return value;
}

function optionalSnapshot(body: Record<string, unknown>): BlockItemSnapshot | null | undefined {
  const value = body.item_snapshot;
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "item_snapshot must be a JSON object");
  }
  return value as BlockItemSnapshot;
}

/**
 * Validate that `parent_id`/`item_id` reference rows that exist in THIS space.
 * Cross-space refs are impossible at the DB level (composite FKs are scoped to
 * `space_id`), but validating here returns a clean 400 instead of a raw SQLite
 * constraint error.
 */
function blockParentInSpace(db: Db, spaceId: string, parentId: string): string {
  const resolved = resolveId(db, "space_block", parentId, { scope: spaceId });
  if (resolved.ok) return resolved.id;
  throw new HttpError(400, `parent_id is unavailable or ambiguous in space: ${parentId}`);
}

function requireItemInSpace(db: Db, spaceId: string, itemId: string): void {
  if (!getSpaceItem(db, spaceId, itemId)) {
    throw new HttpError(400, `item_id not found in space: ${itemId}`);
  }
}

function parseBlockCreateInput(db: Db, spaceId: string, body: Record<string, unknown>) {
  const blockType = requireBlockType(body.block_type);
  const parent = optionalString(body, "parent_id");
  const parentId = parent ? blockParentInSpace(db, spaceId, parent) : parent;
  const itemId = optionalString(body, "item_id");
  if (typeof itemId === "string" && itemId) {
    requireItemInSpace(db, spaceId, itemId);
  }
  const snapshot = optionalSnapshot(body);
  enforceEmbedShape(blockType, itemId, snapshot);
  return {
    parent_id: parentId,
    block_type: blockType,
    item_id: itemId,
    item_snapshot: snapshot,
    sort_key: optionalString(body, "sort_key"),
    markdown: optionalString(body, "markdown"),
    metadata: optionalMetadata(body),
  };
}

function parseBlockUpdateInput(db: Db, spaceId: string, body: Record<string, unknown>) {
  const blockType =
    body.block_type === undefined ? undefined : requireBlockType(body.block_type);
  const parent = optionalString(body, "parent_id");
  const parentId = parent ? blockParentInSpace(db, spaceId, parent) : parent;
  const itemId = optionalString(body, "item_id");
  if (typeof itemId === "string" && itemId) {
    requireItemInSpace(db, spaceId, itemId);
  }
  const snapshot = optionalSnapshot(body);
  return {
    parent_id: parentId,
    block_type: blockType,
    item_id: itemId,
    item_snapshot: snapshot,
    sort_key: optionalString(body, "sort_key"),
    markdown: optionalString(body, "markdown"),
    metadata: optionalMetadata(body),
  };
}

/**
 * On create, a `*_embed` / `reference` block that carries an `item_id` must also
 * carry an `item_snapshot` (the placeholder that survives item deletion). The DB
 * CHECK enforces this too; this gives a clearer 400 at the route boundary.
 */
function enforceEmbedShape(
  blockType: BlockType,
  itemId: string | null | undefined,
  snapshot: BlockItemSnapshot | null | undefined,
): void {
  if (typeof itemId === "string" && itemId) {
    if (!snapshot) {
      throw new HttpError(400, "assigning item_id requires item_snapshot");
    }
    if (!isEmbedBlockType(blockType)) {
      throw new HttpError(
        400,
        `block_type "${blockType}" cannot embed an item_id (embed types: reference, artifact_embed, issue_embed, comment_embed)`,
      );
    }
  }
}

/** Read-only convenience: full Space fact packet (items/occurrences/edges). */
export function loadSpaceFactPacket(db: Db, id: string): SpaceFactPacket | null {
  const space = getSpace(db, id);
  if (!space) return null;
  return {
    space,
    items: listSpaceItems(db, id),
    occurrences: listSpaceOccurrences(db, id),
    edges: listSpaceEdges(db, id),
  };
}

function parseOccurrenceInput(db: Db, spaceId: string, body: Record<string, unknown>) {
  const itemId = optionalString(body, "item_id");
  if (typeof itemId === "string" && itemId && !getSpaceItem(db, spaceId, itemId)) {
    throw new HttpError(400, `item_id not found in space: ${itemId}`);
  }
  const parentId = optionalString(body, "parent_id");
  if (typeof parentId === "string" && parentId && !getSpaceOccurrence(db, spaceId, parentId)) {
    throw new HttpError(400, `parent_id not found in space: ${parentId}`);
  }
  const zRaw = optionalNumber(body, "z_index");
  return {
    item_id: itemId,
    renderer: body.renderer === undefined ? undefined : requireOccurrenceRenderer(body.renderer),
    parent_id: parentId,
    x: optionalNumber(body, "x"),
    y: optionalNumber(body, "y"),
    width: optionalNumber(body, "width"),
    height: optionalNumber(body, "height"),
    z_index: zRaw === undefined || zRaw === null ? zRaw : Math.trunc(zRaw),
    sort_key: optionalString(body, "sort_key"),
    section_id: optionalString(body, "section_id"),
    note: optionalString(body, "note"),
    metadata: optionalMetadata(body),
  };
}

function requireOccurrenceExists(db: Db, spaceId: string, occurrenceId: string, field: string): void {
  if (!getSpaceOccurrence(db, spaceId, occurrenceId)) {
    throw new HttpError(400, `${field} occurrence not found in space: ${occurrenceId}`);
  }
}

/**
 * Emit a frozen `space:*` event. C5 (transport SSE) owns the actual broadcast
 * wiring over `src/sse.ts`; this hook keeps the C2 mutation points referencing
 * the shared {@link SPACE_EVENTS} enum so the integration is a one-line swap.
 */
function emit(event: SpaceEvent, spaceId: string): void {
  broadcastSpaceEvent(event, { space_id: spaceId });
}

function publicationValue<T>(result:PublicationResult<T>):T {
  if(result.ok)return result.value;
  const status=result.error.code==='stale_destination'||result.error.code==='locked' ? 409
    : result.error.code==='space_not_found'||result.error.code==='checkout_not_found' ? 404
    : result.error.code==='git_failed'||result.error.code==='storage_failed' ? 500:400;
  throw new HttpError(status,result.error.message);
}
