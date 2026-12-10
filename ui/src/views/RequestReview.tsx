import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject, lazy, Suspense } from 'react';
import { useRequestReviewDrafts, type RequestReviewFileDraft } from './useRequestReviewDrafts';
import { ChangeFileHeaderActions, HeaderActionsPanel, type ChangeTextFileView } from '../components/ChangeList';
import { narrativeDraftSpan, narrativeHunkPair, type NarrativeHunk, type TextSpan } from '../../../src/feedback/request-narrative';
import type { RequestReviewComment } from '../../../src/feedback/request-review';
import type { ReviewRange, ReviewThreadMutation } from '../../../src/feedback/review-types';
import type { RequestBriefingGroup, RequestChangeReport, DiffFilePair } from '../../../src/contracts';
import { isMarkdownFile } from '../../../src/presentation/markdown-file';
import { DOMAIN_EVENTS } from '../../../src/contracts';
import {
  annotateRequestReview, answerRequestReview, freezeRequestReview, getRequestReview, getRequestReviewComparison, mutateRequestReviewThread, returnRequestReview,
  type RequestReviewProjection, type BriefingResponseValue,
} from '../api';
import { MarkdownDocument, type MarkdownChangePosition, type MarkdownDocumentHandle, type MarkdownSelection, type MarkdownDirectives, type MarkdownRangeDecoration } from '../components/MarkdownDocument';
import {
  DocumentCommentsButton, DocumentCommentsDrawer, DocumentCommentSurface, useDocumentComments,
  type DocumentCommentThread,
} from '../components/shared/DocumentComments';
import { DetailPaneNotice } from '../components/shared/DetailPaneNotice';
import { DocumentChangeStepper } from '../components/shared/DocumentChangeActions';
import { SegmentedControl } from '../components/shared/SegmentedControl';
import { ContextualAction } from '../components/shared/ContextualAction';
import { appTip } from '../components/shared/AppHoverTips';
import type { SignedActions } from '../components/shared/SignedAction';
import { Icon } from '../components/icons/Icon';
import { entityHref } from '../routing';
import { ChoiceDropdown } from '../components/shared/ChoiceDropdown';
import type { DetailPaneHeaderVersions } from '../components/shared/DetailPaneHeader';
import { STATES } from '../components/shared/status';
import { useAnchoredMenu } from '../hooks/useAnchoredMenu';
import { quoteReviewLines } from '../../../src/feedback/review-ranges';
import type { DiffLineRange, PierreLineHandle } from '../components/PierreFileDiff';

export type RequestReviewBinding = RequestReviewProjection['round']['bindings'][number];
type Binding = RequestReviewBinding;
type Selection = ReviewRange & { bindingId: string };
type Navigation = { comment: RequestReviewComment; token: string };

export function useRequestReview(id: string, status: string, updatedAt: unknown, revision: number | null | undefined, canWrite: boolean,
  signed: SignedActions,
  onReject: (id: string, reason: string) => void | Promise<void>,
  onReturned?: (signal: AbortSignal) => Promise<void>,
) {
  const [data, setData] = useState<RequestReviewProjection | null>(null);
  const [navigation, setNavigation] = useState<Navigation | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const comments = useDocumentComments(id);
  const [showSource, setShowSource] = useState(false);
  const [showChanges, setShowChanges] = useState(true);
  const fileDocument = useRef<MarkdownDocumentHandle>(null);
  const request = useRef<AbortController>(undefined);
  const refresh = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const next = await getRequestReview(id, controller.signal);
      if (!controller.signal.aborted) setData(next);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    }
  }, [id]);
  useEffect(() => {
    void refresh().catch(() => undefined);
    return () => request.current?.abort();
  }, [refresh, status, updatedAt, revision]);
  useEffect(() => {
    const onReviewUpdate = (event: Event) => {
      const changed = (event as CustomEvent<{ request_id: string }>).detail.request_id;
      if (changed === id || data?.versions.some(version => version.id === changed)) void refresh().catch(() => undefined);
    };
    window.addEventListener(DOMAIN_EVENTS.REQUEST_REVIEW_UPDATED, onReviewUpdate);
    return () => window.removeEventListener(DOMAIN_EVENTS.REQUEST_REVIEW_UPDATED, onReviewUpdate);
  }, [data?.versions, id, refresh]);
  useEffect(() => {
    if (status !== 'pending') return;
    const recheck = () => { void refresh().catch(() => undefined); };
    window.addEventListener('focus', recheck);
    window.addEventListener(DOMAIN_EVENTS.REPOS_BRANCH_UPDATED, recheck);
    return () => {
      window.removeEventListener('focus', recheck);
      window.removeEventListener(DOMAIN_EVENTS.REPOS_BRANCH_UPDATED, recheck);
    };
  }, [status, refresh]);

  type ComparisonTarget = { kind: 'against' | 'revision'; id: string };
  const [target, setTarget] = useState<ComparisonTarget>();
  const [comparison, setComparison] = useState<{ target: ComparisonTarget; report: RequestChangeReport }>();
  const targetHead = data?.versions.find(version => version.id === target?.id)?.head;
  const displayedHead = data?.versions.find(version => version.id === id)?.head;
  const [comparisonError, setComparisonError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setComparisonError(null);
    if (target && targetHead && (target.kind === 'revision' || displayedHead)) void getRequestReviewComparison(id, target, controller.signal).then(report => {
      if (!controller.signal.aborted) setComparison({ target, report });
    }, error => {
      if (!controller.signal.aborted) setComparisonError(error instanceof Error ? error.message : String(error));
    });
    return () => controller.abort();
  }, [id, target, targetHead, displayedHead]);
  const selectComparison = (next?: ComparisonTarget) => { comments.select(null); setNavigation(null); setTarget(next); };
  const readOnly = Boolean(target);
  const available = status === 'pending' && data?.status === 'pending' && data.precondition.expected_revision !== null && canWrite && !readOnly;
  const threadAvailable = Boolean(canWrite && data?.round.owner.request_id === id && data.status === status
    && data.precondition.expected_revision !== null && (status === 'pending' || status === 'returned') && !readOnly);
  const drafts = useRequestReviewDrafts(id, data, Boolean(available));
  const [activeFile, setActiveFile] = useState<{ path: string; format: 'markdown' | 'lines' } | null>(null);
  const activateFile = useCallback((path: string, format: 'markdown' | 'lines') => {
    setActiveFile(current => current?.path === path && current.format === format ? current : { path, format });
  }, []);
  const clearActiveFile = useCallback((path: string) => {
    setActiveFile(current => current?.path === path ? null : current);
  }, []);
  const activeDraft = available && activeFile ? drafts.forPath(activeFile.path) : null;
  const openReject = () => {
    setRejecting(true);
    setText('');
    setError(null);
  };
  const act = async (action: () => Promise<void>, settled: () => void) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      settled();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      void refresh().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };
  const permission = useRef({ id, data, available, threadAvailable });
  permission.current = { id, data, available, threadAvailable };
  const commentOn = async (selection: Selection, body: string) => {
    const current = permission.current;
    if (current.id !== id || !current.available || !current.data?.round.bindings.some(binding => binding.id === selection.bindingId)) {
      throw new Error('This request can no longer be commented on.');
    }
    const { bindingId, ...range } = selection;
    await annotateRequestReview(id, current.data.precondition, bindingId, { ...range, operation: 'set', kind: 'comment', body });
    await refresh();
  };
  const freeze = async (showCandidate: () => void) => {
    if (!available || !data || drafts.hasConflicts || !drafts.hasEdits) return;
    await act(async () => {
      await freezeRequestReview(id, data, await drafts.flush());
      await refresh();
      if (onReturned) await onReturned(new AbortController().signal);
    }, () => {
      setNavigation(null);
      comments.select(null);
      showCandidate();
    });
  };
  const returnToRequester = () => {
    if (!available || !data) return;
    void act(async () => {
      const draftSnapshot = await drafts.flush();
      const returned = await signed.run(id, 'return', async signal => {
        await returnRequestReview(id, data, '', draftSnapshot, signal);
        return true;
      });
      if (!returned) return;
      setData(old => old && { ...old, status: 'returned' });
      await refresh().catch(() => undefined);
      if (onReturned) void onReturned(new AbortController().signal).catch(() => undefined);
    }, () => undefined);
  };
  const submitReject = () => { void act(async () => { await onReject(id, text); }, () => setRejecting(false)); };
  const remove = async (annotation: RequestReviewComment) => {
    const current = permission.current;
    if (!current.available || !current.data?.active_annotation_event_ids?.includes(annotation.annotation_event_id)) {
      throw new Error('This comment can no longer be deleted.');
    }
    await annotateRequestReview(id, current.data.precondition, annotation.document_binding_id, {
      operation: 'retract', annotation_event_id: annotation.annotation_event_id,
    });
    await refresh();
  };
  const edit = async (annotation: RequestReviewComment, body: string) => {
    const current = permission.current;
    if (!current.available || !current.data?.active_annotation_event_ids?.includes(annotation.annotation_event_id)) {
      throw new Error('This comment can no longer be edited.');
    }
    const edited = await annotateRequestReview(id, current.data.precondition, annotation.document_binding_id, {
      operation: 'edit', annotation_event_id: annotation.annotation_event_id, body,
    });
    await refresh();
    comments.select(edited);
  };
  const changeThread = async (comment: RequestReviewComment, mutation: ReviewThreadMutation) => {
    const current = permission.current;
    if (!current.threadAvailable || !current.data?.annotations.some(note => note.annotation_event_id === comment.annotation_event_id)) {
      throw new Error('This thread can no longer be changed.');
    }
    await mutateRequestReviewThread(id, current.data.precondition, comment.annotation_event_id, mutation);
    await refresh();
  };
  const answerQuestion = (key: string, value: BriefingResponseValue | null) => {
    if (!available || !data || busy) return;
    const question = data.narrative_questions.find(item => item.directive.key === key);
    if (!question || JSON.stringify(question.effective_response?.value ?? null) === JSON.stringify(value)) return;
    const expected = question.effective_response?.response_event_id ?? null;
    if (value === null && expected === null) return;
    void act(async () => {
      await answerRequestReview(id, data, key, value === null
        ? { operation: 'retract', expected_response_event_id: expected! }
        : { operation: 'set', expected_response_event_id: expected, value });
      await refresh();
    }, () => undefined);
  };
  const threads = (data?.annotations ?? []).map((comment): DocumentCommentThread => {
    const draft = data?.status === 'pending' && !!data.active_annotation_event_ids?.includes(comment.annotation_event_id);
    const writable = threadAvailable && comment.annotation_kind === 'comment';
    const resolved = comment.thread.resolved;
    const deletable = draft && available && !comment.thread.events.length;
    return {
      id: comment.annotation_event_id, quote: comment.quote, range: range(comment),
      author: comment.author?.display_name ?? null, provider: providerOf(comment.author), createdAt: comment.created_at,
      body: comment.body ?? '', resolved, draft,
      replies: comment.thread.events.flatMap(event => event.operation === 'reply'
        ? [{ id: event.id, author: event.author?.display_name ?? null, provider: providerOf(event.author),
          createdAt: event.created_at, body: event.body }]
        : []),
      onDelete: deletable ? () => remove(comment) : undefined,
      onEdit: deletable && comment.annotation_kind === 'comment' ? body => edit(comment, body) : undefined,
      onResolve: writable && !resolved ? () => changeThread(comment, { operation: 'resolve' }) : undefined,
      onReopen: writable && resolved ? () => changeThread(comment, { operation: 'reopen' }) : undefined,
      onReply: writable && !resolved ? body => changeThread(comment, { operation: 'reply', body }) : undefined,
    };
  });
  const draftCommentCount = threads.filter(thread => thread.draft).length;
  const openDraftCommentCount = threads.filter(thread => thread.draft && !thread.resolved).length;
  return { data, navigation, setNavigation, comments, threads, draftCommentCount, openDraftCommentCount, available, target, selectComparison, readOnly, drafts,
    comparison: comparison?.target === target ? comparison?.report : undefined, comparisonError,
    openReject, returnToRequester, freeze, busy, error, answerQuestion, commentOn,
    activeDraft, activeFile, activateFile, clearActiveFile,
    showSource, setShowSource, showChanges, setShowChanges, fileDocument,
    clearSelection: () => comments.select(null),
    rejecting, text, setText, submitReject,
    closeReject: () => { if (!busy) { setRejecting(false); setError(null); } },
  };
}

function providerOf(author: RequestReviewComment['author']): 'openai' | 'anthropic' | undefined {
  if (author?.kind !== 'agent') return undefined;
  if (author.slug.startsWith('codex')) return 'openai';
  if (author.slug.startsWith('claude')) return 'anthropic';
  return undefined;
}

export type RequestReviewState = ReturnType<typeof useRequestReview>;

/** Icon links from a changed file to each briefing that presents it. */
export function RequestFileBriefingLinks({ groups, index }: { groups: readonly RequestBriefingGroup[]; index: number }) {
  const briefings = new Map<string, { title: string; groups: string[] }>();
  for (const group of groups) {
    for (const member of group.members) {
      if (!member.file_indexes.includes(index)) continue;
      const briefing = briefings.get(member.briefing_ref) ?? { title: member.title, groups: [] };
      briefing.groups.push(group.name);
      briefings.set(member.briefing_ref, briefing);
    }
  }
  return <>{[...briefings].map(([ref, { title, groups }]) => <a key={ref} className="change-list__control" href={entityHref('briefing', ref)}
    aria-label={`Open briefing ${title}`} {...appTip(`${title} · ${groups.join(', ')}`)}><Icon name="briefing" /></a>)}</>;
}

function range(comment: RequestReviewComment) {
  return comment.anchor.status === 'detached' ? null : { start: comment.anchor.start_offset, end: comment.anchor.end_offset };
}

export function RequestReviewCommentsButton({ review }: { review: RequestReviewState }) {
  return <DocumentCommentsButton controller={review.comments} count={review.threads.filter(thread => !thread.resolved).length} />;
}

export function RequestReviewComments({ review, onNavigate }: {
  review: RequestReviewState;
  onNavigate(comment: RequestReviewComment): void;
}) {
  return <DocumentCommentsDrawer controller={review.comments} threads={review.threads} onNavigate={thread => {
    if (!thread.range) return;
    const annotation = review.data?.annotations.find(comment => comment.annotation_event_id === thread.id);
    if (annotation) onNavigate(annotation);
  }} />;
}

export function requestReviewDocumentThreads(review: RequestReviewState, binding: Binding | undefined, span?: TextSpan): DocumentCommentThread[] {
  if (!binding) return [];
  const ids = new Set(review.data?.annotations.filter(note => note.document_binding_id === binding.id).map(note => note.annotation_event_id));
  return review.threads.flatMap(thread => {
    const anchor = thread.range;
    if (!anchor || !ids.has(thread.id)) return [];
    const start = span ? Math.max(anchor.start, span.start) - span.start : anchor.start;
    const end = span ? Math.min(anchor.end, span.end) - span.start : anchor.end;
    return end > start ? [{ ...thread, range: { start, end } }] : [];
  });
}

export function requestReviewMarkdownMarks(review: RequestReviewState, binding?: Binding, span?: TextSpan): MarkdownRangeDecoration[] {
  return requestReviewDocumentThreads(review, binding, span).flatMap(thread => !thread.resolved && thread.range
    ? [{ ...thread.range, id: thread.id, className: 'review-range' }] : []);
}

export function RequestReviewMarkdown({
  review, binding, value, comparison, operatorComparison, label, wholeFile, directives, previewPolicy,
  span, onEdit, draft, headerControls, changeNavigation, embedded = [], readingMeasure,
}: {
  review: RequestReviewState;
  binding?: Binding;
  value: string;
  comparison?: string;
  operatorComparison?: string;
  label: string;
  wholeFile?: boolean;
  directives?: MarkdownDirectives;
  previewPolicy?: Parameters<typeof MarkdownDocument>[0]['previewPolicy'];
  span?: TextSpan;
  onEdit?: (range: MarkdownSelection) => void;
  draft?: Pick<RequestReviewFileDraft, 'source' | 'writable' | 'change'>;
  headerControls?: boolean;
  changeNavigation?: boolean;
  embedded?: readonly TextSpan[];
  readingMeasure?: Parameters<typeof DocumentCommentSurface>[0]['readingMeasure'];
}) {
  const localDocument = useRef<MarkdownDocumentHandle>(null);
  const document = headerControls ? review.fileDocument : localDocument;
  const container = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<MarkdownSelection | null>(null);
  const editSelection = useRef<MarkdownSelection>(undefined);
  useLayoutEffect(() => {
    if (!draft?.writable || !editSelection.current) return;
    const selection = editSelection.current;
    const frame = requestAnimationFrame(() => {
      document.current?.select(selection);
      editSelection.current = undefined;
    });
    return () => cancelAnimationFrame(frame);
  }, [draft?.writable, document]);
  const target = review.navigation;
  useLayoutEffect(() => {
    if (!target || !binding || target.comment.document_binding_id !== binding.id) return;
    const anchor = range(target.comment);
    if (!anchor || span && (anchor.start < span.start || anchor.end > span.end)) return;
    review.comments.select(target.comment.annotation_event_id);
    container.current?.scrollIntoView({ block: 'nearest' });
    document.current?.reveal({ start: anchor.start - (span?.start ?? 0), end: anchor.end - (span?.start ?? 0) });
  }, [target?.token, binding?.id, span?.start, span?.end]);
  const selection = !draft && binding && selected?.quote && value.slice(selected.start, selected.end) === selected.quote ? {
    range: selected,
    onEdit: onEdit ? () => { editSelection.current = selected; onEdit(selected); } : undefined,
    onComment: review.available && !review.readOnly ? (body: string) => review.commentOn({
      bindingId: binding.id, start_offset: selected.start + (span?.start ?? 0), end_offset: selected.end + (span?.start ?? 0),
      quote: selected.quote,
    }, body).then(() => setSelected(null)) : undefined,
  } : null;
  const [position, setPosition] = useState<MarkdownChangePosition>({ index: 0, total: 0 });
  const threads = requestReviewDocumentThreads(review, binding, span).filter(thread => !embedded.some(item =>
    thread.range && thread.range.start >= item.start && thread.range.end <= item.end));
  const contents = <MarkdownDocument value={draft?.source ?? value} comparison={review.showChanges ? comparison : undefined}
    operatorComparison={review.showChanges ? operatorComparison ?? (draft ? value : undefined) : undefined}
    showSource={review.showSource} onChangePosition={changeNavigation ? setPosition : undefined}
    comparisonLayout={wholeFile ? 'full-document' : undefined} readOnly={!draft?.writable} ariaLabel={label}
    directives={directives} previewPolicy={previewPolicy} documentRef={document}
    decorations={draft ? undefined : requestReviewMarkdownMarks(review, binding, span)} onChange={draft?.change}
    onDecorationClick={review.comments.select} onSelectionChange={setSelected} />;
  return <div ref={container}>{changeNavigation && <ChangeFileHeaderActions>
    <DocumentChangeStepper position={position} onStep={direction => document.current?.moveChange(direction)} />
  </ChangeFileHeaderActions>}{binding ? <DocumentCommentSurface controller={review.comments} selection={selection}
    threads={draft ? [] : threads} documentRef={document} drawer={false} readingMeasure={readingMeasure}
    navigationKey={`request.${binding.id}.${span?.start ?? 0}`}>{contents}</DocumentCommentSurface> : contents}</div>;
}

type MarkdownSide = 'before' | 'after';
const markdownSides = [{ value: 'before', label: 'Before' }, { value: 'after', label: 'After' }] as const;

function RequestReviewMarkdownChange({ review, pair, index, wholeFile, onEdit, draft, headerControls, side, onSideChange }: {
  review: RequestReviewState;
  pair: Extract<DiffFilePair, { kind: 'text' }>;
  index: number;
  wholeFile: boolean;
  onEdit?: (range: MarkdownSelection) => void;
  draft?: RequestReviewFileDraft;
  headerControls?: boolean;
  side: MarkdownSide;
  onSideChange: (side: MarkdownSide) => void;
}) {
  const target = review.readOnly ? null : review.navigation?.comment.source;
  const targetSide = target?.kind === 'request_file' && target.file_index === index ? target.side : undefined;
  const active = targetSide ?? side;
  const binding = review.readOnly ? undefined : review.data?.round.bindings.find(item => item.source.kind === 'request_file'
    && item.source.file_index === index && item.source.side === active);
  return <>
    {!draft && <ChangeFileHeaderActions lead><SegmentedControl label="Markdown side" options={markdownSides} value={active}
      size="compact" onChange={which => { onSideChange(which); review.setNavigation(null); }} /></ChangeFileHeaderActions>}
    <RequestReviewMarkdown key={active} review={review} binding={binding} value={pair[active].contents} onEdit={active === 'after' ? onEdit : undefined}
      comparison={active === 'after' ? pair.before.contents : undefined}
      operatorComparison={active === 'after' ? pair.operator_baseline : undefined} headerControls={headerControls}
      draft={active === 'after' ? draft : undefined} wholeFile={wholeFile} changeNavigation
      label={`${pair[active].name} ${active}`} />
  </>;
}

export function requestReviewComparisonChoices(review: RequestReviewState, id: string) {
  const versions = review.data?.versions ?? [];
  const selected = versions.find(version => version.id === id);
  return [{ value: '', label: 'Protected base' }, ...versions.flatMap((version, index) =>
    version.id !== id && (version.head && selected?.head || version.description !== selected?.description)
      ? [{ value: version.id, label: `Revision ${index + 1}` }] : [])];
}

/** The request's revisions for the header's version selector, when it has more than one. */
export function requestReviewVersions(review: RequestReviewState, id: string, onSelect: (id: string) => void, openDiff: () => void): DetailPaneHeaderVersions | undefined {
  const versions = review.data?.versions;
  if (!versions || versions.length < 2) return undefined;
  return {
    label: 'Request revision',
    selected: review.target?.kind === 'revision' ? review.target.id : id,
    items: versions.map((version, index) => ({
      id: version.id, number: index + 1, label: version.short_id, state: STATES.request[version.status],
      ref: { kind: 'request', id: `${version.short_id}${version.id.includes('@') ? version.id.slice(version.id.indexOf('@')) : ''}` },
    })),
    onSelect: revision => {
      if (revision.includes('@')) {
        review.selectComparison({ kind: 'revision', id: revision });
        openDiff();
      } else if (revision === id) review.selectComparison();
      else onSelect(revision);
    },
  };
}

/** Which revision the selected one is compared against, shown on its trigger as `base` or `r{n}`. */
export function RequestReviewComparison({ review, id, openDiff }: { review: RequestReviewState; id: string; openDiff: () => void }) {
  const value = review.target?.kind === 'revision' ? review.target.id : id;
  const against = review.target?.kind === 'against' ? review.target.id : '';
  const againstIndex = (review.data?.versions ?? []).findIndex(version => version.id === against);
  return <ChoiceDropdown label="Compare revisions" prompt="Compare revisions" value={against}
    triggerText={againstIndex < 0 ? 'base' : `r${againstIndex + 1}`}
    placement="bottom-end" choices={requestReviewComparisonChoices(review, value)} disabled={review.target?.kind === 'revision'}
    onChange={against => {
      review.selectComparison(against ? { kind: 'against', id: against } : undefined);
      if (against) openDiff();
    }} />;
}

export function RequestReviewRejectComposer({ review, anchor }: { review: RequestReviewState; anchor: RefObject<HTMLButtonElement | null> }) {
  const menuRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const style = useAnchoredMenu({ open: review.rejecting, anchorRef: anchor, menuRef, focusRef: inputRef, onDismiss: review.closeReject });
  if (!review.rejecting) return null;
  return <form ref={menuRef} className="request-review__dialog sidebar-search-filter__panel sidebar-search-filter__panel--popover app-anchored-menu"
    aria-label="Reject request"
    popover="manual" style={style} onSubmit={event => { event.preventDefault(); review.submitReject(); }}>
    <textarea ref={inputRef} className="app-multiline-input" aria-label="Reason (optional)" placeholder="Reason (optional)" value={review.text}
      onChange={event => review.setText(event.currentTarget.value)} />
    {review.error && <DetailPaneNotice severity="error" density="compact">{review.error}</DetailPaneNotice>}
    <button type="submit" className="btn btn--danger btn--sm" disabled={review.busy}>Reject</button>
  </form>;
}

const PierreDraftDiff = lazy(() => import('../components/PierreFileDiff').then(module => ({ default: module.PierreFileDiff })));
type TextPair = Extract<DiffFilePair, { kind: 'text' }>;

function PierreReviewDraft({ draft, pair, view, editable }: {
  draft: RequestReviewFileDraft; pair: TextPair; view: ChangeTextFileView; editable: boolean;
}) {
  const [working] = useState(() => ({ ...pair.after, contents: draft.source }));
  const [input] = useState(() => editable ? { kind: 'file' as const, file: working }
    : { kind: 'contents' as const, before: pair.after, after: working });
  return <div inert={editable && !draft.writable}>
    <Suspense fallback={null}>
      <PierreDraftDiff input={input} mode={view.mode} wrap={view.wrap} wholeFile
        ariaLabel={`Review draft for ${draft.path}`} onEditChange={editable ? draft.change : undefined} />
    </Suspense>
  </div>;
}

function RequestReviewDraftControls({ draft, available }: {
  draft: RequestReviewFileDraft; available: boolean;
}) {
  const editLabel = draft.editing ? 'Close review editor' : 'Edit proposed text';
  const revertLabel = draft.mergeConflict === 'detached' ? 'Discard draft' : 'Revert to proposed text';
  return <>
    <ChangeFileHeaderActions><div className="request-review__side" role="group" aria-label={`Draft actions for ${draft.path}`}>
      {available && draft.mergeConflict !== 'detached' && <ContextualAction aria-label={editLabel} {...appTip(editLabel)}
        aria-pressed={draft.editing} disabled={draft.busy} onClick={draft.toggle}>
        <Icon name={draft.editing ? 'markRead' : 'toolEdit'} />
      </ContextualAction>}
      {available && draft.edited && <ContextualAction aria-label={revertLabel} {...appTip(revertLabel)}
        disabled={draft.busy || draft.writeConflict} onClick={draft.revert}>
        <Icon name="history" />
      </ContextualAction>}
      {draft.mergeConflict === 'overlap' && available && <button type="button" className="btn"
        disabled={draft.busy || draft.writeConflict} onClick={draft.resolve}>Resolve conflict</button>}
    </div></ChangeFileHeaderActions>
    {draft.mergeConflict && <DetailPaneNotice density="compact" severity="info">
      <Icon name="warning" /> {draft.mergeConflict === 'detached' ? 'Detached review draft' : 'Review draft conflict'}
    </DetailPaneNotice>}
    {draft.error && <DetailPaneNotice density="compact" severity="error" title={draft.path}
      actions={draft.writeConflict && available ? <div className="request-review__side">
        <button type="button" className="btn" onClick={draft.acceptRemote}>Use saved draft</button>
        <button type="button" className="btn" onClick={draft.keepLocal}>Keep local draft</button>
      </div> : null}>
      {draft.error}
    </DetailPaneNotice>}
  </>;
}

function RequestReviewLineDiff({ review, pair, shown, index, view, section }: {
  review: RequestReviewState; pair: TextPair; shown: TextPair; index: number;
  view: Omit<ChangeTextFileView, 'defaultContent'>;
  section?: NarrativeHunk;
}) {
  const lineRef = useRef<PierreLineHandle>(null);
  const [pending, setPending] = useState<{ range: DiffLineRange; bindingId: string; quote: string }>();
  const input = useMemo(() => ({ ...shown, kind: 'contents' as const }), [shown]);
  const bindings = review.data?.round.bindings.filter(binding => binding.source.kind === 'request_file'
    && binding.source.file_index === index && binding.source.format === 'lines') ?? [];
  const offset = (side: DiffLineRange['side']) => section ? pair[side].contents.slice(0, section[side].start).split('\n').length - 1 : 0;
  const sideFor = (id: string) => {
    const source = review.data?.annotations.find(note => note.annotation_event_id === id)?.source;
    return source?.kind === 'request_file' ? source.side : undefined;
  };
  const threads = bindings.flatMap(binding => requestReviewDocumentThreads(review, binding)).flatMap(thread => {
    const side = sideFor(thread.id);
    if (!side || !thread.range) return [];
    const start = Math.max(0, thread.range.start - offset(side));
    const end = Math.min(shown[side].contents.split('\n').length, thread.range.end - offset(side));
    return end > start ? [{ ...thread, range: { start, end } }] : [];
  });
  const lines = threads.flatMap(thread => !thread.resolved && thread.range ? [{
    id: thread.id, active: thread.id === review.comments.selected || thread.id === review.comments.hovered, side: sideFor(thread.id)!,
    startLine: thread.range.start + 1, endLine: thread.range.end,
  }] : []);
  const gutterSelection = useMemo(() => pending && ({
    range: { start: pending.range.startLine - 1, end: pending.range.endLine },
    send: (body: string) => review.commentOn({
      bindingId: pending.bindingId,
      start_offset: pending.range.startLine - 1 + offset(pending.range.side),
      end_offset: pending.range.endLine + offset(pending.range.side),
      quote: pending.quote,
    }, body),
  }), [pending]);
  const target = review.navigation && lines.find(line => line.id === review.navigation?.comment.annotation_event_id);
  return <DocumentCommentSurface controller={review.comments} threads={threads} selection={null} drawer={false}
    gutterSelection={gutterSelection} readingMeasure="document"
    position={(range, id) => {
      const side = id ? sideFor(id) : pending?.range.side;
      return side ? lineRef.current?.bounds({ side, startLine: range.start + 1, endLine: range.end }) ?? null : null;
    }}>
    <Suspense fallback={null}><PierreDraftDiff input={input} mode={view.mode} wrap={view.wrap} wholeFile={view.wholeFile}
      ariaLabel={shown.after.name} lineRef={lineRef}
      lineTarget={target && review.navigation ? { ...target, token: review.navigation.token } : undefined}
      lineReview={{
        lines, onHover: review.comments.hover, onOpen: review.comments.select,
        onComment: review.available && !review.readOnly ? selected => {
          const binding = bindings.find(item => item.source.kind === 'request_file' && item.source.side === selected.side);
          const quote = quoteReviewLines(shown[selected.side].contents, selected.startLine - 1, selected.endLine);
          if (binding && quote) setPending({ range: selected, bindingId: binding.id, quote });
        } : undefined,
      }} /></Suspense>
  </DocumentCommentSurface>;
}

export function RequestReviewTextFile({ review, pair, index, view, section, headerControls }: {
  review: RequestReviewState; pair: TextPair; index: number;
  view: Omit<ChangeTextFileView, 'defaultContent'> & { defaultContent?: ReactNode };
  section?: NarrativeHunk;
  headerControls?: boolean;
}) {
  const [side, setSide] = useState<MarkdownSide>('after');
  const shown = useMemo(() => section ? narrativeHunkPair(pair, section) : pair, [pair, section?.after.start, section?.after.end, section?.before.start, section?.before.end]);
  const { binding, markdown, fileDraft, toggleEditing } = fileDraftEditor(review, pair, index);
  const path = fileDraft?.path;
  useLayoutEffect(() => {
    if (!headerControls || !path) return;
    review.activateFile(path, markdown ? 'markdown' : 'lines');
    return () => review.clearActiveFile(path);
  }, [headerControls, path, markdown, review.activateFile, review.clearActiveFile]);
  const openTextEdit = toggleEditing && (() => {
    setSide('after');
    toggleEditing();
  });
  const span = fileDraft && section && narrativeDraftSpan(pair.after.contents, fileDraft.source, section.after);
  const draft = fileDraft && (span ? { ...fileDraft, source: fileDraft.source.slice(span.start, span.end),
    change: (source: string) => fileDraft.change(fileDraft.source.slice(0, span.start) + source + fileDraft.source.slice(span.end)) } : fileDraft);
  const target = review.navigation?.comment.source;
  const jump = target?.kind === 'request_file' && target.file_index === index;
  const editing = draft?.editing && !jump && (!section || span) ? draft : undefined;
  const pinned = markdown
    ? section ? <RequestReviewMarkdown review={review} binding={binding} value={shown.after.contents}
      comparison={shown.before.contents} label={pair.after.name}
      span={section.after} wholeFile onEdit={openTextEdit} draft={editing} />
      : <RequestReviewMarkdownChange review={review} pair={pair} index={index} wholeFile={view.wholeFile} onEdit={openTextEdit}
        headerControls={headerControls} draft={editing} side={side} onSideChange={setSide} />
    : review.readOnly ? view.defaultContent
      : <RequestReviewLineDiff review={review} pair={pair} shown={shown} index={index} view={view} section={section} />;
  const content = editing && !markdown ? <>
    {section && pinned}
    <PierreReviewDraft key={`${editing.externalVersion}:${Boolean(review.available)}`}
      editable={Boolean(review.available)} draft={editing} pair={shown} view={{ ...view, defaultContent: null }} />
  </> : pinned;
  if (!draft || section) return content;
  return <>
    <RequestReviewDraftControls draft={{ ...draft, toggle: openTextEdit ?? draft.toggle }} available={Boolean(review.available)} />
    {content}
  </>;
}

/** A file's review draft, and the action that opens or closes its editor. */
function fileDraftEditor(review: RequestReviewState, pair: TextPair, index: number) {
  const binding = review.data?.round.bindings.find(({ source }) => source.kind === 'request_file' && source.file_index === index && source.side === 'after');
  const markdown = binding?.source.kind === 'request_file' ? binding.source.format === 'markdown' : isMarkdownFile(pair.after.name);
  const fileDraft = !review.readOnly ? review.drafts.forFile(index, pair) : null;
  const toggleEditing = fileDraft && review.available ? () => {
    review.setNavigation(null);
    review.clearSelection();
    review.activateFile(fileDraft.path, markdown ? 'markdown' : 'lines');
    fileDraft.toggle();
  } : undefined;
  return { binding, markdown, fileDraft, toggleEditing };
}

/**
 * The draft actions of a file shown as `sections`, once for all of them: a box of narrative hunks has one header.
 * They appear when the draft maps onto at least one section, since only those sections can be edited.
 */
export function RequestReviewSectionDraftControls({ review, pair, index, sections }: {
  review: RequestReviewState; pair: TextPair; index: number; sections: readonly NarrativeHunk[];
}) {
  const { fileDraft, toggleEditing } = fileDraftEditor(review, pair, index);
  if (!fileDraft || !sections.some(section => narrativeDraftSpan(pair.after.contents, fileDraft.source, section.after))) return null;
  return <RequestReviewDraftControls draft={{ ...fileDraft, toggle: toggleEditing ?? fileDraft.toggle }} available={Boolean(review.available)} />;
}

function DetachedDraft({ draft, available }: { draft: RequestReviewFileDraft; available: boolean }) {
  const [expanded, setExpanded] = useState(true);
  return <HeaderActionsPanel title={draft.path} expanded={expanded} onExpandedChange={setExpanded}>
    <RequestReviewDraftControls draft={draft} available={available} />
    <pre className="request-review__detached-draft">{draft.source}</pre>
  </HeaderActionsPanel>;
}

export function RequestReviewDetachedDrafts({ review }: { review: RequestReviewState }) {
  return <>{review.drafts.detached.map(draft => <DetachedDraft key={draft.path} draft={draft} available={Boolean(review.available)} />)}</>;
}
