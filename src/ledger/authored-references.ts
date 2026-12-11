export const AUTHORED_REFERENCE_KINDS = [
  "issue",
  "comment",
  "artifact",
  "artifact-version",
  "artifact-series",
  "artifact-blob",
  "request",
  "briefing",
  "agenda-item",
] as const;

export type AuthoredReferenceKind = (typeof AUTHORED_REFERENCE_KINDS)[number];

/** Retired reference kinds that stored ledger text still carries, and the kind each now means. */
const RETIRED_REFERENCE_KINDS: ReadonlyMap<string, AuthoredReferenceKind> = new Map([["auth", "request"]]);

/** The kind a written reference prefix means, or null when it names no reference kind. */
export function authoredReferenceKind(prefix: string): AuthoredReferenceKind | null {
  if ((AUTHORED_REFERENCE_KINDS as readonly string[]).includes(prefix)) return prefix as AuthoredReferenceKind;
  return RETIRED_REFERENCE_KINDS.get(prefix) ?? null;
}

export interface AuthoredReference {
  kind: AuthoredReferenceKind;
  raw: string;
  target: string;
  start: number;
  end: number;
}

const AUTHORED_REFERENCE_PATTERN = new RegExp(
  `\\[(${[...AUTHORED_REFERENCE_KINDS, ...RETIRED_REFERENCE_KINDS.keys()].join("|")}):([^\\]\\s]+)\\]`,
  "g",
);

export function parseAuthoredReferences(
  source: string,
  options: { includeProtected?: boolean } = {},
): AuthoredReference[] {
  if (!source) return [];
  const protectedRanges = options.includeProtected ? [] : collectProtectedRanges(source);
  const references: AuthoredReference[] = [];
  for (const match of source.matchAll(AUTHORED_REFERENCE_PATTERN)) {
    const start = match.index ?? 0;
    if (isProtected(protectedRanges, start)) continue;
    const kind = authoredReferenceKind(match[1])!;
    const target = match[2];
    if (!isValidTarget(kind, target)) continue;
    references.push({ kind, raw: match[0], target, start, end: start + match[0].length });
  }
  return references;
}

/** Preserve offsets while shielding authored references from colon-based Markdown directives. */
export function maskAuthoredReferenceColons(source: string): string {
  const references = parseAuthoredReferences(source);
  if (!references.length) return source;
  const masked = source.split("");
  for (const { start, end } of references) {
    for (let index = start; index < end; index += 1) {
      if (masked[index] === ":") masked[index] = "：";
    }
  }
  return masked.join("");
}

/**
 * Target of an `[issue:...]` ref: `<id>`, `<project>/<id>`, or either form
 * followed by `#<n>`, where `<n>` is a comment ordinal with the same meaning as
 * `mandible issue comment show <issue>#<n>`. Ordinal 0 addresses the issue
 * description, matching the issue detail view.
 */
export interface IssueRefTarget {
  project?: string;
  issue: string;
  ordinal?: number;
}

/** Target of a legacy `[comment:<issue>#<comment>]` ref; `<comment>` is opaque. */
export interface CommentRefTarget {
  project?: string;
  issue: string;
  comment: string;
}

const ISSUE_REF_TARGET = /^(?:([^/#]+)\/)?([^/#]+)(?:#(\d+))?$/;
const COMMENT_REF_TARGET = /^(?:([^/#]+)\/)?([^/#]+)#([^/#]+)$/;

export function parseIssueRefTarget(target: string): IssueRefTarget | null {
  const match = ISSUE_REF_TARGET.exec(target);
  if (!match) return null;
  return {
    ...(match[1] ? { project: match[1] } : {}),
    issue: match[2],
    ...(match[3] !== undefined ? { ordinal: Number(match[3]) } : {}),
  };
}

export function parseCommentRefTarget(target: string): CommentRefTarget | null {
  const match = COMMENT_REF_TARGET.exec(target);
  if (!match) return null;
  return {
    ...(match[1] ? { project: match[1] } : {}),
    issue: match[2],
    comment: match[3],
  };
}

function isValidTarget(kind: AuthoredReferenceKind, target: string): boolean {
  if (kind === "issue") return parseIssueRefTarget(target) !== null;
  if (kind === "comment") return parseCommentRefTarget(target) !== null;
  if (kind === "artifact") return !/^sha256:/i.test(target);
  // Request, Briefing and agenda item ids are global, so there is no project-qualified form.
  if (kind === "request" || kind === "briefing" || kind === "agenda-item") return /^[^\/#]+$/.test(target);
  return true;
}

interface ProtectedRange {
  start: number;
  end: number;
}

function collectProtectedRanges(source: string): ProtectedRange[] {
  const ranges: ProtectedRange[] = [];
  collectRanges(source, /```[\s\S]*?```/g, ranges);
  collectRanges(source, /`([^`\n]+)`/g, ranges);
  collectRanges(source, /\[[^\]]+\]\([^)]+\)/g, ranges);
  collectRanges(source, /https?:\/\/\S+/g, ranges);
  return ranges.sort((left, right) => left.start - right.start);
}

function collectRanges(source: string, pattern: RegExp, ranges: ProtectedRange[]): void {
  for (const match of source.matchAll(pattern)) {
    const start = match.index ?? 0;
    ranges.push({ start, end: start + match[0].length });
  }
}

function isProtected(ranges: ProtectedRange[], index: number): boolean {
  return ranges.some((range) => index >= range.start && index < range.end);
}
