import { ConversationSourceReader } from "../conversations/source-reader.js";
import { snippetAt, snippetFor } from "../conversations/exact-scan.js";
import { getProseIndexSearch, proseQueryNeedles, type ProseHit, type ProseIndexCoverage } from "../conversations/prose-index.js";
import { sparseConversationBlockId } from "../conversations/structure-cache.js";
import { maskUnverifiedCandidates } from "../credential-leak-scan.js";
import { readSnapshot } from "./snapshot.js";
import { childrenOfConversationSql } from "../conversation-lineage.js";
import { claudeSubagentSql, resolveConversationId } from "../conversations/identity.js";
import type { Db } from "../db.js";
import { conversationSearchMatchLimit, getFullTextSearchJobs, isExactSearchJob, SearchSourcesLostError, UNREAD_FOR_FAILURE, type SearchQuery } from "../conversations/full-text-search-jobs.js";
import type { FullTextSearchUnreadReason } from "../conversations/full-text-search-contract.js";
import { ConversationSidebarCursorError, buildConversationSidebar, type ConversationSidebarRow } from "../conversations/sidebar-projection.js";
import { projectConversationExternalNavigation } from "../conversation-external-navigation.js";
import { conversationTags, mapConversation, mapSearchConversation, mapSidebarConversation } from "../conversations/response-mapping.js";
import { parseTag } from "../tags/tag.js";
import { tagAliases } from "../tags/store.js";
import { parseSinceQuery, sourceFromQuery, blockTypeFromRole } from "../conversations/search-query.js";
import { conversationSidebarCandidates, hydrateSidebarConversations, parseSidebarGroupSorts, conversationSearchCandidates, conversationSearchRows, type ProjectedConversationRow, type ConversationRow } from "./conversations.js";
const FROZEN_SEARCH_FIELDS = ["id", "source", "starred", "block_count", "session_id", "started_at", "ended_at", "branch", "model", "parent_conversation_id", "project_path", "cwd", "title", "created_at", "updated_at"] as const;
type FrozenSearchMetadata = Pick<ConversationRow, typeof FROZEN_SEARCH_FIELDS[number]>&Pick<ConversationRow,"children_count">;
const frozenSearchSelect = FROZEN_SEARCH_FIELDS.map(field => `c.${field}`).join(",");
function listSelect(groupMode:boolean,fields="c.*"):string {
  return groupMode?`${fields},(SELECT COUNT(*) FROM conversations ch WHERE ${childrenOfConversationSql("ch","c.id")}) AS children_count`:fields;
}
function frozenSearchMetadata(db: Db, ids: readonly string[]): Map<string, FrozenSearchMetadata> {
  const rows = db.prepare(`SELECT ${frozenSearchSelect} FROM conversations c WHERE c.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as FrozenSearchMetadata[];
  return new Map(rows.map(row => [row.id, row]));
}
function response(status: number, body: unknown) {
  return { status, json: JSON.stringify(body) };
}
/** A full-text filter's matches: conversations holding every query word, each with its best-matching block. */
async function fullTextMatches(db: Db, text: string): Promise<{ targets: Map<string, string | null>; coverage: ProseIndexCoverage }> {
  const result = await getProseIndexSearch(db).search({ text, limit: Number.MAX_SAFE_INTEGER });
  const targets = new Map<string, string | null>();
  for (const hit of result.hits) {
    if (hit.matchedTerms < result.terms) break;
    targets.set(hit.conversationId, hit.positions.length ? sparseConversationBlockId(hit.conversationId, hit.positions[0]) : null);
  }
  return { targets, coverage: result.coverage };
}
function fullTextFilter(query: SearchQuery): string | null {
  const text = (query.search ?? "").trim();
  return text && (query.full_text === "true" || query.full_text === "1") ? text : null;
}
export async function conversationSidebar(db: Db, input: {
  query: SearchQuery;
}) {
  const pageQuery = input.query ?? {};
  const fullText = fullTextFilter(pageQuery);
  const matches = fullText ? await fullTextMatches(db, fullText) : null;
  return readSnapshot(db, () => {
    const candidates = conversationSidebarCandidates(db, { query: pageQuery });
    if (!candidates.ok)
      return response(400, candidates.error);
    const { pendingSpawns, projects, groupBy, pinnedIds, placedIds, limit, groupKey, cursor, sort, querySignature, fullTextSearch } = candidates;
    const groupSorts = parseSidebarGroupSorts(pageQuery.group_sorts);
    if (!groupSorts.ok) return response(400, { error: groupSorts.error });
    const rows = matches ? candidates.rows.filter((row) => matches.targets.has(row.id)) : candidates.rows;
    try {
      const groups = buildConversationSidebar({
        rows,
        sort,
        groupSorts: groupSorts.value,
        querySignature,
        limit: Math.min(100, Math.max(1, parseInt(pageQuery.limit || String(limit), 10) || limit)),
        groupKey: pageQuery.group_key || groupKey,
        cursor: pageQuery.cursor || cursor,
        projects,
        groupBy,
        pinnedIds,
        placedIds,
      });
      if ((pageQuery.group_key || groupKey) && groups.length === 0) {
        return response(400, { error: "Unknown conversation sidebar group_key" });
      }
      const pageRows = groups.flatMap((group) => group.rows);
      const hydrated = hydrateSidebarConversations(db, {
        ids: pageRows.filter((row) => !pendingSpawns.has(row.id)).map((row) => row.id),
      });
      const fullRow = (row: ConversationSidebarRow): ProjectedConversationRow | null => {
        const full = pendingSpawns.get(row.id) ?? hydrated.get(row.id);
        return full
          ? { ...full, ...row, canonical_placement_explicit: Number(row.canonical_placement_explicit || 0), canonical_project_id: row.canonical_project_id, canonical_project_key: row.canonical_project_key }
          : null;
      };
      if (pageRows.some(row => !pendingSpawns.has(row.id) && !hydrated.has(row.id)))
        throw new Error("Snapshot conversation unavailable");
      const pages = groups.map((group) => ({
        group,
        rows: group.rows.map(fullRow).filter((row): row is ProjectedConversationRow => row !== null),
      }));
      const externalNavigation = projectConversationExternalNavigation(db, pages.flatMap((page) => page.rows));
      const tags = conversationTags(db, pages.flatMap((page) => page.rows.map((row) => row.id)));
      return response(200, {
        groups: pages.map(({ group, rows: pageConversations }) => ({
          key: group.key,
          kind: group.kind,
          label: group.label,
          ...(group.project_id ? { project_id: group.project_id } : {}),
          ...(group.project_key ? { project_key: group.project_key } : {}),
          total: group.total,
          ...(group.sort ? { sort: group.sort } : {}),
          conversations: pageConversations.map((row) => {
            const target = matches?.targets.get(row.id);
            return {
              ...mapSidebarConversation(row, tags.get(row.id)!, fullTextSearch),
              ...(target ? { search_target: { block: target } } : {}),
              ...(externalNavigation.has(row.id)
                ? { external_navigation: externalNavigation.get(row.id) }
                : {}),
            };
          }),
          next_cursor: group.next_cursor,
        })),
        limit: Math.min(100, Math.max(1, parseInt(pageQuery.limit || String(limit), 10) || limit)),
        ...(matches ? { coverage: matches.coverage } : {}),
      });
    }
    catch (error) {
      if (error instanceof ConversationSidebarCursorError) {
        return response(400, { error: error.message });
      }
      throw error;
    }
  });
}
const SNIPPET_BUDGET_MS = 250;

async function withinBudget<T>(work: Promise<T>, deadline: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>(resolve => { timer = setTimeout(resolve, Math.max(0, deadline - performance.now()), null); });
  work.catch(() => {});
  try { return await Promise.race([work, expired]); }
  finally { clearTimeout(timer); }
}

interface RankedConversation {
  id: string;
  hit: ProseHit | null;
  titleMatch: boolean;
  recency: number;
}
/** A query's title phrase: its text with quotes removed and whitespace collapsed. */
function titlePhrase(text: string): string {
  return text.replaceAll('"', " ").replace(/\s+/g, " ").trim().toLowerCase();
}
/** The earliest occurrence in `content` of any needle, or the block's start when tokenization matched what substrings cannot. */
function proseSnippet(content: string, needles: readonly string[]): string {
  const lowered = content.toLowerCase();
  let best: { index: number; length: number } | null = null;
  for (const needle of needles) {
    const index = lowered.indexOf(needle);
    if (index >= 0 && (!best || index < best.index)) best = { index, length: needle.length };
  }
  return snippetAt(content, best?.index ?? 0, best?.length ?? 0);
}
export async function conversationSearch(db: Db, input: {
  query: SearchQuery;
  searchStart?: boolean;
}) {
  const query = input.query ?? {};
  const text = (query.q || query.query || "").trim();
  if (!text)
    return response(400, { error: "Missing search query" });
  if (isExactSearchJob("conversation_search", query))
    return exactConversationSearch(db, query, input.searchStart);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit || "20", 10) || 20));
  const offset = Math.max(0, parseInt(query.offset || "0", 10) || 0);
  const source = sourceFromQuery(query.source || query.provider);
  const since = parseSinceQuery(query.since);
  const titleOnly = query.title === "true" || query.title === "1";
  const blockType = titleOnly ? null : blockTypeFromRole(query.role);
  const phrase = titlePhrase(text);
  const prose = titleOnly ? null : await getProseIndexSearch(db).search({ text, limit: Number.MAX_SAFE_INTEGER });
  const { ranked, rows, tags } = readSnapshot(db, () => {
    const candidates = conversationSearchCandidates(db, { source, since, needle: phrase });
    const admitted = new Map(candidates.map((candidate, recency) => [candidate.id, { candidate, recency }]));
    const ranked: RankedConversation[] = [];
    const seen = new Set<string>();
    for (const hit of prose?.hits ?? []) {
      const entry = admitted.get(hit.conversationId);
      if (!entry) continue;
      seen.add(hit.conversationId);
      ranked.push({ id: hit.conversationId, hit, titleMatch: entry.candidate.title_match, recency: entry.recency });
    }
    for (const [id, { candidate, recency }] of admitted)
      if (candidate.title_match && !seen.has(id)) ranked.push({ id, hit: null, titleMatch: true, recency });
    ranked.sort((left, right) => Number(right.titleMatch) - Number(left.titleMatch)
      || (right.hit?.matchedTerms ?? 0) - (left.hit?.matchedTerms ?? 0)
      || (left.hit?.score ?? 0) - (right.hit?.score ?? 0)
      || left.recency - right.recency);
    // A role filter can drop ranked conversations, so it hydrates them all; otherwise only the page.
    const shown = blockType ? ranked : ranked.slice(offset, offset + limit);
    const ids = shown.map(entry => entry.id);
    return { ranked, rows: conversationSearchRows(db, { ids }), tags: conversationTags(db, ids) };
  });
  const needles = proseQueryNeedles(text);
  // A cold compressed transcript decodes whole before its block can be read, and decodes run two
  // at a time. Without a role filter, a block whose read misses the budget is returned as the
  // index's reference with no snippet; its decode continues and warms the cache.
  const snippetDeadline = performance.now() + SNIPPET_BUDGET_MS;
  const shown = async (entry: RankedConversation) => {
    const conversation = rows.get(entry.id);
    if (!conversation) return null;
    if (entry.hit?.positions.length) {
      const positions = blockType ? entry.hit.positions : entry.hit.positions.slice(0, 1);
      const reading = new ConversationSourceReader(db).readPositions(entry.id, positions);
      const read = blockType ? await reading : await withinBudget(reading, snippetDeadline);
      const byPosition = read?.status === "source" ? new Map(read.value.map(value => [value.position, value])) : new Map();
      const chosen = positions.map(position => byPosition.get(position)).find(value => value && (!blockType || value.type === blockType));
      if (chosen)
        return { conversation, block: { ...chosen, content: "" } as Record<string, unknown>, snippet: proseSnippet(maskUnverifiedCandidates(chosen.content).text, needles) as string | null };
      if (!blockType)
        return { conversation, block: { id: sparseConversationBlockId(entry.id, positions[0]), position: positions[0] } as Record<string, unknown>, snippet: null };
    }
    if (blockType) return null;
    const title = maskUnverifiedCandidates(conversation.title || "").text;
    return { conversation, block: null, snippet: (entry.titleMatch ? snippetFor(title, phrase) : null) ?? title };
  };
  const results = [];
  let skipped = 0;
  const pending = blockType ? ranked : ranked.slice(offset, offset + limit);
  for (let start = 0; start < pending.length && results.length < limit; start += limit) {
    for (const [index, item] of (await Promise.all(pending.slice(start, start + limit).map(shown))).entries()) {
      if (!item || results.length >= limit) continue;
      if (blockType && skipped++ < offset) continue;
      const id = pending[start + index].id;
      results.push({ conversation: mapSearchConversation(item.conversation, tags.get(id)!), block: item.block, snippet: item.snippet });
    }
  }
  return response(200, { results, total: ranked.length, limit, ...(prose ? { coverage: prose.coverage } : {}) });
}
/** `exact=true`: a literal scan of every candidate transcript, run as a deadline-bounded job. */
function exactConversationSearch(db: Db, query: SearchQuery, searchStart?: boolean) {
  const needle = (query.q || query.query || "").trim().toLowerCase();
  const source = sourceFromQuery(query.source || query.provider);
  const since = parseSinceQuery(query.since);
  const blockType = blockTypeFromRole(query.role);
  return getFullTextSearchJobs(db).request("conversation_search", query, () => {
    const ids = readSnapshot(db, () => conversationSearchCandidates(db, { source, since, needle }).map(candidate => candidate.id));
    const frozen = frozenSearchMetadata(db, ids);
    return {
      ids, needle, blockType, metadataBytes: Buffer.byteLength(JSON.stringify([...frozen.values()])), stopAfterMatches: conversationSearchMatchLimit(query),
      async render(matches, pageQuery) {
        const pageLimit = Math.min(100, Math.max(1, parseInt(pageQuery.limit || "20", 10) || 20));
        const offset = Math.max(0, parseInt(pageQuery.offset || "0", 10) || 0);
        const selected = matches.slice(offset, offset + pageLimit);
        const rows = readSnapshot(db, () => conversationSearchRows(db, { ids: selected.map(match => match.conversation_id) }));
        const tags = conversationTags(db, selected.map(match => match.conversation_id));
        const results = [];
        const lost = new Map<string, FullTextSearchUnreadReason>();
        const reader = new ConversationSourceReader(db);
        for (const match of selected) {
          const conversation = rows.get(match.conversation_id);
          const read = await reader.readBlock(match.block_id, { expectedSourceVersionId: match.source_version_id, expectedBlockCount: match.source_block_count, expectedModel: match.source_model});
          if (read.status !== "source") {
            lost.set(match.conversation_id, UNREAD_FOR_FAILURE[read.status]);
            continue;
          }
          const snippet = snippetFor(maskUnverifiedCandidates(read.value.content).text, needle);
          if (!conversation || read.sourceVersionId !== match.source_version_id || snippet === null) {
            lost.set(match.conversation_id, "source_changed");
            continue;
          }
          results.push({ conversation: mapSearchConversation({ ...conversation, ...frozen.get(match.conversation_id) }, tags.get(match.conversation_id)!), block: { ...read.value, content: "" }, snippet });
        }
        if (lost.size > 0)
          throw new SearchSourcesLostError(lost);
        return { results, total: matches.length, limit: pageLimit };
      },
    };
  }, searchStart);
}
function listQuery(db: Db, input: {
  query: SearchQuery;
}) {
  const query = input.query ?? {};
  const groupMode = query.group === "true" || query.group === "1";
  const excludeSubagents = groupMode || query.exclude_subagents === "true" || query.exclude_subagents === "1";
  const parentIdFilter = query.parent_id ? resolveConversationId(db, query.parent_id) : null;
  const conditions: string[] = [];
  const params: unknown[] = [];
  // Filter by source
  if (query.source) {
    conditions.push("c.source = ?");
    params.push(query.source);
  }
  // Filter by starred
  if (query.starred === "true" || query.starred === "1") {
    conditions.push("c.starred = 1");
  }
  else if (query.starred === "false" || query.starred === "0") {
    conditions.push("c.starred = 0");
  }
  if (query.tag) {
    const tag = parseTag(query.tag, tagAliases(db));
    conditions.push(`EXISTS (SELECT 1 FROM entity_tags t WHERE t.entity_kind = 'conversation' AND t.entity_id = c.id AND t.tag = ? AND t.deleted_at IS NULL)`);
    params.push(tag.ok ? tag.value : query.tag);
  }
  const searchNeedle = (query.search ?? "").trim();
  const fullTextSearch = query.full_text === "true" || query.full_text === "1";
  // Title mode remains the cheap metadata filter. Full mode resolves exact
  // source-verified content matches below, through the disposable cache.
  if (searchNeedle && !fullTextSearch) {
    conditions.push("c.title LIKE ?");
    params.push(`%${searchNeedle}%`);
  }
  const minBlocks = parseInt(query.min_blocks || "", 10);
  if (Number.isFinite(minBlocks) && minBlocks > 0) {
    conditions.push("c.block_count >= ?");
    params.push(minBlocks);
  }
  if (query.session_id) {
    conditions.push("c.session_id = ?");
    params.push(query.session_id);
  }
  const since = parseSinceQuery(query.since);
  if (since) {
    conditions.push("c.started_at >= ?");
    params.push(since);
  }
  // Filter by branch
  if (query.branch) {
    conditions.push("c.branch = ?");
    params.push(query.branch);
  }
  // Filter by model
  if (query.model) {
    conditions.push("c.model LIKE ?");
    params.push(`%${query.model}%`);
  }
  // Sub-agent filtering — Bug: d0759d1
  if (parentIdFilter) {
    // List children of a specific parent
    conditions.push(childrenOfConversationSql("c"));
    params.push(parentIdFilter);
  }
  else if (excludeSubagents) {
    // Hide sub-agent conversations from the main list
    conditions.push("c.parent_conversation_id IS NULL");
    conditions.push("(c.project_path IS NULL OR c.project_path != 'subagents')");
    conditions.push(`NOT ${claudeSubagentSql("c")}`);
    conditions.push("LOWER(c.title) NOT LIKE 'you are a subagent%'");
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  // Sort
  const sortField = query.sort || "started_at";
  const sortOrder = query.order === "asc" ? "ASC" : "DESC";
  const allowedSorts = new Set(["started_at", "ended_at", "title", "block_count", "created_at", "updated_at", "source"]);
  const safeSortField = allowedSorts.has(sortField) ? sortField : "started_at";
  return { where, params, safeSortField, sortOrder, groupMode, searchNeedle };
}
export async function conversationList(db: Db, input: {
  query: SearchQuery;
}) {
  const query = input.query ?? {};
  const fullText = fullTextFilter(query);
  const matches = fullText ? await fullTextMatches(db, fullText) : null;
  if (matches)
    return readSnapshot(db, () => {
      const { where, params, safeSortField, sortOrder, groupMode } = listQuery(db, input);
      const page = Math.max(1, parseInt(query.page || "1", 10) || 1);
      const limit = Math.min(200, Math.max(1, parseInt(query.limit || "50", 10) || 50));
      const parsedOffset = parseInt(query.offset || "", 10);
      const offset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : (page - 1) * limit;
      const ids = (db.prepare(`SELECT c.id FROM conversations c ${where} ORDER BY c.${safeSortField} ${sortOrder}, c.id`).all(...params) as Array<{ id: string }>)
        .map(row => row.id).filter(id => matches.targets.has(id));
      const pageIds = ids.slice(offset, offset + limit);
      const rows = new Map((db.prepare(`SELECT ${listSelect(groupMode)} FROM conversations c WHERE c.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(pageIds)) as ConversationRow[]).map(row => [row.id, row]));
      const conversations = pageIds.map(id => rows.get(id)!);
      const tags = conversationTags(db, pageIds);
      return response(200, {
        conversations: conversations.map(row => mapSearchConversation(row, tags.get(row.id)!)),
        total: ids.length, page, limit, pages: Math.ceil(ids.length / limit), coverage: matches.coverage,
      });
    });
  const phase = readSnapshot(db, () => {
    const query = input.query ?? {};
    const page = Math.max(1, parseInt(query.page || "1", 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(query.limit || "50", 10) || 50));
    const parsedOffset = parseInt(query.offset || "", 10);
    const offset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : (page - 1) * limit;
    const { where, params, safeSortField, sortOrder, groupMode } = listQuery(db, input);
    // Count total
    const countRow = db
      .prepare(`SELECT COUNT(*) as total FROM conversations c ${where}`)
      .get(...params) as {
      total: number;
    };
    // Fetch page — include children_count via subquery when grouping
    const selectCols=listSelect(groupMode);
    const rows = db
      .prepare(`SELECT ${selectCols} FROM conversations c ${where} ORDER BY c.${safeSortField} ${sortOrder} LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as ConversationRow[];
    const externalNavigation = projectConversationExternalNavigation(db, rows);
    return response(200, {
      conversations: (() => {
        const tags = conversationTags(db, rows.map((row) => row.id));
        return rows.map((row) => mapConversation(row, tags.get(row.id)!, externalNavigation.get(row.id)));
      })(),
      total: countRow.total,
      page,
      limit,
      pages: Math.ceil(countRow.total / limit),
    });
  });
  return phase;
}
