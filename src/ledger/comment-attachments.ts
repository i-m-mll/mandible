/**
 * A comment's attachments are artifact references on the trailing lines of its
 * body, one `[artifact:<id>]` per line, so a comment needs no attachment field.
 */
const ATTACHMENT_LINE = /^\[(artifact:[0-9a-z]+)\]$/i;

export function commentBodyWithAttachments(text: string, artifactRefs: readonly string[]): string {
  const block = artifactRefs.map((ref) => `[${ref}]`).join("\n");
  const trimmed = text.trim();
  return trimmed && block ? `${trimmed}\n\n${block}` : trimmed || block;
}

export function splitCommentAttachments(body: string): { text: string; artifactRefs: string[] } {
  const lines = body.trimEnd().split("\n");
  const refs: string[] = [];
  while (lines.length) {
    const match = ATTACHMENT_LINE.exec(lines[lines.length - 1].trim());
    if (!match) break;
    refs.unshift(match[1]);
    lines.pop();
  }
  return { text: lines.join("\n").trimEnd(), artifactRefs: refs };
}
