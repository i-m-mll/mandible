import { useAppShell } from '../app-shell';
import type { LayerEvents } from '../annotation/notesShield';
import { type RefObject, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';

/** Below or above the anchor; `right-start` beside it, as a submenu opens, flipping left when the right has no room. */
export type AnchoredMenuPlacement = 'bottom-start' | 'bottom-end' | 'top-start' | 'top-end' | 'right-start';

type UseAnchoredMenuOptions = {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  menuRef: RefObject<HTMLElement | null>;
  focusRef?: RefObject<HTMLElement | null>;
  onDismiss: () => void;
  /** Handles Escape in place of dismissing, for a menu that steps back from an inner state. */
  onEscape?: () => void;
  placement?: AnchoredMenuPlacement;
  gap?: number;
  gutter?: number;
  anchorInset?: number;
  matchAnchorWidth?: boolean;
  /** Caps the menu's height below the space the viewport leaves it. */
  maxHeight?: number;
  anchorPoint?: { x: number; y: number };
  /** For a menu in a notes layer: the layer events the window and document never see, which press and Escape still dismiss it by. */
  layerEvents?: LayerEvents;
};

const HIDDEN_STYLE: CSSProperties = {
  position: 'fixed',
  zIndex: 'var(--z-anchored-menu)',
  top: 0,
  right: 'auto',
  bottom: 'auto',
  left: 0,
  visibility: 'hidden',
};

/**
 * Positions an anchored menu in the viewport layer while leaving its DOM,
 * focus order, and dismissal ownership with the calling component.
 */
export function useAnchoredMenu({
  open,
  anchorRef,
  menuRef,
  focusRef,
  onDismiss,
  onEscape,
  placement = 'bottom-end',
  gap = 6,
  gutter = 8,
  anchorInset = 0,
  matchAnchorWidth = false,
  maxHeight: maxHeightCap = Infinity,
  anchorPoint,
  layerEvents,
}: UseAnchoredMenuOptions): CSSProperties | undefined {
  const { active } = useAppShell();
  const [style, setStyle] = useState<CSSProperties>(HIDDEN_STYLE);
  const positionKeyRef = useRef('');
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  const escapeRef = useRef(onEscape);
  escapeRef.current = onEscape;

  useLayoutEffect(() => {
    if (!open || !active) return undefined;
    const anchor = anchorRef.current;
    const menu = menuRef.current;
    if (!anchor || !menu) return undefined;
    const topLayerMenu = menu as HTMLElement & {
      showPopover?: () => void;
      hidePopover?: () => void;
    };
    try {
      topLayerMenu.showPopover?.();
    } catch {
      // A concurrently closing menu may already have left the top layer.
    }

    const position = () => {
      const anchorBounds = anchorPoint
        ? { left: anchorPoint.x, right: anchorPoint.x, top: anchorPoint.y, bottom: anchorPoint.y, width: 0 }
        : anchor.getBoundingClientRect();
      const intendedWidth = matchAnchorWidth
        ? Math.max(0, anchorBounds.width - (anchorInset * 2))
        : undefined;
      if (intendedWidth !== undefined) menu.style.width = `${intendedWidth}px`;
      const menuBounds = menu.getBoundingClientRect();
      const width = intendedWidth ?? menuBounds.width;
      const height = menuBounds.height;
      const fitHeight = Math.min(height, maxHeightCap);
      const viewportRight = window.innerWidth - gutter;
      const viewportBottom = window.innerHeight - gutter;
      if (placement === 'right-start') {
        const besideRight = anchorBounds.right + gap;
        const besideLeft = anchorBounds.left - gap - width;
        const sideLeft = besideRight + width <= viewportRight || besideLeft < gutter ? besideRight : besideLeft;
        const sideMaxHeight = Math.min(maxHeightCap, Math.max(0, viewportBottom - gutter));
        const frame = getComputedStyle(menu);
        const alignedTop = anchorBounds.top - parseFloat(frame.paddingTop || '0') - parseFloat(frame.borderTopWidth || '0');
        const sideTop = Math.max(gutter, Math.min(alignedTop, viewportBottom - Math.min(height, sideMaxHeight)));
        commit({
          position: 'fixed',
          zIndex: 'var(--z-anchored-menu)',
          top: sideTop,
          right: 'auto',
          bottom: 'auto',
          left: Math.min(Math.max(gutter, sideLeft), Math.max(gutter, viewportRight - width)),
          width: intendedWidth,
          maxHeight: sideMaxHeight,
          overflowY: height > sideMaxHeight ? 'auto' : undefined,
          visibility: 'visible',
        });
        return;
      }
      const anchorLeft = anchorBounds.left + anchorInset;
      const anchorRight = anchorBounds.right - anchorInset;
      const preferredLeft = placement.endsWith('end')
        ? anchorRight - width
        : anchorLeft;
      const left = Math.min(Math.max(gutter, preferredLeft), Math.max(gutter, viewportRight - width));
      const belowTop = anchorBounds.bottom + gap;
      const aboveBottom = anchorBounds.top - gap;
      const availableBelow = Math.max(0, viewportBottom - belowTop);
      const availableAbove = Math.max(0, aboveBottom - gutter);
      const preferTop = placement.startsWith('top');
      const placeAbove = preferTop
        ? fitHeight <= availableAbove || availableAbove >= availableBelow
        : !(fitHeight <= availableBelow || availableBelow >= availableAbove);
      const maxHeight = Math.min(maxHeightCap, Math.max(0, placeAbove ? availableAbove : availableBelow));
      const top = placeAbove
        ? Math.max(gutter, aboveBottom - Math.min(height, maxHeight))
        : belowTop;

      const nextStyle: CSSProperties = {
        position: 'fixed',
        zIndex: 'var(--z-anchored-menu)',
        top,
        right: 'auto',
        bottom: 'auto',
        left,
        width: intendedWidth,
        maxHeight,
        overflowY: height > maxHeight ? 'auto' : undefined,
        visibility: 'visible',
      };
      commit(nextStyle);
    };
    const commit = (nextStyle: CSSProperties) => {
      const positionKey = JSON.stringify(nextStyle);
      if (positionKey !== positionKeyRef.current) {
        positionKeyRef.current = positionKey;
        setStyle(nextStyle);
      }
    };

    position();
    const resizeObserver = typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(position);
    resizeObserver?.observe(anchor);
    resizeObserver?.observe(menu);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);

    // The composed path sees into shadow roots, where an anchor or the menu itself may live.
    const handlePointerDown = (event: MouseEvent) => {
      const path = event.composedPath();
      if (!path.length || (!anchorPoint && path.includes(anchor)) || path.includes(menu)) return;
      dismissRef.current();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // A nested popover owns Escape before its containing menu does, whether focus is in it or on the control that owns it.
      const target = event.composedPath()[0];
      if (target instanceof Element) {
        const focusedMenu = target.closest('.app-anchored-menu');
        if (focusedMenu && focusedMenu !== menu && menu.contains(focusedMenu)) return;
        if (target !== anchor && menu.contains(target) && target.matches('[aria-haspopup][aria-expanded="true"]')) return;
      }
      event.preventDefault();
      if (escapeRef.current) {
        escapeRef.current();
        return;
      }
      dismissRef.current();
      (focusRef?.current ?? anchor).focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('mousedown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    const stopLayerEvents = layerEvents?.((event) => {
      if (event.type === 'pointerdown' || event.type === 'mousedown') handlePointerDown(event as MouseEvent);
      else if (event.type === 'keydown') handleKeyDown(event as KeyboardEvent);
    });

    return () => {
      stopLayerEvents?.();
      try {
        topLayerMenu.hidePopover?.();
      } catch {
        // Removal from the DOM also dismisses a top-layer popover.
      }
      resizeObserver?.disconnect();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('mousedown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [active, anchorInset, anchorRef, anchorPoint?.x, anchorPoint?.y, focusRef, gap, gutter, layerEvents, matchAnchorWidth, maxHeightCap, menuRef, open, placement]);

  return open && active ? style : undefined;
}
