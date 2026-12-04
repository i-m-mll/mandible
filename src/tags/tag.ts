import { REQUEST_STATUSES, REQUEST_TYPES } from "../contracts.js";
import {
  LEDGER_ISSUE_KINDS,
  LEDGER_ISSUE_RESOLUTIONS,
  LEDGER_ISSUE_STATUSES,
  LEDGER_PRIORITIES,
  LEDGER_WORKER_STATUSES,
} from "../ledger/types.js";

/**
 * The tag value and the kinds that carry tags. Dependency-light so the UI can
 * import it; the database side is `src/tags/store.ts`.
 */

export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

/** A normalized tag. `parseTag` is the only way a string becomes one. */
export type Tag = string & { readonly __brand: "Tag" };

/**
 * Every entity kind that carries tags. The order is the `entity_tags` CHECK
 * order; adding a kind is one entry here, one in the store's kind table, and a
 * migration widening the CHECK.
 */
export const TAGGABLE_KINDS = ["issue", "artifact", "briefing", "request", "conversation", "reminder", "space"] as const;
export type TaggableKind = (typeof TAGGABLE_KINDS)[number];

export function isTaggableKind(value: string): value is TaggableKind {
  return (TAGGABLE_KINDS as readonly string[]).includes(value);
}

/** The kind each kind inherits tags from, where it inherits any: a request its issues', a briefing its artifact's. */
export const TAG_INHERITED_FROM: Readonly<Partial<Record<TaggableKind, TaggableKind>>> = { request: "issue", briefing: "artifact" };

/** One tagged entity: its kind and full id. */
export interface TagEntity {
  kind: TaggableKind;
  id: string;
}

/** A tag an entity carries because the entities in `from` carry it. */
export interface InheritedTag {
  tag: Tag;
  from: TagEntity[];
}

/** The tags in an entity's list payload: its effective tags, own and inherited. */
export interface TaggedRow {
  tags: Tag[];
}

/** The tags in an entity's detail payload: the effective tags and which of them are inherited, from where. */
export interface TaggedDetail extends TaggedRow {
  inherited_tags: InheritedTag[];
}

export const TAG_MAX_LENGTH = 40;

const RESERVED_FIELDS = [
  ["issue kind", LEDGER_ISSUE_KINDS],
  ["issue priority", LEDGER_PRIORITIES],
  ["issue state", LEDGER_ISSUE_STATUSES],
  ["issue resolution", LEDGER_ISSUE_RESOLUTIONS],
  ["worker status", LEDGER_WORKER_STATUSES],
  ["request kind", REQUEST_TYPES],
  ["request state", REQUEST_STATUSES],
] as const;

export type ReservedTagField = (typeof RESERVED_FIELDS)[number][0];

export type TagError =
  | { code: "empty" }
  | { code: "too_long"; length: number; max: number }
  | { code: "invalid_character"; character: string }
  | { code: "dangling_hyphen" }
  | { code: "reserved"; field: ReservedTagField };

/** Look up the tag an alias stands for; a `Map<string, Tag>` is one. */
export interface TagAliases {
  get(alias: string): Tag | undefined;
}

/** The spelling `parseTag` checks: trimmed, lower-cased, runs of whitespace, `_` and `-` as one hyphen. */
export function normalizeTagSpelling(input: string): string {
  return input.trim().toLowerCase().replace(/[\s_-]+/gu, "-");
}

const RESERVED: ReadonlyMap<string, ReservedTagField> = new Map(
  RESERVED_FIELDS.flatMap(([field, values]) => values.map((value) => [normalizeTagSpelling(value), field] as const)),
);

const TAG_CHARACTER = /[\p{L}\p{N}-]/u;

/**
 * Normalize `input` into a tag: trim, lower-case, turn runs of whitespace, `_`
 * and `-` into one hyphen, then resolve it through `aliases`. A tag is letters
 * and digits in hyphen-separated words, at most 40 characters, and never the
 * value of a closed field vocabulary (kind, priority, state, resolution,
 * worker status, request kind or state), which a field already records.
 */
export function parseTag(input: string, aliases?: TagAliases): Result<Tag, TagError> {
  const value = normalizeTagSpelling(input);
  if (!value) return { ok: false, error: { code: "empty" } };
  for (const character of value) {
    if (!TAG_CHARACTER.test(character)) return { ok: false, error: { code: "invalid_character", character } };
  }
  if (value.startsWith("-") || value.endsWith("-")) return { ok: false, error: { code: "dangling_hyphen" } };
  const length = [...value].length;
  if (length > TAG_MAX_LENGTH) return { ok: false, error: { code: "too_long", length, max: TAG_MAX_LENGTH } };
  const field = RESERVED.get(value);
  if (field) return { ok: false, error: { code: "reserved", field } };
  return { ok: true, value: aliases?.get(value) ?? value as Tag };
}

export function tagErrorMessage(input: string, error: TagError): string {
  const quoted = JSON.stringify(input);
  switch (error.code) {
    case "empty": return "a tag cannot be empty";
    case "too_long": return `tag ${quoted} is ${error.length} characters; the most is ${error.max}`;
    case "invalid_character": return `tag ${quoted} contains ${JSON.stringify(error.character)}; a tag is letters and digits separated by hyphens`;
    case "dangling_hyphen": return `tag ${quoted} starts or ends with a hyphen`;
    case "reserved": return `tag ${quoted} is a value of the ${error.field} field, which records it already`;
  }
}
