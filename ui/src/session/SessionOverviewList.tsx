import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent, type ReactNode, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { FadeText, StatusIndicator } from '@window-shell/react/indicators';
import { entityHref } from '../../../src/app-routes';
import type { BriefingDirective } from '../../../src/feedback/briefing-directives';
import { agendaItemReviewText } from '../../../src/agenda/review-text';
import {
  addAgendaRule, annotateAgendaItem, answerAgendaItem, closeAgendaItem, pinAgendaItem, reopenAgendaItem, submitAgendaReview, type BriefingResponseValue, type SessionOverview,
} from '../api';
import type { AgendaItem, AgendaItemAnnotationRequest, AgendaReviewPending, ManagedReminder, RequestType, SessionOverviewApproval } from '../../../src/contracts';
import {
  MarkdownDocument, PlainTextDocument, type MarkdownDirective, type MarkdownDirectiveRenderer, type MarkdownDocumentHandle, type MarkdownRangeDecoration,
  type MarkdownSelection,
} from '../components/MarkdownDocument';
import { fromSlice, sliceDecorations, slicedDocumentHandle, type SourceSlice } from '../components/markdown/source-slice';
import { Icon } from '../components/icons/Icon';
import { appTip } from '../components/shared/AppHoverTips';
import { Composer } from '../components/shared/Composer';
import { ContextualAction } from '../components/shared/ContextualAction';
import { DetailPaneIconAction } from '../components/shared/DetailPaneIconAction';
import { DetailPaneNotice } from '../components/shared/DetailPaneNotice';
import { SignedActionNotice, SignedActionPending, signedActionTip, useSignedActions } from '../components/shared/SignedAction';
import { DisclosureChevronIcon } from '../components/shared/DisclosureChevronIcon';
import {
  DocumentCommentSurface, useDocumentComments, type DocumentCommentSelection, type DocumentCommentThread,
} from '../components/shared/DocumentComments';
import { GroupedReferenceList, ReferenceRow, type ReferenceGroup } from '../components/shared/GroupedReferenceList';
import { IssueReferenceRow } from '../components/shared/IssuePill';
import { useSidebarFold } from '../components/shared/sidebar-fold';
import { requestState, STATES } from '../components/shared/status';
import { formatRelativeTime } from '../lib/format';
import { renderMarkdown } from '../lib/markdown';
import { linkifyResourceRefs } from '../resource-refs';
import { BRIEFING_MARKDOWN_PREVIEW, BriefingDirectiveControls } from '../views/feedback/BriefingDirectiveControls';
import './session-lists.css';

/** A rule in force, or whose move a row is: the user's, the agent's while it waits, nobody's (a note), or settled. */
type OverviewGroupKey = 'rules' | 'move' | 'waiting' | 'notes' | 'closed';

const GROUP_TITLES: Record<OverviewGroupKey, string> = { rules: 'Rules', move: 'Your move', waiting: 'Waiting', notes: 'Notes', closed: 'Closed' };
const ITEM_GROUP: Record<AgendaItem['kind'], OverviewGroupKey> = { rule: 'rules', ask: 'move', wait: 'waiting', note: 'notes' };

function itemGroup(item: AgendaItem): OverviewGroupKey {
  return item.state.status === 'closed' ? 'closed' : ITEM_GROUP[item.kind];
}

/** The rows that are the user's move: open `ask` items and requests awaiting the user's approval. */
export function overviewUserMoveCount(overview: SessionOverview): number {
  return overview.approvals.length + overview.items.filter(item => itemGroup(item) === 'move').length;
}

/** Whether the overview has any row to show. */
export function overviewHasRows(overview: SessionOverview): boolean {
  return overview.items.length + overview.approvals.length + overview.reminders.length > 0;
}

/** The user's review of a session's items: the writes it makes, whether one is running, and the last failure. */
type OverviewReview = {
  sessionRef: string;
  busy: boolean;
  comments: ReturnType<typeof useDocumentComments>;
  act<T>(work: () => Promise<T>): Promise<T | undefined>;
};

function useOverviewReview(overview: SessionOverview): OverviewReview & { error: string | null; pending: AgendaReviewPending[] } {
  const sessionRef = overview.session.provider_session_id ?? overview.session.id;
  const comments = useDocumentComments(`session-overview:${sessionRef}`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);
  const act = useCallback(async <T,>(work: () => Promise<T>): Promise<T | undefined> => {
    if (running.current) return undefined;
    running.current = true;
    setBusy(true);
    setError(null);
    try { return await work(); } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      throw failure;
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, []);
  const pending = overview.items.flatMap(item => item.review.pending);
  return { sessionRef, comments, busy, act, error, pending };
}

function annotationThreads(item: AgendaItem, review: OverviewReview, open: boolean): DocumentCommentThread[] {
  return item.review.annotations.map((note): DocumentCommentThread => {
    const editable = !note.sent && open;
    const mutate = (mutation: AgendaItemAnnotationRequest['mutation']) =>
      annotateAgendaItem(item.id, { round_id: item.round_id, mutation });
    return {
      id: note.annotation_event_id,
      quote: note.quote,
      range: { start: note.start_offset, end: note.end_offset },
      body: note.kind === 'comment' ? note.body ?? '' : [note.body, `Replace with: ${note.replacement_text ?? ''}`].filter(Boolean).join('\n\n'),
      author: null,
      createdAt: note.created_at,
      draft: !note.sent,
      onDelete: editable ? async () => {
        await review.act(() => mutate({ operation: 'retract', annotation_event_id: note.annotation_event_id }));
      } : undefined,
      onEdit: editable && note.kind === 'comment' ? async body => {
        const id = await review.act(() => mutate({ operation: 'edit', annotation_event_id: note.annotation_event_id, body }));
        if (id) review.comments.select(id);
      } : undefined,
    };
  });
}

const marks = (threads: readonly DocumentCommentThread[]): MarkdownRangeDecoration[] => threads.flatMap(thread => thread.range && !thread.resolved
  ? [{ ...thread.range, id: thread.id, className: 'review-range' }] : []);

/** A selection the user can comment on: a quote of the reviewed text, while the item is open. */
function commentSelection(item: AgendaItem, review: OverviewReview, text: string, selected: MarkdownSelection | null,
  clear: () => void): DocumentCommentSelection | null {
  if (!selected?.quote || text.slice(selected.start, selected.end) !== selected.quote) return null;
  return {
    range: { start: selected.start, end: selected.end },
    onComment: item.state.status === 'open' ? body => review.act(() => annotateAgendaItem(item.id, {
      round_id: item.round_id,
      mutation: { operation: 'set', kind: 'comment', start_offset: selected.start, end_offset: selected.end, quote: selected.quote, body },
    })).then(clear) : undefined,
  };
}

/** An answer field of an item, drawn by the briefing directive controls; its text is part of the item's comment surface. */
function OverviewItemField({ item, directive, text, threads, review, documentRef, onSelect }: {
  item: AgendaItem; directive: BriefingDirective; text: string; threads: readonly DocumentCommentThread[]; review: OverviewReview;
  documentRef: Ref<MarkdownDocumentHandle>; onSelect(selection: MarkdownSelection): void;
}): JSX.Element {
  const answer = item.review.answers.find(entry => entry.key === directive.key) ?? null;
  const open = item.state.status === 'open';
  const write = (value: BriefingResponseValue | null) => {
    const expected = answer?.response_event_id ?? null;
    if (JSON.stringify(answer?.value ?? null) === JSON.stringify(value) || (value === null && expected === null)) return;
    void review.act(() => answerAgendaItem(item.id, { round_id: item.round_id, key: directive.key,
      mutation: value === null ? { operation: 'retract', expected_response_event_id: expected! }
        : { operation: 'set', expected_response_event_id: expected, value } })).catch(() => undefined);
  };
  const textField = directive.type === 'short_text' || directive.type === 'long_text';
  return (
    <BriefingDirectiveControls
      item={{ id: `${item.review.binding_id}:${directive.key}`, directive, revision: {
        response_type: directive.type, required: directive.required, options: directive.options, variants: directive.variants,
      } }}
      source={text} current={answer?.value ?? null} canInteract={open && !review.busy} decorations={marks(threads)}
      onDirectiveValue={textField ? undefined : (_id, value) => write(value)}
      onTextBlur={textField ? (_id, value) => write(value) : undefined}
      onSelect={onSelect} onDecorationClick={review.comments.select} documentRef={documentRef} />
  );
}

/** Where an item's title and body sit in its reviewed text, `# <title>\n\n<body>`. */
function reviewSlices(item: AgendaItem): { title: SourceSlice; body: SourceSlice | null } {
  const title = { start: 2, end: 2 + item.title.length };
  return { title, body: item.body === '' ? null : { start: title.end + 2, end: title.end + 2 + item.body.length } };
}

/**
 * An unfolded item's reviewed text in one comment surface, as a briefing's document is: its title as a plain-text view
 * where the folded title sits, its body as a Markdown view of the rest, and its answer fields drawn by the briefing
 * directive controls. Each view shows a slice of the text, so offsets are the text's throughout.
 */
function AgendaItemReview({ item, review, children }: {
  item: AgendaItem; review: OverviewReview; children(title: ReactNode, body: ReactNode): ReactNode;
}): JSX.Element {
  const text = agendaItemReviewText(item);
  const slices = reviewSlices(item);
  const bodyStart = slices.body?.start ?? 0;
  const directives = useMemo(() => new Map(item.directives.map(directive => [directive.start_offset, directive])), [item.directives]);
  const latest = useRef({ directives, bodyStart });
  latest.current = { directives, bodyStart };
  const [hosts, setHosts] = useState<ReadonlyMap<HTMLElement, number>>(() => new Map());
  const allowlist = useMemo(() => {
    const render: MarkdownDirectiveRenderer = Object.assign((node: MarkdownDirective, owner: Document) => {
      const element = owner.createElement('div');
      const start = node.start + latest.current.bodyStart;
      queueMicrotask(() => setHosts(current => new Map(current).set(element, start)));
      return { element, destroy: () => queueMicrotask(() => setHosts(current => {
        const next = new Map(current);
        next.delete(element);
        return next;
      })) };
    }, { accepts: (node: MarkdownDirective) => node.kind === 'container'
      && latest.current.directives.get(node.start + latest.current.bodyStart)?.end_offset === node.end + latest.current.bodyStart });
    return new Map([['spec-item', render]]);
  }, []);
  const titleView = useRef<MarkdownDocumentHandle>(null);
  const bodyView = useRef<MarkdownDocumentHandle>(null);
  const fields = useRef(new Map<number, MarkdownDocumentHandle>());
  const fieldRefs = useRef(new Map<number, (view: MarkdownDocumentHandle | null) => void>());
  const fieldRef = (start: number) => {
    let callback = fieldRefs.current.get(start);
    if (!callback) {
      callback = view => { if (view) fields.current.set(start, view); else fields.current.delete(start); };
      fieldRefs.current.set(start, callback);
    }
    return callback;
  };
  const views = useRef({ item, slices });
  views.current = { item, slices };
  const documentRef = useRef(slicedDocumentHandle(() => {
    const { item, slices } = views.current;
    const shown = [
      titleView.current && { slice: slices.title, view: titleView.current },
      ...item.directives.map(directive => {
        const view = fields.current.get(directive.start_offset);
        return view && { slice: { start: directive.body_start_offset, end: directive.body_end_offset }, view };
      }),
      slices.body && bodyView.current && { slice: slices.body, view: bodyView.current },
    ];
    return shown.filter((entry): entry is { slice: SourceSlice; view: MarkdownDocumentHandle } => Boolean(entry));
  }));
  const [selected, setSelected] = useState<MarkdownSelection | null>(null);
  const threads = annotationThreads(item, review, item.state.status === 'open');
  const decorations = marks(threads);
  const title = (
    <div className="session-list__name session-overview-list__title">
      <PlainTextDocument value={item.title} readOnly ariaLabel="Title" documentRef={titleView}
        decorations={sliceDecorations(slices.title, decorations, 0)} onDecorationClick={review.comments.select}
        onSelectionChange={selection => setSelected(fromSlice(slices.title, selection))} />
    </div>
  );
  const body = slices.body && (
    <div className="session-overview-list__body">
      <MarkdownDocument value={item.body} readOnly ariaLabel={item.title} directives={allowlist} previewPolicy={BRIEFING_MARKDOWN_PREVIEW}
        documentRef={bodyView} decorations={sliceDecorations(slices.body, decorations, slices.title.end)} onDecorationClick={review.comments.select}
        onSelectionChange={selection => setSelected(fromSlice(slices.body!, selection))} />
      {[...hosts].map(([element, start]) => {
        const directive = directives.get(start);
        return directive ? createPortal(
          <OverviewItemField item={item} directive={directive} text={text} threads={threads} review={review}
            documentRef={fieldRef(start)} onSelect={setSelected} />, element,
        ) : null;
      })}
    </div>
  );
  return (
    <DocumentCommentSurface controller={review.comments} threads={threads} drawer={false} documentRef={documentRef}
      readingMeasure="document" selection={commentSelection(item, review, text, selected, () => setSelected(null))}
      navigationKey={`overview.${item.id}`}>
      {children(title, body)}
    </DocumentCommentSurface>
  );
}

function itemAge(item: AgendaItem): string {
  return formatRelativeTime(item.state.status === 'closed' ? item.state.closed_at : item.updated_at);
}

/** A closed item's outcome under its title, with its references linked as in chat text. */
function OverviewItemOutcome({ outcome }: { outcome: string }): JSX.Element {
  const html = useMemo(() => linkifyResourceRefs(renderMarkdown(outcome)), [outcome]);
  return <div className="session-overview-list__outcome rendered-markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}

/**
 * Whether a click in an item row folds it: one anywhere on its title line, but not one that ends a text selection, picks
 * a comment highlight, follows a link, or lands in its actions or body.
 */
function foldsItem(event: MouseEvent<HTMLElement>): boolean {
  const target = event.target as Element;
  if (target.closest('.reference-row__detail, .reference-row__actions, a, .review-range')) return false;
  const selection = event.currentTarget.ownerDocument.getSelection();
  return !selection || selection.isCollapsed || !event.currentTarget.contains(selection.anchorNode);
}

/**
 * An item as a row. A click on its title line folds it, and its ordinal is the fold's keyboard control; unfolded, its
 * title wraps in place and is commentable text, and its body follows. Closed, it can be reopened.
 */
function ItemRow({ item, expanded, onToggle, review }: {
  item: AgendaItem; expanded: boolean; onToggle(): void; review: OverviewReview;
}): JSX.Element {
  const closed = item.state.status === 'closed' ? item.state : null;
  const pinned = item.pinned_at !== null;
  const [closeLabel, reopenLabel] = item.kind === 'rule' ? ['Withdraw rule', 'Reinstate rule'] : ['Close item', 'Reopen item'];
  const pin = (
    <ContextualAction aria-label={pinned ? 'Unpin' : 'Pin'} aria-pressed={pinned} {...appTip(pinned ? 'Unpin' : 'Pin')} disabled={review.busy}
      onClick={() => void review.act(() => pinAgendaItem(item.id, !pinned)).catch(() => undefined)}>
      <Icon name={pinned ? 'unpin' : 'pin'} size={14} />
    </ContextualAction>
  );
  const row = (title: ReactNode, body: ReactNode) => (
    <ReferenceRow
      className="session-list__row session-overview-list__item"
      data-overview-item={item.ordinal}
      onClick={event => { if (foldsItem(event)) onToggle(); }}
      reference={(
        <span className="session-list__link">
          <button type="button" className="session-overview-list__toggle session-overview-list__ordinal" aria-expanded={expanded}
            aria-label={item.title}>{item.ordinal}</button>
          {title}
          <span className="session-overview-list__chevron" aria-hidden="true"><DisclosureChevronIcon expanded={expanded} /></span>
        </span>
      )}
      actions={<>{!closed && pin}{closed ? (
        <ContextualAction aria-label={reopenLabel} {...appTip(reopenLabel)} disabled={review.busy}
          onClick={() => void review.act(() => reopenAgendaItem(item.id)).catch(() => undefined)}>
          <Icon name="restore" size={14} />
        </ContextualAction>
      ) : (
        <ContextualAction aria-label={closeLabel} {...appTip(closeLabel)} disabled={review.busy}
          onClick={() => void review.act(() => closeAgendaItem(item.id)).catch(() => undefined)}>
          <Icon name="stateDone" size={14} />
        </ContextualAction>
      )}</>}
      trailing={<span className="session-list__meta">{pinned && !closed && <Icon name="pin" size={12} label="Pinned" />}{itemAge(item)}</span>}
      detail={closed || body ? <>{closed && <OverviewItemOutcome outcome={closed.outcome} />}{body}</> : undefined}
    />
  );
  return expanded
    ? <AgendaItemReview item={item} review={review}>{row}</AgendaItemReview>
    : row(<FadeText className="session-list__name session-overview-list__title">{item.title}</FadeText>, null);
}

function ApprovalRow({ approval }: { approval: SessionOverviewApproval }): JSX.Element {
  return (
    <ReferenceRow
      className="session-list__row session-list__row--issue"
      data-request-id={approval.request_id}
      reference={(
        <IssueReferenceRow
          href={entityHref('request', approval.short_id)}
          label={approval.short_id}
          title={approval.title}
          state={requestState('pending', approval.type as RequestType)}
        />
      )}
      trailing={<span className="session-list__meta">{formatRelativeTime(approval.created_at)}</span>}
    />
  );
}

function ReminderRow({ reminder }: { reminder: ManagedReminder }): JSX.Element {
  return (
    <ReferenceRow
      className="session-list__row"
      data-reminder-id={reminder.id}
      reference={(
        <span className="session-list__link">
          <StatusIndicator entry={STATES.reminder[reminder.lifecycle]} display="icon" />
          <FadeText className="session-list__name">{reminder.revision.payload.message}</FadeText>
        </span>
      )}
      trailing={<span className="session-list__meta">{formatRelativeTime(reminder.created_at)}</span>}
    />
  );
}

/**
 * The user's new rule: its first line is the title, the rest its body, and Enter adds it. Escape or an empty field
 * leaves the group as it was.
 */
function NewRuleRow({ review, target, onDone }: {
  review: OverviewReview; target: { agenda_id: string } | { session: string }; onDone(): void;
}): JSX.Element {
  const [text, setText] = useState('');
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const [title, ...rest] = text.split('\n');
    if (!title.trim()) { onDone(); return; }
    void review.act(() => addAgendaRule({ ...target, title: title.trim(), body: rest.join('\n').trim() })).then(onDone).catch(() => undefined);
  };
  return (
    <Composer formId="session-overview-new-rule" className="session-overview-list__new-rule" value={text} onChange={setText}
      onSubmit={submit} submitKey="enter" placeholder="Rule"
      send={{ kind: 'send', label: 'Add rule', busy: review.busy, disabled: review.busy || !text.trim() }} />
  );
}

/**
 * A session's overview as groups of rows: the rules in force, always shown, then by whose move each is: requests awaiting approval with open `ask` items, then
 * what the agent waits on (its `wait` items and armed reminders), notes, and closed items, folded at first. Fold state
 * of groups and items is kept in the browser.
 */
export function SessionOverviewList({ overview, focusItem = null }: {
  overview: SessionOverview;
  /** The id of an item to unfold and scroll to, as its page asks. */
  focusItem?: string | null;
}): JSX.Element {
  const fold = useSidebarFold('session-overview');
  const review = useOverviewReview(overview);
  const signed = useSignedActions();
  const list = useRef<HTMLDivElement>(null);
  const focused = focusItem ? overview.items.find(item => item.id === focusItem) ?? null : null;
  useEffect(() => {
    if (!focused) return;
    const group = itemGroup(focused);
    fold.reveal(`group:${group}`, group !== 'closed');
    fold.reveal(`item:${focused.id}`, false);
    requestAnimationFrame(() => list.current?.querySelector(`[data-overview-item="${focused.ordinal}"]`)?.scrollIntoView({ block: 'nearest' }));
  }, [focused?.id]);
  const [composing, setComposing] = useState(false);
  const rows: Record<OverviewGroupKey, ReactNode[]> = { rules: [], move: [], waiting: [], notes: [], closed: [] };
  if (composing) {
    rows.rules.push(<NewRuleRow key="new-rule" review={review} target={overview.agenda ? { agenda_id: overview.agenda.id } : { session: review.sessionRef }}
      onDone={() => setComposing(false)} />);
  }
  rows.move.push(...overview.approvals.map(approval => <ApprovalRow key={`request:${approval.request_id}`} approval={approval} />));
  rows.waiting.push(...overview.reminders.map(reminder => <ReminderRow key={`reminder:${reminder.id}`} reminder={reminder} />));
  for (const item of overview.items) {
    const key = `item:${item.id}`;
    rows[itemGroup(item)].push(
      <ItemRow key={key} item={item} review={review} expanded={fold.expanded(key, false)} onToggle={() => fold.toggle(key, false)} />,
    );
  }
  const unsent = review.pending.reduce((count, round) => count + round.members.length, 0);
  const signedSend = overview.agenda?.signed === true;
  const sendKey = `send:${review.sessionRef}`;
  const send = review.pending.length > 0 ? (
    <>
      <DetailPaneIconAction className="briefing-send" label={signedSend ? signedActionTip('send') : unsent > 0 ? `Send (${unsent})` : 'Send'}
        aria-busy={review.busy} aria-disabled={review.busy} onClick={() => {
          if (review.busy) return;
          const pending = review.pending;
          void review.act(() => signedSend
            ? signed.run(sendKey, 'send', signal => submitAgendaReview(pending, signal))
            : submitAgendaReview(pending)).catch(() => undefined);
        }}>
        <Icon name="chatSubmit" />
        {unsent > 0 && <span className="sidebar-search-filter__badge" aria-hidden="true">{unsent}</span>}
      </DetailPaneIconAction>
      <SignedActionPending state={signed.states.get(sendKey)} onCancel={() => signed.cancel(sendKey)} />
    </>
  ) : null;
  const addRule = (
    <DetailPaneIconAction label="Add rule" aria-pressed={composing} onClick={() => setComposing(current => !current)}>
      <Icon name="add" />
    </DetailPaneIconAction>
  );
  const groups: ReferenceGroup[] = (Object.keys(GROUP_TITLES) as OverviewGroupKey[]).map(key => ({
    key: `group:${key}`, title: GROUP_TITLES[key], rows: rows[key], foldedByDefault: key === 'closed', keepWhenEmpty: key === 'rules',
    actions: key === 'rules' ? <>{addRule}{send}</> : undefined,
  }));
  return (
    <div className="session-overview-list" ref={list}>
      {review.error && <DetailPaneNotice severity="error" density="compact" placement="inline">{review.error}</DetailPaneNotice>}
      <SignedActionNotice state={signed.states.get(sendKey)} source="agenda:signed-send" onDismiss={() => signed.dismiss(sendKey)} />
      <GroupedReferenceList groups={groups} fold={fold} />
    </div>
  );
}
