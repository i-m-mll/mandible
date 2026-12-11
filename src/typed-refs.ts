/**
 * Typed references: `<kind>:<id>`, the form Mandible copies and accepts for an
 * entity. The kind is spelled as the reference spells it, hyphenated.
 */
export const TYPED_REF_KINDS = [
  "issue",
  "request",
  "briefing",
  "briefing-round",
  "briefing-group",
  "session",
  "task",
  "reminder",
  "work-unit",
  "notification",
  "artifact",
  "artifact-series",
  "artifact-version",
  "artifact-blob",
  "agenda-item",
] as const;

export type TypedRefKind = (typeof TYPED_REF_KINDS)[number];

/** `ref` without its leading `<kind>:`, when it has one. */
export function stripTypedRefKind(kind: TypedRefKind, ref: string): string {
  const trimmed = ref.trim();
  return trimmed.slice(0, kind.length + 1).toLowerCase() === `${kind}:` ? trimmed.slice(kind.length + 1) : trimmed;
}
