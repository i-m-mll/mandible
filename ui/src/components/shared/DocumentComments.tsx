import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { FadeText } from '@window-shell/react/indicators';
import { ArrowUp, Check, History, Link, MessageSquare, Pencil, Trash2, UserRound } from 'lucide-react';
import { useAnchoredMenu } from '../../hooks/useAnchoredMenu';
import { usePersistedViewState } from '../../hooks/usePersistedViewState';
import { formatRelativeTime } from '../../lib/format';
import type { CommentedDocument, MarkdownSourceRange } from '../MarkdownDocument';
import { movedCommentRangeKey } from '../../retired-view-state';
import { appTip } from './AppHoverTips';
import { CommentHighlightsContext, findCommentHighlightControl } from './comment-highlights';
import { commentPlacement, type CommentPlacement } from './comment-margin';
import { ContextualAction } from './ContextualAction';
import { DetailPaneNotice } from './DetailPaneNotice';
import { OfficialProviderMark, type OfficialProviderMarkKind } from './OfficialProviderMark';
import { SidebarItemRow } from './SidebarItemRow';
import { SidebarCountBadge, SidebarSearchFilterHeader } from './SidebarSearchFilterHeader';
import '../../styles/review-comments.css';

type CommentMessage = {
  body: ReactNode;
  author: string | null;
  createdAt?: number;
  provider?: OfficialProviderMarkKind;
};

type CommentWrite = (body: string) => Promise<void>;
type ThreadAction = () => void | Promise<void>;

export type DocumentCommentThread = CommentMessage & {
  id: string;
  quote: string;
  range: MarkdownSourceRange | null;
  draft?: boolean;
  resolved?: boolean;
  replies?: readonly (CommentMessage & { id: string })[];
  onReply?: CommentWrite;
  onResolve?: ThreadAction;
  onReopen?: ThreadAction;
  onDelete?: ThreadAction;
  onEdit?: CommentWrite;
};

export type DocumentCommentSelection = {
  range: MarkdownSourceRange;
  onComment?: CommentWrite;
  onEdit?: () => void;
  onCopyLink?: () => void | Promise<void>;
};

/** The comment range a `#comment-range=<navigation key>:<start>:<end>` link names. */
export function commentRangeFromHash(hash: string): { navigationKey: string; range: MarkdownSourceRange } | null {
  const fragment = new URLSearchParams(hash.replace(/^#/, '')).get('comment-range');
  const match = fragment === null ? null : /^(.*):(\d+):(\d+)$/.exec(fragment);
  if (!match) return null;
  return { navigationKey: movedCommentRangeKey(match[1]), range: { start: Number(match[2]), end: Number(match[3]) } };
}

export function useDocumentComments(scopeKey: string, drawerState?: {
  open: boolean;
  setOpen(open: boolean): void;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const drawerId = useId();
  const [open, setOpen] = usePersistedViewState(`document-comments:${scopeKey}`, value => value === true, false);
  const [active, setActive] = useState<{ scopeKey: string; id: string | null }>({ scopeKey, id: null });
  const [hover, setHover] = useState<{ scopeKey: string; id: string | null }>({ scopeKey, id: null });

  return {
    anchor, drawerId, scopeKey,
    open: drawerState?.open ?? open,
    setOpen: drawerState?.setOpen ?? setOpen,
    selected: active.scopeKey === scopeKey ? active.id : null,
    select: (id: string | null) => setActive({ scopeKey, id }),
    hovered: hover.scopeKey === scopeKey ? hover.id : null,
    hover: (id: string | null) => setHover(old => old.id === id && old.scopeKey === scopeKey ? old : { scopeKey, id }),
  };
}

type CommentController = ReturnType<typeof useDocumentComments>;

export function DocumentCommentsButton({ controller, count }: { controller: CommentController; count: number }) {
  return <button type="button" ref={controller.anchor} className="detail-pane-menu-trigger document-comments-button"
    aria-label={count ? `Comments (${count})` : 'Comments'} aria-expanded={controller.open}
    aria-controls={controller.open ? controller.drawerId : undefined} aria-haspopup="dialog" {...appTip('Comments')}
    onClick={() => controller.setOpen(!controller.open)}>
    <MessageSquare className="app-icon" aria-hidden="true" />
    <SidebarCountBadge count={count} />
  </button>;
}

export function DocumentCommentsDrawer({ controller, threads, onNavigate }: {
  controller: CommentController;
  threads: readonly DocumentCommentThread[];
  onNavigate(thread: DocumentCommentThread): void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState('');
  const [showResolved, setShowResolved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (action: ThreadAction) => {
    setError(null);
    void Promise.resolve().then(action).catch(failure => setError(
      failure instanceof Error ? failure.message : String(failure),
    ));
  };
  const style = useAnchoredMenu({
    open: controller.open, anchorRef: controller.anchor, menuRef: menu, onDismiss: () => controller.setOpen(false),
  });

  if (!controller.open) return null;
  const needle = search.trim().toLocaleLowerCase();
  const items = threads.filter(thread => (showResolved || !thread.resolved)
    && (!needle || [thread.quote, thread.author, typeof thread.body === 'string' ? thread.body : '',
      ...thread.replies?.map(reply => typeof reply.body === 'string' ? reply.body : '') ?? []]
      .some(value => value?.toLocaleLowerCase().includes(needle))))
    .sort((first, next) => (first.range?.start ?? Infinity) - (next.range?.start ?? Infinity));
  const row = (thread: DocumentCommentThread) => {
    const label = typeof thread.body === 'string' ? thread.body : thread.quote;
    return <SidebarItemRow key={thread.id} label={label} selectionLabel={label} selected={controller.selected === thread.id}
      className={thread.range ? undefined : 'document-comments__detached'}
      leading={<CommentAuthor message={thread} />}
      detail={thread.range ? undefined : <s>{thread.quote}</s>}
      actions={<>
        {thread.onReopen && <CommentAction label="Reopen" icon={History} onClick={() => run(thread.onReopen!)} />}
        {!thread.range && thread.onResolve && <CommentAction label="Resolve" icon={Check} onClick={() => run(thread.onResolve!)} />}
        {!thread.range && thread.onDelete && <CommentAction label="Delete" icon={Trash2} onClick={() => run(thread.onDelete!)} />}
      </>}
      onSelect={() => {
        controller.select(thread.id);
        if (!thread.range) return;
        controller.setOpen(false);
        onNavigate(thread);
      }} />;
  };
  const detached = items.filter(thread => !thread.range);
  return <div ref={menu} id={controller.drawerId} role="dialog" aria-label="Comments" popover="manual" style={style}
    className="sidebar-search-filter__panel sidebar-search-filter__panel--popover app-anchored-menu document-comments__drawer">
    <SidebarSearchFilterHeader value={search} onValueChange={setSearch} placeholder="Search comments" searchAriaLabel="Search comments"
      clearAriaLabel="Clear search" captureFindShortcut={false} actions={[
        { icon: 'menuSelected', label: 'Show resolved', tip: 'Show resolved', disabled: false, busy: false,
          pressed: showResolved, onClick: () => setShowResolved(!showResolved) },
        { icon: 'dismiss', label: 'Close', tip: 'Close', disabled: false, busy: false,
          onClick: () => controller.setOpen(false) },
      ]} />
    {error && <DetailPaneNotice severity="error" density="compact">{error}</DetailPaneNotice>}
    {items.filter(thread => thread.range).map(row)}
    {detached.length > 0 && <div className="sidebar-search-filter__section">
      <div className="sidebar-search-filter__label">Text no longer present</div>
      {detached.map(row)}
    </div>}
  </div>;
}

function CommentAuthor({ message }: { message: CommentMessage }) {
  return <span className="document-comment__author" aria-label={message.author ?? undefined}
    {...(message.author ? appTip(message.author) : {})}>
    {message.provider ? <OfficialProviderMark kind={message.provider} className="app-icon" />
      : message.author ? message.author.trim().charAt(0).toLocaleUpperCase()
      : <UserRound className="app-icon" aria-hidden="true" />}
  </span>;
}

function CommentAction({ label, icon: Glyph, onClick }: {
  label: string; icon: typeof MessageSquare; onClick: () => void;
}) {
  return <ContextualAction presentation="compact" aria-label={label} {...appTip(label)} onClick={onClick}>
    <Glyph className="app-icon" aria-hidden="true" />
  </ContextualAction>;
}

function CommentInput({ initial = '', label, autoFocus, onSend, onCancel }: {
  initial?: string;
  label: string;
  autoFocus?: boolean;
  onSend: CommentWrite;
  onCancel(): void;
}) {
  const [value, setValue] = useState(initial);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (autoFocus) input.current?.focus({ preventScroll: true });
  }, [autoFocus]);
  useLayoutEffect(() => {
    const element = input.current;
    if (!element || globalThis.CSS?.supports('field-sizing', 'content')) return;
    element.style.height = 'auto';
    element.style.height = `${element.scrollHeight}px`;
  }, [value]);
  const send = async () => {
    if (pending || !value.trim()) return;
    setPending(true);
    setError(null);
    try {
      await onSend(value.trim());
      setValue('');
      onCancel();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setPending(false);
    }
  };
  return <form className="document-comment__composer" onSubmit={event => { event.preventDefault(); void send(); }}>
    <div className="document-comment__input-row">
      <textarea ref={input} rows={1} aria-label={label} placeholder={label} value={value} disabled={pending}
        onChange={event => setValue(event.currentTarget.value)} onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape' && !pending) {
            event.stopPropagation();
            event.preventDefault();
            onCancel();
          }
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            void send();
          }
        }} />
      <button type="submit" className="chat-circle-action document-comment__send" aria-label="Send" {...appTip('Send')}
        disabled={pending || !value.trim()}><ArrowUp className="app-icon" aria-hidden="true" /></button>
    </div>
    {error && <DetailPaneNotice severity="error" density="compact">{error}</DetailPaneNotice>}
  </form>;
}

export function DocumentCommentCard({ controller, thread, onEdited }: {
  controller: CommentController;
  thread: DocumentCommentThread;
  /** Called once an edit is saved; the edited thread usually returns under a new id. */
  onEdited?: (thread: DocumentCommentThread) => void;
}) {
  const [reply, setReply] = useState(false);
  const [edit, setEdit] = useState(false);
  const card = useRef<HTMLElement>(null);
  const saved = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  function act(action: ThreadAction) {
    if (busy) return;
    setError(null);
    setBusy(true);
    void Promise.resolve().then(action).catch(failure => setError(
      failure instanceof Error ? failure.message : String(failure),
    )).finally(() => setBusy(false));
  }
  const actions = (thread.onEdit && typeof thread.body === 'string') || thread.onResolve || thread.onDelete
    ? <span className="document-comment__hover contextual-hover contextual-action-scope">
      <span className="document-comment__actions contextual-action-group">
        {thread.onEdit && typeof thread.body === 'string' && <CommentAction label="Edit" icon={Pencil} onClick={() => setEdit(true)} />}
        {thread.onResolve && <CommentAction label="Resolve" icon={Check} onClick={() => act(thread.onResolve!)} />}
        {thread.onDelete && <CommentAction label="Delete" icon={Trash2} onClick={() => act(thread.onDelete!)} />}
      </span>
    </span>
    : null;
  const message = (entry: CommentMessage, hover?: ReactNode) => <>
    <div className="document-comment__meta contextual-action-scope">
      <CommentAuthor message={entry} />
      <FadeText className="document-comment__meta-text">
        {entry.createdAt !== undefined && <time dateTime={new Date(entry.createdAt).toISOString()}>
          {formatRelativeTime(entry.createdAt, { style: 'recent' })}
        </time>}
      </FadeText>
      {hover}
    </div>
    <div className="document-comment__body">{entry.body}</div>
  </>;
  return <article ref={card} className="document-comment contextual-action-owner"
    data-selected={controller.selected === thread.id} data-hovered={controller.hovered === thread.id}
    data-draft={Boolean(thread.draft)} aria-label="Comment thread" tabIndex={0}
    onPointerEnter={() => controller.hover(thread.id)} onPointerLeave={() => controller.hover(null)}>
    {edit && thread.onEdit && typeof thread.body === 'string'
      ? <CommentInput initial={thread.body} label="Add a comment…" autoFocus
        onSend={async body => {
          saved.current = false;
          await thread.onEdit!(body);
          saved.current = true;
          onEdited?.(thread);
        }}
        onCancel={() => {
          setEdit(false);
          // A cancelled edit keeps focus on its card; a saved one hands it to the surface.
          if (!saved.current) card.current?.focus({ preventScroll: true });
        }} />
      : message(thread, actions)}
    {thread.replies?.map(entry => <div key={entry.id} className="document-comment__reply">{message(entry)}</div>)}
    {thread.onReply && (reply
      ? <CommentInput label="Reply…" autoFocus onSend={thread.onReply} onCancel={() => setReply(false)} />
      : <button type="button" className="document-comment__reply-trigger" onClick={() => setReply(true)}
          onFocus={() => setReply(true)}>Reply…</button>)}
    {error && <DetailPaneNotice severity="error" density="compact">{error}</DetailPaneNotice>}
  </article>;
}

/** Coordinates relative to the comment surface, so overlays placed with them scroll with the text. */
type Geometry = { top: number; bottom: number; center: number };
type PaneGeometry = {
  left: number;
  right: number;
  top: number;
  bottom: number;
  gap: number;
  marginStart: number;
  popupLeft: number;
  popupRight: number;
  placement: CommentPlacement;
};

const commentCardWidthRem = { min: 12, max: 16 };

function commentScrollports(element: HTMLElement) {
  const scrollports: HTMLElement[] = [];
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (/^(auto|scroll|hidden|clip)$/.test(getComputedStyle(parent).overflowX)) scrollports.push(parent);
  }
  return scrollports;
}

function clampPosition(value: number, low: number, high: number) {
  return Math.max(low, Math.min(high, value));
}
type Composer = { range: MarkdownSourceRange; send: CommentWrite };
const marginComposerKey = 'composer';

export function DocumentCommentSurface({ controller, threads, selection, documentRef, drawer = true,
  children, navigationKey, position, onNavigate, gutterSelection, readingMeasure = 'prose' }: {
  controller: CommentController;
  threads: readonly DocumentCommentThread[];
  selection: DocumentCommentSelection | null;
  gutterSelection?: { range: MarkdownSourceRange; send: CommentWrite };
  readingMeasure?: 'prose' | 'document';
  documentRef?: RefObject<CommentedDocument | null>;
  position?: (range: MarkdownSourceRange, id?: string) => DOMRect | null;
  drawer?: boolean;
  navigationKey?: string;
  onNavigate?: (range: MarkdownSourceRange) => void;
  children: ReactNode;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const documentContent = useRef<HTMLDivElement>(null);
  const layout = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const [{ geometry, pane }, setPlacement] = useState<{ geometry: Record<string, Geometry>; pane: PaneGeometry | null }>({
    geometry: {}, pane: null,
  });
  const refreshGeometry = useRef<() => void>(undefined);
  const [composer, setComposer] = useState<Composer | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [panelError, setPanelError] = useState<string | null>(null);
  const shown = threads.filter(thread => thread.range && !thread.resolved);
  const activeThread = shown.find(item => item.id === controller.selected);
  const activeRange = activeThread?.range;
  const selectionMatchesThread = selection?.range.start === activeRange?.start && selection?.range.end === activeRange?.end;
  const liveSelection = selection && selection.range.start < selection.range.end && !composer && !selectionMatchesThread
    ? selection : null;
  const previousScope = useRef(controller.scopeKey);
  useLayoutEffect(() => {
    const document = documentRef?.current;
    if (!composer || !document) return;
    document.previewComment?.(composer.range);
    return () => document.previewComment?.(null);
  }, [composer, documentRef]);
  useLayoutEffect(() => {
    if (gutterSelection) setComposer(gutterSelection);
  }, [gutterSelection]);
  const latest = useRef({ shown, liveSelection, composer, position, documentRef });
  latest.current = { shown, liveSelection, composer, position, documentRef };

  useLayoutEffect(() => {
    if (previousScope.current === controller.scopeKey) return;
    previousScope.current = controller.scopeKey;
    setComposer(null);
    setContextMenu(null);
    setPanelError(null);
  }, [controller.scopeKey]);

  function navigate(range: MarkdownSourceRange, focus = false) {
    if (onNavigate) onNavigate(range);
    else documentRef?.current?.reveal(range, focus);
  }

  useLayoutEffect(() => {
    const target = commentRangeFromHash(window.location.hash);
    if (!target || !navigationKey || target.navigationKey !== navigationKey) return;
    const { start, end } = target.range;
    if (end > start) {
      navigate({ start, end }, true);
      documentRef?.current?.select({ start, end });
    }
  }, [navigationKey]);

  useLayoutEffect(() => {
    const outer = surface.current;
    const content = documentContent.current;
    const flow = layout.current;
    if (!outer || !content || !flow) return;
    const scrollports = commentScrollports(outer);
    const detailBody = outer.closest('.detail-pane-shell__body, .space-document__scroller');
    let previous = '';
    let frame = 0;
    const positionOverlays = () => {
      const { shown, liveSelection, composer, position, documentRef } = latest.current;
      if (!shown.length && !liveSelection && !composer) {
        if (previous) setPlacement({ geometry: {}, pane: null });
        previous = '';
        return;
      }
      const next: Record<string, Geometry> = {};
      const origin = outer.getBoundingClientRect();
      const text = content.getBoundingClientRect();
      const gap = parseFloat(getComputedStyle(flow).columnGap) || 0;
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      const body = detailBody?.getBoundingClientRect();
      let left = Math.max(0, body?.left ?? 0);
      let right = Math.min(document.documentElement.clientWidth, body?.right ?? window.innerWidth);
      let top = Math.max(0, body?.top ?? 0);
      for (const port of scrollports) {
        const bounds = port.getBoundingClientRect();
        const style = getComputedStyle(port);
        const edge = bounds.left + port.clientLeft;
        left = Math.max(left, edge + parseFloat(style.paddingLeft));
        right = Math.min(right, edge + port.clientWidth - parseFloat(style.paddingRight));
        top = Math.max(top, bounds.top + port.clientTop);
      }
      const bottom = Math.min(window.innerHeight, body?.bottom ?? window.innerHeight);
      const pane = {
        left: left - origin.left, right: right - origin.left, top: top - origin.top, bottom: bottom - origin.top,
        gap, marginStart: text.right - origin.left + gap,
        popupLeft: Math.max(left, origin.left) - origin.left, popupRight: Math.min(right, origin.right) - origin.left,
        placement: commentPlacement({ textRight: text.right, paneRight: right, gap,
          minCard: commentCardWidthRem.min * rem, maxCard: commentCardWidthRem.max * rem }),
      };
      const measure = (key: string, range: MarkdownSourceRange, id?: string) => {
        const rect = position?.(range, id) ?? documentRef?.current?.bounds(range);
        if (!rect) return;
        next[key] = { top: rect.top - origin.top, bottom: rect.bottom - origin.top, center: (rect.left + rect.right) / 2 - origin.left };
      };
      for (const thread of shown) if (thread.range) measure(thread.id, thread.range, thread.id);
      if (liveSelection) measure('selection', liveSelection.range);
      if (composer) measure('composer', composer.range);
      const placement = { geometry: next, pane };
      const serialized = JSON.stringify(placement);
      if (serialized !== previous) { previous = serialized; setPlacement(placement); }
    };
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; positionOverlays(); });
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    observer?.observe(content);
    observer?.observe(outer);
    if (observer) for (const port of scrollports) observer.observe(port);
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    const endDrag = () => { setSelecting(false); schedule(); };
    window.addEventListener('pointerup', endDrag, true);
    window.addEventListener('pointercancel', endDrag, true);
    refreshGeometry.current = schedule;
    positionOverlays();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('pointerup', endDrag, true);
      window.removeEventListener('pointercancel', endDrag, true);
      refreshGeometry.current = undefined;
    };
  }, [controller.scopeKey]);

  useLayoutEffect(() => refreshGeometry.current?.());

  const shownIds = shown.map(thread => thread.id).join('\n');
  const highlights = useMemo(() => ({
    threads: new Set(shownIds ? shownIds.split('\n') : []),
    active: new Set([controller.selected, controller.hovered].filter((id): id is string => id !== null)),
  }), [shownIds, controller.selected, controller.hovered]);
  const focusTarget = useRef<{ kind: 'card' | 'highlight'; id: string } | null>(null);
  // After an edit is saved, focus goes to the edited thread's highlight once the thread returns, under its new id,
  // as a sent comment returns focus to its text.
  const editedFocus = useRef<{ range: MarkdownSourceRange; replaced: string } | null>(null);
  const onEdited = (thread: DocumentCommentThread) => {
    if (thread.range) editedFocus.current = { range: thread.range, replaced: thread.id };
  };
  useEffect(() => {
    const moved = (event: FocusEvent) => { if (event.target !== document.body) editedFocus.current = null; };
    document.addEventListener('focusin', moved);
    return () => document.removeEventListener('focusin', moved);
  }, []);
  useLayoutEffect(() => {
    const edited = editedFocus.current;
    const content = documentContent.current;
    if (!edited || !content) return;
    const thread = shown.find(item => item.id !== edited.replaced
      && item.range?.start === edited.range.start && item.range.end === edited.range.end);
    const control = thread && findCommentHighlightControl(content, thread.id);
    if (!control) return;
    editedFocus.current = null;
    control.focus({ preventScroll: true });
  });
  useLayoutEffect(() => {
    const target = focusTarget.current;
    if (!target) return;
    focusTarget.current = null;
    const id = CSS.escape(target.id);
    const element = target.kind === 'highlight'
      ? documentContent.current && findCommentHighlightControl(documentContent.current, target.id)
      : surface.current?.querySelector<HTMLElement>(pane?.placement.kind === 'margin'
        ? `[data-thread="${id}"] > .document-comment` : '.document-comments__thread-popover > .document-comment');
    element?.focus({ preventScroll: true });
  });
  const openFromHighlight = (event: KeyboardEvent<HTMLDivElement>) => {
    // composedPath reaches a control inside a diff renderer's shadow root.
    const origin = event.nativeEvent.composedPath()[0];
    const target = origin instanceof HTMLElement && origin.matches('[data-markdown-range-id][tabindex]') ? origin : null;
    const id = target?.dataset.markdownRangeId;
    if (!id || !shown.some(thread => thread.id === id)) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      focusTarget.current = { kind: 'card', id };
      controller.select(id);
    } else if (event.key === 'Escape' && controller.selected === id) {
      event.preventDefault();
      controller.select(null);
    }
  };
  const closeToHighlight = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    const id = (event.target as Element).closest<HTMLElement>('[data-thread]')?.dataset.thread ?? controller.selected;
    if (!id) return;
    event.preventDefault();
    focusTarget.current = { kind: 'highlight', id };
    controller.select(null);
  };
  const hoveredId = (target: EventTarget | null) => {
    if (!(target instanceof Element) || target.closest('.document-comment-surface__text') !== documentContent.current) return null;
    return target.closest<HTMLElement>('[data-markdown-range-id]')?.dataset.markdownRangeId ?? null;
  };
  const navigation = (thread: DocumentCommentThread) => {
    if (!thread.range) return;
    navigate(thread.range);
  };
  const copy = async () => {
    if (!liveSelection) return;
    try {
      if (liveSelection.onCopyLink) await liveSelection.onCopyLink();
      else {
        const url = new URL(window.location.href);
        url.hash = new URLSearchParams({
          'comment-range': `${navigationKey}:${liveSelection.range.start}:${liveSelection.range.end}`,
        }).toString();
        await navigator.clipboard.writeText(url.href);
      }
    } catch (error) {
      setPanelError(error instanceof Error ? error.message : String(error));
    }
    setContextMenu(null);
  };
  // Sending or cancelling a new comment returns the caret to the end of its range, as Escape from the toolbar does.
  const closeComposer = () => {
    const end = composer?.range.end;
    setComposer(null);
    if (end !== undefined) documentRef?.current?.select({ start: end, end });
  };
  const actions = liveSelection && <>
    {liveSelection.onComment && <CommentAction label="Comment" icon={MessageSquare} onClick={() => {
      setComposer({ range: liveSelection.range, send: liveSelection.onComment! });
      setContextMenu(null);
      setPanelError(null);
    }} />}
    {liveSelection.onEdit && <CommentAction label="Edit" icon={Pencil} onClick={() => {
      liveSelection.onEdit?.(); setContextMenu(null);
    }} />}
    {(navigationKey || liveSelection.onCopyLink) && <CommentAction label="Copy link" icon={Link} onClick={() => void copy()} />}
  </>;
  const band = geometry.selection;
  const compose = geometry.composer;
  const placement = pane?.placement ?? { kind: 'popover' };
  // In the margin the composer is stacked with the cards, so neither covers the other.
  const composerInMargin = Boolean(composer && compose && placement.kind === 'margin');
  const stack: { key: string; top: number; thread: DocumentCommentThread | null }[] = [
    ...shown.filter(thread => geometry[thread.id]).map(thread => ({ key: thread.id, top: geometry[thread.id].top, thread })),
    ...(composerInMargin ? [{ key: marginComposerKey, top: compose.top, thread: null }] : []),
  ].sort((a, b) => a.top - b.top);
  const [footprints, setFootprints] = useState<Record<string, number>>({});
  const margin = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!margin.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => setFootprints(old => {
      const next = { ...old };
      for (const entry of entries) {
        const key = (entry.target as HTMLElement).dataset.marginItem;
        if (key) next[key] = entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height;
      }
      return next;
    }));
    for (const element of margin.current.children) observer.observe(element);
    return () => observer.disconnect();
  }, [stack.map(item => item.key).join()]);
  let lowerEdge = 0;

  const popup = activeThread && geometry[activeThread.id];
  const railVisible = Boolean(pane && band && band.bottom > pane.top && band.top < pane.bottom && liveSelection && !selecting);
  useLayoutEffect(() => {
    const rail = railRef.current;
    if (!rail || !band || !pane) return;
    const { width, height } = rail.getBoundingClientRect();
    const above = band.top - height - pane.gap;
    const x = contextMenu?.x ?? band.center - width / 2;
    const y = contextMenu?.y ?? (above >= pane.top ? above : band.bottom + pane.gap);
    rail.style.left = `${clampPosition(x, pane.left, pane.right - width)}px`;
    rail.style.top = `${clampPosition(y, pane.top, pane.bottom - height)}px`;
    rail.style.visibility = 'visible';
  });

  return <CommentHighlightsContext.Provider value={highlights}>
  <div className="document-comment-surface" ref={surface} data-reading-measure={readingMeasure}
    data-comment-margin={placement.kind === 'margin'}
    style={{ '--comment-card-width': placement.kind === 'margin' ? `${placement.cardWidth}px` : `${commentCardWidthRem.max}rem`,
      '--comment-margin-start': `${pane?.marginStart ?? 0}px`,
      '--comment-pane-left': `${pane?.popupLeft ?? 0}px`, '--comment-pane-right': `${pane?.popupRight ?? 0}px` }}>
    <div className="document-comment-surface__layout" ref={layout}>
      <div className="document-comment-surface__text" ref={documentContent} onKeyDown={openFromHighlight}
        onPointerDown={event => {
          if (event.button === 0 && event.target instanceof Element
            && event.target.closest('.document-comment-surface__text') === documentContent.current) {
            setSelecting(true);
            setContextMenu(null);
            if (!hoveredId(event.target)) controller.select(null);
          }
        }}
        onPointerOver={event => {
          const id = hoveredId(event.target);
          if (id) controller.hover(id);
        }}
        onPointerOut={event => {
          const id = hoveredId(event.target);
          if (id && id !== hoveredId(event.relatedTarget)) controller.hover(null);
        }}
        onContextMenu={event => {
          if (!liveSelection || !(event.target instanceof Element)
            || event.target.closest('.document-comment-surface__text') !== documentContent.current) return;
          event.preventDefault();
          const origin = surface.current!.getBoundingClientRect();
          setContextMenu({ x: event.clientX - origin.left, y: event.clientY - origin.top });
        }}>{children}</div>
      {stack.length > 0 && <div className="document-comments__margin" ref={margin} onKeyDown={closeToHighlight}>
        {stack.map(item => {
          const top = Math.max(item.top, lowerEdge);
          const gap = top - lowerEdge;
          lowerEdge = top + (footprints[item.key] ?? 0);
          return <div key={item.key} data-margin-item={item.key} data-thread={item.thread?.id} style={{ marginBlockStart: gap }}>
            {item.thread
              ? <DocumentCommentCard controller={controller} thread={item.thread} onEdited={onEdited} />
              : <div className="sidebar-search-filter__panel document-comments__composer">
                <CommentInput label="Add a comment…" autoFocus onSend={composer!.send} onCancel={closeComposer} />
              </div>}
          </div>;
        })}
      </div>}
      {composer && compose && !composerInMargin && <div className="sidebar-search-filter__panel sidebar-search-filter__panel--popover document-comments__popover document-comments__composer"
        style={{ '--comment-x': `${compose.center}px`, '--comment-y': `${compose.bottom}px` }}>
        <CommentInput label="Add a comment…" autoFocus onSend={composer.send} onCancel={closeComposer} />
      </div>}
    </div>
    {panelError && <DetailPaneNotice severity="error" density="compact">{panelError}</DetailPaneNotice>}
    {liveSelection && railVisible && <div ref={railRef} className="sidebar-search-filter__panel sidebar-search-filter__panel--popover document-comments__popover document-comments__rail"
      role={contextMenu ? 'group' : 'toolbar'} aria-label="Selection actions"
      onPointerDown={event => event.preventDefault()}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          setContextMenu(null);
          documentRef?.current?.select({ start: liveSelection.range.end, end: liveSelection.range.end });
        }
      }}>{actions}</div>}
    {activeThread && popup && !composer && <div className="sidebar-search-filter__panel sidebar-search-filter__panel--popover document-comments__popover document-comments__thread-popover"
      style={{ '--comment-x': `${popup.center}px`, '--comment-y': `${popup.bottom}px` }} onKeyDown={closeToHighlight}>
      <DocumentCommentCard key={activeThread.id} controller={controller} thread={activeThread} onEdited={onEdited} />
    </div>}
    {drawer && <DocumentCommentsDrawer key={controller.scopeKey} controller={controller} threads={threads} onNavigate={navigation} />}
  </div>
  </CommentHighlightsContext.Provider>;
}
