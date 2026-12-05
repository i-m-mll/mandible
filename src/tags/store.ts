import type { Db } from "../db.js";
import { resolveConversationAliasRef, resolveId, resolveSessionRef, type IdKind, type RefResolution } from "../entity-refs.js";
import { resolveOperationalIssueRef } from "../ledger/operational-links.js";
import { LedgerStore } from "../ledger/store.js";
import type { LedgerActorInput, LedgerEventSource } from "../ledger/types.js";
import { sessionConversationTarget } from "../session-summary.js";
import {
  isTaggableKind,
  parseTag,
  TAGGABLE_KINDS,
  type InheritedTag,
  type Result,
  type Tag,
  type TagAliases,
  type TagEntity,
  type TagError,
  type TaggableKind,
  TAG_INHERITED_FROM,
} from "./tag.js";

export type { InheritedTag };

export const TAG_UPDATED_EVENT = "tag.updated" as const;

/** A tagged entity with the project its row records, when it records one. */
export interface TagTarget extends TagEntity {
  project_id: string | null;
}

export type TagRefError =
  | { code: "malformed"; ref: string }
  | { code: "unknown_kind"; ref: string; kind: string }
  | { code: "not_found"; ref: string }
  | { code: "ambiguous"; ref: string; matches: string[] };

export type TagWriteError =
  | { code: "invalid_tag"; input: string; error: TagError }
  | { code: "inherited"; tag: Tag; from: TagEntity[] };

export type TagMergeError =
  | { code: "invalid_tag"; input: string; error: TagError }
  | { code: "same_tag"; tag: Tag };

/** One tag a write named, after normalization and alias resolution. */
export interface TagWrite {
  input: string;
  tag: Tag;
  /** The alias the input resolved through, when it was one. */
  alias: Tag | null;
  changed: boolean;
  /** No other entity carries the tag: it entered the vocabulary with this write. */
  new_tag: boolean;
  /** Existing tags near a new one, most used first; empty unless `new_tag`. */
  nearest: TagCount[];
}

export interface TagCount {
  tag: Tag;
  count: number;
}

/** An entity's tags: its own, those it inherits (not also its own), and their union. */
export interface EntityTags {
  tags: Tag[];
  own: Tag[];
  inherited: InheritedTag[];
}

export interface TagMerge {
  from: Tag;
  into: Tag;
  entities: TagEntity[];
}

interface KindSpec {
  table: string;
  project: string | null;
  resolve(db: Db, key: string, reader: string | undefined): RefResolution;
}

const byIdKind = (kind: IdKind, readable = false) => (db: Db, key: string, reader: string | undefined): RefResolution =>
  resolveId(db, kind, key, readable ? { reader } : {});

function resolveIssue(db: Db, key: string): RefResolution {
  const resolved = resolveOperationalIssueRef(db, key);
  if (resolved.ok) return { ok: true, id: resolved.issue_id };
  if (resolved.error === "ambiguous") return { ok: false, error: "ambiguous", matches: resolved.matches ?? [] };
  return { ok: false, error: "not_found" };
}

/** A conversation by id or alias, else the one conversation of a session or exact-agent ref. */
function resolveConversation(db: Db, key: string): RefResolution {
  const alias = resolveConversationAliasRef(db, key);
  if (alias.ok && db.prepare("SELECT 1 FROM conversations WHERE id = ?").get(alias.id)) return alias;
  if (!alias.ok && alias.error === "ambiguous") return alias;
  const session = resolveSessionRef(db, alias.ok ? alias.id : key);
  if (session.status === "ambiguous") {
    return { ok: false, error: "ambiguous", matches: session.candidates.map((candidate) => candidate.supplied_id) };
  }
  if (session.status === "not_found") return { ok: false, error: "not_found" };
  const target = sessionConversationTarget(session.resolution.agent_ref ?? session.resolution.provider_session_id ?? key);
  const ids = db.prepare(`SELECT DISTINCT c.id FROM conversations c WHERE ${target.where} ORDER BY c.id LIMIT 6`)
    .all(...target.params) as Array<{ id: string }>;
  if (ids.length === 1) return { ok: true, id: ids[0].id };
  return ids.length === 0 ? { ok: false, error: "not_found" } : { ok: false, error: "ambiguous", matches: ids.map((row) => row.id) };
}

const KINDS: Readonly<Record<TaggableKind, KindSpec>> = {
  issue: { table: "ledger_issues", project: "project_id", resolve: resolveIssue },
  artifact: { table: "artifact", project: "source_project_id", resolve: byIdKind("artifact") },
  briefing: { table: "briefings", project: null, resolve: byIdKind("briefing", true) },
  request: { table: "requests", project: null, resolve: byIdKind("request") },
  conversation: { table: "conversations", project: null, resolve: resolveConversation },
  reminder: { table: "managed_tasks", project: "project_id", resolve: byIdKind("reminder") },
  space: { table: "spaces", project: "project_id", resolve: byIdKind("space") },
};

function projectOf(db: Db, kind: TaggableKind, id: string): string | null | undefined {
  const spec = KINDS[kind];
  const row = db.prepare(`SELECT ${spec.project ?? "NULL"} AS project_id FROM ${spec.table} WHERE id = ?`)
    .get(id) as { project_id: string | null } | undefined;
  return row ? row.project_id : undefined;
}

/**
 * Resolve `<kind>:<ref>` (optionally bracketed, as authored Markdown writes it)
 * to a tagged entity. `<ref>` is anything the kind's own commands accept: a
 * full id or unique prefix, `<project>/<id>` for an issue, and a session or
 * exact-agent ref for a conversation. `reader` bounds kinds with read access
 * to the rows that user may read.
 */
export function resolveTagTarget(db: Db, ref: string, reader?: string): Result<TagTarget, TagRefError> {
  const trimmed = ref.trim().replace(/^\[(.*)\]$/su, "$1");
  const colon = trimmed.indexOf(":");
  if (colon <= 0 || colon === trimmed.length - 1) return { ok: false, error: { code: "malformed", ref } };
  const kind = trimmed.slice(0, colon);
  const key = trimmed.slice(colon + 1);
  if (!isTaggableKind(kind)) return { ok: false, error: { code: "unknown_kind", ref, kind } };
  const exact = projectOf(db, kind, key);
  const resolved: RefResolution = exact !== undefined ? { ok: true, id: key } : KINDS[kind].resolve(db, key, reader);
  if (!resolved.ok) {
    return resolved.error === "ambiguous"
      ? { ok: false, error: { code: "ambiguous", ref, matches: resolved.matches } }
      : { ok: false, error: { code: "not_found", ref } };
  }
  const project = projectOf(db, kind, resolved.id);
  if (project === undefined) return { ok: false, error: { code: "not_found", ref } };
  return { ok: true, value: { kind, id: resolved.id, project_id: project } };
}

export function tagRefErrorMessage(error: TagRefError): string {
  switch (error.code) {
    case "malformed": return `${JSON.stringify(error.ref)} is not a tagged entity ref; write <kind>:<id>, where <kind> is one of ${TAGGABLE_KINDS.join(", ")}`;
    case "unknown_kind": return `${error.kind} does not carry tags; the kinds that do are ${TAGGABLE_KINDS.join(", ")}`;
    case "not_found": return `${error.ref} names no entity`;
    case "ambiguous": return `${error.ref} is ambiguous; it matches ${error.matches.join(", ")}`;
  }
}

/** The alias table, read once per write. */
export function tagAliases(db: Db): Map<string, Tag> {
  const rows = db.prepare("SELECT alias, tag FROM tag_aliases").all() as Array<{ alias: string; tag: Tag }>;
  return new Map(rows.map((row) => [row.alias, row.tag]));
}

/** Parse a tag through the alias table, reporting the alias it went through. */
export function resolveTag(input: string, aliases: TagAliases): Result<{ tag: Tag; alias: Tag | null }, TagError> {
  const plain = parseTag(input);
  if (!plain.ok) return plain;
  const tag = aliases.get(plain.value);
  return { ok: true, value: tag ? { tag, alias: plain.value } : { tag: plain.value, alias: null } };
}

/** Every live tag with the number of entities carrying it, most used first. */
export function listTags(db: Db): TagCount[] {
  return db.prepare(
    `SELECT tag, COUNT(*) AS count FROM entity_tags WHERE deleted_at IS NULL GROUP BY tag ORDER BY count DESC, tag`,
  ).all() as TagCount[];
}

function editDistance(a: readonly string[], b: readonly string[], bound: number): number {
  if (Math.abs(a.length - b.length) > bound) return bound + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length];
}

function stem(tag: string): string {
  if (tag.endsWith("ies") && tag.length > 4) return `${tag.slice(0, -3)}y`;
  if (/(?:s|x|z|ch|sh)es$/u.test(tag)) return tag.slice(0, -2);
  if (tag.endsWith("s") && !tag.endsWith("ss") && tag.length > 3) return tag.slice(0, -1);
  return tag;
}

/**
 * Whether two tags are likely spellings of one subject: a shared singular or
 * plural stem, one a hyphen-word prefix of the other, or an edit distance of at
 * most 2 (1 for tags of five characters or fewer, none below three, where
 * every pair of short words would match).
 */
export function tagsAreNear(a: string, b: string): boolean {
  if (a === b) return false;
  if (stem(a) === stem(b)) return true;
  if (a.startsWith(`${b}-`) || b.startsWith(`${a}-`)) return true;
  const left = [...a];
  const right = [...b];
  const shortest = Math.min(left.length, right.length);
  const bound = shortest < 3 ? 0 : shortest <= 5 ? 1 : 2;
  return bound > 0 && editDistance(left, right, bound) <= bound;
}

/** The existing tags near `tag`, most used first. */
export function nearestTags(db: Db, tag: Tag): TagCount[] {
  return listTags(db).filter((candidate) => tagsAreNear(tag, candidate.tag));
}

function liveTagCount(db: Db, tag: Tag): number {
  return (db.prepare("SELECT COUNT(*) AS count FROM entity_tags WHERE tag = ? AND deleted_at IS NULL").get(tag) as { count: number }).count;
}

interface TagRow {
  deleted_at: number | null;
}

/** Write one tag row, returning whether membership changed. */
function writeRow(db: Db, entity: TagEntity, tag: Tag, present: boolean, source: LedgerEventSource, now: number): boolean {
  const row = db.prepare("SELECT deleted_at FROM entity_tags WHERE entity_kind = ? AND entity_id = ? AND tag = ?")
    .get(entity.kind, entity.id, tag) as TagRow | undefined;
  if (present) {
    if (row && row.deleted_at === null) return false;
    db.prepare(
      `INSERT INTO entity_tags (entity_kind, entity_id, tag, source, created_at, deleted_at) VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT(entity_kind, entity_id, tag) DO UPDATE SET source = excluded.source, created_at = excluded.created_at, deleted_at = NULL`,
    ).run(entity.kind, entity.id, tag, source, now);
    return true;
  }
  if (!row || row.deleted_at !== null) return false;
  db.prepare("UPDATE entity_tags SET deleted_at = ? WHERE entity_kind = ? AND entity_id = ? AND tag = ?")
    .run(now, entity.kind, entity.id, tag);
  return true;
}

type EventRecorder = ReturnType<LedgerStore["prepareEventRecorder"]>;

function recordTagEvent(record: EventRecorder, target: TagTarget, tag: Tag, present: boolean, source: LedgerEventSource, now: number, extra: Record<string, unknown> = {}): void {
  record({
    entity_type: target.kind,
    entity_id: target.id,
    event_type: TAG_UPDATED_EVENT,
    source,
    payload: { entity_kind: target.kind, entity_id: target.id, tag, present, ...extra },
    project_id: target.project_id,
    occurred_at: now,
  });
}

/**
 * Add (`present`) or remove tags on one entity, atomically: every input is
 * parsed and checked before anything is written, and each membership change
 * records one `tag.updated` event. Removing a tag the entity only inherits is
 * refused, naming its source.
 */
export function setTags(
  db: Db,
  target: TagTarget,
  inputs: readonly string[],
  present: boolean,
  source: LedgerEventSource,
  actor: LedgerActorInput,
): Result<TagWrite[], TagWriteError> {
  const record = new LedgerStore(db).prepareEventRecorder(actor);
  return db.transaction((): Result<TagWrite[], TagWriteError> => {
    const aliases = tagAliases(db);
    const parsed: Array<{ input: string; tag: Tag; alias: Tag | null }> = [];
    for (const input of inputs) {
      const resolved = resolveTag(input, aliases);
      if (!resolved.ok) return { ok: false, error: { code: "invalid_tag", input, error: resolved.error } };
      parsed.push({ input, ...resolved.value });
    }
    if (!present) {
      const current = readEntityTags(db, target.kind, [target.id]).get(target.id)!;
      for (const { tag } of parsed) {
        const inherited = current.inherited.find((entry) => entry.tag === tag);
        if (inherited) return { ok: false, error: { code: "inherited", tag, from: inherited.from } };
      }
    }
    const now = Date.now();
    const seen = new Set<Tag>();
    return {
      ok: true,
      value: parsed.map(({ input, tag, alias }): TagWrite => {
        const changed = !seen.has(tag) && writeRow(db, target, tag, present, source, now);
        seen.add(tag);
        if (changed) recordTagEvent(record, target, tag, present, source, now);
        const newTag = changed && present && liveTagCount(db, tag) === 1;
        return { input, tag, alias, changed, new_tag: newTag, nearest: newTag ? nearestTags(db, tag) : [] };
      }),
    };
  })();
}

/**
 * Rewrite every live use of `from` to `into` and record `from` as an alias of
 * `into`, so later writes of `from` resolve to `into`. Each entity changed
 * records `tag.updated` for the removal of `from` (with `merged_into`) and,
 * unless it already carried `into`, for its addition. An `into` that names
 * a former spelling of `from` (an alias of it) is a rename back: that alias
 * is dropped and `into` becomes the tag again.
 */
export function mergeTag(
  db: Db,
  fromInput: string,
  intoInput: string,
  source: LedgerEventSource,
  actor: LedgerActorInput,
): Result<TagMerge, TagMergeError> {
  const from = parseTag(fromInput);
  if (!from.ok) return { ok: false, error: { code: "invalid_tag", input: fromInput, error: from.error } };
  const aliases = tagAliases(db);
  const spelled = parseTag(intoInput);
  if (!spelled.ok) return { ok: false, error: { code: "invalid_tag", input: intoInput, error: spelled.error } };
  const renamedBack = aliases.get(spelled.value) === from.value;
  const into = renamedBack ? spelled : parseTag(intoInput, aliases);
  if (!into.ok) return { ok: false, error: { code: "invalid_tag", input: intoInput, error: into.error } };
  if (from.value === into.value) return { ok: false, error: { code: "same_tag", tag: into.value } };
  const record = new LedgerStore(db).prepareEventRecorder(actor);
  const entities = db.transaction(() => {
    const now = Date.now();
    if (renamedBack) db.prepare("DELETE FROM tag_aliases WHERE alias = ?").run(into.value);
    const rows = db.prepare(
      "SELECT entity_kind AS kind, entity_id AS id FROM entity_tags WHERE tag = ? AND deleted_at IS NULL ORDER BY entity_kind, entity_id",
    ).all(from.value) as TagEntity[];
    for (const entity of rows) {
      const target: TagTarget = { ...entity, project_id: projectOf(db, entity.kind, entity.id) ?? null };
      writeRow(db, target, from.value, false, source, now);
      recordTagEvent(record, target, from.value, false, source, now, { merged_into: into.value });
      if (writeRow(db, target, into.value, true, source, now)) recordTagEvent(record, target, into.value, true, source, now);
    }
    db.prepare("UPDATE tag_aliases SET tag = ? WHERE tag = ?").run(into.value, from.value);
    db.prepare(
      `INSERT INTO tag_aliases (alias, tag, created_at) VALUES (?, ?, ?)
       ON CONFLICT(alias) DO UPDATE SET tag = excluded.tag, created_at = excluded.created_at`,
    ).run(from.value, into.value, now);
    return rows;
  })();
  return { ok: true, value: { from: from.value, into: into.value, entities } };
}

/** How to find the entities each entity of a kind inherits tags from (`TAG_INHERITED_FROM`), as `{id, source}` rows. */
const INHERITANCE_LINKS: Readonly<Partial<Record<TaggableKind, string>>> = {
  request: "SELECT request_id AS id, issue_id AS source FROM ledger_request_issue_links",
  briefing: "SELECT id, logical_artifact_id AS source FROM briefings WHERE logical_artifact_id IS NOT NULL",
};

/**
 * A subquery of the ids of `kind` whose effective tags, own or inherited,
 * include the tag bound to the named parameter `@tag`, for filtering in the
 * query before any row limit.
 */
export function effectiveTagMembersSql(kind: TaggableKind): string {
  const own = `SELECT entity_id FROM entity_tags WHERE entity_kind = '${kind}' AND tag = @tag AND deleted_at IS NULL`;
  const sourceKind = TAG_INHERITED_FROM[kind];
  const linkSql = INHERITANCE_LINKS[kind];
  if (!sourceKind || !linkSql) return own;
  return `${own} UNION SELECT link.id FROM (${linkSql}) link JOIN entity_tags source_tag
    ON source_tag.entity_kind = '${sourceKind}' AND source_tag.entity_id = link.source AND source_tag.tag = @tag AND source_tag.deleted_at IS NULL`;
}

function ownTags(db: Db, kind: TaggableKind, ids: readonly string[]): Map<string, Tag[]> {
  const rows = db.prepare(
    `SELECT entity_id AS id, tag FROM entity_tags
      WHERE entity_kind = ? AND deleted_at IS NULL AND entity_id IN (SELECT value FROM json_each(?))
      ORDER BY tag`,
  ).all(kind, JSON.stringify(ids)) as Array<{ id: string; tag: Tag }>;
  const byId = new Map<string, Tag[]>();
  for (const row of rows) byId.set(row.id, [...byId.get(row.id) ?? [], row.tag]);
  return byId;
}

/**
 * The tags of many entities of one kind, keyed by id, in a fixed number of
 * statements. Inherited tags are computed here and never stored.
 */
export function readEntityTags(db: Db, kind: TaggableKind, ids: readonly string[]): Map<string, EntityTags> {
  const own = ownTags(db, kind, ids);
  const inherited = new Map<string, Map<Tag, TagEntity[]>>();
  const sourceKind = TAG_INHERITED_FROM[kind];
  const linkSql = INHERITANCE_LINKS[kind];
  if (sourceKind && linkSql) {
    const links = db.prepare(`SELECT id, source FROM (${linkSql}) WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as Array<{ id: string; source: string }>;
    const sourceTags = ownTags(db, sourceKind, [...new Set(links.map((link) => link.source))]);
    for (const link of links) {
      for (const tag of sourceTags.get(link.source) ?? []) {
        if (own.get(link.id)?.includes(tag)) continue;
        let tags = inherited.get(link.id);
        if (!tags) inherited.set(link.id, tags = new Map());
        tags.set(tag, [...tags.get(tag) ?? [], { kind: sourceKind, id: link.source }]);
      }
    }
  }
  return new Map(ids.map((id) => {
    const ownList = own.get(id) ?? [];
    const inheritedList = [...inherited.get(id) ?? []].map(([tag, from]) => ({ tag, from })).sort((a, b) => a.tag.localeCompare(b.tag));
    return [id, { tags: [...ownList, ...inheritedList.map((entry) => entry.tag)].sort(), own: ownList, inherited: inheritedList }];
  }));
}
