import { type ReactNode, type Ref, useCallback, useId, useLayoutEffect, useState } from 'react';
import { useAppShell } from '../app-shell';
import { useSidebarResize } from '../hooks/useSidebarResize';
import { useStackedSidebarHeight } from '../hooks/useStackedSidebarHeight';
import { OverflowEdgeFades } from './shared/OverflowFade';
import { ResizeSeparator } from './shared/ResizeSeparator';

// Shared view-sidebar container (issue e29a8c5). Owns the frame element, the
// resize handle + useSidebarResize call, the inline width style, the hidden
// contract, and the shared `.view-sidebar` class. Views supply only their
// content and a per-view storage key + dimensions + an optional content
// className. See docs/view-sidebar-design-e29a8c5.md.

type ViewSidebarProps = {
  /**
   * Per-view localStorage key for width persistence. REQUIRED and must equal the
   * view's existing key so widths do not reset on migration (Dataful UX state).
   */
  storageKey: string;

  /** Width defaults — preserve each view's current values exactly. */
  defaultWidth: number;
  minWidth: number;

  /**
   * When true the sidebar is removed from layout. The container owns the hidden
   * contract: it renders nothing (returns null) AND drops the resize handle, so
   * a hidden sidebar can never leave an orphaned drag strip.
   */
  hidden?: boolean;

  /** Accessible name for the rail. e.g. "Graph controls", "Issues". */
  ariaLabel: string;

  /**
   * Frame tag. Defaults to 'aside' (semantically correct for a complementary
   * controls rail). Issues/Spaces historically used <div>; passing 'div' keeps
   * byte-identical DOM for those two if any selector or test depends on it.
   */
  as?: 'aside' | 'div';

  /**
   * Optional view-specific class added ALONGSIDE the shared `.view-sidebar`
   * class, for content-level tweaks only (NOT for container/resize/position).
   */
  className?: string;

  /**
   * Optional ref forwarded to the frame element. Spaces' outside-click handler
   * needs `containerRef.current.contains(...)` against the whole sidebar.
   */
  containerRef?: Ref<HTMLElement>;

  /**
   * Optional fixed (non-scrolling) header slot. When provided, the container
   * renders it as `.view-sidebar__header` (flex:0 0 auto) above a
   * `.view-sidebar__body` (flex:1; min-height:0; overflow-y:auto) wrapping
   * `children`. When omitted, `children` fill the frame directly unless
   * `scrollBody` opts a headerless sidebar into the shared body scroll owner.
   */
  header?: ReactNode;

  /** Optional class added to the shared scroll-owner body wrapper. */
  bodyClassName?: string;

  /** Shared content treatment for form/control sidebars with an even inset. */
  contentLayout?: 'inset-controls';

  /**
   * Wrap headerless content in the shared scroll-owner body. Use this when the
   * resize rail must remain outside the vertical scroll container but the view
   * has no fixed header slot.
   */
  scrollBody?: boolean;

  /** Optional fixed footer slot rendered below the scroll-owner body. */
  footer?: ReactNode;

  /** Optional class added to the shared fixed footer wrapper. */
  footerClassName?: string;

  /** Scrollable body content, or direct frame content without a body wrapper. */
  children: ReactNode;
};

export function ViewSidebar(props: ViewSidebarProps): JSX.Element | null {
  const id = useId();
  const { setViewSidebarWidth, viewSidebarLayout, previewViewSidebarWidth } = useAppShell();
  const standalone = useSidebarResize({
    defaultWidth: props.defaultWidth,
    minWidth: props.minWidth,
    storageKey: props.storageKey,
  }, !viewSidebarLayout);
  const layout = viewSidebarLayout ?? standalone.layout;
  const presentation = viewSidebarLayout?.presentation ?? 'dock';
  const stacked = presentation === 'stacked';
  const [frame, setFrame] = useState<HTMLElement | null>(null);
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const stackedHeight = useStackedSidebarHeight(props.storageKey, stacked ? frame : null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const next = stacked && body ? body.querySelector<HTMLElement>(':scope > .sidebar-tree') ?? body : null;
    if (next !== scroller) setScroller(next);
  });
  const { containerRef } = props;
  const setFrameRef = useCallback((node: HTMLElement | null) => {
    setFrame(node);
    if (typeof containerRef === 'function') containerRef(node);
    else if (containerRef) (containerRef as { current: HTMLElement | null }).current = node;
  }, [containerRef]);

  if (props.hidden) return null;

  const Frame = props.as ?? 'aside';
  const cls = props.className ? `view-sidebar ${props.className}` : 'view-sidebar';
  const bodyCls = [
    'view-sidebar__body',
    props.contentLayout ? `view-sidebar__body--${props.contentLayout}` : '',
    props.bodyClassName ?? '',
  ].filter(Boolean).join(' ');
  const footerCls = props.footerClassName ? `view-sidebar__footer ${props.footerClassName}` : 'view-sidebar__footer';
  return (
    <Frame
      id={id}
      ref={setFrameRef as Ref<HTMLDivElement> & Ref<HTMLElement>}
      className={cls}
      data-app-surface="sidebar"
      data-layout={stacked ? 'stacked' : undefined}
      hidden={!layout.open}
      aria-label={props.ariaLabel}
      style={stacked
        ? { height: stackedHeight.layout ? `${stackedHeight.layout.size}px` : undefined, flexShrink: 0 }
        : { width: `${layout.size}px`, flexShrink: 0 }}
    >
      {/* Handle is the FIRST child and absolutely positioned on the right edge
          (via `.view-sidebar__resize-handle`), so it never participates in flex
          layout and never orphans when hidden. */}
      {layout.open && !stacked ? (
        <ResizeSeparator className="sidebar-drag-handle view-sidebar__resize-handle"
          label={`Resize ${props.ariaLabel} sidebar`} controls={id} direction={1} layout={layout}
          onPreview={previewViewSidebarWidth ?? standalone.setPreview}
          onResize={viewSidebarLayout ? setViewSidebarWidth : standalone.setWidth} />
      ) : null}
      {stacked && stackedHeight.layout ? (
        <ResizeSeparator className="view-sidebar__stack-handle" label={`Resize ${props.ariaLabel} sidebar`} controls={id}
          axis="y" direction={1} layout={stackedHeight.layout}
          onPreview={stackedHeight.setPreview} onResize={stackedHeight.setHeight} />
      ) : null}
      {props.header !== undefined || props.scrollBody || props.contentLayout ? (
        <>
          {props.header !== undefined ? (
            <div className="view-sidebar__header">{props.header}</div>
          ) : null}
          <div ref={setBody} className={bodyCls}>{props.children}</div>
          {props.footer !== undefined ? (
            <div className={footerCls}>{props.footer}</div>
          ) : null}
          {stacked ? <OverflowEdgeFades scroller={scroller} className="view-sidebar__fade" /> : null}
        </>
      ) : (
        <>
          {props.children}
          {props.footer !== undefined ? (
            <div className={footerCls}>{props.footer}</div>
          ) : null}
        </>
      )}
    </Frame>
  );
}
