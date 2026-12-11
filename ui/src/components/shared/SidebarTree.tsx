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
import { SIDEBAR_TREE_DEFAULT_ROW_PX, type SidebarTreeRow } from './sidebar-tree';
import { planSidebarTreeMotion, sidebarTreeMotionKeyframes, type SidebarTreeMotion, type SidebarTreeMotionRow } from './sidebar-tree-motion';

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
 * An item row's height at the sidebar's text size, measured from a hidden list row rendered as `probe` inside the
 * tree, and remeasured when the text size changes. Until the probe is laid out it is the default height.
 */
export function useSidebarRowPx(): { rowPx: number; probe: JSX.Element } {
  const [rowPx, setRowPx] = useState(SIDEBAR_TREE_DEFAULT_ROW_PX);
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!node) return;
    const measure = () => {
      const height = node.getBoundingClientRect().height;
      if (height > 0) setRowPx(height);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return { rowPx, probe: <div ref={setNode} className="sidebar-tree__row-probe list-row" aria-hidden="true">&nbsp;</div> };
}

/**
 * The tree row a control is rendered in, or null outside a windowed tree. A row's primary control takes the row's
 * roving tab index and marks itself with `data-sidebar-tree-primary`, so keyboard navigation can focus it.
 */
export function useSidebarTreeRow(): SidebarTreeRowState | null {
  return useContext(SidebarTreeRowContext);
}

export const SIDEBAR_TREE_PRIMARY = { 'data-sidebar-tree-primary': '' } as const;

const isTreeItem = (row: SidebarTreeRow<unknown>) => row.kind !== 'leading' && row.kind !== 'more' && row.kind !== 'empty';
const isNavigable = (row: SidebarTreeRow<unknown>) => row.kind !== 'leading' && row.kind !== 'empty';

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

/** A motion's running animations, and the scroll offset it was planned at. */
type RunningMotion<T> = { motion: SidebarTreeMotion<SidebarTreeRow<T>>; animations: Animation[]; scrollTop: number };

/** Where a running motion's sliding rows are now. */
function motionTop<T>({ motion, animations }: RunningMotion<T>): number {
  const progress = animations[0]?.effect?.getComputedTiming().progress ?? 1;
  return motion.from + progress * (motion.to - motion.from);
}

const prefersReducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

function durationMs(value: string): number {
  const match = /^\s*([\d.]+)(ms|s)\s*$/.exec(value);
  if (!match) throw new Error(`Invalid --sidebar-disclosure-duration: "${value}"`);
  return Number(match[1]) * (match[2] === 's' ? 1000 : 1);
}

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
 * its row scrolls into view. When a click or key in the tree folds, unfolds or extends a range of rows, the rows below
 * slide and the range is clipped above them, over at most a viewport, unless the user prefers reduced motion.
 */
export function SidebarTree<T>({
  rows,
  ariaLabel,
  fold,
  selectedKey,
  renderRow,
  rowAttributes,
  activate,
  extend,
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
  /** What Shift with Up or Down does on reaching `row`, in place of activating it: extend a selection to it. */
  extend?(row: SidebarTreeRow<T>): void;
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

  const [motion, setMotion] = useState<SidebarTreeMotion<SidebarTreeRow<T>> | null>(null);
  const runningRef = useRef<RunningMotion<T> | null>(null);
  const gestureRef = useRef(false);
  const markGesture = useCallback(() => {
    gestureRef.current = true;
    requestAnimationFrame(() => { gestureRef.current = false; });
  }, []);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const previous = anchoredRowsRef.current;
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

    const gesture = gestureRef.current;
    gestureRef.current = false;
    const running = runningRef.current;
    const viewport = virtualizer.scrollRect?.height;
    const scrollTop = anchorRef.current?.scrollTop;
    const planned = gesture && previous !== rows && scroller && viewport && scrollTop !== undefined
      && typeof scroller.animate === 'function' && !prefersReducedMotion()
      ? planSidebarTreeMotion(previous, rows, {
        top: scrollTop - PADDING_START_PX,
        bottom: scrollTop - PADDING_START_PX + viewport,
      }, running ? { motion: running.motion, top: motionTop(running) } : null)
      : null;
    if (planned || running) setMotion(planned);
  }, [recordAnchor, rows]);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!motion || !scroller) return;
    const style = getComputedStyle(scroller);
    const timing: KeyframeAnimationOptions = {
      duration: durationMs(style.getPropertyValue('--sidebar-disclosure-duration')),
      easing: style.getPropertyValue('--sidebar-disclosure-easing').trim(),
      fill: 'forwards',
    };
    const entries = new Map(motion.rows.map((entry) => [entry.row.key, entry]));
    const animations: Animation[] = [];
    for (const element of scroller.querySelectorAll<HTMLElement>('[data-motion-key]')) {
      const entry = entries.get(element.dataset.motionKey!);
      const keyframes = entry ? sidebarTreeMotionKeyframes(motion, entry, PADDING_START_PX) : null;
      if (keyframes) animations.push(element.animate(keyframes, timing));
    }
    const running: RunningMotion<T> = { motion, animations, scrollTop: scroller.scrollTop };
    runningRef.current = running;
    void Promise.all(animations.map((animation) => animation.finished)).then(
      () => { if (runningRef.current === running) setMotion(null); },
      () => undefined,
    );
    return () => {
      runningRef.current = null;
      for (const animation of animations) animation.cancel();
    };
  }, [motion]);

  const onScroll = () => {
    recordAnchor();
    const running = runningRef.current;
    const scroller = scrollerRef.current;
    if (running && scroller && Math.abs(scroller.scrollTop - running.scrollTop) >= 1) setMotion(null);
  };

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

  const moveTo = (index: number, extending = false) => {
    const row = rows[index];
    if (!row) return;
    setActiveKey(row.key);
    if (extending) extend?.(row);
    else activate(row);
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
    containerAttributes?.onKeyDown?.(event);
    const extending = event.shiftKey && extend !== undefined && (event.key === 'ArrowDown' || event.key === 'ArrowUp');
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || (event.shiftKey && !extending)) return;
    const target = event.target as HTMLElement;
    if (!target.matches('[data-sidebar-tree-primary]')) return;
    const index = Number(target.closest<HTMLElement>('[data-tree-index]')?.dataset.treeIndex);
    const row = rows[index];
    if (!row) return;
    if (extending) {
      event.preventDefault();
      const next = step(index, event.key === 'ArrowDown' ? 1 : -1);
      if (next !== index) moveTo(next, true);
      return;
    }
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

  const rowElement = (row: SidebarTreeRow<T>, index: number | null, start: number, motionKey?: string) => {
    const hold = () => setActiveKey(row.key);
    const style: CSSProperties & Record<'--sidebar-title-column-inset', string> = {
      transform: `translateY(${start}px)`,
      height: `${row.size}px`,
      paddingTop: row.gap === 0 ? undefined : `${row.gap}px`,
      '--sidebar-title-column-inset': `calc(var(--sidebar-node-root-inset) + ${row.indent} * var(--sidebar-node-icon-column))`,
    };
    const item = index !== null && isTreeItem(row);
    return (
      <div
        key={row.key}
        data-tree-index={index ?? undefined}
        data-motion-key={motionKey}
        className={`sidebar-tree__row sidebar-tree__row--${row.kind}`}
        role={item ? 'treeitem' : 'none'}
        aria-level={item ? row.level : undefined}
        aria-setsize={item ? row.setSize : undefined}
        aria-posinset={item ? row.posInSet : undefined}
        aria-expanded={index !== null ? row.expanded : undefined}
        aria-hidden={index === null ? true : undefined}
        inert={index === null ? true : undefined}
        style={style}
        onFocusCapture={hold}
        onPointerDownCapture={hold}
        onDragStartCapture={hold}
        {...rowAttributes?.(row)}
      >
        <SidebarTreeRowContext.Provider value={index === tabStopIndex ? tabStop : notTabStop}>
          {renderRow(row)}
        </SidebarTreeRowContext.Provider>
      </div>
    );
  };

  const items = virtualizer.getVirtualItems();
  return (
    <div
      ref={scrollerRef}
      role="tree"
      aria-label={ariaLabel}
      className={`sidebar-tree${className ? ` ${className}` : ''}`}
      data-testid={testId}
      onScroll={onScroll}
      onClickCapture={markGesture}
      onKeyDownCapture={markGesture}
      {...containerAttributes}
      onKeyDown={onKeyDown}
    >
      {children}
      <div
        className="sidebar-tree__rows"
        style={{ height: `${Math.max(virtualizer.getTotalSize(), motion ? motion.extent + PADDING_START_PX + PADDING_END_PX : 0)}px` }}
      >
        {motion
          ? motionElements(motion.rows, rows, [tabStopIndex, selectedIndex]).map((entry) => (
            rowElement(entry.row, entry.index, entry.row.start + PADDING_START_PX, entry.row.key)
          ))
          : items.map((item) => rowElement(rows[item.index]!, item.index, item.start))}
      </div>
    </div>
  );
}

/** A motion's rows, then the rows the tree keeps mounted wherever they are. */
function motionElements<T>(
  entries: readonly SidebarTreeMotionRow<SidebarTreeRow<T>>[],
  rows: readonly SidebarTreeRow<T>[],
  kept: readonly number[],
): SidebarTreeMotionRow<SidebarTreeRow<T>>[] {
  const mounted = new Set(entries.map((entry) => entry.index));
  const extra = [...new Set(kept)]
    .filter((index) => index >= 0 && !mounted.has(index))
    .map((index): SidebarTreeMotionRow<SidebarTreeRow<T>> => ({ row: rows[index]!, index, part: 'prefix' }));
  return extra.length === 0 ? [...entries] : [...entries, ...extra];
}
