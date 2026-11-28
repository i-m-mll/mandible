import Anser from 'anser';
import { memo, useLayoutEffect, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { type ConsoleOutput as ConsoleOutputData, consoleRow, consoleRowCount, consoleRowKey } from './console-output';

const LINE_HEIGHT_ESTIMATE = 18;

type LineKind = 'error' | 'warning' | 'command' | null;

function lineKind(text: string): LineKind {
  if (/^\s*(error|fatal|failed)\b|\b(error|fatal):/i.test(text)) return 'error';
  if (/^\s*warn(ing)?\b|\bwarning:/i.test(text)) return 'warning';
  if (/^\s*[$+] \S/.test(text)) return 'command';
  return null;
}

const ConsoleLine = memo(function ConsoleLine({ text }: { text: string }) {
  const parts = Anser.ansiToJson(text, { use_classes: true, remove_empty: true });
  const plain = parts.map(part => part.content).join('');
  const kind = lineKind(plain);
  return <div className={kind ? `console-output__line console-output__line--${kind}` : 'console-output__line'}>
    {parts.map((part, index) => {
      const classes = [
        part.fg && `console-output__${part.fg}`,
        part.bg && `console-output__${part.bg}-bg`,
        ...part.decorations.map(decoration => `console-output__${decoration}`),
      ].filter(Boolean).join(' ');
      return classes ? <span key={index} className={classes}>{part.content}</span> : part.content;
    })}
  </div>;
});

/**
 * Virtualized console in the `scroller` scroll container. It follows the tail
 * while the reader is at the bottom and never moves a reader who scrolled up.
 */
export function ConsoleOutput({ output, scroller, startAtEnd, holdFollow }: {
  output: ConsoleOutputData;
  /** An element, not a ref: an ancestor's ref is attached only after this component's layout effects. */
  scroller: HTMLElement | null;
  /** Open at the tail rather than wherever the scroll container already is. */
  startAtEnd: boolean;
  /** Suspend following, e.g. while a saved reading position is being restored. */
  holdFollow: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const count = consoleRowCount(output);
  const virtualizer = useVirtualizer<HTMLElement, HTMLDivElement>({
    count,
    getScrollElement: () => scroller,
    getItemKey: row => consoleRowKey(output, row),
    estimateSize: () => LINE_HEIGHT_ESTIMATE,
    overscan: 20,
    scrollMargin,
    anchorTo: 'end',
    followOnAppend: !holdFollow,
    scrollEndThreshold: 4,
  });

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container || !scroller) return;
    let margin = 0;
    for (let node: HTMLElement | null = container; node && node !== scroller; node = node.offsetParent as HTMLElement | null) {
      margin += node.offsetTop;
    }
    if (margin !== scrollMargin) setScrollMargin(margin);
  });

  const startedAtEnd = useRef(false);
  useLayoutEffect(() => {
    if (!startAtEnd || !scroller || startedAtEnd.current) return;
    startedAtEnd.current = true;
    virtualizer.scrollToEnd();
  }, [scroller]);

  const items = virtualizer.getVirtualItems();
  return <div ref={containerRef} className="console-output" style={{ height: `${virtualizer.getTotalSize()}px` }}>
    <div className="console-output__rows" style={{ transform: `translateY(${(items[0]?.start ?? scrollMargin) - scrollMargin}px)` }}>
      {items.map(item => <div key={item.key} data-index={item.index} ref={virtualizer.measureElement}>
        <ConsoleLine text={consoleRow(output, item.index)} />
      </div>)}
    </div>
  </div>;
}
