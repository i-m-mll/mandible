/** Where a document's comment threads show: as cards in the margin beside the text, of the given width, or as a popover. */
export type CommentPlacement = { kind: 'margin'; cardWidth: number } | { kind: 'popover' };

/**
 * Comment cards go in the margin when the space between the text's right edge and the pane's right inset holds the gap
 * and a minimum card; a card then takes that space up to the maximum width. The text never moves to make room.
 */
export function commentPlacement({ textRight, paneRight, gap, minCard, maxCard }: {
  textRight: number; paneRight: number; gap: number; minCard: number; maxCard: number;
}): CommentPlacement {
  const free = paneRight - textRight - gap;
  return free >= minCard ? { kind: 'margin', cardWidth: Math.min(free, maxCard) } : { kind: 'popover' };
}
