import { useCallback, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { FadeText, StatusIndicator } from '@window-shell/react/indicators';
import { entityHref } from '../../../src/app-routes';
import type { BriefingDirective } from '../../../src/feedback/briefing-directives';
import { overviewItemReviewText } from '../../../src/session-overview/review-text';
import {
  annotateOverviewItem, answerOverviewItem, closeOverviewItem, submitOverviewReview, type BriefingResponseValue, type SessionOverview,
} from '../api';
import type { ManagedReminder, OverviewItem, OverviewItemAnnotationRequest, OverviewReviewPending, RequestType, SessionOverviewApproval } from '../../../src/contracts';
import {
  MarkdownDocument, type MarkdownDirective, type MarkdownDirectiveRenderer, type MarkdownDocumentHandle, type MarkdownRangeDecoration,
  type MarkdownSelection, type MarkdownSourceRange,
} from '../components/MarkdownDocument';
import { Icon } from '../components/icons/Icon';
import { appTip } from '../components/shared/AppHoverTips';
import { ContextualAction } from '../components/shared/ContextualAction';
import { DetailPaneIconAction } from '../components/shared/DetailPaneIconAction';
import { DetailPaneNotice } from '../components/shared/DetailPaneNotice';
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

/** Whose move a row is: the user's, the agent's while it waits, nobody's (a note), or settled. */
type OverviewGroupKey = 'move' | 'waiting' | 'notes' | 'closed';

const GROUP_TITLES: Record<OverviewGroupKey, string> = { move: 'Your move', waiting: 'Waiting', notes: 'Notes', closed: 'Closed' };
const ITEM_GROUP: Record<OverviewItem['kind'], OverviewGroupKey> = { ask: 'move', wait: 'waiting', note: 'notes' };

function itemGroup(item: OverviewItem): OverviewGroupKey {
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

function useOverviewReview(overview: SessionOverview): OverviewReview & { error: string | null; pending: OverviewReviewPending[] } {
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

function annotationThreads(item: OverviewItem, review: OverviewReview, open: boolean): DocumentCommentThread[] {
  return item.review.annotations.map((note): DocumentCommentThread => {
    const editable = !note.sent && open;
    const mutate = (mutation: OverviewItemAnnotationRequest['mutation']) =>
      annotateOverviewItem(review.sessionRef, item.ordinal, { round_id: note.round_id, mutation });
    return {
      id: note.annotation_event_id,
      quote: note.quote,
      range: note.anchor.status === 'detached' ? null : { start: note.anchor.start_offset, end: note.anchor.end_offset },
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
function commentSelection(item: OverviewItem, review: OverviewReview, text: string, selected: MarkdownSelection | null,
  clear: () => void): DocumentCommentSelection | null {
  if (!selected?.quote || text.slice(selected.start, selected.end) !== selected.quote) return null;
  return {
    range: { start: selected.start, end: selected.end },
    onComment: item.state.status === 'open' ? body => review.act(() => annotateOverviewItem(review.sessionRef, item.ordinal, {
      round_id: item.round_id,
      mutation: { operation: 'set', kind: 'comment', start_offset: selected.start, end_offset: selected.end, quote: selected.quote, body },
    })).then(clear) : undefined,
  };
}

/** An answer field of an item, drawn by the briefing directive controls; its text is part of the item's comment surface. */
function OverviewItemField({ item, directive, text, threads, review, documentRef, onSelect }: {
  item: OverviewItem; directive: BriefingDirective; text: string; threads: readonly DocumentCommentThread[]; review: OverviewReview;
  documentRef: Ref<MarkdownDocumentHandle>; onSelect(selection: MarkdownSelection): void;
}): JSX.Element {
  const answer = item.review.answers.find(entry => entry.key === directive.key) ?? null;
  const open = item.state.status === 'open';
  const write = (value: BriefingResponseValue | null) => {
    const expected = answer?.response_event_id ?? null;
    if (JSON.stringify(answer?.value ?? null) === JSON.stringify(value) || (value === null && expected === null)) return;
    void review.act(() => answerOverviewItem(review.sessionRef, item.ordinal, { round_id: item.round_id, key: directive.key,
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

/**
 * An item's reviewed text (its title as a heading, then its body) in one comment surface, as a briefing's document is,
 * with its answer fields drawn by the briefing directive controls.
 */
function OverviewItemBody({ item, review }: { item: OverviewItem; review: OverviewReview }): JSX.Element {
  const text = overviewItemReviewText(item);
  const directives = useMemo(() => new Map(item.directives.map(directive => [directive.start_offset, directive])), [item.directives]);
  const latest = useRef(directives);
  latest.current = directives;
  const [hosts, setHosts] = useState<ReadonlyMap<HTMLElement, number>>(() => new Map());
  const allowlist = useMemo(() => {
    const render: MarkdownDirectiveRenderer = Object.assign((node: MarkdownDirective, owner: Document) => {
      const element = owner.createElement('div');
      queueMicrotask(() => setHosts(current => new Map(current).set(element, node.start)));
      return { element, destroy: () => queueMicrotask(() => setHosts(current => {
        const next = new Map(current);
        next.delete(element);
        return next;
      })) };
    }, { accepts: (node: MarkdownDirective) => node.kind === 'container' && latest.current.get(node.start)?.end_offset === node.end });
    return new Map([['spec-item', render]]);
  }, []);
  const document = useRef<MarkdownDocumentHandle>(null);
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
  const field = (range: MarkdownSourceRange) => {
    const directive = item.directives.find(entry => range.start >= entry.body_start_offset && range.end <= entry.body_end_offset);
    const view = directive && fields.current.get(directive.start_offset);
    return view && directive ? { view, start: directive.body_start_offset } : null;
  };
  const [selected, setSelected] = useState<MarkdownSelection | null>(null);
  const threads = annotationThreads(item, review, item.state.status === 'open').filter(thread => thread.range);
  const outside = threads.filter(thread => !item.directives.some(directive =>
    thread.range!.start >= directive.body_start_offset && thread.range!.end <= directive.body_end_offset));
  return (
    <div className="session-overview-list__body">
      <DocumentCommentSurface controller={review.comments} threads={threads} drawer={false} documentRef={document}
        selection={commentSelection(item, review, text, selected, () => setSelected(null))}
        navigationKey={`overview.${item.id}`}
        position={range => {
          const target = field(range);
          return target ? target.view.bounds({ start: range.start - target.start, end: range.end - target.start }) : null;
        }}
        onNavigate={range => {
          const target = field(range);
          if (target) target.view.reveal({ start: range.start - target.start, end: range.end - target.start });
          else document.current?.reveal(range);
        }}>
        <MarkdownDocument value={text} readOnly ariaLabel={item.title} directives={allowlist} previewPolicy={BRIEFING_MARKDOWN_PREVIEW}
          documentRef={document} decorations={marks(outside)} onDecorationClick={review.comments.select} onSelectionChange={setSelected} />
        {[...hosts].map(([element, start]) => {
          const directive = directives.get(start);
          return directive ? createPortal(
            <OverviewItemField item={item} directive={directive} text={text} threads={threads} review={review}
              documentRef={fieldRef(start)} onSelect={setSelected} />, element,
          ) : null;
        })}
      </DocumentCommentSurface>
    </div>
  );
}

function itemAge(item: OverviewItem): string {
  return formatRelativeTime(item.state.status === 'closed' ? item.state.closed_at : item.updated_at);
}

/** A closed item's outcome under its title, with its references linked as in chat text. */
function OverviewItemOutcome({ outcome }: { outcome: string }): JSX.Element {
  const html = useMemo(() => linkifyResourceRefs(renderMarkdown(outcome)), [outcome]);
  return <div className="session-overview-list__outcome rendered-markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}

function ItemRow({ item, expanded, onToggle, review }: {
  item: OverviewItem; expanded: boolean; onToggle(): void; review: OverviewReview;
}): JSX.Element {
  const closed = item.state.status === 'closed' ? item.state : null;
  const content = (
    <>
      <span className="session-overview-list__ordinal">{item.ordinal}</span>
      {expanded ? <span className="sr-only">{item.title}</span> : <FadeText className="session-list__name">{item.title}</FadeText>}
      <DisclosureChevronIcon expanded={expanded} />
    </>
  );
  return (
    <ReferenceRow
      className="session-list__row session-overview-list__item"
      data-overview-item={item.ordinal}
      reference={<button type="button" className="session-list__link" aria-expanded={expanded} onClick={onToggle}>{content}</button>}
      actions={closed ? undefined : (
        <ContextualAction aria-label="Close item" {...appTip('Close item')} disabled={review.busy}
          onClick={() => void review.act(() => closeOverviewItem(review.sessionRef, item.ordinal)).catch(() => undefined)}>
          <Icon name="stateDone" size={14} />
        </ContextualAction>
      )}
      trailing={<span className="session-list__meta">{itemAge(item)}</span>}
      detail={closed || expanded ? (
        <>
          {closed && <OverviewItemOutcome outcome={closed.outcome} />}
          {expanded && <OverviewItemBody item={item} review={review} />}
        </>
      ) : undefined}
    />
  );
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
 * A session's overview as groups of rows by whose move each is: requests awaiting approval with open `ask` items, then
 * what the agent waits on (its `wait` items and armed reminders), notes, and closed items, folded at first. Fold state
 * of groups and items is kept in the browser.
 */
export function SessionOverviewList({ overview }: { overview: SessionOverview }): JSX.Element {
  const fold = useSidebarFold('session-overview');
  const review = useOverviewReview(overview);
  const rows: Record<OverviewGroupKey, ReactNode[]> = { move: [], waiting: [], notes: [], closed: [] };
  rows.move.push(...overview.approvals.map(approval => <ApprovalRow key={`request:${approval.request_id}`} approval={approval} />));
  rows.waiting.push(...overview.reminders.map(reminder => <ReminderRow key={`reminder:${reminder.id}`} reminder={reminder} />));
  for (const item of overview.items) {
    const key = `item:${item.id}`;
    rows[itemGroup(item)].push(
      <ItemRow key={key} item={item} review={review} expanded={fold.expanded(key, false)} onToggle={() => fold.toggle(key, false)} />,
    );
  }
  const unsent = review.pending.reduce((count, round) => count + round.members.length, 0);
  const send = review.pending.length > 0 ? (
    <DetailPaneIconAction className="briefing-send" label={unsent > 0 ? `Send (${unsent})` : 'Send'} aria-busy={review.busy}
      aria-disabled={review.busy} onClick={() => {
        if (!review.busy) void review.act(() => submitOverviewReview(review.sessionRef, review.pending)).catch(() => undefined);
      }}>
      <Icon name="chatSubmit" />
      {unsent > 0 && <span className="sidebar-search-filter__badge" aria-hidden="true">{unsent}</span>}
    </DetailPaneIconAction>
  ) : null;
  const shown = (Object.keys(GROUP_TITLES) as OverviewGroupKey[]).filter(key => rows[key].length > 0);
  const groups: ReferenceGroup[] = shown.map((key, index) => ({
    key: `group:${key}`, title: GROUP_TITLES[key], rows: rows[key], foldedByDefault: key === 'closed',
    actions: index === 0 ? send : undefined,
  }));
  return (
    <div className="session-overview-list">
      {review.error && <DetailPaneNotice severity="error" density="compact" placement="inline">{review.error}</DetailPaneNotice>}
      <GroupedReferenceList groups={groups} fold={fold} />
    </div>
  );
}
