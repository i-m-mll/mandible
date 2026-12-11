import type { AgendaItem } from "../contracts.js";

/**
 * A rule in full, as every print gives it. An agent's rule is its quote of the
 * user and is marked so until the user writes or confirms the text.
 */
export function ruleText(rule: Pick<AgendaItem, "ordinal" | "title" | "body" | "author">): string {
  const mark = rule.author.kind === "agent" ? ` (quoted by ${rule.author.agent_ref}; not confirmed by the user)` : "";
  const body = rule.body === "" ? [] : rule.body.split("\n").map((line) => line === "" ? "" : `  ${line}`);
  return [`rule ${rule.ordinal}: ${rule.title}${mark}`, ...body].join("\n");
}
