import { diffLines } from "diff";
import { leadingMarkdownFrontmatter } from "../markdown-frontmatter.js";
import { remarkDirectives } from "../presentation/remark-directives.js";
import type { DiffFilePair, GitChangeFile } from "../contracts.js";
import { carryReviewRanges } from "./review-ranges.js";

/** A `:::change` directive: its span in the narrative, its file, and its quote, which starts at `quoteStart`. */
export type NarrativeReference = { start: number; end: number; path: string; quote: string; quoteStart: number; index: number };

export function requestNarrativeChanges(source: string, files: readonly Pick<GitChangeFile, "old_path" | "new_path">[]): NarrativeReference[] {
  const start = leadingMarkdownFrontmatter(source)?.end ?? 0;
  const paths = new Map<string, number | null>();
  files.forEach((file, index) => {
    for (const path of new Set([file.new_path, file.old_path])) {
      if (path !== null) paths.set(path, paths.has(path) ? null : index);
    }
  });
  return remarkDirectives.parse(source.slice(start)).children.flatMap(node => {
    if (node.type !== "containerDirective" || node.name !== "change" || !node.position) return [];
    const path = node.attributes?.path;
    const from = start + node.position.start.offset!;
    const to = start + node.position.end.offset!;
    if (typeof path !== "string" || Object.keys(node.attributes ?? {}).length !== 1) return [];
    const index = paths.get(path);
    if (index == null) return [];
    const raw = source.slice(from, to);
    const opening = /^(:{3,})change\{path="[^"\r\n]+"\}(?:\r\n|\r|\n)/.exec(raw);
    if (!opening) return [];
    const closer = new RegExp(`(?:\\r\\n|\\r|\\n)${opening[1]}$`).exec(raw);
    if (!closer) return [];
    return [{ start: from, end: to, path, index, quote: raw.slice(opening[0].length, closer.index), quoteStart: from + opening[0].length }];
  });
}

export type TextSpan = { start: number; end: number };
export type NarrativeHunk = { before: TextSpan; after: TextSpan };
type TextPair = Extract<DiffFilePair, { kind: "text" }>;

export function narrativeHunks(before: string, after: string): NarrativeHunk[] | null {
  const parts = diffLines(before, after, { timeout: 100 });
  if (!parts) return null;
  const hunks: NarrativeHunk[] = [];
  let a = 0;
  let b = 0;
  let hunk: NarrativeHunk | undefined;
  for (const part of parts) {
    const length = part.value.length;
    if (!part.added && !part.removed) {
      hunk = undefined;
      a += length;
      b += length;
      continue;
    }
    if (!hunk) {
      hunk = { before: { start: a, end: a }, after: { start: b, end: b } };
      hunks.push(hunk);
    }
    if (part.removed) hunk.before.end = a += length;
    if (part.added) hunk.after.end = b += length;
  }
  return hunks;
}

/** How a `:::change` quote maps onto a file's hunks: every hunk it overlaps, or why it overlaps none. */
export type NarrativeResolution =
  | { kind: "hunks"; hunks: readonly NarrativeHunk[]; section: NarrativeHunk }
  | { kind: "unmatched_quote" }
  | { kind: "unchanged" };

export function resolveNarrativeChange(source: string, quote: string, hunks: readonly NarrativeHunk[]): NarrativeResolution {
  const start = quote.length ? source.indexOf(quote) : -1;
  if (start === -1 || source.indexOf(quote, start + 1) !== -1) return { kind: "unmatched_quote" };
  const end = start + quote.length;
  const matches = hunks.filter(({ after }) => after.start < end && start < after.end);
  if (!matches.length) return { kind: "unchanged" };
  const first = matches[0]!;
  const last = matches[matches.length - 1]!;
  return { kind: "hunks", hunks: matches, section: {
    before: { start: first.before.start, end: last.before.end }, after: { start: first.after.start, end: last.after.end },
  } };
}

/**
 * The narrative with each `:::change` quote carried, as a span of its file's proposed text, through an edit of that
 * text. `edit` gives a referenced path's proposed text before and after the edit, or null when it is unavailable.
 * A quote that does not occur exactly once before the edit, or whose span the edit removes, keeps its wording.
 */
export function carryNarrativeQuotes(source: string, files: readonly Pick<GitChangeFile, "old_path" | "new_path">[],
  edit: (path: string) => { before: string; after: string } | null): string {
  const carriers = new Map<string, { before: string; carry: ReturnType<typeof carryReviewRanges> } | null>();
  const carrier = (path: string) => {
    if (!carriers.has(path)) {
      const texts = edit(path);
      carriers.set(path, texts && texts.before !== texts.after ? { before: texts.before, carry: carryReviewRanges(texts.before, texts.after) } : null);
    }
    return carriers.get(path)!;
  };
  let carried = source;
  for (const { path, quote, quoteStart } of requestNarrativeChanges(source, files).reverse()) {
    const file = carrier(path);
    const start = file && quote ? file.before.indexOf(quote) : -1;
    if (!file || start === -1 || file.before.indexOf(quote, start + 1) !== -1) continue;
    const range = file.carry({ start_offset: start, end_offset: start + quote.length, quote });
    if (range.status === "detached") continue;
    carried = carried.slice(0, quoteStart) + range.quote + carried.slice(quoteStart + quote.length);
  }
  return carried;
}

/** The `:::change` directives of a narrative that show no change, each named by its line and path. */
export function narrativeChangeProblems(source: string, files: readonly Pick<GitChangeFile, "old_path" | "new_path">[],
  pair: (index: number) => DiffFilePair | null): string[] {
  return requestNarrativeChanges(source, files).flatMap(reference => {
    const file = pair(reference.index);
    const line = source.slice(0, reference.start).split("\n").length;
    const directive = `Narrative line ${line}, :::change{path="${reference.path}"}`;
    if (file?.kind !== "text") return [`${directive}: the file is not a text change.`];
    const hunks = narrativeHunks(file.before.contents, file.after.contents);
    if (!hunks) return [`${directive}: the file's changes could not be computed.`];
    const resolution = resolveNarrativeChange(file.after.contents, reference.quote, hunks);
    if (resolution.kind === "unmatched_quote") return [`${directive}: its quote does not occur exactly once in the proposed file.`];
    if (resolution.kind === "unchanged") return [`${directive}: its quote covers no changed line.`];
    return [];
  });
}

export function narrativeHunkPair(pair: TextPair, hunk: NarrativeHunk): TextPair {
  return {
    ...pair,
    before: { ...pair.before, contents: pair.before.contents.slice(hunk.before.start, hunk.before.end) },
    after: { ...pair.after, contents: pair.after.contents.slice(hunk.after.start, hunk.after.end) },
  };
}

export function narrativeDraftSpan(proposed: string, draft: string, span: TextSpan): TextSpan | null {
  if (proposed === draft) return span;
  const changes = narrativeHunks(proposed, draft);
  if (!changes) return null;
  const map = (offset: number, edge: "start" | "end") => {
    let delta = 0;
    for (const { before, after } of changes) {
      if (offset < before.start) break;
      if (offset === before.start) return edge === "end" && before.start === before.end ? after.end : after.start;
      if (offset < before.end) return null;
      if (offset === before.end) return after.end;
      delta = after.end - before.end;
    }
    return offset + delta;
  };
  const start = map(span.start, "start");
  const end = map(span.end, "end");
  return start === null || end === null ? null : { start, end };
}
