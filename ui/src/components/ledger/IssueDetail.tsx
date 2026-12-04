import { Icon } from '../icons/Icon';
import { type DragEvent as ReactDragEvent, type FormEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { formatAbsoluteTime, formatRelativeTime } from '../../lib/format';
import { renderInlineMarkdown } from '../../lib/markdown';
import { isApiErrorStatus } from '../../api';
import { navigateTo, viewHref } from '../../routing';
import { interfaceNoteAttachment, interfaceNotePagePath, MANDIBLE_INTERFACE_NOTES_APP, type InterfaceNote } from '../../../../src/interface-notes/contract';
import { setLoadedIssue, useInterfaceNotes } from '../../annotation/interfaceNotesStore';
import { revealToolbarPins } from '../../annotation/toolbarView';
import type { ChatAttachment } from '../../../../src/conversation-control/attachments';
import { artifactAttachmentContentUrl } from '../../chat/attachmentApi';
import { AttachmentPill, AttachmentPillRow, AttachmentPreviewModal } from '../shared/AttachmentPill';
import { DetailPaneNotice } from '../shared/DetailPaneNotice';
import { Composer } from '../shared/Composer';
import { appTip } from '../shared/AppHoverTips';
import type {
  IssueCommentInput,
  LedgerIssueDetailRequest,
  LedgerIssueDetailProjection,
  LedgerIssueDetailRelationship,
  LedgerIssueSummaryRef,
  LedgerIssueTimelineEntry,
} from '../../api';
import { AgentDispatchDialog } from '../agent-dispatch/AgentDispatchDialog';
import { LedgerRenderedBody } from './LedgerRenderedBody';
import { IssueFooter } from './IssueFooter';
import {
  clearCommentDraft, commentWithAttachments, getCommentDraft, importCommentAttachments, removeCommentDraftAttachment,
  setCommentDraftText, useCommentDraft, type IssueCommentAttachment,
} from './issueCommentDraft';
import {
  command as catalogueCommand, unless, useRegisterCommands, type CatalogueCommand, type CommandMenuEntry, type RegistryCommand,
} from '../../commands';
import type { CatalogueId } from '../../command-catalogue';
import { AttributionIdentity } from '../shared/DetailHeaderIdentity';
import { DetailPaneHeader } from '../shared/DetailPaneHeader';
import { DetailPaneModal } from '../shared/DetailPaneModal';
import { DetailPaneReadingColumn, DetailPaneShell, type DetailPanePresentation } from '../shared/DetailPaneShell';
import { CollapsiblePanel } from '../shared/CollapsiblePanel';
import { issueState, STATES } from '../shared/status';
import {
  LEDGER_ISSUE_RESOLUTIONS,
  type LedgerIssueResolution,
} from '../../types/issues';

const LEDGER_TIME_OPTIONS = { zeroIsEmpty: true } as const;

type EntityType = 'issue' | 'session' | 'request' | 'conversation';
const ISSUE_DETAIL_SCROLL_OWNER_SELECTORS = [
  '.issues-detail',
  '.graph-detail-pane',
  '.space-canvas__inspector',
  '.ledger-issue-detail',
];
type RenderTimelineEntry =
  | LedgerIssueTimelineEntry
  | {
      id: string;
      kind: 'request';
      mandibleRequest: LedgerIssueDetailRequest;
      created_at: number;
    };

type WorkNotesDraft = {
  draft: string;
  baseRevision: string | null;
};

// Keep the component's historical export name while sourcing the values from
// the browser-safe canonical issue contract.
const LEDGER_ISSUE_CLOSE_RESOLUTIONS = LEDGER_ISSUE_RESOLUTIONS;
export type LedgerIssueCloseResolution = LedgerIssueResolution;

/**
 * Umbrella 96c5090: `parent_child` relationship edges are the only source of
 * truth for umbrella membership, so an umbrella's children arrive in the detail
 * projection as ordinary outgoing relationships. Split them out so the pane can
 * answer "what does this umbrella own?" at a glance without listing the same
 * issue twice.
 *
 * Matched on `relationship_type` because that is the field the UI projection
 * type carries and the field the existing relationship list already reads; the
 * daemon writes the same value into both `relationship_type` and `link_type`
 * (`src/ledger/issue-detail.ts`).
 *
 * An edge whose `related_issue` did not resolve has no id, title, or status to
 * put in a shelf row, so it stays in Relationships, where the existing list
 * renders it as "missing issue". A broken edge stays visible rather than
 * vanishing into a shelf that cannot describe it.
 */
type UmbrellaChildRelationship = LedgerIssueDetailRelationship & {
  related_issue: LedgerIssueSummaryRef;
};

function isUmbrellaChild(
  relationship: LedgerIssueDetailRelationship,
): relationship is UmbrellaChildRelationship {
  return (
    relationship.direction === 'outgoing' &&
    relationship.relationship_type === 'parent_child' &&
    relationship.related_issue !== null
  );
}

export function partitionUmbrellaChildren(detail: LedgerIssueDetailProjection): {
  children: UmbrellaChildRelationship[];
  rest: LedgerIssueDetailRelationship[];
} {
  const children: UmbrellaChildRelationship[] = [];
  const rest: LedgerIssueDetailRelationship[] = [];
  for (const relationship of detail.relationships) {
    if (isUmbrellaChild(relationship)) children.push(relationship);
    else rest.push(relationship);
  }
  return { children, rest };
}

type LedgerIssueDetailProps = {
  detail: LedgerIssueDetailProjection;
  compact?: boolean;
  /** 'frame' puts the entity header in the window's top bar; for the view's own detail pane. */
  headerPlacement?: 'pane' | 'frame';
  presentation?: DetailPanePresentation;
  hydrating?: boolean;
  fullLoadFailed?: boolean;
  actionInFlight?: boolean;
  onAddComment?: (comment: IssueCommentInput) => Promise<void> | void;
  onUpdateWorkNotes?: (body: string, expectedRevision: string | null) => Promise<void> | void;
  onSetStatus?: (status: 'open' | 'closed', resolution?: LedgerIssueCloseResolution) => Promise<void> | void;
  onStartAgent?: () => Promise<void> | void;
  onOpenEntity?: (type: EntityType, id: string, repoId?: string) => void;
  onShowChildren?: (issue: LedgerIssueDetailProjection) => void;
  // Add-to-Space affordance (umbrella de56ffa, child 08c312a). When provided,
  // the issue-actions menu surfaces an "Add to Space" item even on otherwise
  // read-only panes — hence it is part of the `hasIssueActions` gate below, not
  // just a menu addition. The host wires the actual Space picker (it owns the
  // project scope + ref); IssueDetail only renders the entry point so the
  // graph/issue surfaces stay pickers rather than Space editors.
  onAddToSpace?: () => void;
  /** Removes a filed interface note from the comment that carries it; without it, note pills have no remove control. */
  onRemoveNote?: (noteId: string, commentId: string) => Promise<void>;
};

type NotePreview = { note: InterfaceNote; ordinal: number };

export function LedgerIssueDetail({
  detail,
  compact = false,
  presentation = 'main',
  headerPlacement = 'pane',
  hydrating = false,
  fullLoadFailed = false,
  actionInFlight = false,
  onAddComment,
  onUpdateWorkNotes,
  onSetStatus,
  onStartAgent,
  onOpenEntity,
  onShowChildren,
  onAddToSpace,
  onRemoveNote,
}: LedgerIssueDetailProps): JSX.Element {
  const commentDraft = useCommentDraft(detail.id);
  const commentText = commentDraft.text;
  const [attachmentImports, setAttachmentImports] = useState(0);
  const [commentAttachmentPreview, setCommentAttachmentPreview] = useState<ChatAttachment | null>(null);
  const [commentSaveError, setCommentSaveError] = useState<string | null>(null);
  const [workNotesDraft, setWorkNotesDraft] = useState(detail.work_notes ?? '');
  const [editingWorkNotes, setEditingWorkNotes] = useState(false);
  const [workNotesEditorIssueId, setWorkNotesEditorIssueId] = useState(detail.id);
  const [workNotesBaseRevision, setWorkNotesBaseRevision] = useState<string | null>(detail.work_notes_revision ?? null);
  const [workNotesSaveError, setWorkNotesSaveError] = useState<string | null>(null);
  const [workNotesConflict, setWorkNotesConflict] = useState(false);
  const [workNotesOpen, setWorkNotesOpen] = useState(false);
  const [requestEvidenceOpen, setRequestEvidenceOpen] = useState(false);
  const [remainderExpanded, setRemainderExpanded] = useState(true);
  // Launch-agent (issue ce83a84) is confirm-first: this flag only opens the
  // confirmation dialog, which previews the exact prompt before anything is
  // written or spawned. Distinct from `onStartAgent`, which is the
  // session-manager work-unit path.
  const [launchAgentOpen, setLaunchAgentOpen] = useState(false);
  const [localBusy, setLocalBusy] = useState(false);
  const [notePreview, setNotePreview] = useState<NotePreview | null>(null);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [removingNotes, setRemovingNotes] = useState<ReadonlySet<string>>(new Set());
  const { loadedIssue } = useInterfaceNotes();
  const headerRef = useRef<HTMLElement>(null);
  const commentInputRef = useRef<HTMLTextAreaElement>(null);
  const [revealAfter, setRevealAfter] = useState<ReadonlySet<string> | null>(null);
  const workNotesDetailIdRef = useRef(detail.id);
  const workNotesDraftsRef = useRef(new Map<string, WorkNotesDraft>());
  workNotesDetailIdRef.current = detail.id;
  const busy = actionInFlight || localBusy;
  const resolvingRequest = detail.requests.find((mandibleRequest) =>
    (mandibleRequest.link_type === 'resolves' || mandibleRequest.link_type === 'fixed_by') &&
    (mandibleRequest.status === 'completed' || mandibleRequest.status === 'approved' || mandibleRequest.status === 'executing')
  );
  const liveSession = detail.sessions.find((session) => session.liveness === 'live') ?? null;
  const timeline = detail.timeline ?? fallbackTimeline(detail);
  const displayLabels = detail.labels;
  const { children: umbrellaChildren, rest: otherRelationships } = partitionUmbrellaChildren(detail);
  const editingCurrentIssue = editingWorkNotes && workNotesEditorIssueId === detail.id;
  const hasIssueWorkNotes = typeof detail.work_notes === 'string' && (Boolean(onUpdateWorkNotes) || Boolean(detail.work_notes));
  const timelineEntries = buildTimelineEntries(timeline, detail.requests);
  const isInitialDetail = detail.detail_stage === 'initial';
  const projectRef = issueProjectRef(detail);
  const issueRef = `${projectRef}/${detail.display_id}`;
  const issueNotes = detail.comments.flatMap((comment) => comment.notes);
  // Pins are shown only on Mandible's own pages; notes made on another app are previewed and removed here.
  const pinnableNotes = issueNotes.filter((note) => note.app === MANDIBLE_INTERFACE_NOTES_APP);
  const pinsLoaded = loadedIssue?.id === issueRef;
  const showPins = async (note: InterfaceNote) => {
    setNotePreview(null);
    setNoteError(null);
    const result = await setLoadedIssue(issueRef);
    if (!result.ok) {
      setNoteError(result.error);
      return;
    }
    navigateTo(interfaceNotePagePath(note));
    revealToolbarPins();
  };
  const hidePins = async () => {
    setNoteError(null);
    const result = await setLoadedIssue(null);
    if (!result.ok) setNoteError(result.error);
  };
  const removeNote = onRemoveNote ? async (note: InterfaceNote, commentId: string) => {
    setNoteError(null);
    setRemovingNotes((current) => new Set(current).add(note.id));
    try {
      await onRemoveNote(note.id, commentId);
    } catch (error) {
      setNoteError(error instanceof Error ? error.message : String(error));
    } finally {
      setRemovingNotes((current) => {
        const next = new Set(current);
        next.delete(note.id);
        return next;
      });
    }
  } : undefined;

  useEffect(() => {
    setCommentSaveError(null);
    setWorkNotesOpen(false);
    setNotePreview(null);
    setNoteError(null);
  }, [detail.id]);

  useEffect(() => {
    if (workNotesEditorIssueId !== detail.id) {
      if (editingWorkNotes) {
        workNotesDraftsRef.current.set(workNotesEditorIssueId, {
          draft: workNotesDraft,
          baseRevision: workNotesBaseRevision,
        });
      }
      const savedDraft = workNotesDraftsRef.current.get(detail.id);
      setWorkNotesEditorIssueId(detail.id);
      setWorkNotesDraft(savedDraft?.draft ?? detail.work_notes ?? '');
      setWorkNotesBaseRevision(savedDraft ? savedDraft.baseRevision : detail.work_notes_revision ?? null);
      setWorkNotesSaveError(null);
      setWorkNotesConflict(false);
      setEditingWorkNotes(Boolean(savedDraft));
      return;
    }
    if (editingWorkNotes) return;
    setWorkNotesDraft(detail.work_notes ?? '');
    setWorkNotesBaseRevision(detail.work_notes_revision ?? null);
    setWorkNotesSaveError(null);
    setWorkNotesConflict(false);
  }, [detail.id, detail.work_notes, detail.work_notes_revision, editingWorkNotes, workNotesEditorIssueId]);

  useEffect(() => {
    if (!revealAfter) return;
    const added = detail.comments.filter((comment) => !revealAfter.has(comment.id)).at(-1);
    if (!added) return;
    setRevealAfter(null);
    document.getElementById(`comment-${added.id}`)?.scrollIntoView({ block: 'nearest' });
  }, [revealAfter, detail.comments]);

  const commentSendable = Boolean(commentText.trim() || commentDraft.attachments.length);
  const importCommentFiles = (files: FileList | File[]) => {
    const batch = Array.from(files);
    if (!batch.length) return;
    const importIssueId = detail.id;
    setCommentSaveError(null);
    setAttachmentImports((count) => count + 1);
    void importCommentAttachments(importIssueId, batch)
      .catch((error: unknown) => {
        if (workNotesDetailIdRef.current === importIssueId) setCommentSaveError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setAttachmentImports((count) => count - 1));
  };
  const handleCommentFileDragOver = (event: ReactDragEvent<HTMLElement>) => {
    if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
  };
  const handleCommentFileDrop = (event: ReactDragEvent<HTMLElement>) => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.stopPropagation();
    importCommentFiles(event.dataTransfer.files);
  };

  const submitComment = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!onAddComment || !commentSendable || busy || attachmentImports) return;
    const saveIssueId = detail.id;
    const submitted = getCommentDraft(saveIssueId);
    const knownComments = new Set(detail.comments.map((comment) => comment.id));
    setCommentSaveError(null);
    setLocalBusy(true);
    try {
      await onAddComment({ body: submitted.text.trim(), attachments: submitted.attachments.map((attachment) => attachment.file.id) });
      if (getCommentDraft(saveIssueId) === submitted) clearCommentDraft(saveIssueId);
      if (workNotesDetailIdRef.current !== saveIssueId) return;
      commentInputRef.current?.blur();
      setRevealAfter(knownComments);
    } catch (error) {
      if (workNotesDetailIdRef.current === saveIssueId) setCommentSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setLocalBusy(false);
    }
  };

  const submitWorkNotes = async () => {
    if (!onUpdateWorkNotes || busy || !editingCurrentIssue) return;
    const saveIssueId = detail.id;
    const saveDraft = workNotesDraft;
    const saveBaseRevision = workNotesBaseRevision;
    setLocalBusy(true);
    try {
      await onUpdateWorkNotes(saveDraft, saveBaseRevision);
      if (workNotesDetailIdRef.current === saveIssueId) {
        workNotesDraftsRef.current.delete(saveIssueId);
        setWorkNotesSaveError(null);
        setWorkNotesConflict(false);
        setEditingWorkNotes(false);
      }
    } catch (error) {
      if (workNotesDetailIdRef.current !== saveIssueId) return;
      if (isApiErrorStatus(error, 409)) {
        setWorkNotesConflict(true);
        setWorkNotesSaveError('Working notes changed while you were editing. Review the draft, then use the latest notes or save again after reconciling.');
      } else {
        setWorkNotesConflict(false);
        setWorkNotesSaveError('Could not save working notes. Your draft is still here.');
      }
    } finally {
      setLocalBusy(false);
    }
  };

  const openChildCount = umbrellaChildren.filter((child) => child.related_issue.status === 'open').length;
  const closeRefusal = openChildCount === 0 ? undefined
    : `${openChildCount} ${openChildCount === 1 ? 'child is' : 'children are'} open`;
  const { issueCommands, stateCommands, stateMenu } = useMemo(() => {
    type IssueCommandId = CatalogueId & `issue.${string}`;
    const command = (id: IssueCommandId, run: () => void, guarded = true, refusal?: string): CatalogueCommand => catalogueCommand(id, {
      ...unless((guarded && busy && 'An issue action is in progress') || refusal), run,
    });
    const commands: CatalogueCommand[] = [];
    if (liveSession) commands.push(command('issue.openConsole', () => navigateTo(viewHref('console', { session: liveSession.id })), false));
    if (!isInitialDetail && !liveSession && onStartAgent) commands.push(command('issue.resumeWork', () => void onStartAgent()));
    if (!isInitialDetail) commands.push(command('issue.launchAgent', () => setLaunchAgentOpen(true)));
    if (onAddComment) commands.push(command('issue.addComment', () => commentInputRef.current?.focus()));
    if (hasIssueWorkNotes) commands.push(command('issue.workingNotes', () => setWorkNotesOpen(true), false));
    if (onAddToSpace) commands.push(command('issue.addToSpace', onAddToSpace));
    if (pinsLoaded) commands.push(command('issue.hidePins', () => void hidePins(), false));
    else if (pinnableNotes.length > 0) commands.push(command('issue.showPins', () => void showPins(pinnableNotes[0]!), false));
    if (onShowChildren && umbrellaChildren.length > 0) commands.push(command('issue.showChildren', () => onShowChildren(detail)));
    if (detail.requests.length > 0) commands.push(command('issue.approvalEvidence', () => setRequestEvidenceOpen(true), false));

    const closes = onSetStatus && detail.status === 'open' && detail.kind !== 'maintenance'
      ? LEDGER_ISSUE_CLOSE_RESOLUTIONS.map((resolution) => ({
        resolution,
        command: command(`issue.close.${resolution}`, () => void onSetStatus('closed', resolution), true, closeRefusal),
      }))
      : [];
    const reopen = onSetStatus && detail.status === 'closed' ? [command('issue.reopen', () => void onSetStatus('open'))] : [];
    const openResolving = resolvingRequest && onOpenEntity
      ? [command('issue.openResolvingRequest', () => onOpenEntity('request', resolvingRequest.id), false)]
      : [];
    const menu: CommandMenuEntry[] = closes.length > 0
      ? [{
        id: 'issue.close', title: 'Close', reason: closeRefusal,
        submenu: [{ commands: closes.map(({ resolution, command: close }) => ({ ...close, title: STATES.issue[resolution].label, label: close.title })) }],
      }]
      : [...reopen, ...openResolving];
    return { issueCommands: commands, stateCommands: [...closes.map(({ command: close }) => close), ...reopen, ...openResolving], stateMenu: menu };
  }, [busy, detail, liveSession, isInitialDetail, onStartAgent, onAddComment, hasIssueWorkNotes, onAddToSpace, pinsLoaded,
    pinnableNotes.length, onShowChildren, umbrellaChildren.length, onSetStatus, closeRefusal, resolvingRequest, onOpenEntity]);
  const registeredCommands = useMemo(() => [...issueCommands, ...stateCommands], [issueCommands, stateCommands]);
  useRegisterCommands(headerPlacement === 'frame' && presentation === 'main' ? registeredCommands : NO_COMMANDS);

  const overlays = (
    <>
      <AttachmentPreviewModal
        attachment={commentAttachmentPreview}
        onClose={() => setCommentAttachmentPreview(null)}
        contentUrl={artifactAttachmentContentUrl}
        excludeAboveRef={headerRef}
        scrollOwnerSelector={ISSUE_DETAIL_SCROLL_OWNER_SELECTORS}
      />
      <AttachmentPreviewModal
        attachment={notePreview ? interfaceNoteAttachment(notePreview.note, notePreview.ordinal) : null}
        onClose={() => setNotePreview(null)}
        excludeAboveRef={headerRef}
        scrollOwnerSelector={ISSUE_DETAIL_SCROLL_OWNER_SELECTORS}
        actions={notePreview?.note.app === MANDIBLE_INTERFACE_NOTES_APP ? (
          <button
            type="button"
            className="detail-pane-modal__header-action"
            aria-label="Show pin"
            {...appTip('Show pin')}
            onClick={() => void showPins(notePreview.note)}
          >
            <Icon name="showNotePin" />
          </button>
        ) : undefined}
      />
      {hasIssueWorkNotes && (
        <DetailPaneModal
          open={workNotesOpen}
          onClose={() => setWorkNotesOpen(false)}
          titleId={`issue-working-notes-title-${detail.id}`}
          title="Working notes"
          closeLabel="Close working notes"
          excludeAboveRef={headerRef}
          scrollOwnerSelector={ISSUE_DETAIL_SCROLL_OWNER_SELECTORS}
          panelClassName="ledger-issue-detail__working-notes-panel"
        >
          <div className="ledger-issue-detail__working-notes-content">
            {onUpdateWorkNotes && !editingCurrentIssue && (
              <div className="ledger-issue-detail__working-notes-toolbar">
                <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => {
                  setWorkNotesEditorIssueId(detail.id);
                  setWorkNotesBaseRevision(detail.work_notes_revision ?? null);
                  setWorkNotesDraft(detail.work_notes ?? '');
                  workNotesDraftsRef.current.set(detail.id, {
                    draft: detail.work_notes ?? '',
                    baseRevision: detail.work_notes_revision ?? null,
                  });
                  setWorkNotesSaveError(null);
                  setWorkNotesConflict(false);
                  setEditingWorkNotes(true);
                }}>
                  Edit
                </button>
              </div>
            )}
            {editingCurrentIssue ? (
              <>
                <textarea
                  className="ledger-work-notes-editor"
                  aria-label="Working notes"
                  rows={compact ? 4 : 7}
                  value={workNotesDraft}
                  onChange={(event) => {
                    const draft = event.currentTarget.value;
                    setWorkNotesDraft(draft);
                    workNotesDraftsRef.current.set(detail.id, { draft, baseRevision: workNotesBaseRevision });
                  }}
                />
                {workNotesSaveError && <DetailPaneNotice severity="error" density="compact" source="issue:work-notes">{workNotesSaveError}</DetailPaneNotice>}
                <div className="ledger-comment-composer__actions">
                  <button type="button" className="btn btn--active" disabled={busy} onClick={() => void submitWorkNotes()}>
                    Save notes
                  </button>
                  {workNotesConflict && (
                    <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => {
                      setWorkNotesDraft(detail.work_notes ?? '');
                      setWorkNotesBaseRevision(detail.work_notes_revision ?? null);
                      workNotesDraftsRef.current.delete(detail.id);
                      setWorkNotesSaveError(null);
                      setWorkNotesConflict(false);
                    }}>
                      Use latest notes
                    </button>
                  )}
                  <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => {
                    setWorkNotesDraft(detail.work_notes ?? '');
                    setWorkNotesBaseRevision(detail.work_notes_revision ?? null);
                    workNotesDraftsRef.current.delete(detail.id);
                    setWorkNotesSaveError(null);
                    setWorkNotesConflict(false);
                    setEditingWorkNotes(false);
                  }}>
                    Cancel
                  </button>
                </div>
              </>
            ) : (
              <LedgerRenderedBody
                className="ledger-work-notes-body spec-panel"
                source={detail.work_notes ?? ''}
                empty="No working notes."
                detail={detail}
              />
            )}
          </div>
        </DetailPaneModal>
      )}
      {launchAgentOpen && (
        <AgentDispatchDialog
          subject={{ kind: 'issue', issue_ref: detail.display_id }}
          instruction={`Work on issue ${detail.display_id}: ${detail.title}`}
          title="Launch an agent on this issue"
          onClose={() => setLaunchAgentOpen(false)}
        />
      )}
      {requestEvidenceOpen && (
        <RequestEvidenceModal
          requests={detail.requests}
          onOpenEntity={onOpenEntity}
          onClose={() => setRequestEvidenceOpen(false)}
        />
      )}
    </>
  );

  return (
    <DetailPaneShell
      presentation={presentation}
      headerPlacement={headerPlacement}
      className={`ledger-issue-detail${compact ? ' ledger-issue-detail--compact' : ''}`}
      headerClassName="ledger-issue-detail__header"
      headerPrimaryClassName="ledger-issue-detail__header-primary"
      bodyClassName="ledger-issue-detail__body"
      headerRef={headerRef}
      header={(
        <DetailPaneHeader
          presentation={presentation}
          variant="entity"
          identity={{
            kind: 'issue',
            id: `${projectRef}/${detail.display_id}`,
            link: { entity: 'issue', ref: `${projectRef}/${detail.display_id}` },
          }}
          title={<span dangerouslySetInnerHTML={{ __html: renderInlineMarkdown(detail.title) }} />}
          state={stateMenu.length > 0 ? { entry: issueState(detail), commands: stateMenu } : { entry: issueState(detail) }}
          menu={{ commands: issueCommands, metadata: issueMetadata(detail) }}
        />
      )}
      footer={{
        content: (
          <IssueFooter
            view={presentation === 'main' ? 'issue' : `issue-${presentation}`}
            detail={detail}
            relationships={otherRelationships}
            issueChildren={umbrellaChildren}
            onOpenIssue={onOpenEntity && ((displayId, projectRef) => onOpenEntity('issue', displayId, projectRef))}
            onOpenSession={onOpenEntity && ((session) => onOpenEntity(session.has_conversation ? 'conversation' : 'session', session.id))}
          />
        ),
      }}
      overlayControl={onAddComment && (
        <div className="ledger-comment-composer">
          {commentSaveError && <DetailPaneNotice severity="error" density="compact" placement="inline" source="issue:comment">{commentSaveError}</DetailPaneNotice>}
          <Composer
            formId={`issue-comment-${detail.id}`}
            value={commentText}
            onChange={(text) => setCommentDraftText(detail.id, text)}
            onSubmit={(event) => void submitComment(event)}
            submitKey="mod-enter"
            send={{ kind: 'send', label: 'Comment', busy: localBusy, disabled: busy || attachmentImports > 0 || !commentSendable }}
            attachments={{
              items: commentDraft.attachments,
              removeDisabled: localBusy,
              onRemove: (index) => removeCommentDraftAttachment(detail.id, index),
              onImport: importCommentFiles,
              importDisabled: localBusy || attachmentImports > 0,
              contentUrl: artifactAttachmentContentUrl,
            }}
            placeholder="Add a comment"
            collapsible
            inputRef={commentInputRef}
          />
        </div>
      )}
      overlays={overlays}
      onDragOverCapture={onAddComment && handleCommentFileDragOver}
      onDropCapture={onAddComment && handleCommentFileDrop}
      ariaBusy={hydrating}
    >
      <DetailPaneReadingColumn metadata={[
        <span className="ledger-issue-detail__meta">
          <span>{detail.kind} · {detail.priority}</span>
          {displayLabels.map((label) => (
            <span key={label} className="ledger-label">{displayLabel(label)}</span>
          ))}
        </span>,
        <span {...appTip(formatAbsoluteTime(detail.created_at, LEDGER_TIME_OPTIONS))}>
          Created {formatRelativeTime(detail.created_at, LEDGER_TIME_OPTIONS)}
        </span>,
        detail.closed_at ? (
          <span {...appTip(formatAbsoluteTime(detail.closed_at, LEDGER_TIME_OPTIONS))}>
            Closed {formatRelativeTime(detail.closed_at, LEDGER_TIME_OPTIONS)}
          </span>
        ) : (
          <span {...appTip(formatAbsoluteTime(detail.updated_at, LEDGER_TIME_OPTIONS))}>
            Updated {formatRelativeTime(detail.updated_at, LEDGER_TIME_OPTIONS)}
          </span>
        ),
      ]}>
        {detail.remainder && (
          <CollapsiblePanel
            className="ledger-issue-detail__section ledger-issue-detail__collapsible"
            title="Remainder"
            expanded={remainderExpanded}
            onExpandedChange={setRemainderExpanded}
            bodyClassName="spec-panel"
          >
            <LedgerRenderedBody className="ledger-remainder-body" source={detail.remainder.text} empty="" detail={detail} />
          </CollapsiblePanel>
        )}

        <section className="ledger-issue-detail__section">
          {noteError && <DetailPaneNotice severity="error" source="issue:interface-notes">{noteError}</DetailPaneNotice>}
          <div className="ledger-comment-list ledger-timeline-list">
            {timelineEntries.map((entry) => (
              <TimelineEntryCard
                key={entry.id}
                entry={entry}
                detail={detail}
                onOpenEntity={onOpenEntity}
                onOpenNote={(note, ordinal) => setNotePreview({ note, ordinal })}
                onOpenAttachment={setCommentAttachmentPreview}
                onRemoveNote={removeNote}
                removingNotes={removingNotes}
              />
            ))}
          </div>
          {fullLoadFailed && <DetailPaneNotice severity="error" density="compact" source="issue:detail">Full issue detail failed to load.</DetailPaneNotice>}
        </section>
      </DetailPaneReadingColumn>
    </DetailPaneShell>
  );
}

function issueProjectRef(detail: LedgerIssueDetailProjection): string {
  return (
    detail.project.project_key?.trim() ||
    detail.project.repo_id?.trim() ||
    detail.project.repo_name?.trim() ||
    detail.project.display_name?.trim() ||
    detail.project.id
  );
}

function fallbackTimeline(detail: LedgerIssueDetailProjection): LedgerIssueTimelineEntry[] {
  return [
    {
      id: `${detail.id}:body`,
      kind: 'body',
      ordinal: 0,
      body: detail.body,
      author: detail.author,
      source: detail.source,
      created_at: detail.created_at,
      updated_at: detail.updated_at,
    },
    ...detail.comments.map((comment) => ({
      id: comment.id,
      kind: 'comment' as const,
      comment_id: comment.id,
      ordinal: comment.ordinal ?? 0,
      body: comment.body,
      author: comment.author,
      source: comment.source,
      created_at: comment.created_at,
      updated_at: comment.updated_at,
      notes: comment.notes,
    })),
    ...(detail.checkpoints ?? []).map((checkpoint) => ({
      id: checkpoint.id,
      kind: 'checkpoint' as const,
      checkpoint_id: checkpoint.id,
      checkpoint_kind: checkpoint.kind,
      payload: checkpoint.payload,
      author: checkpoint.author,
      source: checkpoint.source,
      created_at: checkpoint.created_at,
    })),
  ];
}

function buildTimelineEntries(
  timeline: LedgerIssueTimelineEntry[],
  requests: LedgerIssueDetailRequest[],
): RenderTimelineEntry[] {
  const requestEntries = requests
    .filter((mandibleRequest) => mandibleRequest.status === 'completed')
    .map((mandibleRequest) => ({
      id: `request:${mandibleRequest.id}:${mandibleRequest.link_type}`,
      kind: 'request' as const,
      mandibleRequest,
      created_at: mandibleRequest.resolved_at ?? mandibleRequest.approved_at ?? mandibleRequest.link_created_at ?? mandibleRequest.created_at ?? 0,
    }))
    .filter((entry) => entry.created_at > 0);
  return [...timeline, ...requestEntries].sort((a, b) => {
    const timeDelta = a.created_at - b.created_at;
    if (timeDelta !== 0) return timeDelta;
    return timelineRank(a) - timelineRank(b);
  });
}

function timelineRank(entry: RenderTimelineEntry): number {
  if (entry.kind === 'body') return 0;
  if (entry.kind === 'comment') return 1;
  if (entry.kind === 'request') return 2;
  if (entry.kind === 'checkpoint') return 3;
  return 4;
}

function TimelineEntryCard({
  entry,
  detail,
  onOpenEntity,
  onOpenNote,
  onOpenAttachment,
  onRemoveNote,
  removingNotes,
}: {
  entry: RenderTimelineEntry;
  detail: LedgerIssueDetailProjection;
  onOpenEntity?: LedgerIssueDetailProps['onOpenEntity'];
  onOpenNote: (note: InterfaceNote, ordinal: number) => void;
  onOpenAttachment: (attachment: ChatAttachment) => void;
  onRemoveNote?: (note: InterfaceNote, commentId: string) => Promise<void>;
  removingNotes: ReadonlySet<string>;
}): JSX.Element {
  if (entry.kind === 'request') {
    return (
      <button
        type="button"
        className="ledger-timeline-event ledger-timeline-event--request"
        disabled={!onOpenEntity}
        onClick={() => onOpenEntity?.('request', entry.mandibleRequest.id)}
      >
        <span className="ledger-timeline-event__dot" aria-hidden="true" />
        <span className="ledger-timeline-event__text">
          <strong>{requestEvidenceLinkLabel(entry.mandibleRequest)}</strong>
          <span>{entry.mandibleRequest.title || entry.mandibleRequest.id}</span>
        </span>
        <time>{formatRelativeTime(entry.created_at, LEDGER_TIME_OPTIONS)}</time>
      </button>
    );
  }
  if (entry.kind === 'state') {
    return (
      <div className="ledger-timeline-event ledger-timeline-event--state">
        <span className="ledger-timeline-event__dot" aria-hidden="true" />
        <span className="ledger-timeline-event__text">
          <strong>{stateEntryLabel(entry)}</strong>
          <AttributionIdentity
            variant="outlined"
            display={entry.author.display}
            attribution={entry.author.attribution}
            source={entry.source}
          />
        </span>
        <time>{formatRelativeTime(entry.created_at, LEDGER_TIME_OPTIONS)}</time>
        <MetadataDisclosure label="Timeline metadata">
          <MetadataRows rows={stateMetadataRows(entry)} />
        </MetadataDisclosure>
      </div>
    );
  }
  if (entry.kind === 'checkpoint') {
    return (
      <div className="ledger-timeline-event ledger-timeline-event--state">
        <span className="ledger-timeline-event__dot" aria-hidden="true" />
        <span className="ledger-timeline-event__text">
          <strong>{checkpointEntryLabel(entry.checkpoint_kind)}</strong>
          <AttributionIdentity
            variant="outlined"
            display={entry.author.display}
            attribution={entry.author.attribution}
            source={entry.source}
          />
        </span>
        <time>{formatRelativeTime(entry.created_at, LEDGER_TIME_OPTIONS)}</time>
        <MetadataDisclosure label="Checkpoint payload">
          <MetadataRows rows={checkpointMetadataRows(entry)} />
        </MetadataDisclosure>
      </div>
    );
  }
  if (entry.kind === 'event') {
    const isWorkNotesEvent = entry.event_type === 'issue.work_notes_updated';
    const resultingWorkNotes = isWorkNotesEvent && typeof entry.payload.work_notes === 'string'
      ? entry.payload.work_notes
      : null;
    return (
      <div className="ledger-timeline-event ledger-timeline-event--state">
        <span className="ledger-timeline-event__dot" aria-hidden="true" />
        <span className="ledger-timeline-event__text">
          <strong>{timelineEventLabel(entry)}</strong>
          <AttributionIdentity
            variant="outlined"
            display={entry.author.display}
            attribution={entry.author.attribution}
            source={entry.source}
          />
        </span>
        <time>{formatRelativeTime(entry.created_at, LEDGER_TIME_OPTIONS)}</time>
        {resultingWorkNotes !== null ? (
          <details className="ledger-work-notes-history">
            <summary>{resultingWorkNotes ? 'View saved working notes' : 'Working notes cleared'}</summary>
            {resultingWorkNotes && (
              <LedgerRenderedBody
                className="ledger-work-notes-history__body spec-panel"
                source={resultingWorkNotes}
                empty="Working notes cleared."
                detail={detail}
              />
            )}
          </details>
        ) : (
          <MetadataDisclosure label="Timeline metadata">
            <MetadataRows rows={eventMetadataRows(entry)} />
          </MetadataDisclosure>
        )}
      </div>
    );
  }
  const isBody = entry.kind === 'body';
  return (
    <div
      className="detail-box ledger-comment-card ledger-timeline-card"
      id={entry.kind === 'comment' ? `comment-${entry.comment_id}` : 'comment-0'}
      data-comment-ordinal={String(entry.ordinal)}
    >
      <div className="detail-box__header ledger-comment-card__header">
        <AttributionIdentity
          display={entry.author.display}
          attribution={entry.author.attribution}
          source={entry.source}
        />
        <time>{formatRelativeTime(entry.created_at, LEDGER_TIME_OPTIONS)}</time>
        <MetadataDisclosure label={isBody ? 'Opening metadata' : 'Comment metadata'}>
          <MetadataRows rows={isBody ? bodyMetadataRows(entry) : commentMetadataRows(entry)} />
        </MetadataDisclosure>
      </div>
      {entry.kind === 'comment' && entry.notes.length > 0 ? (
        <AttachmentPillRow label="Interface notes" className="ledger-comment-card__notes">
          {entry.notes.map((note, index) => (
            <AttachmentPill
              key={note.id}
              attachment={interfaceNoteAttachment(note, index + 1)}
              onOpen={() => onOpenNote(note, index + 1)}
              onRemove={onRemoveNote ? () => void onRemoveNote(note, entry.comment_id) : undefined}
              removeDisabled={removingNotes.has(note.id)}
            />
          ))}
        </AttachmentPillRow>
      ) : (
        <CommentBody entry={entry} detail={detail} onOpenAttachment={onOpenAttachment} />
      )}
    </div>
  );
}

function CommentBody({ entry, detail, onOpenAttachment }: {
  entry: Extract<RenderTimelineEntry, { kind: 'body' | 'comment' }>;
  detail: LedgerIssueDetailProjection;
  onOpenAttachment: (attachment: ChatAttachment) => void;
}): JSX.Element {
  const isBody = entry.kind === 'body';
  const { text, attachments } = isBody ? { text: entry.body, attachments: [] as IssueCommentAttachment[] } : commentWithAttachments(entry.body, detail);
  return (
    <>
      {(text || !attachments.length) && (
        <LedgerRenderedBody className="ledger-comment-card__body spec-panel" source={text} empty={isBody ? 'No description.' : ''} detail={detail} />
      )}
      {attachments.length > 0 && (
        <AttachmentPillRow label="Attachments" className="ledger-comment-card__attachments">
          {attachments.map((attachment) => (
            <AttachmentPill key={attachment.file.id} attachment={attachment} onOpen={() => onOpenAttachment(attachment)} />
          ))}
        </AttachmentPillRow>
      )}
    </>
  );
}

function MetadataDisclosure({
  label,
  children,
}: {
  label: string;
  children: JSX.Element;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [panelOffset, setPanelOffset] = useState(0);
  const ref = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    const positionPanel = () => {
      const panel = ref.current?.querySelector<HTMLElement>('.ledger-metadata-popover__panel');
      const summary = ref.current?.querySelector<HTMLElement>('summary');
      if (!panel || !summary || !ref.current) return;
      setPanelOffset(0);
      requestAnimationFrame(() => {
        const popoverBounds = ref.current?.getBoundingClientRect();
        const detailBounds = ref.current?.closest('.ledger-issue-detail')?.getBoundingClientRect();
        if (!popoverBounds) return;
        const inset = 8;
        const panelWidth = panel.offsetWidth;
        const minLeft = Math.max(inset, (detailBounds?.left ?? 0) + inset);
        const maxLeft = Math.min(window.innerWidth - inset, detailBounds?.right ?? window.innerWidth) - panelWidth;
        const summaryBounds = summary.getBoundingClientRect();
        const preferredLeft = summaryBounds.left + (summaryBounds.width / 2) - (panelWidth / 2);
        const clampedLeft = Math.min(Math.max(preferredLeft, minLeft), Math.max(minLeft, maxLeft));
        setPanelOffset(Math.round(clampedLeft - popoverBounds.left));
      });
    };
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const node = ref.current;
      if (!node || node.contains(event.target as Node)) return;
      setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer, true);
    document.addEventListener('keydown', closeOnEscape, true);
    window.addEventListener('resize', positionPanel);
    positionPanel();
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer, true);
      document.removeEventListener('keydown', closeOnEscape, true);
      window.removeEventListener('resize', positionPanel);
    };
  }, [open]);

  return (
    <details
      ref={ref}
      className="ledger-metadata-popover"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary aria-label={label} title={label}>
        <Icon name="issueMetadata" />
      </summary>
      <div className="ledger-metadata-popover__panel" style={{ left: `${panelOffset}px` }}>{children}</div>
    </details>
  );
}

function MetadataRows({ rows }: { rows: Array<[string, string]> }): JSX.Element {
  return (
    <dl className="ledger-metadata-grid">
      {rows.map(([key, value]) => (
        <div key={key}>
          <dt>{key}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}






function RequestEvidenceShelf({
  requests,
  onOpenEntity,
}: {
  requests: LedgerIssueDetailRequest[];
  onOpenEntity?: LedgerIssueDetailProps['onOpenEntity'];
}): JSX.Element {
  return (
    <div className="ledger-evidence-list">
      {requests.map((mandibleRequest) => (
        <button
          key={`${mandibleRequest.id}:${mandibleRequest.link_type}`}
          type="button"
          className="ledger-evidence-row"
          disabled={!onOpenEntity}
          onClick={() => onOpenEntity?.('request', mandibleRequest.id)}
        >
          <span>{requestEvidenceLinkLabel(mandibleRequest)}</span>
          <strong>{mandibleRequest.title || mandibleRequest.id}</strong>
          <code>{mandibleRequest.status}{mandibleRequest.head_branch ? ` · ${mandibleRequest.head_branch}` : ''}</code>
        </button>
      ))}
    </div>
  );
}

function RequestEvidenceModal({
  requests,
  onOpenEntity,
  onClose,
}: {
  requests: LedgerIssueDetailRequest[];
  onOpenEntity?: LedgerIssueDetailProps['onOpenEntity'];
  onClose: () => void;
}): JSX.Element {
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', closeOnEscape, true);
    return () => document.removeEventListener('keydown', closeOnEscape, true);
  }, [onClose]);

  return (
    <div className="ledger-issue-modal" role="presentation" onClick={onClose}>
      <div
        className="ledger-issue-modal__panel"
        role="dialog"
        aria-modal="true"
        aria-label="Approval evidence"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="ledger-issue-modal__header">
          <h3>Approval Evidence</h3>
          <button type="button" className="ledger-icon-button" aria-label="Close approval evidence" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
        <RequestEvidenceShelf
          requests={requests}
          onOpenEntity={onOpenEntity ? (type, id, repoId) => {
            onClose();
            onOpenEntity(type, id, repoId);
          } : undefined}
        />
      </div>
    </div>
  );
}



/** The issue's metadata for its ellipsis menu. */
function issueMetadata(detail: LedgerIssueDetailProjection): { label: string; value: ReactNode }[] {
  const alternateRefs = detail.aliases
    .map((alias) => alias.alias || alias.external_id)
    .filter((alias) => alias && alias !== detail.id && alias !== detail.display_id);
  const rows: { label: string; value: ReactNode }[] = [
    { label: 'Project', value: detail.project.repo_name ?? detail.project.display_name },
    { label: 'Kind', value: detail.kind },
    { label: 'Priority', value: detail.priority },
    {
      label: 'Author',
      value: <AttributionIdentity display={detail.author.display} attribution={detail.author.attribution} source={detail.source} />,
    },
    { label: 'Source', value: detail.source || 'unknown' },
    { label: 'Created', value: formatAbsoluteTime(detail.created_at, LEDGER_TIME_OPTIONS) },
    { label: 'Updated', value: formatAbsoluteTime(detail.updated_at, LEDGER_TIME_OPTIONS) },
  ];
  if (detail.closed_at) rows.push({ label: 'Closed', value: formatAbsoluteTime(detail.closed_at, LEDGER_TIME_OPTIONS) });
  if (alternateRefs.length > 0) rows.push({ label: 'Alternate refs', value: alternateRefs.join(', ') });
  return rows;
}

const NO_COMMANDS: readonly RegistryCommand[] = [];



function bodyMetadataRows(entry: Extract<LedgerIssueTimelineEntry, { kind: 'body' }>): Array<[string, string]> {
  const rows: Array<[string, string]> = [
    ['Entry', '#0'],
    ['Author type', entry.author.type.replace(/_/g, ' ')],
    ['Source', entry.source || 'unknown'],
    ['Created', formatAbsoluteTime(entry.created_at, LEDGER_TIME_OPTIONS)],
    ['Updated', formatAbsoluteTime(entry.updated_at, LEDGER_TIME_OPTIONS)],
  ];
  return rows.filter(([, value]) => Boolean(value));
}

function commentMetadataRows(comment: Extract<LedgerIssueTimelineEntry, { kind: 'comment' }>): Array<[string, string]> {
  const rows: Array<[string, string]> = [
    ['Comment', `#${comment.ordinal}`],
    ['Comment ID', comment.comment_id],
    ['Author type', comment.author.type.replace(/_/g, ' ')],
    ['Source', comment.source || 'unknown'],
    ['Created', formatAbsoluteTime(comment.created_at, LEDGER_TIME_OPTIONS)],
  ];
  if (comment.updated_at) {
    rows.push(['Updated', formatAbsoluteTime(comment.updated_at, LEDGER_TIME_OPTIONS)]);
  }
  if (comment.author.id) rows.push(['Author ID', comment.author.id]);
  return rows;
}

function stateMetadataRows(entry: Extract<LedgerIssueTimelineEntry, { kind: 'state' }>): Array<[string, string]> {
  const rows: Array<[string, string]> = [
    ['Event ID', entry.id],
    ['Event type', entry.event_type],
    ['Source', entry.source || 'unknown'],
    ['Created', formatAbsoluteTime(entry.created_at, LEDGER_TIME_OPTIONS)],
  ];
  return rows.filter(([, value]) => Boolean(value));
}

function eventMetadataRows(entry: Extract<LedgerIssueTimelineEntry, { kind: 'event' }>): Array<[string, string]> {
  const rows: Array<[string, string]> = [
    ['Event ID', entry.id],
    ['Event type', entry.event_type],
    ['Author type', entry.author.type.replace(/_/g, ' ')],
    ['Source', entry.source || 'unknown'],
    ['Created', formatAbsoluteTime(entry.created_at, LEDGER_TIME_OPTIONS)],
    ['Payload', formatJsonValue(entry.payload)],
  ];
  if (entry.author.id) rows.push(['Author ID', entry.author.id]);
  return rows.filter(([, value]) => Boolean(value));
}

function checkpointMetadataRows(entry: Extract<LedgerIssueTimelineEntry, { kind: 'checkpoint' }>): Array<[string, string]> {
  const rows: Array<[string, string]> = [
    ['Checkpoint ID', entry.checkpoint_id],
    ['Kind', entry.checkpoint_kind],
    ['Author type', entry.author.type.replace(/_/g, ' ')],
    ['Source', entry.source || 'unknown'],
    ['Created', formatAbsoluteTime(entry.created_at, LEDGER_TIME_OPTIONS)],
    ['Payload', formatJsonValue(entry.payload)],
  ];
  if (entry.author.id) rows.push(['Author ID', entry.author.id]);
  return rows.filter(([, value]) => Boolean(value));
}

function stateEntryLabel(entry: Extract<LedgerIssueTimelineEntry, { kind: 'state' }>): string {
  if (entry.status === 'closed') return entry.resolution ? `Closed: ${entry.resolution}` : 'Closed';
  if (entry.status === 'open') return 'Reopened';
  return 'State updated';
}

function timelineEventLabel(entry: Extract<LedgerIssueTimelineEntry, { kind: 'event' }>): string {
  if (entry.event_type === 'relationship.added') return 'Relationship added';
  if (entry.event_type === 'relationship.removed') return 'Relationship removed';
  if (entry.event_type === 'issue.work_notes_updated') return 'Working notes updated';
  return entry.event_type;
}

function checkpointEntryLabel(kind: string): string {
  return `Checkpoint: ${kind}`;
}

function formatJsonValue(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function displayLabel(label: string): string {
  return label;
}

function requestEvidenceLinkLabel(mandibleRequest: LedgerIssueDetailRequest): string {
  if (mandibleRequest.link_type === 'resolves' || mandibleRequest.link_type === 'fixed_by') return 'resolved by';
  if (mandibleRequest.link_type === 'references') return 'referenced by';
  return `${mandibleRequest.link_type.replace(/_/g, ' ')} by`;
}
