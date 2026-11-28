import { type ReactNode, useLayoutEffect, useState } from 'react';

type OverflowDirection = 'vertical' | 'horizontal';
type OverflowEdges = { above: boolean; below: boolean };

function overflowEdges(node: HTMLElement | null, direction: OverflowDirection): OverflowEdges {
  if (!node) return { above: false, below: false };
  return direction === 'horizontal'
    ? { above: node.scrollLeft > 1, below: node.scrollLeft + node.clientWidth < node.scrollWidth - 1 }
    : { above: node.scrollTop > 1, below: node.scrollTop + node.clientHeight < node.scrollHeight - 1 };
}

/** Whether `node` has content scrolled past its leading edge and content remaining past its trailing edge. */
function useOverflowEdges(node: HTMLElement | null, direction: OverflowDirection, revision?: unknown): OverflowEdges {
  const [edges, setEdges] = useState<OverflowEdges>({ above: false, below: false });
  useLayoutEffect(() => {
    const refresh = () => {
      const next = overflowEdges(node, direction);
      setEdges(current => current.above === next.above && current.below === next.below ? current : next);
    };
    refresh();
    if (!node) return undefined;
    node.addEventListener('scroll', refresh, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(refresh);
    const observe = () => { observer?.disconnect(); observer?.observe(node); for (const child of node.children) observer?.observe(child); refresh(); };
    observe();
    const mutation = new MutationObserver(observe); mutation.observe(node, { childList: true });
    return () => { node.removeEventListener('scroll', refresh); observer?.disconnect(); mutation.disconnect(); };
  }, [node, direction, revision]);
  return edges;
}

export function OverflowFade({ children, className = '', lines = 10, direction = 'vertical', scroller }: {
  children: ReactNode;
  className?: string;
  lines?: number;
  direction?: OverflowDirection;
  scroller?: HTMLElement | null;
}): JSX.Element {
  const [ownScroller, setOwnScroller] = useState<HTMLDivElement | null>(null);
  const { above, below } = useOverflowEdges(scroller === undefined ? ownScroller : scroller, direction, children);

  return (
    <div
      className={`overflow-fade${direction === 'horizontal' ? ' overflow-fade--horizontal' : ''}${above ? ' overflow-fade--above' : ''}${below ? ' overflow-fade--below' : ''}${className ? ` ${className}` : ''}`}
      style={{ '--overflow-fade-lines': lines } as Record<string, number>}
    >
      {scroller === undefined ? <div ref={setOwnScroller} className="overflow-fade__scroll">{children}</div> : children}
    </div>
  );
}

/**
 * Paints the vertical overflow fades of `scroller` without wrapping it: the caller keeps its native scroll box and
 * content geometry, and positions the returned edges over the scroller.
 */
export function OverflowEdgeFades({ scroller, below: paintBelow = true, className = '' }: {
  scroller: HTMLElement | null;
  below?: boolean;
  className?: string;
}): JSX.Element {
  const { above, below } = useOverflowEdges(scroller, 'vertical');
  return <>
    <div aria-hidden="true" className={`overflow-fade-edge overflow-fade-edge--above${above ? ' overflow-fade-edge--visible' : ''}${className ? ` ${className}` : ''}`} />
    {paintBelow ? <div aria-hidden="true" className={`overflow-fade-edge overflow-fade-edge--below${below ? ' overflow-fade-edge--visible' : ''}${className ? ` ${className}` : ''}`} /> : null}
  </>;
}
