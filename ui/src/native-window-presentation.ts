import { useLayoutEffect, useState } from 'preact/hooks';
import { installTitleBarDrag, shellHost } from '../../vendor/window-shell/browser/titlebar';
import { getNativeWindowCapabilities, startDesktopWindowDrag, toggleDesktopWindowZoom } from './api';

/** Where the window controls are, as the native host reports it on the root; a page without a native host has none. */
export type WindowControls = { kind: 'overlay'; reservation: number } | { kind: 'none' };

const NONE: WindowControls = { kind: 'none' };

function readWindowControls(root: HTMLElement): WindowControls {
  if (root.dataset.shellWindowControls !== 'overlay') return NONE;
  const reservation = parseFloat(root.style.getPropertyValue('--shell-window-controls-reservation'));
  if (!Number.isFinite(reservation)) throw new Error('The native host reported overlay window controls without a reservation.');
  return { kind: 'overlay', reservation };
}

function sameControls(a: WindowControls, b: WindowControls): boolean {
  return a.kind === b.kind && (a.kind === 'none' || a.reservation === (b as typeof a).reservation);
}

export interface NativeWindowActions {
  startDrag(): Promise<void>;
  toggleZoom(): Promise<void>;
}

/** Drags the window from the title bar's drag regions and zooms it on a double click there. */
export function installNativeTitleBar(root: Document, actions: NativeWindowActions): () => void {
  return installTitleBarDrag(root, {
    startDrag: () => void actions.startDrag().catch(error => console.error('Failed to drag native window:', error)),
    toggleZoom: () => void actions.toggleZoom().catch(error => console.error('Failed to zoom native window:', error)),
  });
}

export function useNativeWindowPresentation(): { windowControls: WindowControls; liquidGlassRegular: boolean } {
  const [windowControls, setWindowControls] = useState<WindowControls>(() => readWindowControls(document.documentElement));
  const [liquidGlassRegular, setLiquidGlassRegular] = useState(false);
  useLayoutEffect(() => {
    if (shellHost() !== 'native') return;
    const root = document.documentElement;
    const removeDragging = installNativeTitleBar(document, { startDrag: startDesktopWindowDrag, toggleZoom: toggleDesktopWindowZoom });
    const refresh = () => setWindowControls(current => {
      const next = readWindowControls(root);
      return sameControls(current, next) ? current : next;
    });
    const observer = new MutationObserver(refresh);
    observer.observe(root, { attributes: true, attributeFilter: ['data-shell-window-controls', 'style'] });
    refresh();
    let disposed = false;
    void getNativeWindowCapabilities().then(({ liquidGlassRegular: regular }) => {
      if (disposed) return;
      if (regular) root.dataset.nativeGlass = 'regular';
      else root.removeAttribute('data-native-glass');
      setLiquidGlassRegular(regular);
    }).catch(error => console.error('Failed to read native window capabilities:', error));
    return () => {
      disposed = true;
      observer.disconnect();
      removeDragging();
      root.removeAttribute('data-native-glass');
    };
  }, []);
  return { windowControls, liquidGlassRegular };
}
