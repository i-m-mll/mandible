import { createHash } from "node:crypto";
import { canonicalJson } from "../canonical-json.js";
import { BRIEFING_PROFILE, parseBriefingDirectives, type BriefingDirective } from "../feedback/briefing-directives.js";
import type { ReviewRoundOwner } from "../feedback/review-store.js";
import type { OverviewItemReviewText, ReviewDocumentBinding } from "../feedback/review-types.js";
import { overviewItemReviewText } from "./review-text.js";

type ItemVersion = { id: string; title: string; body: string };

export type OverviewItemReviewRound = {
  id: string;
  owner: Extract<ReviewRoundOwner, { kind: "overview_item" }>;
  binding: ReviewDocumentBinding & { source: OverviewItemReviewText };
};


/** The answer directives of a reviewed text; throws `BriefingDirectiveError` when one is malformed. */
export function reviewTextDirectives(text: string): BriefingDirective[] {
  return parseBriefingDirectives(text, BRIEFING_PROFILE, { allowEmpty: true, ignoreUnsupported: true });
}

/** The answer directives of an item's reviewed text; throws `BriefingDirectiveError` when one is malformed. */
export function overviewItemDirectives(item: Pick<ItemVersion, "title" | "body">): BriefingDirective[] {
  return reviewTextDirectives(overviewItemReviewText(item));
}

/**
 * The review round of one version of an item: its id is a digest of the item's
 * identity and text, so every edit gives the next review a new round, and its
 * one binding holds the reviewed text inline.
 */
export function overviewItemReviewRound(item: ItemVersion): OverviewItemReviewRound {
  const id = createHash("sha256").update(canonicalJson(["overview_item", item.id, item.title, item.body])).digest("hex");
  return {
    id,
    owner: { kind: "overview_item", item_id: item.id },
    binding: {
      id: `${id}:0`, round_id: id, position: 0, document_key: "item",
      source: { kind: "overview_item_text", text: overviewItemReviewText(item) }, comparison_target: null,
    },
  };
}
