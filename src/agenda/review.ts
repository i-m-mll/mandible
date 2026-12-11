import { createHash } from "node:crypto";
import { canonicalJson } from "../canonical-json.js";
import { BRIEFING_PROFILE, parseBriefingDirectives, type BriefingDirective } from "../feedback/briefing-directives.js";
import type { ReviewRoundOwner } from "../feedback/review-store.js";
import type { AgendaItemReviewText, ReviewDocumentBinding } from "../feedback/review-types.js";
import { agendaItemReviewText } from "./review-text.js";

type ItemVersion = { id: string; title: string; body: string };

export type AgendaItemReviewRound = {
  id: string;
  owner: Extract<ReviewRoundOwner, { kind: "agenda_item" }>;
  binding: ReviewDocumentBinding & { source: AgendaItemReviewText };
};

/** The answer directives of a reviewed text; throws `BriefingDirectiveError` when one is malformed. */
export function reviewTextDirectives(text: string): BriefingDirective[] {
  return parseBriefingDirectives(text, BRIEFING_PROFILE, { allowEmpty: true, ignoreUnsupported: true });
}

/** The answer directives of an item's reviewed text; throws `BriefingDirectiveError` when one is malformed. */
export function agendaItemDirectives(item: Pick<ItemVersion, "title" | "body">): BriefingDirective[] {
  return reviewTextDirectives(agendaItemReviewText(item));
}

/**
 * The review round of one version of an item: its id is a digest of the item's
 * identity and text, so every edit gives the next review a new round, and its
 * one binding holds the reviewed text inline. The digest's tag and the
 * binding's source kind keep the names they were first stored under.
 */
export function agendaItemReviewRound(item: ItemVersion): AgendaItemReviewRound {
  const id = createHash("sha256").update(canonicalJson(["overview_item", item.id, item.title, item.body])).digest("hex");
  return {
    id,
    owner: { kind: "agenda_item", item_id: item.id },
    binding: {
      id: `${id}:0`, round_id: id, position: 0, document_key: "item",
      source: { kind: "overview_item_text", text: agendaItemReviewText(item) }, comparison_target: null,
    },
  };
}
