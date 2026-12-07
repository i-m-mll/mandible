import type { CommentedDocument, MarkdownDocumentHandle, MarkdownRangeDecoration } from '../MarkdownDocument';
import type { MarkdownSourceRange } from './source';

/**
 * A document that shows the slice `[start, end)` of a larger source: its value is that slice, and ranges are mapped
 * between the source's offsets and the slice's.
 */
export type SourceSlice = MarkdownSourceRange;

export function sliceIntersects(slice: SourceSlice, range: MarkdownSourceRange): boolean {
  return range.start < slice.end && range.end > slice.start;
}

/** The part of a source range inside the slice, in the slice's offsets; null when they do not overlap. */
export function intoSlice(slice: SourceSlice, range: MarkdownSourceRange): MarkdownSourceRange | null {
  return sliceIntersects(slice, range)
    ? { start: Math.max(range.start, slice.start) - slice.start, end: Math.min(range.end, slice.end) - slice.start }
    : null;
}

/** A range given in the slice's offsets, in the source's. */
export function fromSlice<T extends MarkdownSourceRange>(slice: SourceSlice, range: T): T {
  return { ...range, start: range.start + slice.start, end: range.end + slice.start };
}

/**
 * The decorations that overlap the slice, clipped to it. Another view shows the source before `shownBefore` (by default,
 * everything before the slice), so a decoration that starts there is marked continued.
 */
export function sliceDecorations(slice: SourceSlice, decorations: readonly MarkdownRangeDecoration[],
  shownBefore = slice.start): MarkdownRangeDecoration[] {
  return decorations.flatMap(decoration => {
    const range = intoSlice(slice, decoration);
    return range ? [{ ...decoration, ...range, continued: decoration.continued || decoration.start < shownBefore }] : [];
  });
}

/**
 * One handle over documents that each show a slice of a source, in source offsets. A range is shown by the
 * first listed view it overlaps; a comment preview is drawn in every view it overlaps.
 */
export function slicedDocumentHandle(views: () => readonly { slice: SourceSlice; view: MarkdownDocumentHandle }[]): CommentedDocument {
  const owner = (range: MarkdownSourceRange) => {
    for (const { slice, view } of views()) {
      const local = intoSlice(slice, range.start === range.end ? { start: range.start, end: range.start + 1 } : range);
      if (local) return { view, range: range.start === range.end ? { start: local.start, end: local.start } : local };
    }
    return null;
  };
  return {
    select(range, focus) { const target = owner(range); target?.view.select(target.range, focus); },
    bounds(range) { const target = owner(range); return target ? target.view.bounds(target.range) : null; },
    reveal(range, focus) { const target = owner(range); target?.view.reveal(target.range, focus); },
    previewComment(range) {
      for (const { slice, view } of views()) view.previewComment?.(range && intoSlice(slice, range));
    },
  };
}
