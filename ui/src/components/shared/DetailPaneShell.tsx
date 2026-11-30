import { createContext, type ReactNode, type Ref, useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from 'react';
import { AppOperationalNoticeOutlet } from '../../app-shell';
import { FrameHeaderPortal, useFrameHeaderHost } from './FrameHeader';
import { OverflowEdgeFades } from './OverflowFade';

type DetailPaneShellAs = 'article' | 'section' | 'div' | 'aside';
type DetailPaneShellVariant = 'default' | 'compact';
export type DetailPanePresentation = 'main' | 'sidebar';

/**
 * Content for the shell's one anchored footer slot. `content` may be a
 * fragment or array when several canonical controls belong in the footer;
 * the shell still renders exactly one outer footer boundary.
 */
type DetailPaneShellFooter = {
  content: ReactNode;
  ariaLabel?: string;
  /** Overlay keeps the body as the full-height scroll owner and masks beneath the footer. */
  mode?: 'anchored' | 'overlay';
};

/**
 * A top-bar region before the header, for a pane whose body opens with a leading column. The divider between the
 * regions sits on `edge`'s inline-end border; while `edge` is absent or has no such border, the region takes its
 * content's width.
 */
type DetailPaneShellLeading = {
  content: ReactNode;
  edge: HTMLElement | null;
};

type DetailPaneShellProps = {
  as?: DetailPaneShellAs;
  variant?: DetailPaneShellVariant;
  presentation?: DetailPanePresentation;
  className?: string;
  headerClassName?: string;
  headerPrimaryClassName?: string;
  /** Class of the pane row. */
  subheaderClassName?: string;
  bodyClassName?: string;
  footerClassName?: string;
  headerRef?: Ref<HTMLElement>;
  bodyRef?: Ref<HTMLDivElement>;
  /** One anchored header composition. Omit for a headerless detail view. */
  header?: ReactNode;
  /** Explicit primary compact-header placement; embedded/modal headers remain in the pane. */
  headerPlacement?: 'pane' | 'frame';
  /** A region before the header, in the header's placement. */
  leading?: DetailPaneShellLeading;
  /** The view's tabs, on the left of the pane row. */
  subheader?: ReactNode;
  /** One anchored notice boundary between the header region and scrolling body. */
  notice?: ReactNode;
  /** Selection-driven anchored content. Omit or pass null to hide the slot. */
  footer?: DetailPaneShellFooter | null;
  /** A floating control above the scrolling body, such as the Chat composer. */
  overlayControl?: ReactNode;
  overlays?: ReactNode;
  children: ReactNode;
  ariaBusy?: boolean;
  onDragOverCapture?: (event: ReactDragEvent<HTMLElement>) => void;
  onDropCapture?: (event: ReactDragEvent<HTMLElement>) => void;
};

type DetailPaneOverlayContextValue = {
  host: HTMLElement | null;
  scrollClearance: number;
  scrollOwner: HTMLElement | null;
  registerScrollOwner: (owner: HTMLElement | null) => void;
};

export const DetailPaneOverlayContext = createContext<DetailPaneOverlayContextValue | null>(null);

/** Where an entity header places its view actions outside the top bar: the right of the pane row. */
export type DetailPaneRowHosts = { actions: HTMLElement | null };

export const DetailPaneRowContext = createContext<DetailPaneRowHosts | null>(null);

function useHostNode(): [HTMLDivElement | null, (node: HTMLDivElement | null) => void] {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const current = useRef<HTMLDivElement | null>(null);
  const assign = useCallback((next: HTMLDivElement | null) => {
    if (current.current === next) return;
    current.current = next;
    setNode(next);
  }, []);
  return [node, assign];
}

function usePaneRowHosts() {
  const [actions, setActions] = useHostNode();
  const hosts = useMemo<DetailPaneRowHosts>(() => ({ actions }), [actions]);
  return { hosts, setActions };
}

/** The pane row: the view's tabs on the left, its actions on the right; absent when it has neither. */
function PaneRowElement({ tabs, className, setActions }: {
  tabs: ReactNode;
  className?: string;
  setActions(node: HTMLDivElement | null): void;
}): JSX.Element {
  return (
    <div className={classNames('detail-pane-row', className)} data-detail-pane-slot="pane-row">
      {tabs !== undefined && tabs !== null && <div className="detail-pane-row__leading">{tabs}</div>}
      <div className="detail-pane-row__actions" ref={setActions} />
    </div>
  );
}

/** A pane row for an entity header rendered outside a DetailPaneShell: the row, then `children`, which the header's actions are placed from. */
export function DetailPaneRow({ children }: { children: ReactNode }): JSX.Element {
  const { hosts, setActions } = usePaneRowHosts();
  return (
    <DetailPaneRowContext.Provider value={hosts}>
      {children}
      <PaneRowElement tabs={null} setActions={setActions} />
    </DetailPaneRowContext.Provider>
  );
}

/** Up to three metadata items, spread left, middle and right across the metadata line. */
export type DetailPaneMetadata = readonly [ReactNode] | readonly [ReactNode, ReactNode] | readonly [ReactNode, ReactNode, ReactNode];

/** The present items among `items`, as a metadata line; more than three present is a defect in the caller. */
export function metadataItems(...items: ReactNode[]): DetailPaneMetadata | undefined {
  const present = items.filter(item => item !== null && item !== undefined && item !== false && item !== '');
  if (present.length > 3) throw new Error(`A metadata line holds at most three items, not ${present.length}`);
  return present.length === 0 ? undefined : present as unknown as DetailPaneMetadata;
}

/** An entity's metadata line: up to three items spread left, middle and right, each wrapping onto the next line when it does not fit. */
function DetailPaneMetadataItems({ items }: { items: DetailPaneMetadata }): JSX.Element {
  return <div className="detail-pane-metadata-items">{items.map((item, index) => <span key={index}>{item}</span>)}</div>;
}

/**
 * The centred reading column of a detail body or tab panel: the entity's metadata line as its first row, then
 * `children`, all at one maximum width and one vertical gap. `wide` lifts the maximum width for content that needs
 * the pane, such as source and previews, so the metadata line keeps the width of the content below it.
 */
export function DetailPaneReadingColumn({ metadata, measure = 'reading', prose = false, className, children }: {
  metadata?: DetailPaneMetadata;
  measure?: 'reading' | 'wide';
  /** The body is unboxed prose, so a hairline separates it from the metadata line. */
  prose?: boolean;
  className?: string;
  children?: ReactNode;
}): JSX.Element {
  return (
    <div className={classNames('detail-pane-reading-column', measure === 'wide' ? 'detail-pane-reading-column--wide' : undefined, prose ? 'detail-pane-reading-column--prose' : undefined, className)}>
      {metadata && <DetailPaneMetadataItems items={metadata} />}
      {children}
    </div>
  );
}

type VerticalRect = Pick<DOMRect, 'bottom' | 'height'>;

function overlayControlScrollSpace(
  controlRect: VerticalRect,
  viewportRect: Pick<DOMRect, 'bottom'>,
): number {
  const bottomGap = Math.max(0, viewportRect.bottom - controlRect.bottom);
  return Math.max(0, controlRect.height) + (2 * bottomGap);
}

function classNames(...values: Array<string | undefined>): string {
  return values.filter(Boolean).join(' ');
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (typeof ref === 'function') ref(value);
  else if (ref) (ref as { current: T | null }).current = value;
}

/** The leading region's width: up to its edge's inline-end border, or its content's width without one. */
function useLeadingWidth(edge: HTMLElement | null): [number | null, (node: HTMLDivElement | null) => void] {
  const [region, setRegion] = useHostNode();
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!region || !edge) { setWidth(null); return undefined; }
    const measure = () => {
      const border = Number.parseFloat(getComputedStyle(edge).borderInlineEndWidth) || 0;
      setWidth(border > 0 ? Math.max(0, edge.getBoundingClientRect().right - border - region.getBoundingClientRect().left) : null);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(edge);
    if (region.parentElement) observer.observe(region.parentElement);
    measure();
    return () => observer.disconnect();
  }, [edge, region]);
  return [width, setRegion];
}

function HeaderRegions({ leading, children }: { leading: DetailPaneShellLeading | undefined; children: ReactNode }): JSX.Element {
  const [width, setRegion] = useLeadingWidth(leading?.edge ?? null);
  if (!leading) return <>{children}</>;
  return (
    <div className="detail-pane-shell__header-regions">
      <div className="shell-frame__cell detail-pane-shell__header-leading" ref={setRegion} style={width === null ? undefined : { width }}>
        {leading.content}
      </div>
      <div className="shell-frame__cell detail-pane-shell__header-trailing" data-separated>{children}</div>
    </div>
  );
}

export function DetailPaneShell({
  as: Element = 'article',
  variant = 'default',
  presentation = 'main',
  className,
  headerClassName,
  headerPrimaryClassName,
  subheaderClassName,
  bodyClassName,
  footerClassName,
  headerRef,
  bodyRef,
  header,
  headerPlacement = 'pane',
  leading,
  subheader,
  notice,
  footer,
  overlayControl,
  overlays,
  children,
  ariaBusy,
  onDragOverCapture,
  onDropCapture,
}: DetailPaneShellProps): JSX.Element {
  const headerLabelId = useId();
  const frameHeaderHost = useFrameHeaderHost(headerPlacement === 'frame' && presentation === 'main' && header != null);
  const frameHeader = Boolean(frameHeaderHost);
  const paneHeader = frameHeader ? null : header;
  const [bodyScrollOwner, setBodyScrollOwner] = useState<HTMLDivElement | null>(null);
  const [registeredScrollOwner, setRegisteredScrollOwner] = useState<HTMLElement | null>(null);
  const [scrollClearance, setScrollClearance] = useState(0);
  const [overlayHost, setOverlayHost] = useState<HTMLDivElement | null>(null);
  const bodyScrollOwnerRef = useRef<HTMLDivElement | null>(null);
  const registeredScrollOwnerRef = useRef<HTMLElement | null>(null);
  const overlayHostRef = useRef<HTMLDivElement | null>(null);
  const shellRef = useRef<HTMLElement | null>(null);
  const footerRef = useRef<HTMLElement | null>(null);
  const overlayControlRef = useRef<HTMLDivElement | null>(null);
  // A callback ref may be replayed during a descendant-driven render. DOM
  // ownership is state only when the node identity actually changes; writing
  // the same node back here otherwise queues the shell forever.
  const setBodyNode = useCallback((node: HTMLDivElement | null) => {
    if (bodyScrollOwnerRef.current === node) return;
    bodyScrollOwnerRef.current = node;
    setBodyScrollOwner(node);
    assignRef(bodyRef, node);
  }, [bodyRef]);
  const registerScrollOwner = useCallback((node: HTMLElement | null) => {
    if (registeredScrollOwnerRef.current === node) return;
    registeredScrollOwnerRef.current = node;
    setRegisteredScrollOwner(node);
  }, []);
  const setOverlayHostNode = useCallback((node: HTMLDivElement | null) => {
    if (overlayHostRef.current === node) return;
    overlayHostRef.current = node;
    setOverlayHost(node);
  }, []);
  const paneRow = usePaneRowHosts();
  const scrollOwner = registeredScrollOwner ?? bodyScrollOwner;
  const overlayContext = useMemo(() => ({
    host: overlayHost,
    scrollClearance,
    scrollOwner,
    registerScrollOwner,
  }), [overlayHost, registerScrollOwner, scrollOwner, scrollClearance]);

  useLayoutEffect(() => {
    if (footer?.mode !== 'overlay' || !shellRef.current || !footerRef.current || !scrollOwner) return undefined;
    const updateGeometry = () => {
      if (!shellRef.current || !footerRef.current) return;
      shellRef.current.style.setProperty('--detail-pane-overlay-footer-height', `${footerRef.current.offsetHeight}px`);
      shellRef.current.style.setProperty('--detail-pane-scrollbar-width', `${Math.max(0, scrollOwner.offsetWidth - scrollOwner.clientWidth)}px`);
    };
    updateGeometry();
    const observer = new ResizeObserver(updateGeometry);
    observer.observe(footerRef.current);
    observer.observe(scrollOwner);
    return () => observer.disconnect();
  }, [footer?.mode, scrollOwner]);

  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!shell || !scrollOwner) return undefined;
    const updateGeometry = () => {
      const outer = shell.getBoundingClientRect();
      const inner = scrollOwner.getBoundingClientRect();
      const top = inner.top - outer.top + scrollOwner.clientTop;
      shell.style.setProperty('--detail-pane-scroll-top', `${top}px`);
      shell.style.setProperty('--detail-pane-scroll-bottom', `${outer.bottom - (outer.top + top + scrollOwner.clientHeight)}px`);
      shell.style.setProperty('--detail-pane-scroll-left', `${inner.left - outer.left + scrollOwner.clientLeft}px`);
      shell.style.setProperty('--detail-pane-scroll-width', `${scrollOwner.clientWidth}px`);
    };
    const observer = new ResizeObserver(updateGeometry);
    const mutation = new MutationObserver(() => observe());
    // The scroller moves when anything before it on its path from the shell changes size.
    const observe = () => {
      observer.disconnect();
      mutation.disconnect();
      observer.observe(shell);
      observer.observe(scrollOwner);
      for (let node: HTMLElement = scrollOwner; node !== shell && node.parentElement; node = node.parentElement) {
        const parent = node.parentElement;
        mutation.observe(parent, { childList: true });
        for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) observer.observe(sibling);
      }
      updateGeometry();
    };
    observe();
    return () => { observer.disconnect(); mutation.disconnect(); };
  }, [scrollOwner]);

  useLayoutEffect(() => {
    const bodyViewport = bodyScrollOwnerRef.current;
    if (!overlayControl || !shellRef.current || !overlayControlRef.current || !scrollOwner || !bodyViewport) {
      for (const property of ['--detail-pane-overlay-control-scroll-space', '--detail-pane-overlay-visual-inset', '--detail-pane-overlay-visual-top']) shellRef.current?.style.removeProperty(property);
      setScrollClearance(0);
      return undefined;
    }
    const updateGeometry = () => {
      if (!shellRef.current || !overlayControlRef.current) return;
      const visualControl = overlayControlRef.current.querySelector<HTMLElement>('[data-detail-pane-overlay-visual]');
      shellRef.current.style.setProperty('--detail-pane-overlay-control-height', `${overlayControlRef.current.offsetHeight}px`);
      shellRef.current.style.setProperty('--detail-pane-scrollbar-width', `${Math.max(0, scrollOwner.offsetWidth - scrollOwner.clientWidth)}px`);
      if (visualControl) {
        const visualRect = visualControl.getBoundingClientRect();
        const scrollSpace = overlayControlScrollSpace(visualRect, bodyViewport.getBoundingClientRect());
        shellRef.current.style.setProperty('--detail-pane-overlay-control-scroll-space', `${scrollSpace}px`);
        shellRef.current.style.setProperty('--detail-pane-overlay-visual-inset', `${shellRef.current.getBoundingClientRect().bottom - visualRect.top}px`);
        shellRef.current.style.setProperty('--detail-pane-overlay-visual-top', `${visualRect.top - overlayControlRef.current.getBoundingClientRect().top}px`);
        setScrollClearance(scrollSpace);
      } else {
        for (const property of ['--detail-pane-overlay-control-scroll-space', '--detail-pane-overlay-visual-inset', '--detail-pane-overlay-visual-top']) shellRef.current.style.removeProperty(property);
        setScrollClearance(0);
      }
    };
    updateGeometry();
    const observer = new ResizeObserver(updateGeometry);
    observer.observe(overlayControlRef.current);
    observer.observe(bodyViewport);
    observer.observe(scrollOwner);
    const visualControl = overlayControlRef.current.querySelector<HTMLElement>('[data-detail-pane-overlay-visual]');
    if (visualControl) observer.observe(visualControl);
    window.addEventListener('resize', updateGeometry);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updateGeometry);
    };
  }, [overlayControl, scrollOwner]);

  return (
    <DetailPaneRowContext.Provider value={paneRow.hosts}>
    {frameHeaderHost ? <FrameHeaderPortal host={frameHeaderHost} headerRef={headerRef as Ref<HTMLDivElement>} labelId={headerLabelId}><HeaderRegions leading={leading}>{header}</HeaderRegions></FrameHeaderPortal> : null}
    <DetailPaneOverlayContext.Provider value={overlayContext}>
      <Element
        className={classNames(
          'detail-pane-shell',
          variant === 'compact' ? 'detail-pane-shell--compact' : undefined,
          `detail-pane-shell--${presentation}`,
          footer?.mode === 'overlay' ? 'detail-pane-shell--overlay-footer' : undefined,
          overlayControl ? 'detail-pane-shell--overlay-control' : undefined,
          className,
        )}
        ref={(node: HTMLElement | null) => { shellRef.current = node; }}
        data-app-surface={presentation === 'main' ? 'main' : undefined}
        data-detail-pane-presentation={presentation}
        aria-labelledby={headerPlacement === 'frame' && header != null ? headerLabelId : undefined}
        aria-busy={ariaBusy === undefined ? undefined : ariaBusy ? 'true' : 'false'}
        onDragOverCapture={onDragOverCapture}
        onDropCapture={onDropCapture}
      >
        {paneHeader !== undefined && paneHeader !== null ? (
          <header
            className={classNames('detail-pane-shell__header', headerClassName)}
            data-detail-pane-slot="header"
            ref={headerRef}
          >
            <div id={headerPlacement === 'frame' ? headerLabelId : undefined} className={classNames('detail-pane-shell__header-primary', headerPrimaryClassName)}>
              <HeaderRegions leading={leading}>{paneHeader}</HeaderRegions>
            </div>
          </header>
        ) : null}
        <PaneRowElement tabs={subheader} className={subheaderClassName} setActions={paneRow.setActions} />
        <AppOperationalNoticeOutlet
          className="detail-pane-shell__notice"
          detailPaneSlot
          registerAsMain={presentation === 'main'}
        >
          {notice}
        </AppOperationalNoticeOutlet>
        <div
          className={classNames('detail-pane-shell__body', bodyClassName)}
          data-detail-pane-slot="body"
          ref={setBodyNode}
        >
          {children}
        </div>
        <OverflowEdgeFades scroller={scrollOwner} className="detail-pane-shell__fade" />
        {footer !== undefined && footer !== null && (
          <footer
            className={classNames('detail-pane-shell__footer', footerClassName)}
            data-detail-pane-slot="footer"
            aria-label={footer.ariaLabel}
            ref={(node: HTMLElement | null) => { footerRef.current = node; }}
          >
            {footer.content}
          </footer>
        )}
        {overlayControl !== undefined && overlayControl !== null && (
          <div
            className="detail-pane-shell__overlay-control"
            data-detail-pane-slot="overlay-control"
            ref={overlayControlRef}
          >
            {overlayControl}
          </div>
        )}
        <div
          className="detail-pane-shell__overlay-host"
          data-detail-pane-slot="overlay-host"
          data-detail-pane-overlay-host
          ref={setOverlayHostNode}
        />
        {overlays}
      </Element>
    </DetailPaneOverlayContext.Provider>
    </DetailPaneRowContext.Provider>
  );
}
