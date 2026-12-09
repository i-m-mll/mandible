/** The geometry a windowed tree's rows need: a stable key, an offset, and a declared height. */
type Placed = { key: string; start: number; size: number };

/**
 * A fold, an unfold or a Show more, as one motion: the range of rows after the prefix changes height, the rows after
 * it slide from `from` to `to` (the top of the first of them), and the range shows only above that top. `display` is
 * the larger of the two row lists, so the range's rows exist for the whole motion.
 */
export type SidebarTreeMotion<R extends Placed> = {
  /** Where the range starts. */
  y: number;
  /** Where the range ends in the new rows: where the rows after it come to rest. */
  restEnd: number;
  /** The keys of the displayed range, which a later motion of the same range continues from. */
  rangeKeys: readonly string[];
  from: number;
  to: number;
  /** The height of the displayed rows, which the tree keeps until the motion ends so its scroll offset holds. */
  extent: number;
  /** The rows mounted for the motion, in display order. */
  rows: readonly SidebarTreeMotionRow<R>[];
};

export type SidebarTreeMotionRow<R extends Placed> = {
  row: R;
  /** The row's index in the new rows, or null for a row that is leaving. */
  index: number | null;
  part: 'prefix' | 'range' | 'suffix';
};

const endOf = (rows: readonly Placed[]) => (rows.length === 0 ? 0 : rows[rows.length - 1]!.start + rows[rows.length - 1]!.size);
const startAt = (rows: readonly Placed[], index: number) => (index < rows.length ? rows[index]!.start : endOf(rows));

/** The first index in `rows` at or after `from` whose row ends after `offset`. */
function firstEndingAfter(rows: readonly Placed[], offset: number, from = 0, to = rows.length): number {
  let low = from;
  let high = to;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (rows[middle]!.start + rows[middle]!.size <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * The motion from `previous` to `next` rows, seen through the viewport [`top`, `bottom`), or null when they do not
 * differ by one contiguous range of rows whose height changes within view. A row in both ranges has moved, as a pin
 * moves a row, rather than been folded or shown, so such a change is not a motion: its leaving copy would be mounted
 * beside the row itself. The rows below slide by the range's change
 * of height, clamped to the viewport below the range, so the motion's cost and length do not depend on the range's
 * size. `continuing` is a running motion: when it moves the same range, this one starts from where its rows are now.
 */
export function planSidebarTreeMotion<R extends Placed>(
  previous: readonly R[],
  next: readonly R[],
  view: { top: number; bottom: number },
  continuing: { motion: SidebarTreeMotion<R>; top: number } | null,
): SidebarTreeMotion<R> | null {
  const shorter = Math.min(previous.length, next.length);
  let prefix = 0;
  while (prefix < shorter && previous[prefix]!.key === next[prefix]!.key) prefix += 1;
  let suffix = 0;
  while (suffix < shorter - prefix && previous[previous.length - 1 - suffix]!.key === next[next.length - 1 - suffix]!.key) suffix += 1;
  const oldEnd = previous.length - suffix;
  const newEnd = next.length - suffix;
  const entering = new Set(next.slice(prefix, newEnd).map((row) => row.key));
  if (previous.slice(prefix, oldEnd).some((row) => entering.has(row.key))) return null;
  const y = startAt(next, prefix);
  const before = startAt(previous, oldEnd) - startAt(previous, prefix);
  const after = startAt(next, newEnd) - y;
  if (before === after) return null;

  const opening = after > before;
  const display = opening ? next : previous;
  const rangeEnd = opening ? newEnd : oldEnd;
  const rangeKeys = display.slice(prefix, rangeEnd).map((row) => row.key);
  const low = y + Math.min(before, after);
  const high = Math.min(y + Math.max(before, after), Math.max(low, view.bottom));
  if (high <= low || low >= view.bottom) return null;
  const sameRange = continuing !== null && continuing.motion.y === y
    && continuing.motion.rangeKeys.length === rangeKeys.length
    && continuing.motion.rangeKeys.every((key, index) => key === rangeKeys[index]);
  const to = opening ? high : low;
  const from = sameRange ? continuing.top : opening ? low : high;
  if (from === to) return null;

  const displayRangeEnd = startAt(display, rangeEnd);
  const shift = newEnd - rangeEnd;
  const lowest = Math.min(from, to);
  const highest = Math.max(from, to);
  const rows: SidebarTreeMotionRow<R>[] = [];
  for (let index = firstEndingAfter(display, view.top, 0, prefix); index < prefix && display[index]!.start < view.bottom; index += 1) {
    rows.push({ row: next[index]!, index, part: 'prefix' });
  }
  for (let index = firstEndingAfter(display, Math.max(view.top, y), prefix, rangeEnd); index < rangeEnd; index += 1) {
    const row = display[index]!;
    if (row.start >= Math.min(view.bottom, highest)) break;
    rows.push({ row, index: opening ? index : null, part: 'range' });
  }
  const firstSuffix = firstEndingAfter(display, view.top - highest + displayRangeEnd, rangeEnd);
  for (let index = firstSuffix; index < display.length; index += 1) {
    const row = display[index]!;
    if (row.start - displayRangeEnd + lowest >= view.bottom) break;
    rows.push({ row: next[index + shift]!, index: index + shift, part: 'suffix' });
  }
  if (!rows.some((row) => row.part !== 'prefix')) return null;
  return { y, restEnd: y + after, rangeKeys, from, to, extent: endOf(display), rows };
}

/** The keyframes of a mounted row: a sliding row's transform, or a range row's clip below the sliding rows. */
export function sidebarTreeMotionKeyframes<R extends Placed>(
  motion: SidebarTreeMotion<R>,
  entry: SidebarTreeMotionRow<R>,
  paddingStart: number,
): Keyframe[] | null {
  if (entry.part === 'prefix') return null;
  if (entry.part === 'range') {
    const end = entry.row.start + entry.row.size;
    return [
      { clipPath: `inset(0 0 ${end - motion.from}px 0)` },
      { clipPath: `inset(0 0 ${end - motion.to}px 0)` },
    ];
  }
  const relative = entry.row.start - motion.restEnd;
  return [
    { transform: `translateY(${motion.from + relative + paddingStart}px)` },
    { transform: `translateY(${motion.to + relative + paddingStart}px)` },
  ];
}
