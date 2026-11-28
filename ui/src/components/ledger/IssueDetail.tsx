import { Icon } from '../icons/Icon';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { artifactLinkBadgeLabel, formatAbsoluteTime, formatRelativeTime } from '../../lib/format';
import { renderInlineMarkdown } from '../../lib/markdown';
import { isApiErrorStatus } from '../../api';
import {
  artifactDetailHref,
  compactArtifactBlobRef,
  compactArtifactRef,
  displayResourceRef,
  resourceRefHref,
  versionDetailHref,
} from '../../resource-refs';
import { navigateTo, viewHref } from '../../routing';
import { interfaceNoteAttachment, interfaceNotePagePath, MANDIBLE_INTERFACE_NOTES_APP, type InterfaceNote } from '../../../../src/interface-notes/contract';
import { setLoadedIssue, useInterfaceNotes } from '../../annotation/interfaceNotesStore';
import { revealToolbarPins } from '../../annotation/toolbarView';
import { AttachmentPill, AttachmentPillRow, AttachmentPreviewModal } from '../shared/AttachmentPill';
import { DetailPaneNotice } from '../shared/DetailPaneNotice';
import { appTip } from '../shared/AppHoverTips';
import type {
  LedgerIssueDetailAssociatedArtifact,
  LedgerIssueDetailArtifactLink,
  LedgerIssueDetailAuthRequest,
  LedgerIssueDetailProjection,
  LedgerIssueDetailRelationship,
  LedgerIssueSummaryRef,
  LedgerIssueTimelineEntry,
} from '../../api';
import { AgentDispatchDialog } from '../agent-dispatch/AgentDispatchDialog';
import { LedgerRenderedBody } from './LedgerRenderedBody';
import { IssueFooter } from './IssueFooter';
import { useRegisterCommands, type MandibleCommand } from '../../commands';
import { AttributionIdentity } from '../shared/DetailHeaderIdentity';
import { DetailPaneHeader } from '../shared/DetailPaneHeader';
import { DetailPaneModal } from '../shared/DetailPaneModal';
import { DetailPaneShell, type DetailPanePresentation } from '../shared/DetailPaneShell';
import { CollapsiblePanel } from '../shared/CollapsiblePanel';
import { StatusIndicator } from '@window-shell/react/indicators';
import { issueState } from '../shared/status';
import {
  LEDGER_ISSUE_RESOLUTIONS,
  type LedgerIssueResolution,
} from '../../types/issues';

const LEDGER_TIME_OPTIONS = { zeroIsEmpty: true } as const;

type EntityType = 'issue' | 'session' | 'auth_request' | 'conversation';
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
      kind: 'auth';
      auth: LedgerIssueDetailAuthRequest;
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
  onAddComment?: (body: string) => Promise<void> | void;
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
  const [commentText, setCommentText] = useState('');
  const [commentSaveError, setCommentSaveError] = useState<string | null>(null);
  const [workNotesDraft, setWorkNotesDraft] = useState(detail.work_notes ?? '');
  const [editingWorkNotes, setEditingWorkNotes] = useState(false);
  const [workNotesEditorIssueId, setWorkNotesEditorIssueId] = useState(detail.id);
  const [workNotesBaseRevision, setWorkNotesBaseRevision] = useState<string | null>(detail.work_notes_revision ?? null);
  const [workNotesSaveError, setWorkNotesSaveError] = useState<string | null>(null);
  const [workNotesConflict, setWorkNotesConflict] = useState(false);
  const [showComposer, setShowComposer] = useState(false);
  const [workNotesOpen, setWorkNotesOpen] = useState(false);
  const [authEvidenceOpen, setAuthEvidenceOpen] = useState(false);
  const [remainderExpanded, setRemainderExpanded] = useState(true);
  const [artifactsExpanded, setArtifactsExpanded] = useState(false);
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
  const workNotesDetailIdRef = useRef(detail.id);
  const workNotesDraftsRef = useRef(new Map<string, WorkNotesDraft>());
  workNotesDetailIdRef.current = detail.id;
  const busy = actionInFlight || localBusy;
  const resolvingAuth = detail.auth_requests.find((auth) =>
    (auth.link_type === 'resolves' || auth.link_type === 'fixed_by') &&
    (auth.status === 'completed' || auth.status === 'approved' || auth.status === 'executing')
  );
  const liveSession = detail.sessions.find((session) => session.liveness === 'live') ?? null;
  const timeline = detail.timeline ?? fallbackTimeline(detail);
  const associatedArtifacts = detail.associated_artifacts ?? [];
  const displayLabels = detail.labels;
  const { children: umbrellaChildren, rest: otherRelationships } = partitionUmbrellaChildren(detail);
  const dependencies = detail.dependencies ?? [];
  const editingCurrentIssue = editingWorkNotes && workNotesEditorIssueId === detail.id;
  const hasIssueWorkNotes = typeof detail.work_notes === 'string' && (Boolean(onUpdateWorkNotes) || Boolean(detail.work_notes));
  const timelineEntries = buildTimelineEntries(timeline, detail.auth_requests);
  const isInitialDetail = detail.detail_stage === 'initial';
  const shouldShowFullDetailLoading = (
    fullLoadFailed ||
    (isInitialDetail && detail.timeline_partial === true)
  );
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
    setArtifactsExpanded(false);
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

  const submitComment = async () => {
    if (!onAddComment || !commentText.trim() || busy) return;
    const saveIssueId = detail.id;
    setCommentSaveError(null);
    setLocalBusy(true);
    try {
      await onAddComment(commentText.trim());
      if (workNotesDetailIdRef.current !== saveIssueId) return;
      setCommentText('');
      setShowComposer(false);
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

  const issueCommands = useMemo((): MandibleCommand[] => {
    const command = (id: string, title: string, run: () => void, guarded = true): MandibleCommand => (
      guarded && busy
        ? { id: `issue.${id}`, title, context: 'view', enabled: false, reason: 'An issue action is in progress', run }
        : { id: `issue.${id}`, title, context: 'view', enabled: true, run }
    );
    const commands: MandibleCommand[] = [];
    if (liveSession) commands.push(command('openConsole', 'Open console', () => navigateTo(viewHref('console', { session: liveSession.id })), false));
    if (!isInitialDetail && !liveSession && onStartAgent) commands.push(command('resumeWork', 'Resume work', () => void onStartAgent()));
    if (!isInitialDetail) commands.push(command('launchAgent', 'Launch agent…', () => setLaunchAgentOpen(true)));
    if (onAddComment) commands.push(command('addComment', 'Add comment', () => setShowComposer(true)));
    if (hasIssueWorkNotes) commands.push(command('workingNotes', 'Working notes', () => setWorkNotesOpen(true), false));
    if (onAddToSpace) commands.push(command('addToSpace', 'Add to Space', onAddToSpace));
    if (pinsLoaded) commands.push(command('hidePins', 'Hide pins', () => void hidePins(), false));
    else if (pinnableNotes.length > 0) commands.push(command('showPins', 'Show pins', () => void showPins(pinnableNotes[0]!), false));
    if (onShowChildren && umbrellaChildren.length > 0) commands.push(command('showChildren', 'Show children', () => onShowChildren(detail)));
    if (detail.auth_requests.length > 0) commands.push(command('approvalEvidence', 'Approval evidence', () => setAuthEvidenceOpen(true), false));
    if (onSetStatus && detail.status === 'open') {
      for (const resolution of LEDGER_ISSUE_CLOSE_RESOLUTIONS) {
        commands.push(command(`close.${resolution}`, `Close as ${resolution}`, () => void onSetStatus('closed', resolution)));
      }
    }
    if (onSetStatus && detail.status === 'closed') commands.push(command('reopen', 'Reopen issue', () => void onSetStatus('open')));
    return commands;
  }, [busy, detail, liveSession, isInitialDetail, onStartAgent, onAddComment, hasIssueWorkNotes, onAddToSpace, pinsLoaded,
    pinnableNotes.length, onShowChildren, umbrellaChildren.length, onSetStatus]);
  useRegisterCommands(headerPlacement === 'frame' && presentation === 'main' ? issueCommands : NO_COMMANDS);

  const overlays = (
    <>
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
      {authEvidenceOpen && (
        <AuthEvidenceModal
          authRequests={detail.auth_requests}
          onOpenEntity={onOpenEntity}
          onClose={() => setAuthEvidenceOpen(false)}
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
            ref: `${projectRef}/${detail.display_id}`,
            link: { entity: 'issue', ref: `${projectRef}/${detail.display_id}` },
          }}
          title={<span dangerouslySetInnerHTML={{ __html: renderInlineMarkdown(detail.title) }} />}
          state={{
            entry: issueState(detail.status, detail.resolution),
            open: resolvingAuth && onOpenEntity
              ? { label: 'Open the resolving approval', run: () => onOpenEntity('auth_request', resolvingAuth.id) }
              : undefined,
          }}
          menu={{ commands: issueCommands, metadata: issueMetadata(detail) }}
          metadata={[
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
          ]}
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
      overlays={overlays}
      ariaBusy={hydrating}
    >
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

        {dependencies.length > 0 && (
          <section className="ledger-issue-detail__section ledger-issue-detail__dependencies-section">
            <SectionTitle title="Prerequisites" count={dependencies.length} />
            <DependencyList dependencies={dependencies} projectId={detail.project.id} onOpenEntity={onOpenEntity} />
          </section>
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
                onRemoveNote={removeNote}
                removingNotes={removingNotes}
              />
            ))}
          </div>
          {shouldShowFullDetailLoading && (
            <p className="text-muted">
              {fullLoadFailed
                ? 'Full issue detail failed to load.'
                : detail.timeline_partial
                  ? 'Loading full issue detail; more timeline entries may appear.'
                  : 'Loading full issue detail...'}
            </p>
          )}
          {onAddComment && (
            <div className="ledger-comment-composer">
              {commentSaveError && <DetailPaneNotice severity="error" density="compact" source="issue:comment">{commentSaveError}</DetailPaneNotice>}
              {!showComposer ? (
                <button type="button" className="btn btn--ghost" onClick={() => setShowComposer(true)}>
                  Add Comment
                </button>
              ) : (
                <>
                  <textarea
                    className="issue-comment-form__input"
                    placeholder="Write a comment..."
                    rows={compact ? 3 : 4}
                    value={commentText}
                    onChange={(event) => setCommentText(event.currentTarget.value)}
                  />
                  <div className="ledger-comment-composer__actions">
                    <button type="button" className="btn btn--active" disabled={busy || !commentText.trim()} onClick={submitComment}>
                      Submit Comment
                    </button>
                    <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => setShowComposer(false)}>
                      Cancel
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </section>

        {associatedArtifacts.length > 0 && (
          <CollapsiblePanel
            className="ledger-issue-detail__section ledger-issue-detail__collapsible"
            title={<ShelfTitle title="Associated Artifacts" count={associatedArtifacts.length} />}
            expanded={artifactsExpanded}
            onExpandedChange={setArtifactsExpanded}
          >
            <AssociatedArtifactList artifacts={associatedArtifacts} />
          </CollapsiblePanel>
        )}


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

function AssociatedArtifactList({
  artifacts,
}: {
  artifacts: LedgerIssueDetailAssociatedArtifact[];
}): JSX.Element {
  return (
    <div className="ledger-evidence-list">
      {artifacts.flatMap((artifact) => {
        const rows: Array<{ key: string; link: LedgerIssueDetailArtifactLink | null; authoredRef: string | null }> = [
          ...artifact.refs.map((ref) => ({ key: `ref:${ref}`, link: null, authoredRef: ref })),
          ...artifact.links.map((link) => ({ key: `link:${link.id}`, link, authoredRef: null })),
        ];
        if (rows.length === 0) rows.push({ key: 'artifact', link: null, authoredRef: null });
        return rows.map(({ key, link, authoredRef }) => (
          <a
            key={`${artifact.id}:${key}`}
            className="ledger-evidence-row"
            href={artifactLinkHref(artifact, link, authoredRef)}
            title={artifact.uri}
          >
            <span>{artifactSourceLabel(link, authoredRef)}</span>
            <strong>{artifactTitle(artifact)}</strong>
            <span className="ledger-evidence-row__meta">
              {link && <ArtifactLinkBadge link={link} />}
              <code>{artifactTypedRef(artifact, link, authoredRef)}</code>
              {artifactMetaLabel(artifact) && <span>{artifactMetaLabel(artifact)}</span>}
            </span>
          </a>
        ));
      })}
    </div>
  );
}

function ArtifactLinkBadge({ link }: { link: LedgerIssueDetailArtifactLink }): JSX.Element {
  const kind = link.link_kind === 'living' ? 'living' : 'pinned';
  return (
    <span className={`type-badge type-badge--sm artifact-link-badge artifact-link-badge--${kind}`}>
      {artifactLinkBadgeLabel(link)}
    </span>
  );
}

function artifactLinkHref(
  artifact: LedgerIssueDetailAssociatedArtifact,
  link: LedgerIssueDetailArtifactLink | null,
  authoredRef: string | null,
): string | undefined {
  if (authoredRef) return resourceRefHref(authoredRef);
  if (!link) return artifact.ref ? resourceRefHref(artifact.ref) : artifactDetailHref(artifact.id);
  if (link.target_id) return resourceRefHref(link.target_id);

  const seriesRef = link.series_ref
    ? logicalArtifactRefFromSeriesId(link.series_ref)
    : link.series_id
      ? logicalArtifactRefFromSeriesId(link.series_id)
      : null;
  if (link.link_kind === 'living') {
    return artifactDetailHref(seriesRef ?? artifact.id);
  }

  return seriesRef && typeof link.resolved_version_no === 'number'
    ? versionDetailHref(seriesRef, link.resolved_version_no)
    : artifactDetailHref(artifact.id);
}

function logicalArtifactRefFromSeriesId(ref: string): string {
  const trimmed = ref.trim();
  if (/^artifact-series:/i.test(trimmed)) return trimmed;
  return `artifact-series:${trimmed.replace(/^artifact:/i, '')}`;
}

function artifactSourceLabel(
  link: LedgerIssueDetailArtifactLink | null,
  authoredRef: string | null,
): string {
  if (authoredRef) return 'referenced';
  if (link) return link.link_type.replace(/_/g, ' ');
  return 'referenced';
}

function artifactTitle(artifact: LedgerIssueDetailAssociatedArtifact): string {
  return artifact.title
    || artifact.logical_name
    || artifactFileLabel(artifact.uri)
    || displayResourceRef(artifact.uri)
    || compactArtifactBlobRef(`artifact-blob:${artifact.content_hash}`);
}

function artifactTypedRef(
  artifact: LedgerIssueDetailAssociatedArtifact,
  link: LedgerIssueDetailArtifactLink | null,
  authoredRef: string | null,
): string {
  if (authoredRef) return displayResourceRef(authoredRef);
  if (link?.target_id) return displayResourceRef(link.target_id);
  if (link?.link_kind === 'living') {
    const seriesRef = link.series_ref ?? link.series_id;
    if (seriesRef) return displayResourceRef(seriesRef);
  }
  if (link?.series_ref && typeof link.resolved_version_no === 'number') {
    return `${displayResourceRef(link.series_ref)}@${link.resolved_version_no}`;
  }
  if (artifact.ref) return displayResourceRef(artifact.ref);
  return compactArtifactRef(artifact.id);
}

function artifactMetaLabel(artifact: LedgerIssueDetailAssociatedArtifact): string {
  return [
    artifact.role,
    artifact.media_type,
    artifact.provider_id,
    artifact.availability === 'unchecked' ? null : artifact.availability,
  ].filter(Boolean).join(' · ');
}

function artifactFileLabel(uri: string): string {
  if (!uri.startsWith('file://')) return '';
  const pathname = uri.slice('file://'.length);
  const basename = pathname.split(/[\\/]/).filter(Boolean).at(-1) ?? '';
  return basename && !/^[0-9a-f]{64}$/i.test(basename) ? basename : '';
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
  authRequests: LedgerIssueDetailAuthRequest[],
): RenderTimelineEntry[] {
  const authEntries = authRequests
    .filter((auth) => auth.status === 'completed')
    .map((auth) => ({
      id: `auth:${auth.id}:${auth.link_type}`,
      kind: 'auth' as const,
      auth,
      created_at: auth.resolved_at ?? auth.approved_at ?? auth.link_created_at ?? auth.created_at ?? 0,
    }))
    .filter((entry) => entry.created_at > 0);
  return [...timeline, ...authEntries].sort((a, b) => {
    const timeDelta = a.created_at - b.created_at;
    if (timeDelta !== 0) return timeDelta;
    return timelineRank(a) - timelineRank(b);
  });
}

function timelineRank(entry: RenderTimelineEntry): number {
  if (entry.kind === 'body') return 0;
  if (entry.kind === 'comment') return 1;
  if (entry.kind === 'auth') return 2;
  if (entry.kind === 'checkpoint') return 3;
  return 4;
}

function TimelineEntryCard({
  entry,
  detail,
  onOpenEntity,
  onOpenNote,
  onRemoveNote,
  removingNotes,
}: {
  entry: RenderTimelineEntry;
  detail: LedgerIssueDetailProjection;
  onOpenEntity?: LedgerIssueDetailProps['onOpenEntity'];
  onOpenNote: (note: InterfaceNote, ordinal: number) => void;
  onRemoveNote?: (note: InterfaceNote, commentId: string) => Promise<void>;
  removingNotes: ReadonlySet<string>;
}): JSX.Element {
  if (entry.kind === 'auth') {
    return (
      <button
        type="button"
        className="ledger-timeline-event ledger-timeline-event--auth"
        disabled={!onOpenEntity}
        onClick={() => onOpenEntity?.('auth_request', entry.auth.id)}
      >
        <span className="ledger-timeline-event__dot" aria-hidden="true" />
        <span className="ledger-timeline-event__text">
          <strong>{authEvidenceLinkLabel(entry.auth)}</strong>
          <span>{entry.auth.title || entry.auth.id}</span>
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
      className="ledger-comment-card ledger-timeline-card"
      id={entry.kind === 'comment' ? `comment-${entry.comment_id}` : 'comment-0'}
      data-comment-ordinal={String(entry.ordinal)}
    >
      <div className="ledger-comment-card__header">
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
        <LedgerRenderedBody className="ledger-comment-card__body spec-panel" source={entry.body} empty={isBody ? 'No description.' : ''} detail={detail} />
      )}
    </div>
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



/** A related issue's id, qualified with its project when that is not `projectId`. */
function relatedIssueId(related: LedgerIssueSummaryRef, projectId: string): string {
  return related.project_id === projectId ? related.display_id : `${related.project_ref}/${related.display_id}`;
}


function DependencyList({
  dependencies,
  projectId,
  onOpenEntity,
}: {
  dependencies: LedgerIssueSummaryRef[];
  projectId: string;
  onOpenEntity?: LedgerIssueDetailProps['onOpenEntity'];
}): JSX.Element {
  return (
    <div className="ledger-dependency-list">
      {dependencies.map((dependency) => (
        <button
          key={dependency.id}
          type="button"
          className="ledger-dependency-row"
          disabled={!onOpenEntity}
          onClick={() => onOpenEntity?.('issue', dependency.display_id, dependency.project_ref)}
        >
          <code>{relatedIssueId(dependency, projectId)}</code>
          <strong>{dependency.title}</strong>
          <StatusIndicator entry={issueState(dependency.status, dependency.resolution)} display="icon" />
          {dependency.status === 'open' && <span className="ledger-dependency-row__warning">Open prerequisite</span>}
        </button>
      ))}
    </div>
  );
}


function AuthEvidenceShelf({
  authRequests,
  onOpenEntity,
}: {
  authRequests: LedgerIssueDetailAuthRequest[];
  onOpenEntity?: LedgerIssueDetailProps['onOpenEntity'];
}): JSX.Element {
  return (
    <div className="ledger-evidence-list">
      {authRequests.map((auth) => (
        <button
          key={`${auth.id}:${auth.link_type}`}
          type="button"
          className="ledger-evidence-row"
          disabled={!onOpenEntity}
          onClick={() => onOpenEntity?.('auth_request', auth.id)}
        >
          <span>{authEvidenceLinkLabel(auth)}</span>
          <strong>{auth.title || auth.id}</strong>
          <code>{auth.status}{auth.head_branch ? ` · ${auth.head_branch}` : ''}</code>
        </button>
      ))}
    </div>
  );
}

function AuthEvidenceModal({
  authRequests,
  onOpenEntity,
  onClose,
}: {
  authRequests: LedgerIssueDetailAuthRequest[];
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
          <button type="button" className="ledger-icon-button" aria-label="Close auth evidence" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
        <AuthEvidenceShelf
          authRequests={authRequests}
          onOpenEntity={onOpenEntity ? (type, id, repoId) => {
            onClose();
            onOpenEntity(type, id, repoId);
          } : undefined}
        />
      </div>
    </div>
  );
}



function SectionTitle({ title, count }: { title: string; count?: number }): JSX.Element {
  return (
    <h3 className="ledger-section-title">
      <span>{title}</span>
      {count !== undefined && <em>{count}</em>}
    </h3>
  );
}

function ShelfTitle({ title, count }: { title: string; count: number }): JSX.Element {
  return (
    <>
      <span>{title}</span>
      <em className="ledger-collapsible-panel__count">{count}</em>
    </>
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

const NO_COMMANDS: readonly MandibleCommand[] = [];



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

function authEvidenceLinkLabel(auth: LedgerIssueDetailAuthRequest): string {
  if (auth.link_type === 'resolves' || auth.link_type === 'fixed_by') return 'resolved by';
  if (auth.link_type === 'references') return 'referenced by';
  return `${auth.link_type.replace(/_/g, ' ')} by`;
}
