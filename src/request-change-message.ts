import { createHash } from "node:crypto";

/**
 * Canonical change message bytes (issues 7d64d8f, 426056c).
 *
 * A merge request's Git message is composed by the daemon from its authored
 * fields (see composeMergeMessage), and its digest binds the exact bytes the
 * merge commit carries. Canonical bytes are:
 *
 *   1. UTF-8 text.
 *   2. Carriage returns are removed (CRLF and lone CR both collapse to LF).
 *   3. Trailing spaces and tabs are stripped from every line.
 *   4. Runs of blank lines collapse to a single blank line.
 *   5. Leading and trailing blank lines are removed.
 *   6. Exactly one trailing newline is appended.
 *
 * Rules 3–5 are the normalizations git's own message cleanup performs, so the
 * canonical bytes survive it unchanged. A `#`-leading line would still be at
 * risk, so it is refused outright (see mergeChangeMessageRequirement).
 *
 * An input that canonicalizes to nothing yields the empty string, never a bare
 * newline. The transform is idempotent.
 */
export function canonicalizeChangeMessage(input: string | null | undefined): string {
  if (input == null) return "";
  const trimmed = input
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""));
  const lines: string[] = [];
  for (const line of trimmed) {
    if (line === "" && lines[lines.length - 1] === "") continue;
    lines.push(line);
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  while (lines.length > 0 && lines[0] === "") lines.shift();
  if (lines.length === 0) return "";
  return `${lines.join("\n")}\n`;
}

/** True when `bytes` is already exactly its own canonical form (and non-empty). */
export function isCanonicalChangeMessage(bytes: string): boolean {
  return bytes.length > 0 && bytes === canonicalizeChangeMessage(bytes);
}

/**
 * Lowercase hex SHA-256 of the bytes exactly as given.
 *
 * This deliberately does NOT canonicalize first. The digest must bind the bytes
 * that are actually stored and later committed — including the terminal newline
 * — so every consumer hashes the same octets. Callers assert canonical form
 * separately (isCanonicalChangeMessage) and fail closed when it does not hold,
 * rather than silently digesting a normalized copy of something else.
 */
export function changeMessageDigest(bytes: string): string {
  return createHash("sha256").update(Buffer.from(bytes, "utf8")).digest("hex");
}

/** The authored review text of a request: the Description, and for a merge its Verification and optional Caveats. */
export interface RequestReviewTextFields {
  commit_message?: string | null;
  verification?: string | null;
  caveats?: string | null;
}

/**
 * Issue 426056c — the inputs of a merge request's Git message. A row whose
 * `verification` is null predates separate fields: its `commit_message` is the
 * whole stored Git message.
 */
export interface MergeMessageFields {
  title: string;
  head_branch?: string | null;
  commit_message: string | null;
  verification?: string | null;
  caveats?: string | null;
}

/**
 * The Git message of a merge request: `Merge <head_branch>: <title>`, the
 * Description, `Verification:` and, when present, `Caveats:`. A legacy row
 * (null `verification`) returns its stored `commit_message` unchanged.
 */
export function composeMergeMessage(fields: MergeMessageFields): string {
  if (fields.verification == null) return fields.commit_message ?? "";
  const sections = [
    `Merge ${fields.head_branch ?? ""}: ${fields.title}`,
    fields.commit_message ?? "",
    `Verification:\n${fields.verification}`,
    ...(fields.caveats == null ? [] : [`Caveats:\n${fields.caveats}`]),
  ];
  return canonicalizeChangeMessage(sections.join("\n\n"));
}

/** One authored field in canonical form, or null when it is blank. */
export function canonicalReviewField(text: string | null | undefined): string | null {
  const canonical = canonicalizeChangeMessage(text);
  return canonical === "" ? null : canonical;
}

const MERGE_FIELD_NAMES = { commit_message: "Description", verification: "Verification", caveats: "Caveats" } as const;

/**
 * Refuse merge review text Mandible cannot commit byte-for-byte: a blank
 * Description or Verification, or a '#'-leading line, which git's message
 * cleanup would strip. Returns the refusal text, or null.
 */
export function mergeChangeMessageRequirement(fields: RequestReviewTextFields): string | null {
  if (canonicalReviewField(fields.commit_message) === null) {
    return "Merge requests require a Description: pass --message <text> or --message-file <file> (API: commit_message). " +
      "It says what was done; Mandible composes the Git message from it.";
  }
  if (canonicalReviewField(fields.verification) === null) {
    return "Merge requests require --verification <text> (API: verification): why we believe the change achieves its goal.";
  }
  for (const [field, name] of Object.entries(MERGE_FIELD_NAMES) as Array<[keyof typeof MERGE_FIELD_NAMES, string]>) {
    const text = fields[field];
    if (typeof text === "string" && /^#/m.test(text)) {
      return `The ${name} must not contain a line starting with '#'; git's message cleanup would strip it.`;
    }
  }
  return null;
}

/**
 * The commit subject rule (issue a8bce67), for every commit Mandible or our
 * agents author: the author-written subject is one nonblank line of at most
 * this many characters, and a message with a body has a blank line after it.
 * A merge request's author-written subject is its title, composed into
 * `Merge <branch>: <title>`.
 */
export const COMMIT_SUBJECT_MAX_LENGTH = 72;

/** Refuse an author-written subject that breaks the rule. `role` names it in the refusal. Returns the refusal text, or null. */
export function commitSubjectRequirement(subject: unknown, role = "The commit subject"): string | null {
  if (typeof subject !== "string" || subject.trim() === "") return `${role} must be nonblank.`;
  if (/[\r\n]/.test(subject)) return `${role} must be one line.`;
  const length = [...subject].length;
  if (length > COMMIT_SUBJECT_MAX_LENGTH) {
    return `${role} may be at most ${COMMIT_SUBJECT_MAX_LENGTH} characters; this one has ${length}.`;
  }
  return null;
}

/**
 * Refuse a full commit message whose subject breaks the rule, after the
 * whitespace cleanup `git commit -m` applies. Returns the refusal text, or null.
 */
export function commitMessageRequirement(message: string): string | null {
  const lines = canonicalizeChangeMessage(message).split("\n");
  const subjectError = commitSubjectRequirement(lines[0]);
  if (subjectError) return subjectError;
  if (lines.length > 2 && lines[1] !== "") return "The commit subject must be followed by a blank line before the body.";
  return null;
}

/** One reviewed Description uses the historical commit_message storage key. */
export function requestDescriptionRequirement(fields: RequestReviewTextFields & { type?: string }): string | null {
  if (typeof fields.commit_message !== "string" || fields.commit_message.trim() === "") {
    return "Every request requires a nonblank Description: pass --message <text> or --message-file <file> (API: commit_message).";
  }
  if ((fields.type ?? "merge") === "merge") return mergeChangeMessageRequirement(fields);
  if (fields.verification != null || fields.caveats != null) {
    return "Verification and Caveats apply only to merge requests; other Descriptions are explanatory Markdown.";
  }
  return null;
}

/** Issue refs are single tokens; whitespace is not part of an issue identity. */
export function validateIssueRefTokens(refs: readonly unknown[] | null | undefined): string | null {
  for (const ref of refs ?? []) {
    if (typeof ref !== "string" || ref.length === 0) {
      return "Issue refs must be non-empty strings.";
    }
    if (/\s/.test(ref)) {
      return `Issue ref ${JSON.stringify(ref)} must not contain whitespace or newlines.`;
    }
  }
  return null;
}
