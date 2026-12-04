import type { Db } from "../db.js";
import type { LedgerActorInput, LedgerEventSource } from "../ledger/types.js";
import {
  readEntityTags,
  resolveTag,
  setTags,
  tagAliases,
  type TagTarget,
  type TagWrite,
} from "./store.js";
import { tagErrorMessage, type Result, type Tag, type TaggableKind, type TaggedDetail, type TaggedRow } from "./tag.js";

/**
 * Tags in the list and detail payloads of every taggable kind, the `?tag=`
 * list filter, and tagging an entity in the write that creates it.
 */

export interface TagInputError {
  error: string;
  code: string;
  input?: string;
}

/** Add `tags` to each row, in a fixed number of statements. */
export function withTags<Row extends { id: string }>(db: Db, kind: TaggableKind, rows: readonly Row[]): Array<Row & TaggedRow> {
  const tags = readEntityTags(db, kind, rows.map((row) => row.id));
  return rows.map((row) => ({ ...row, tags: tags.get(row.id)!.tags }));
}

export function detailTags(db: Db, kind: TaggableKind, id: string): TaggedDetail {
  const tags = readEntityTags(db, kind, [id]).get(id)!;
  return { tags: tags.tags, inherited_tags: tags.inherited };
}

/** The tag a list's `?tag=` names, through the alias table; null when absent. */
export function tagFilter(db: Db, value: unknown): Result<Tag | null, TagInputError> {
  if (value === undefined || value === null || value === "") return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false, error: { error: "tag must be a string", code: "invalid_body" } };
  const resolved = resolveTag(value, tagAliases(db));
  if (!resolved.ok) return { ok: false, error: { error: tagErrorMessage(value, resolved.error), code: resolved.error.code, input: value } };
  return { ok: true, value: resolved.value.tag };
}

/** Keep the rows carrying `tag` among their effective tags; all rows when `tag` is null. */
export function filterByTag<Row extends TaggedRow>(rows: readonly Row[], tag: Tag | null): Row[] {
  return tag === null ? [...rows] : rows.filter((row) => row.tags.includes(tag));
}

/**
 * The `tags` field of a create body, checked before anything is created so an
 * invalid tag refuses the whole creation.
 */
export function creationTags(db: Db, value: unknown): Result<string[], TagInputError> {
  if (value === undefined || value === null) return { ok: true, value: [] };
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    return { ok: false, error: { error: "tags must be an array of strings", code: "invalid_body" } };
  }
  const aliases = tagAliases(db);
  for (const input of value) {
    const resolved = resolveTag(input, aliases);
    if (!resolved.ok) return { ok: false, error: { error: tagErrorMessage(input, resolved.error), code: resolved.error.code, input } };
  }
  return { ok: true, value };
}

/**
 * Tag a newly written entity with tags `creationTags` accepted. Call it inside
 * the creating transaction where the route has one.
 */
export function tagCreated(
  db: Db,
  target: TagTarget,
  inputs: readonly string[],
  source: LedgerEventSource,
  actor: LedgerActorInput,
): TagWrite[] {
  if (inputs.length === 0) return [];
  const written = setTags(db, target, inputs, true, source, actor);
  if (!written.ok) throw new Error(`creation tags were accepted and then refused: ${JSON.stringify(written.error)}`);
  return written.value;
}

/**
 * One write per tag across the writes of several entities created together,
 * keeping the one that found the tag new, so a batch reports each tag once.
 */
export function mergeTagWrites(lists: readonly TagWrite[][]): TagWrite[] {
  const byTag = new Map<Tag, TagWrite>();
  for (const write of lists.flat()) {
    const seen = byTag.get(write.tag);
    if (!seen || (write.new_tag && !seen.new_tag)) byTag.set(write.tag, write);
  }
  return [...byTag.values()];
}
