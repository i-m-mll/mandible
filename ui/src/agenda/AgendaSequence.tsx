import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent, type ReactNode, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { FadeText } from '@window-shell/react/indicators';
import { entityHref } from '../../../src/app-routes';
import type { BriefingDirective } from '../../../src/feedback/briefing-directives';
import { agendaItemReviewText } from '../../../src/agenda/review-text';
import {
  addAgendaRule, annotateAgendaItem, answerAgendaItem, closeAgendaItem, editAgendaRule, pinAgendaItem, reopenAgendaItem, submitAgendaReview,
  type BriefingResponseValue,
} from '../api';
import {
  AGENDA_POSITIONS, type AgendaItem, type AgendaListedItem, type AgendaItemAnnotationRequest, type AgendaItemVersion, type AgendaPosition, type AgendaReviewPending,
} from '../../../src/contracts';
import { useAgendaOnScreen } from './agenda-presence';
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
import { DisclosureChevronIcon } from '../components/shared/DisclosureChevronIcon';
import {
  DocumentCommentSurface, useDocumentComments, type DocumentCommentSelection, type DocumentCommentThread,
} from '../components/shared/DocumentComments';
import { GroupedReferenceList, ReferenceRow, type ReferenceGroup } from '../components/shared/GroupedReferenceList';
import { SignedActionNotice, SignedActionPending, signedActionTip, useSignedActions, type SignedActions } from '../components/shared/SignedAction';
import { useSidebarFold, type SidebarFold } from '../components/shared/sidebar-fold';
import { formatRelativeTime } from '../lib/format';
import { renderMarkdown } from '../lib/markdown';
import { linkifyResourceRefs } from '../resource-refs';
import { navigateTo } from '../routing';
import { BRIEFING_MARKDOWN_PREVIEW, BriefingDirectiveControls } from '../views/feedback/BriefingDirectiveControls';
import { POSITION_TITLES } from './agenda-items';
import './agenda.css';

/** The user's review of agenda items: the writes it makes, whether one is running, the last failure, and what is unsent. */
export type AgendaReview = {
  busy: boolean;
  error: string | null;
  comments: ReturnType<typeof useDocumentComments>;
  pending: AgendaReviewPending[];
  act<T>(work: () => Promise<T>): Promise<T | undefined>;
  /** Sends everything unsent on the items, through the one submit route, signed when any of them is on a signed agenda. */
  send(): void;
  /** Whether the send is signed. */
  signed: boolean;
  signing: SignedActions;
};

const SEND_KEY = 'send';

/** The review of the items shown together; `scope` names the comment surface's stored state. */
export function useAgendaReview(scope: string, items: readonly AgendaListedItem[]): AgendaReview {
  const comments = useDocumentComments(scope);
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
  const signing = useSignedActions();
  const sending = items.filter(item => item.kind !== 'rule' && item.review.pending.length > 0);
  const pending = sending.flatMap(item => item.review.pending);
  const signed = sending.some(item => item.agenda.signed);
  return {
    comments, busy, act, error, pending, signed, signing,
    send: () => {
      if (pending.length === 0) return;
      void act(() => signed
        ? signing.run(SEND_KEY, 'send', signal => submitAgendaReview(pending, signal))
        : submitAgendaReview(pending)).catch(() => undefined);
    },
  };
}

/** The unsent annotations and answers a Send would carry. */
export function unsentCount(review: AgendaReview): number {
  return review.pending.reduce((count, round) => count + round.members.length, 0);
}

/** The Send action: one submit of everything unsent on the items shown, with its count; disabled while nothing is unsent. */
export function AgendaSendAction({ review }: { review: AgendaReview }): JSX.Element {
  const unsent = unsentCount(review);
  const disabled = review.busy || review.pending.length === 0;
  return (
    <>
      <DetailPaneIconAction className="briefing-send" label={review.signed ? signedActionTip('send') : unsent > 0 ? `Send (${unsent})` : 'Send'}
        aria-busy={review.busy} aria-disabled={disabled} onClick={() => { if (!disabled) review.send(); }}>
        <Icon name="chatSubmit" />
        {unsent > 0 && <span className="sidebar-search-filter__badge" aria-hidden="true">{unsent}</span>}
      </DetailPaneIconAction>
      <SignedActionPending state={review.signing.states.get(SEND_KEY)} onCancel={() => review.signing.cancel(SEND_KEY)} />
    </>
  );
}

/** The review's last failure, and why a signed send was refused. */
export function AgendaReviewNotices({ review }: { review: AgendaReview }): JSX.Element {
  return (
    <>
      {review.error && <DetailPaneNotice severity="error" density="compact" placement="inline">{review.error}</DetailPaneNotice>}
      <SignedActionNotice state={review.signing.states.get(SEND_KEY)} source="agenda:signed-send" onDismiss={() => review.signing.dismiss(SEND_KEY)} />
    </>
  );
}

/** A version of an item to show: its current text, or an earlier version, which is read only. */
export type ShownVersion = { kind: 'current' } | { kind: 'earlier'; version: AgendaItemVersion };

/** An item as one of its earlier versions: that version's text, annotations and answers, with no answer fields. */
function asVersion(item: AgendaItem, version: AgendaItemVersion): AgendaItem {
  const title = version.text.slice(2, version.text.indexOf('\n'));
  const body = version.text.slice(`# ${title}\n\n`.length);
  return { ...item, title, body, directives: [], round_id: version.round_id,
    review: { ...item.review, annotations: version.annotations, answers: version.answers } };
}

function annotationThreads(item: AgendaItem, review: AgendaReview, editable: boolean): DocumentCommentThread[] {
  return item.review.annotations.map((note): DocumentCommentThread => {
    const changeable = !note.sent && editable;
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
      onDelete: changeable ? async () => {
        await review.act(() => mutate({ operation: 'retract', annotation_event_id: note.annotation_event_id }));
      } : undefined,
      onEdit: changeable && note.kind === 'comment' ? async body => {
        const id = await review.act(() => mutate({ operation: 'edit', annotation_event_id: note.annotation_event_id, body }));
        if (id) review.comments.select(id);
      } : undefined,
    };
  });
}

const marks = (threads: readonly DocumentCommentThread[]): MarkdownRangeDecoration[] => threads.flatMap(thread => thread.range && !thread.resolved
  ? [{ ...thread.range, id: thread.id, className: 'review-range' }] : []);

/** A selection the user can comment on: a quote of the reviewed text, while the version can be annotated. */
function commentSelection(item: AgendaItem, review: AgendaReview, text: string, selected: MarkdownSelection | null, annotatable: boolean,
  clear: () => void): DocumentCommentSelection | null {
  if (!selected?.quote || text.slice(selected.start, selected.end) !== selected.quote) return null;
  return {
    range: { start: selected.start, end: selected.end },
    onComment: annotatable ? body => review.act(() => annotateAgendaItem(item.id, {
      round_id: item.round_id,
      mutation: { operation: 'set', kind: 'comment', start_offset: selected.start, end_offset: selected.end, quote: selected.quote, body },
    })).then(clear) : undefined,
  };
}

/** An answer field of an item, drawn by the briefing directive controls; its text is part of the item's comment surface. */
function AgendaItemField({ item, directive, text, threads, review, documentRef, onSelect }: {
  item: AgendaItem; directive: BriefingDirective; text: string; threads: readonly DocumentCommentThread[]; review: AgendaReview;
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
 * An item's reviewed text in one comment surface, as a briefing's document is: its title as a plain-text view, its body
 * as a Markdown view of the rest, and its answer fields drawn by the briefing directive controls. Each view shows a
 * slice of the text, so offsets are the text's throughout. An earlier version is shown with its own annotations and
 * answers, read only.
 */
export function AgendaItemReview({ item: current, version = { kind: 'current' }, review, children }: {
  item: AgendaItem; version?: ShownVersion; review: AgendaReview; children(title: ReactNode, body: ReactNode): ReactNode;
}): JSX.Element {
  const item = version.kind === 'current' ? current : asVersion(current, version.version);
  const annotatable = version.kind === 'current' && current.state.status === 'open';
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
      queueMicrotask(() => setHosts(hosted => new Map(hosted).set(element, start)));
      return { element, destroy: () => queueMicrotask(() => setHosts(hosted => {
        const next = new Map(hosted);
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
    const { item: shown, slices: shownSlices } = views.current;
    const entries = [
      titleView.current && { slice: shownSlices.title, view: titleView.current },
      ...shown.directives.map(directive => {
        const view = fields.current.get(directive.start_offset);
        return view && { slice: { start: directive.body_start_offset, end: directive.body_end_offset }, view };
      }),
      shownSlices.body && bodyView.current && { slice: shownSlices.body, view: bodyView.current },
    ];
    return entries.filter((entry): entry is { slice: SourceSlice; view: MarkdownDocumentHandle } => Boolean(entry));
  }));
  const [selected, setSelected] = useState<MarkdownSelection | null>(null);
  const threads = annotationThreads(item, review, annotatable);
  const decorations = marks(threads);
  const title = (
    <div className="session-list__name agenda-sequence__title">
      <PlainTextDocument value={item.title} readOnly ariaLabel="Title" documentRef={titleView}
        decorations={sliceDecorations(slices.title, decorations, 0)} onDecorationClick={review.comments.select}
        onSelectionChange={selection => setSelected(fromSlice(slices.title, selection))} />
    </div>
  );
  const earlierAnswers = version.kind === 'earlier' && item.review.answers.length > 0 ? (
    <dl className="agenda-sequence__answers">
      {item.review.answers.map(answer => (
        <div key={answer.response_event_id} style={{ display: 'contents' }}>
          <dt>{answer.key}</dt>
          <dd>{answerValueText(answer.value)}</dd>
        </div>
      ))}
    </dl>
  ) : null;
  const body = (slices.body || earlierAnswers) && (
    <div className="agenda-sequence__body">
      {slices.body && (
        <MarkdownDocument value={item.body} readOnly ariaLabel={item.title} directives={allowlist} previewPolicy={BRIEFING_MARKDOWN_PREVIEW}
          documentRef={bodyView} decorations={sliceDecorations(slices.body, decorations, slices.title.end)} onDecorationClick={review.comments.select}
          onSelectionChange={selection => setSelected(fromSlice(slices.body!, selection))} />
      )}
      {[...hosts].map(([element, start]) => {
        const directive = directives.get(start);
        return directive ? createPortal(
          <AgendaItemField item={item} directive={directive} text={text} threads={threads} review={review}
            documentRef={fieldRef(start)} onSelect={setSelected} />, element,
        ) : null;
      })}
      {earlierAnswers}
    </div>
  );
  return (
    <DocumentCommentSurface controller={review.comments} threads={threads} drawer={false} documentRef={documentRef}
      readingMeasure="document" selection={commentSelection(item, review, text, selected, annotatable, () => setSelected(null))}
      navigationKey={`agenda.${item.id}.${item.round_id}`}>
      {children(title, body)}
    </DocumentCommentSurface>
  );
}

function answerValueText(value: BriefingResponseValue): string {
  if ('verdict' in value) return value.verdict;
  if ('option_key' in value) return value.option_key;
  if ('option_keys' in value) return value.option_keys.join(', ');
  if ('rating' in value) return `${value.rating} of 5`;
  return value.text;
}

function itemAge(item: AgendaItem): string {
  return formatRelativeTime(item.state.status === 'closed' ? item.state.closed_at : item.updated_at);
}

/** A closed item's outcome under its title, with its references linked as in chat text. */
export function AgendaItemOutcome({ outcome }: { outcome: string }): JSX.Element {
  const html = useMemo(() => linkifyResourceRefs(renderMarkdown(outcome)), [outcome]);
  return <div className="agenda-sequence__outcome rendered-markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}

/** The round an item's earlier-version marker opens: the newest earlier version holding annotations or unsent drafts. */
export function earlierVersionTarget(item: AgendaItem): string | null {
  const rounds = new Set([...item.review.earlier.map(round => round.round_id), ...item.review.pending.map(round => round.round_id)]);
  rounds.delete(item.round_id);
  return [...rounds].at(-1) ?? null;
}

/** The route parameter that names an item's version: a prefix of its round id. */
export const versionParam = (roundId: string) => roundId.slice(0, 12);

/** The marker of an item with annotations or unsent drafts on an earlier version; it opens the item at that version. */
export function EarlierVersionMarker({ item }: { item: AgendaItem }): JSX.Element | null {
  const round = earlierVersionTarget(item);
  if (!round) return null;
  const href = `${entityHref('agenda-item', item.short_id)}?version=${versionParam(round)}`;
  return (
    <a className="agenda-sequence__marker" href={href} aria-label="Comments on an earlier version" {...appTip('Comments on an earlier version')}>
      <Icon name="history" size={12} />
    </a>
  );
}

/** The mark of a rule an agent quoted that the user has not confirmed. */
export function UnconfirmedRuleMark({ item }: { item: AgendaItem }): JSX.Element | null {
  if (item.kind !== 'rule' || item.author.kind !== 'agent') return null;
  const tip = `Quoted by ${item.author.agent_ref}; not confirmed by you`;
  return <span className="agenda-sequence__unconfirmed" role="img" aria-label={tip} {...appTip(tip)}><Icon name="warning" size={12} /></span>;
}

/** A rule's text as the user edits it in place: its first line is the title, the rest its body. */
export function RuleEditor({ item, review, onDone }: { item: AgendaItem; review: AgendaReview; onDone(): void }): JSX.Element {
  const [text, setText] = useState(item.body ? `${item.title}\n${item.body}` : item.title);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const [title, ...rest] = text.split('\n');
    if (!title.trim()) { onDone(); return; }
    void review.act(() => editAgendaRule(item.id, { title: title.trim(), body: rest.join('\n').trim() })).then(onDone).catch(() => undefined);
  };
  return (
    <Composer formId={`agenda-rule-${item.id}`} className="agenda-sequence__rule-editor" value={text} onChange={setText}
      onSubmit={submit} submitKey="mod-enter" placeholder="Rule"
      send={{ kind: 'send', label: 'Save rule', busy: review.busy, disabled: review.busy || !text.trim() }} />
  );
}

/**
 * The actions the user has on an item: open it alone; pin; for an open rule, edit and, while an agent quoted it,
 * confirm; close or reopen. Only rules are the user's to edit.
 */
function agendaItemActions(item: AgendaItem, review: AgendaReview, onEdit: () => void, session: string | null): ReactNode {
  const closed = item.state.status === 'closed';
  const pinned = item.pinned_at !== null;
  const [closeLabel, reopenLabel] = item.kind === 'rule' ? ['Withdraw rule', 'Reinstate rule'] : ['Close item', 'Reopen item'];
  const run = (work: () => Promise<void>) => () => void review.act(work).catch(() => undefined);
  return (
    <>
      <ContextualAction aria-label="Open item" {...appTip('Open item')} onClick={() => navigateTo(entityHref('agenda-item', item.short_id, { session }))}>
        <Icon name="openLink" size={14} />
      </ContextualAction>
      {!closed && (
        <ContextualAction aria-label={pinned ? 'Unpin' : 'Pin'} aria-pressed={pinned} {...appTip(pinned ? 'Unpin' : 'Pin')} disabled={review.busy}
          onClick={run(() => pinAgendaItem(item.id, !pinned))}>
          <Icon name={pinned ? 'unpin' : 'pin'} size={14} />
        </ContextualAction>
      )}
      {!closed && item.kind === 'rule' && (
        <ContextualAction aria-label="Edit rule" {...appTip('Edit rule')} disabled={review.busy} onClick={onEdit}>
          <Icon name="toolEdit" size={14} />
        </ContextualAction>
      )}
      {!closed && item.kind === 'rule' && item.author.kind === 'agent' && (
        <ContextualAction aria-label="Confirm rule" {...appTip('Confirm rule')} disabled={review.busy}
          onClick={run(() => editAgendaRule(item.id, { title: item.title, body: item.body }))}>
          <Icon name="approve" size={14} />
        </ContextualAction>
      )}
      {closed ? (
        <ContextualAction aria-label={reopenLabel} {...appTip(reopenLabel)} disabled={review.busy} onClick={run(() => reopenAgendaItem(item.id))}>
          <Icon name="restore" size={14} />
        </ContextualAction>
      ) : (
        <ContextualAction aria-label={closeLabel} {...appTip(closeLabel)} disabled={review.busy} onClick={run(() => closeAgendaItem(item.id))}>
          <Icon name="stateDone" size={14} />
        </ContextualAction>
      )}
    </>
  );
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
 * title wraps in place and is commentable text, and its body follows. A rule is edited in place.
 */
function ItemRow({ item, expanded, onToggle, review, session }: {
  item: AgendaItem; expanded: boolean; onToggle(): void; review: AgendaReview; session: string | null;
}): JSX.Element {
  const [editing, setEditing] = useState(false);
  const closed = item.state.status === 'closed' ? item.state : null;
  const open = () => { setEditing(true); if (!expanded) onToggle(); };
  const row = (title: ReactNode, body: ReactNode) => (
    <ReferenceRow
      className="session-list__row agenda-sequence__item"
      data-agenda-item={item.id}
      wraps={expanded}
      onClick={event => { if (foldsItem(event)) onToggle(); }}
      reference={(
        <span className="session-list__link agenda-sequence__line">
          <button type="button" className="agenda-sequence__toggle agenda-sequence__ordinal" aria-expanded={expanded}
            aria-label={item.title}>{item.ordinal}</button>
          {title}
          <span className="agenda-sequence__chevron" aria-hidden="true"><DisclosureChevronIcon expanded={expanded} /></span>
        </span>
      )}
      actions={agendaItemActions(item, review, open, session)}
      trailing={(
        <span className="session-list__meta">
          <UnconfirmedRuleMark item={item} />
          <EarlierVersionMarker item={item} />
          {item.pinned_at !== null && !closed && <Icon name="pin" size={12} label="Pinned" />}
          <span className="session-list__fact" {...appTip(`agenda-item:${item.short_id}`)}>{itemAge(item)}</span>
        </span>
      )}
      detail={closed || body || editing ? <>
        {closed && <AgendaItemOutcome outcome={closed.outcome} />}
        {editing ? <RuleEditor item={item} review={review} onDone={() => setEditing(false)} /> : body}
      </> : undefined}
    />
  );
  return expanded
    ? <AgendaItemReview item={item} review={review}>{row}</AgendaItemReview>
    : row(<FadeText className="session-list__name agenda-sequence__title">{item.title}</FadeText>, null);
}

/** Where the user's new rule goes: an agenda, or a session, whose agenda is made when it has none. */
export type RuleTarget = { agenda_id: string } | { session: string };

/**
 * The user's new rule: its first line is the title, the rest its body, and Enter adds it. Escape or an empty field
 * leaves the group as it was.
 */
function NewRuleRow({ review, target, onDone }: { review: AgendaReview; target: RuleTarget; onDone(): void }): JSX.Element {
  const [text, setText] = useState('');
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const [title, ...rest] = text.split('\n');
    if (!title.trim()) { onDone(); return; }
    void review.act(() => addAgendaRule({ ...target, title: title.trim(), body: rest.join('\n').trim() })).then(onDone).catch(() => undefined);
  };
  return (
    <Composer formId="agenda-new-rule" className="agenda-sequence__new-rule" value={text} onChange={setText}
      onSubmit={submit} submitKey="enter" placeholder="Rule"
      send={{ kind: 'send', label: 'Add rule', busy: review.busy, disabled: review.busy || !text.trim() }} />
  );
}

/** A new rule the user is composing, and where it goes; the host's Add rule opens it. */
export type RuleComposer = { target: RuleTarget; composing: boolean; toggle(): void; done(): void };

/** The state of a host's Add rule: whether a new rule is being composed for `target`; none without a target. */
export function useRuleComposer(target: RuleTarget | null): RuleComposer | null {
  const [composing, setComposing] = useState(false);
  return target && {
    target, composing,
    toggle: () => setComposing(current => !current),
    done: () => setComposing(false),
  };
}

/** The Add rule action of a host, which opens the composer as the Rules group's row. */
export function AddRuleAction({ composer }: { composer: RuleComposer }): JSX.Element {
  return (
    <DetailPaneIconAction label="Add rule" aria-pressed={composer.composing} onClick={composer.toggle}>
      <Icon name="add" />
    </DetailPaneIconAction>
  );
}

/** The fold key of a position's group in an item sequence. */
export const positionGroupKey = (position: AgendaPosition) => `group:${position}`;

/** The fold state of an item sequence, kept in the browser; the Closed group starts folded. */
export function useAgendaSequenceFold(): SidebarFold {
  return useSidebarFold('agenda-sequence');
}

/** Whether the sequence's Closed group is unfolded, which is when its items are loaded. */
export function closedUnfolded(fold: SidebarFold): boolean {
  return fold.expanded(positionGroupKey('closed'), false);
}

/**
 * Where a sequence's actions are: on its Rules heading, Add rule and Send, for a host with no header row of its own,
 * which keeps the Rules heading when it has no rules; or in the host's header row, whose Add rule opens `composer`.
 */
export type AgendaSequenceActions =
  | { kind: 'heading'; ruleTarget: RuleTarget }
  | { kind: 'host'; composer: RuleComposer | null };

/**
 * Agenda items in sequence, in position groups: rules, then what is orphaned, not received, the user's move, waiting,
 * notes, and closed items, folded at first. A group with no items is not shown. Items come in the agenda's order; each
 * unfolds in place to be read, answered and annotated. One component for the Agenda main area and the Chat tab.
 */
export function AgendaSequence({ items, review, fold, closed, actions, session, focusItem = null, shownFor = null }: {
  items: readonly AgendaListedItem[];
  /** The session filter an item opened from the sequence keeps. */
  session: string | null;
  /** The session whose agenda this sequence shows, as Chat's Agenda tab does: reported to the daemon while it is displayed. */
  shownFor?: string | null;
  review: AgendaReview;
  fold: SidebarFold;
  /** The closed items' count, which the Closed heading shows until they are loaded, and whether they are. */
  closed: { count: number | null; loaded: boolean };
  actions: AgendaSequenceActions;
  /** The id of an item to unfold and scroll to. */
  focusItem?: string | null;
}): JSX.Element {
  const list = useRef<HTMLDivElement>(null);
  useAgendaOnScreen(shownFor, list);
  const focused = focusItem ? items.find(item => item.id === focusItem) ?? null : null;
  useEffect(() => {
    if (!focused) return;
    fold.reveal(positionGroupKey(focused.position), focused.position !== 'closed');
    fold.reveal(`item:${focused.id}`, false);
    requestAnimationFrame(() => list.current?.querySelector(`[data-agenda-item="${focused.id}"]`)?.scrollIntoView({ block: 'nearest' }));
  }, [focused?.id]);
  const own = useRuleComposer(actions.kind === 'heading' ? actions.ruleTarget : null);
  const composer = actions.kind === 'heading' ? own : actions.composer;
  const groups = new Map<AgendaPosition, ReactNode[]>(AGENDA_POSITIONS.map(position => [position, []]));
  if (composer?.composing) {
    groups.get('rules')!.push(<NewRuleRow key="new-rule" review={review} target={composer.target} onDone={composer.done} />);
  }
  for (const item of items) {
    groups.get(item.position)!.push(
      <ItemRow key={item.id} item={item} review={review} session={session} expanded={fold.expanded(`item:${item.id}`, false)}
        onToggle={() => fold.toggle(`item:${item.id}`, false)} />,
    );
  }
  const closedUnloaded = closed.loaded ? null : closed.count;
  const referenceGroups: ReferenceGroup[] = AGENDA_POSITIONS.map(position => ({
    key: positionGroupKey(position), title: POSITION_TITLES[position], rows: groups.get(position)!,
    foldedByDefault: position === 'closed',
    keepWhenEmpty: (position === 'rules' && actions.kind === 'heading') || (position === 'closed' && (closedUnloaded ?? 0) > 0),
    count: position === 'closed' && closedUnloaded !== null ? closedUnloaded : undefined,
    actions: position === 'rules' && actions.kind === 'heading' && own
      ? <><AddRuleAction composer={own} /><AgendaSendAction review={review} /></> : undefined,
  }));
  return (
    <div className="agenda-sequence" ref={list}>
      <AgendaReviewNotices review={review} />
      <GroupedReferenceList groups={referenceGroups} fold={fold} />
    </div>
  );
}
