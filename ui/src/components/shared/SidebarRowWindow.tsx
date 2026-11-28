import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

const ROW_ESTIMATE_PX = 28;
const OVERSCAN_ROWS = 12;

function scrollOwner(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay') return node;
  }
  return null;
}

/**
 * The rows of one sidebar list, mounted only near the viewport of the sidebar's scroll owner. Rows keep normal flow:
 * spacers stand in for the rows that are not mounted. The row `keptId` names, and the row last focused, pressed or
 * dragged, stay mounted wherever they are, so selection, focus and drags survive scrolling away from them.
 */
export function SidebarRowWindow<T>({ rows, getId, keptId, renderRow }: {
  rows: readonly T[];
  getId(row: T): string;
  keptId: string | null;
  renderRow(row: T): ReactNode;
}): JSX.Element {
  const startRef = useRef<HTMLDivElement>(null);
  /** Unresolved before the first layout; `null` when no ancestor scrolls, so every row shows. */
  const [scroller, setScroller] = useState<HTMLElement | null | undefined>(undefined);
  const [scrollMargin, setScrollMargin] = useState(0);
  const [heldId, setHeldId] = useState<string | null>(null);

  const keptIndexes: number[] = [];
  for (const id of [keptId, heldId]) {
    if (id === null) continue;
    const index = rows.findIndex((row) => getId(row) === id);
    if (index >= 0) keptIndexes.push(index);
  }
  const keptSignature = keptIndexes.join(',');
  const rangeExtractor = useCallback((range: Range) => {
    const indexes = defaultRangeExtractor(range);
    const extra = keptSignature === '' ? [] : keptSignature.split(',').map(Number).filter((index) => !indexes.includes(index));
    return extra.length === 0 ? indexes : [...indexes, ...extra].sort((left, right) => left - right);
  }, [keptSignature]);

  const virtualizer = useVirtualizer<HTMLElement, HTMLDivElement>({
    count: rows.length,
    getScrollElement: () => scroller ?? null,
    getItemKey: (index) => getId(rows[index]!),
    estimateSize: () => ROW_ESTIMATE_PX,
    overscan: OVERSCAN_ROWS,
    scrollMargin,
    rangeExtractor,
  });

  const measureMargin = useCallback(() => {
    const start = startRef.current;
    if (!start || !scroller) return;
    const margin = Math.round(start.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop);
    setScrollMargin((current) => (current === margin ? current : margin));
  }, [scroller]);

  useLayoutEffect(() => {
    if (startRef.current) setScroller(scrollOwner(startRef.current));
  }, []);

  useLayoutEffect(measureMargin);

  useEffect(() => {
    if (!scroller || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measureMargin);
    for (const child of Array.from(scroller.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [measureMargin, scroller]);

  if (scroller === null) {
    return (
      <>
        <div ref={startRef} className="sidebar-row-window__gap" aria-hidden="true" />
        {rows.map((row) => <div key={getId(row)} className="sidebar-row-window__row">{renderRow(row)}</div>)}
      </>
    );
  }

  const items = virtualizer.getVirtualItems();
  const children: ReactNode[] = [];
  let cursor = scrollMargin;
  for (const item of items) {
    if (item.start > cursor) children.push(<div key={`gap:${item.index}`} className="sidebar-row-window__gap" aria-hidden="true" style={{ height: `${item.start - cursor}px` }} />);
    const id = getId(rows[item.index]!);
    const hold = () => setHeldId(id);
    children.push(
      <div
        key={item.key}
        ref={virtualizer.measureElement}
        data-index={item.index}
        className="sidebar-row-window__row"
        onFocusCapture={hold}
        onPointerDownCapture={hold}
        onDragStartCapture={hold}
      >
        {renderRow(rows[item.index]!)}
      </div>,
    );
    cursor = item.end;
  }
  const end = scrollMargin + virtualizer.getTotalSize();
  return (
    <>
      <div ref={startRef} className="sidebar-row-window__gap" aria-hidden="true" />
      {children}
      {end > cursor ? <div className="sidebar-row-window__gap" aria-hidden="true" style={{ height: `${end - cursor}px` }} /> : null}
    </>
  );
}
