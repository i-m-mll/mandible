import { useLayoutEffect, useState } from 'preact/hooks';
import { installTitleBarDrag, shellHost } from '@window-shell/browser/titlebar';
import { getNativeWindowCapabilities, startDesktopWindowDrag, toggleDesktopWindowZoom } from './api';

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

export function useNativeWindowPresentation(): { liquidGlassRegular: boolean } {
  const [liquidGlassRegular, setLiquidGlassRegular] = useState(false);
  useLayoutEffect(() => {
    if (shellHost() !== 'native') return;
    const root = document.documentElement;
    const removeDragging = installNativeTitleBar(document, { startDrag: startDesktopWindowDrag, toggleZoom: toggleDesktopWindowZoom });
    let disposed = false;
    void getNativeWindowCapabilities().then(({ liquidGlassRegular: regular }) => {
      if (disposed) return;
      if (regular) root.dataset.nativeGlass = 'regular';
      else root.removeAttribute('data-native-glass');
      setLiquidGlassRegular(regular);
    }).catch(error => console.error('Failed to read native window capabilities:', error));
    return () => {
      disposed = true;
      removeDragging();
      root.removeAttribute('data-native-glass');
    };
  }, []);
  return { liquidGlassRegular };
}
