import { fitPanes, type PaneLayout } from '@window-shell/browser/layout';
import { useLayoutEffect, useState } from 'react';
import { MIN_PANE_HEIGHT } from '../pane-layout';

const ROW_HEIGHT = 32;
const DEFAULT_ROWS = 5;

type Measure = { available: number; chrome: number };

function readStoredHeight(key: string): number | null {
  const stored = typeof localStorage === 'undefined' ? null : localStorage.getItem(key);
  const parsed = stored === null ? NaN : parseInt(stored, 10);
  return Number.isNaN(parsed) ? null : parsed;
}

function measure(frame: HTMLElement): Measure {
  const chrome = [...frame.querySelectorAll<HTMLElement>(':scope > :is(.view-sidebar__header, .view-sidebar__footer)')]
    .reduce((sum, node) => sum + node.offsetHeight, 0);
  return { available: frame.parentElement?.clientHeight ?? 0, chrome };
}

/**
 * The browser-local height of a view sidebar stacked above its view's main area: five list rows below its fixed
 * chrome by default, and always leaving the main area at least one pane's height.
 */
export function useStackedSidebarHeight(storageKey: string, frame: HTMLElement | null) {
  const key = `${storageKey}:stacked-height`;
  const [height, setStoredHeight] = useState(() => readStoredHeight(key));
  const [preview, setPreview] = useState<number | null>(null);
  const [measured, setMeasured] = useState<Measure | null>(null);
  useLayoutEffect(() => {
    if (!frame) { setMeasured(null); return undefined; }
    const update = () => setMeasured((current) => {
      const next = measure(frame);
      return current?.available === next.available && current.chrome === next.chrome ? current : next;
    });
    update();
    const observer = new ResizeObserver(update);
    if (frame.parentElement) observer.observe(frame.parentElement);
    for (const node of frame.querySelectorAll(':scope > :is(.view-sidebar__header, .view-sidebar__footer)')) observer.observe(node);
    return () => observer.disconnect();
  }, [frame]);

  const layout: PaneLayout | null = measured && measured.available > 0 ? fitPanes(measured.available, MIN_PANE_HEIGHT, [{
    open: true,
    preferredSize: preview ?? height ?? measured.chrome + DEFAULT_ROWS * ROW_HEIGHT,
    minSize: measured.chrome + ROW_HEIGHT,
  }]).panes[0]! : null;
  return {
    layout: layout?.open ? layout : null,
    setPreview,
    setHeight: (size: number) => {
      setStoredHeight(size);
      localStorage.setItem(key, String(size));
    },
  };
}
