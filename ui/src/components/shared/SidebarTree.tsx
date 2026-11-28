import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual';
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';

import type { SidebarFold } from './sidebar-fold';
import type { SidebarTreeRow } from './sidebar-tree';

const OVERSCAN_ROWS = 10;
const PADDING_START_PX = 4;
const PADDING_END_PX = 8;

type SidebarTreeRowState = {
  tabIndex: 0 | -1;
  /** Move focus to the row `key`, once it is mounted. */
  focusRow(key: string): void;
};

const SidebarTreeRowContext = createContext<SidebarTreeRowState | null>(null);

/**
 * The tree row a control is rendered in, or null outside a windowed tree. A row's primary control takes the row's
 * roving tab index and marks itself with `data-sidebar-tree-primary`, so keyboard navigation can focus it.
 */
export function useSidebarTreeRow(): SidebarTreeRowState | null {
  return useContext(SidebarTreeRowContext);
}

export const SIDEBAR_TREE_PRIMARY = { 'data-sidebar-tree-primary': '' } as const;

const isTreeItem = (row: SidebarTreeRow<unknown>) => row.kind !== 'leading' && row.kind !== 'more';
const isNavigable = (row: SidebarTreeRow<unknown>) => row.kind !== 'leading';

/** The index of the row at scroll offset `offset`, by binary search over the rows' starts. */
function rowAt(rows: readonly SidebarTreeRow<unknown>[], offset: number): number {
  let low = 0;
  let high = rows.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (rows[middle]!.start + PADDING_START_PX <= offset) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** The row under the top edge at scroll offset `scrollTop`, and how far its top sits from that edge. */
type Anchor = { key: string; offset: number; scrollTop: number };

function anchorAt(rows: readonly SidebarTreeRow<unknown>[], scrollTop: number): Anchor | null {
  if (rows.length === 0) return null;
  const first = rows[rowAt(rows, scrollTop)]!;
  return { key: first.key, offset: first.start + PADDING_START_PX - scrollTop, scrollTop };
}

/**
 * A windowed tree of sidebar rows: it mounts the rows near its viewport, plus the selected row and the row last
 * focused, pressed or dragged. It owns its scrolling, the roving tab stop, and keyboard navigation: Up, Down, Home and
 * End move through the rows; Right unfolds a row or moves to its first child, Left folds it or moves to its parent.
 * Moving onto a row activates it. When rows change, the first visible row keeps its place; when `selectedKey` changes,
 * its row scrolls into view.
 */
export function SidebarTree<T>({
  rows,
  ariaLabel,
  fold,
  selectedKey,
  renderRow,
  rowAttributes,
  activate,
  className,
  testId,
  containerAttributes,
  children,
}: {
  rows: readonly SidebarTreeRow<T>[];
  ariaLabel: string;
  fold: SidebarFold;
  selectedKey: string | null;
  renderRow(row: SidebarTreeRow<T>): ReactNode;
  rowAttributes?(row: SidebarTreeRow<T>): HTMLAttributes<HTMLDivElement> | undefined;
  /** What moving onto `row` with the keyboard does besides focusing it, such as selecting its item. */
  activate(row: SidebarTreeRow<T>): void;
  className?: string;
  testId?: string;
  containerAttributes?: HTMLAttributes<HTMLDivElement>;
  /** Content outside the rows, such as assistive text. */
  children?: ReactNode;
}): JSX.Element {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const pendingFocusRef = useRef<string | null>(null);

  const indexOf = useCallback((key: string | null) => (key === null ? -1 : rows.findIndex((row) => row.key === key)), [rows]);
  const selectedIndex = indexOf(selectedKey);
  const activeIndex = indexOf(activeKey);
  const tabStopIndex = activeIndex >= 0 ? activeIndex : selectedIndex >= 0 ? selectedIndex : rows.findIndex(isNavigable);
  const keptSignature = [...new Set([tabStopIndex, selectedIndex].filter((index) => index >= 0))].join(',');

  const rangeExtractor = useCallback((range: Range) => {
    const indexes = defaultRangeExtractor(range);
    const kept = keptSignature === '' ? [] : keptSignature.split(',').map(Number).filter((index) => !indexes.includes(index));
    return kept.length === 0 ? indexes : [...indexes, ...kept].sort((left, right) => left - right);
  }, [keptSignature]);
  const getItemKey = useCallback((index: number) => rows[index]!.key, [rows]);
  const estimateSize = useCallback((index: number) => rows[index]!.size, [rows]);

  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: rows.length,
    getScrollElement: () => scrollerRef.current,
    getItemKey,
    estimateSize,
    overscan: OVERSCAN_ROWS,
    paddingStart: PADDING_START_PX,
    paddingEnd: PADDING_END_PX,
    rangeExtractor,
  });

  const anchorRef = useRef<Anchor | null>(null);
  const anchoredRowsRef = useRef(rows);
  const recordAnchor = useCallback(() => {
    const scroller = scrollerRef.current;
    anchorRef.current = scroller ? anchorAt(anchoredRowsRef.current, scroller.scrollTop) : null;
  }, []);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    let anchor = anchorRef.current;
    if (scroller && anchor && Math.abs(scroller.scrollTop - anchor.scrollTop) >= 1) {
      const clamped = scroller.scrollTop < anchor.scrollTop
        && scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight - 1;
      if (!clamped) anchor = anchorAt(anchoredRowsRef.current, scroller.scrollTop);
    }
    anchoredRowsRef.current = rows;
    if (scroller && anchor) {
      const row = rows.find((candidate) => candidate.key === anchor.key);
      const top = row ? row.start + PADDING_START_PX - anchor.offset : null;
      if (top !== null && Math.abs(scroller.scrollTop - top) >= 1) scroller.scrollTop = top;
    }
    recordAnchor();
  }, [recordAnchor, rows]);

  const revealedRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (selectedKey === null || selectedIndex < 0 || revealedRef.current === selectedKey) return;
    revealedRef.current = selectedKey;
    virtualizer.scrollToIndex(selectedIndex, { align: 'auto' });
  }, [selectedIndex, selectedKey, virtualizer]);

  const primaryAt = useCallback((index: number) => scrollerRef.current
    ?.querySelector<HTMLElement>(`[data-tree-index="${index}"] [data-sidebar-tree-primary]`) ?? null, []);

  useLayoutEffect(() => {
    const key = pendingFocusRef.current;
    if (key === null) return;
    const element = primaryAt(indexOf(key));
    if (!element) return;
    pendingFocusRef.current = null;
    element.focus({ preventScroll: true });
  });

  const moveTo = (index: number) => {
    const row = rows[index];
    if (!row) return;
    setActiveKey(row.key);
    activate(row);
    virtualizer.scrollToIndex(index, { align: 'auto' });
    const element = primaryAt(index);
    if (element) element.focus({ preventScroll: true });
    else pendingFocusRef.current = row.key;
  };

  const step = (from: number, direction: 1 | -1) => {
    for (let index = from + direction; index >= 0 && index < rows.length; index += direction) {
      if (isNavigable(rows[index]!)) return index;
    }
    return from;
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target as HTMLElement;
    if (!target.matches('[data-sidebar-tree-primary]')) return;
    const index = Number(target.closest<HTMLElement>('[data-tree-index]')?.dataset.treeIndex);
    const row = rows[index];
    if (!row) return;
    let next: number | null = null;
    if (event.key === 'ArrowDown') next = step(index, 1);
    else if (event.key === 'ArrowUp') next = step(index, -1);
    else if (event.key === 'Home') next = step(-1, 1);
    else if (event.key === 'End') next = step(rows.length, -1);
    else if (event.key === 'ArrowRight' && row.foldKey !== undefined) {
      if (!row.expanded) fold.reveal(row.foldKey);
      else if (rows[index + 1]?.parentKey === row.key) next = index + 1;
    } else if (event.key === 'ArrowLeft') {
      if (row.foldKey !== undefined && row.expanded) fold.toggle(row.foldKey);
      else if (row.parentKey !== null) next = indexOf(row.parentKey);
    } else return;
    event.preventDefault();
    if (next !== null && next !== index && next >= 0) moveTo(next);
  };

  const focusRow = useCallback((key: string) => {
    setActiveKey(key);
    pendingFocusRef.current = key;
  }, []);
  const tabStop = useMemo(() => ({ tabIndex: 0 as const, focusRow }), [focusRow]);
  const notTabStop = useMemo(() => ({ tabIndex: -1 as const, focusRow }), [focusRow]);

  const items = virtualizer.getVirtualItems();
  return (
    <div
      ref={scrollerRef}
      role="tree"
      aria-label={ariaLabel}
      className={`sidebar-tree${className ? ` ${className}` : ''}`}
      data-testid={testId}
      onScroll={recordAnchor}
      onKeyDown={onKeyDown}
      {...containerAttributes}
    >
      {children}
      <div className="sidebar-tree__rows" style={{ height: `${virtualizer.getTotalSize()}px` }}>
        {items.map((item) => {
          const row = rows[item.index]!;
          const hold = () => setActiveKey(row.key);
          const style: CSSProperties & Record<'--sidebar-title-column-inset', string> = {
            transform: `translateY(${item.start}px)`,
            height: `${item.size}px`,
            '--sidebar-title-column-inset': `calc(var(--sidebar-node-root-inset) + ${row.indent} * var(--sidebar-node-icon-column))`,
          };
          return (
            <div
              key={item.key}
              data-tree-index={item.index}
              className={`sidebar-tree__row sidebar-tree__row--${row.kind}`}
              role={isTreeItem(row) ? 'treeitem' : 'none'}
              aria-level={isTreeItem(row) ? row.level : undefined}
              aria-setsize={isTreeItem(row) ? row.setSize : undefined}
              aria-posinset={isTreeItem(row) ? row.posInSet : undefined}
              aria-expanded={row.expanded}
              style={style}
              onFocusCapture={hold}
              onPointerDownCapture={hold}
              onDragStartCapture={hold}
              {...rowAttributes?.(row)}
            >
              <SidebarTreeRowContext.Provider value={item.index === tabStopIndex ? tabStop : notTabStop}>
                {renderRow(row)}
              </SidebarTreeRowContext.Provider>
            </div>
          );
        })}
      </div>
    </div>
  );
}
