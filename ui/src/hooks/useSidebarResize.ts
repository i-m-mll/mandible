import { fitPanes } from '@window-shell/browser/layout';
import { useEffect, useState } from 'preact/hooks';
import { readInitialViewSidebarWidth, type ViewSidebarGeometry } from '../view-sidebar-geometry';

export function useSidebarResize(geometry: ViewSidebarGeometry, standalone: boolean) {
  const [width, setWidth] = useState(() => standalone ? readInitialViewSidebarWidth(geometry) : geometry.defaultWidth);
  const [preview, setPreview] = useState<number | null>(null);
  const [viewport, setViewport] = useState(() => typeof window === 'undefined' ? 1280 : window.innerWidth);
  useEffect(() => {
    if (!standalone) return;
    const update = () => setViewport(window.innerWidth);
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [standalone]);

  const { panes: [layout] } = fitPanes(viewport, 0, [{
    open: true,
    preferredSize: preview ?? width,
    minSize: geometry.minWidth,
    maxSize: Math.floor(viewport * 0.5),
  }]);
  return {
    layout: layout!,
    setPreview,
    setWidth: (size: number) => {
      setWidth(size);
      if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
        localStorage.setItem(geometry.storageKey, String(size));
      }
    },
  };
}
