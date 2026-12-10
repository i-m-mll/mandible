import { ArrowUp, Pencil } from 'lucide-react';
import {
  command, unless, useRegisterCommands, type CatalogueCommand, type EntityCommand, type MandibleCommand,
} from '../../commands';
import { CommandMenuItems } from '../../components/shared/CommandMenuItems';
import { DetailPaneIconAction } from '../../components/shared/DetailPaneIconAction';
import { DocumentChangeActions } from '../../components/shared/DocumentChangeActions';
import { DocumentCommentsButton, useDocumentComments } from '../../components/shared/DocumentComments';
import { isLargeMarkdownDocument, type MarkdownChangePosition, type MarkdownDocumentHandle } from '../../components/MarkdownDocument';
import { useQuery } from '@tanstack/react-query';
import { queryClient } from '../../query/client';
import { ROUTE_DATA_FRESH_MS } from '../../query/policy';
import { browserResourceKeys } from '../../query/browserResources';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';

import {
  getBriefing,
  getBriefingReviewedMarkdown,
  getClientAuthWhoami,
  isApiErrorStatus,
  postBriefingAnswers,
  postBriefingAnnotations,
  postBriefingCurrentRound,
  postBriefingSubmission,
  updateBriefingTitle,
  type BriefingAnswerOperation,
  type BriefingDirectiveItem,
  type BriefingProjection,
  type BriefingReadTarget,
  type BriefingResponseValue,
  type BriefingRoundSummary,
  type BriefingSubmissionAnswer,
  type BriefingSubmissionOverlaySummary,
  type InstanceInfo,
} from '../../api';
import { useRouteLoad, useViewActive } from '../../app-shell';
import { appTip } from '../../components/shared/AppHoverTips';
import { DetailHeaderIdentity, IdentityEvidenceMark } from '../../components/shared/DetailHeaderIdentity';
import { SignedActionNotice, SignedActionPending, signedActionTip, submissionEvidence, useSignedActions } from '../../components/shared/SignedAction';
import type { SubmissionAttestationView } from '../../../../src/feedback/review-attestation';
import { DetailPaneHeader } from '../../components/shared/DetailPaneHeader';
import { DetailPaneFooter } from '../../components/shared/DetailPaneFooter';
import { StatusIndicator } from '@window-shell/react/indicators';
import { STATES } from '../../components/shared/status';
import { DetailPaneMenuTrigger } from '../../components/shared/DetailPaneMenuTrigger';
import { DetailPaneModal } from '../../components/shared/DetailPaneModal';
import { DetailPaneReadingColumn, DetailPaneShell, metadataItems } from '../../components/shared/DetailPaneShell';
import { DetailPaneNotice } from '../../components/shared/DetailPaneNotice';
import { useAnchoredMenu } from '../../hooks/useAnchoredMenu';

import { artifactDetailHref, displayResourceRef } from '../../resource-refs';
import { shortRouteId } from '../../routing';
import { typedRef } from '../../identity-refs';
import {
  effectiveDraft,
  loadBriefingDraft,
  responseValuesEqual,
  saveBriefingDraft,
  type BriefingDraft,
  type BriefingDraftScope,
} from './briefing-round-view-state';
import { BriefingDocumentPanel } from './BriefingDocumentPanel';
import { useProjectLabels } from '../../hooks/useProjectLabels';
import { usePersistedScrollPosition } from '../../hooks/usePersistedScrollPosition';

/**
 * A displayed annotation set: a selection within the round it was submitted for.
 * `latestRoundId` is the latest round when the set was chosen while following the latest round, and null otherwise.
 */
export type BriefingOverlaySelection = { roundId: string; submissionId: string; latestRoundId: string | null };

type BriefingDocumentRendererProps = {
  briefingId: string;
  briefingTitle?: string;
  briefingDescription?: string | null;
  /** The projects of the Briefing's logical Artifact. */
  projectIds?: readonly string[];
  roundId?: string | null;
  /** The annotation set shown when the round opens, as chosen from another round's footer. */
  initialOverlay?: BriefingOverlaySelection | null;
  displayContext?: { groupId: string; proposalBundleId: string | null };
  instance: InstanceInfo | null;
  onBriefingChange?(briefing: BriefingProjection | null): void;
  onTitleChange?(title: string): void;
  /** `roundId` is null for the latest round; `overlayId` names the annotation set to show in it. */
  onRoundChange?(roundId: string | null, overlayId?: string): void;
};

function storageOrNull(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function meaningful(value: BriefingResponseValue | null): boolean {
  if (!value) return false;
  if ('text' in value) return value.text.trim().length > 0;
  if ('option_keys' in value) return value.option_keys.length > 0;
  return true;
}

function inputId(item: BriefingDirectiveItem): string {
  return `briefing-directive-${item.id}`.replace(/[^A-Za-z0-9_-]/g, '-');
}

function draftStorageScope(briefingId: string, round: BriefingProjection): BriefingDraftScope | null {
  if (!round.document) return null;
  return round.selected_round_id === null
    ? { briefingId, roundId: CURRENT_ENTRY, artifactVersionId: round.selected_current.blob, profile: round.document.profile }
    : { briefingId, roundId: round.selected_round_id, artifactVersionId: round.document.artifact_version_id, profile: round.document.profile };
}

/** The route value, and selector entry, of the current text while no round holds it. */
const CURRENT_ENTRY = 'current';

/** Whether the projection shows what the route asks for: a round by id prefix, Current, or the server's default. */
function showsRoute(round: BriefingProjection, roundId: string | null): boolean {
  const shownCurrent = round.selected_round_id === null || round.selected_round_id === round.current?.round_id;
  if (roundId === CURRENT_ENTRY) return shownCurrent;
  if (roundId) return round.selected_round_id?.startsWith(roundId) === true;
  return shownCurrent || round.selected_round_id === round.latest_round_id;
}

/** The text a projection shows, for keys that must change when the text does. */
function shownTextKey(round: BriefingProjection): string {
  return round.selected_round_id === null ? `${CURRENT_ENTRY}:${round.selected_current.blob}` : round.selected_round_id;
}

function draftScopeKey(scope: BriefingDraftScope | null, userId: string | null): string | null {
  return scope ? `${userId ?? 'memory'}:${scope.briefingId}:${scope.roundId}:${scope.artifactVersionId}:${scope.profile}` : null;
}

const occurrenceDateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const publishedFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function roundTimestamp(round: BriefingRoundSummary): number | null {
  const timestamp = new Date(round.created_at).getTime();
  return Number.isFinite(timestamp) ? timestamp : null;
}

function briefingRoundOptions(rounds: readonly BriefingRoundSummary[]): Array<{ round: BriefingRoundSummary; label: string }> {
  const sorted = [...rounds].sort((left, right) => {
    const leftTimestamp = roundTimestamp(left);
    const rightTimestamp = roundTimestamp(right);
    if (leftTimestamp !== null && rightTimestamp !== null && leftTimestamp !== rightTimestamp) return rightTimestamp - leftTimestamp;
    if (leftTimestamp === null && rightTimestamp !== null) return 1;
    if (leftTimestamp !== null && rightTimestamp === null) return -1;
    const leftOrdinal = Number.isFinite(left.ordinal) ? left.ordinal : Number.NEGATIVE_INFINITY;
    const rightOrdinal = Number.isFinite(right.ordinal) ? right.ordinal : Number.NEGATIVE_INFINITY;
    if (leftOrdinal !== rightOrdinal) return rightOrdinal - leftOrdinal;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
  const bases = sorted.map((round) => {
    const timestamp = roundTimestamp(round);
    return { round, label: timestamp === null ? 'Unknown occurrence' : occurrenceDateTimeFormatter.format(timestamp) };
  });
  const counts = new Map<string, number>();
  for (const entry of bases) counts.set(entry.label, (counts.get(entry.label) ?? 0) + 1);
  return bases.map(({ round, label }) => ({
    round,
    label: `${label}${(counts.get(label) ?? 0) > 1 ? ` · #${round.ordinal}` : ''}`,
  }));
}

export function BriefingDocumentRenderer({
  briefingId,
  briefingTitle,
  briefingDescription = null,
  projectIds = [],
  roundId = null,
  initialOverlay = null,
  displayContext,
  instance,
  onBriefingChange,
  onTitleChange,
  onRoundChange,
}: BriefingDocumentRendererProps): JSX.Element {
  const active = useViewActive();
  const projectLabel = useProjectLabels();
  const [draft, setDraft] = useState<BriefingDraft>({});
  const [draftScope, setDraftScope] = useState<string | null>(null);
  const draftBaseline = useRef<{ scope: string | null; values: BriefingDraft } | null>(null);
  const [validationErrors, setValidationErrors] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [contentGate, setContentGate] = useState<string | null>(null);
  const [pendingSuggestion, setPendingSuggestion] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [showChanges, setShowChanges] = useState(false);
  const [changePosition, setChangePosition] = useState<MarkdownChangePosition>({ index: 0, total: 0 });
  const [branchPicker, setBranchPicker] = useState(false);
  const documentRef = useRef<MarkdownDocumentHandle>(null);
  const comments = useDocumentComments(`${briefingId}:${roundId ?? 'latest'}`);
  const [documentFailure, setDocumentFailure] = useState<string | null>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameTitle, setRenameTitle] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const signed = useSignedActions();
  const [overlay, setOverlay] = useState<BriefingOverlaySelection | null>(initialOverlay);
  const selectedOverlayId = overlay?.submissionId ?? null;
  const readTarget = (selection: BriefingOverlaySelection | null): BriefingReadTarget => selection
    ? { roundId: selection.roundId, submissionId: selection.submissionId } : { roundId };
  const comparisonPreferenceKey = `mandible:briefing-comparison:${briefingId}:${roundId ?? 'latest'}`;
  const [comparisonPreference, setComparisonPreference] = useState<{ scope: string; value: string } | null>(null);
  const comparisonChoice = comparisonPreference?.scope === comparisonPreferenceKey
    ? comparisonPreference.value : storageOrNull()?.getItem(comparisonPreferenceKey) ?? '';
  const [comparisonBranch, comparisonCommit = null] = comparisonChoice.split(' ');
  const chooseComparison = (value: string) => {
    setComparisonPreference({ scope: comparisonPreferenceKey, value });
    setShowChanges(true);
    setActionsOpen(false);
    if (value) storageOrNull()?.setItem(comparisonPreferenceKey, value);
    else storageOrNull()?.removeItem(comparisonPreferenceKey);
  };
  const [resultId, setResultId] = useState<string | null>(null);
  const [resultCopied, setResultCopied] = useState(false);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearBusy, setClearBusy] = useState(false);
  const headerRef = useRef<HTMLElement>(null);
  const actionsTriggerRef = useRef<HTMLButtonElement>(null);
  const actionsMenuRef = useRef<HTMLDivElement>(null);
  const actionsMenuStyle = useAnchoredMenu({
    open: actionsOpen,
    anchorRef: actionsTriggerRef,
    menuRef: actionsMenuRef,
    onDismiss: () => setActionsOpen(false),
    onEscape: branchPicker ? () => setBranchPicker(false) : undefined,
  });
  const mutationSequence = useRef(0);
  const selectionKey = (overlayId: string | null) => `${briefingId}:${roundId ?? 'latest'}:${overlayId ?? 'respond-now'}`;
  const currentSelection = useRef(selectionKey(selectedOverlayId));
  currentSelection.current = selectionKey(selectedOverlayId);

  const projectionKey = browserResourceKeys.briefingProjection(briefingId, roundId, selectedOverlayId, displayContext, comparisonCommit);
  const projectionQuery = useQuery({
    queryKey: projectionKey,
    queryFn: async ({ signal }) => {
      const round = await getBriefing(briefingId, readTarget(overlay), signal, displayContext, comparisonCommit);
      if (round.briefing_id !== briefingId || !showsRoute(round, overlay?.roundId ?? roundId)) {
        throw new Error('The Briefing service returned a mismatched immutable round.');
      }
      return round;
    },
    enabled: active,
    staleTime: ROUTE_DATA_FRESH_MS,
    placeholderData: (previous, previousQuery) => previousQuery?.queryKey[2] === briefingId && previousQuery.queryKey[3] === roundId ? previous : undefined,
    refetchOnWindowFocus: true,
  }, queryClient);
  const identityQuery = useQuery({
    queryKey: ['local', 'identity'],
    queryFn: () => getClientAuthWhoami(),
    enabled: active,
    refetchOnWindowFocus: true,
  }, queryClient);
  const userId = identityQuery.data?.authenticated ? identityQuery.data.user?.id ?? null : null;
  const userKind = identityQuery.data?.user?.kind ?? null;
  const load = {
    round: projectionQuery.data ?? null,
    loading: projectionQuery.isFetching || identityQuery.isPending,
    error: projectionQuery.error?.message ?? identityQuery.error?.message ?? null,
  };
  const reconcile = useCallback(async (selection: BriefingOverlaySelection | null = overlay) => {
    const key = browserResourceKeys.briefingProjection(briefingId, roundId, selection?.submissionId ?? null, displayContext, comparisonCommit);
    await queryClient.cancelQueries({ queryKey: key, exact: true });
    try {
      return await queryClient.fetchQuery({
        queryKey: key,
        queryFn: ({ signal }) => getBriefing(briefingId, readTarget(selection), signal, displayContext, comparisonCommit),
        staleTime: 0,
      });
    } catch {
      return null;
    }
  }, [briefingId, roundId, overlay, displayContext?.groupId, displayContext?.proposalBundleId, comparisonCommit]);

  useEffect(() => {
    const latest = projectionQuery.data?.latest_round_id;
    if (!overlay?.latestRoundId || !latest || latest === overlay.latestRoundId) return;
    setOverlay(null);
    currentSelection.current = selectionKey(null);
  }, [projectionQuery.data, overlay]);

  useRouteLoad((register) => {
    if (projectionQuery.isStale) register(projectionQuery.refetch({ cancelRefetch: false }));
  }, [briefingId, roundId, selectedOverlayId, displayContext?.groupId, displayContext?.proposalBundleId, comparisonCommit]);

  useEffect(() => {
    const round = projectionQuery.data;
    if (!round || !identityQuery.data) return;
    onBriefingChange?.(round);
    const storageScope = draftStorageScope(briefingId, round);
    const nextDraftScope = draftScopeKey(storageScope, userId);
    const nextBaseline = effectiveDraft(round.items);
    const previousBaseline = draftBaseline.current;
    draftBaseline.current = { scope: nextDraftScope, values: nextBaseline };
    setDraft((current) => {
      if (round.selected_submission_overlay) return nextBaseline;
      if (draftScope === nextDraftScope && previousBaseline?.scope === nextDraftScope) {
        // Refresh canonical defaults without overwriting values the user edited.
        let reconciled = current;
        for (const [id, value] of Object.entries(nextBaseline)) {
          if ((!(id in current) || responseValuesEqual(current[id], previousBaseline.values[id] ?? null))
            && !responseValuesEqual(current[id] ?? null, value)) {
            if (reconciled === current) reconciled = { ...current };
            reconciled[id] = value;
          }
        }
        return reconciled;
      }
      const stored = storageScope ? loadBriefingDraft(storageOrNull(), userId, storageScope, round.items) : {};
      return Object.keys(stored).length > 0 ? stored : effectiveDraft(round.items);
    });
    setDraftScope(round.selected_submission_overlay ? null : nextDraftScope);
  }, [projectionQuery.data, identityQuery.data, userId, briefingId, draftScope]);

  useEffect(() => {
    mutationSequence.current += 1;
    setBusy(false);
    setContentGate(null);
    setPendingSuggestion(false);
    setSuggesting(false);
    setChangePosition({ index: 0, total: 0 });
    setDocumentFailure(null);
    setValidationErrors({});
    setStatus(null);
    setExportBusy(false);
    setExportError(null);
    setMutationError(null);
    setResultId(null);
    setResultCopied(false);
    setClearConfirmOpen(false);
    setClearBusy(false);
  }, [briefingId, roundId]);

  useEffect(() => {
    if (!load.round || load.round.selected_submission_overlay) return;
    const scope = draftStorageScope(briefingId, load.round);
    if (!scope || draftScope !== draftScopeKey(scope, userId)) return;
    saveBriefingDraft(storageOrNull(), userId, scope, draft);
  }, [briefingId, draft, draftScope, load.round, userId]);

  const round = load.round;
  const bodyRef = useRef<HTMLDivElement>(null);
  usePersistedScrollPosition(bodyRef, round ? `briefing:${briefingId}:${round.selected_round_id ?? CURRENT_ENTRY}` : null, undefined, 'app-session');
  const setValue = (itemId: string, value: BriefingResponseValue | null) => {
    setDraft((current) => ({ ...current, [itemId]: value }));
    setValidationErrors((current) => {
      if (!current[itemId] || !meaningful(value)) return current;
      const next = { ...current };
      delete next[itemId];
      return next;
    });
    setStatus(null);
  };

  const canEditRound = Boolean(
    load.error === null
    && round?.valid
    && !round.selected_submission_overlay
    && round.briefing_id === briefingId
    && (round.selected_round_id === null || round.selected_round_id === round.round_id)
    && showsRoute(round, roundId)
    && userId
    && userKind === 'human'
    && draftScope !== null && draftScope === draftScopeKey(draftStorageScope(briefingId, round), userId)
    && round.items.every((item) => item.responseVisible)
    && (round.state === 'open' || round.state === 'submitted')
    && !projectionQuery.isPlaceholderData
    && !projectionQuery.isError
    && round.directive_binding?.status === 'valid'
    && instance?.allowed_effects?.includes('ledger:write') === true,
  );
  const canMutate = canEditRound && !load.loading;
  const requiredIncomplete = Boolean(round?.items.some((item) => item.item_kind === 'item' && item.revision.required && !meaningful(draft[item.id] ?? null)));
  const draftDiffers = Boolean(round?.items.some((item) => item.item_kind === 'item'
    && !responseValuesEqual(draft[item.id] ?? null, item.effective_response?.value ?? null)));
  const currentAnswerIds = (round?.items ?? []).flatMap((item) => item.effective_response ? [item.effective_response.response_event_id] : []);
  const currentAnnotationIds = (round?.annotations ?? []).map((annotation) => annotation.annotation_event_id);
  const frozenAnnotationIds = new Set(round?.latest_frozen_membership?.annotation_event_ids ?? []);
  const pendingAnnotations = (round?.annotations ?? []).filter(
    (annotation) => !frozenAnnotationIds.has(annotation.annotation_event_id),
  );
  const comparisonTarget = round?.document?.comparison_base?.target ?? null;
  const frozenComparisonTarget = round?.latest_frozen_membership?.comparison_target;
  const frozenMatches = Boolean(round?.latest_frozen_membership
    && (frozenComparisonTarget === undefined || JSON.stringify(frozenComparisonTarget) === JSON.stringify(comparisonTarget))
    && currentAnswerIds.length === round.latest_frozen_membership.answer_event_ids.length
    && currentAnnotationIds.length === round.latest_frozen_membership.annotation_event_ids.length
    && currentAnswerIds.every((id) => round.latest_frozen_membership!.answer_event_ids.includes(id))
    && currentAnnotationIds.every((id) => round.latest_frozen_membership!.annotation_event_ids.includes(id)));
  const emptyNoChange = !draftDiffers && currentAnswerIds.length === 0 && currentAnnotationIds.length === 0;
  const sendRestriction = !canMutate || round?.directive_binding?.status !== 'valid' || contentGate !== ''
    ? 'Send unavailable'
    : pendingSuggestion || busy || clearBusy ? 'Saving…'
      : requiredIncomplete ? 'Answers required'
        : emptyNoChange || (!draftDiffers && frozenMatches) ? 'Nothing to send' : null;
  const submitDisabled = sendRestriction !== null;

  /** The round that holds the shown text; the first write on an unrecorded current text records it. */
  const writableRoundId = async (shown: BriefingProjection): Promise<string> => {
    if (shown.selected_round_id !== null) return shown.selected_round_id;
    return (await postBriefingCurrentRound(briefingId, shown.selected_current)).round_id;
  };

  const submit = async () => {
    if (!round || !canMutate || busy || clearBusy || pendingSuggestion || contentGate !== '') return;
    const mutation = ++mutationSequence.current;
    const mutationIsCurrent = () => mutationSequence.current === mutation
      && currentSelection.current === selectionKey(null);
    const invalid: Record<string, string> = {};
    for (const item of round.items) {
      if (item.item_kind !== 'item' || !item.revision.required) continue;
      if (!meaningful(draft[item.id] ?? null)) invalid[item.id] = 'This answer is required.';
    }
    if (Object.keys(invalid).length > 0) {
      setValidationErrors(invalid);
      setStatus('Complete the required answers before submitting.');
      const first = round.items.find((item) => invalid[item.id]);
      if (first) window.setTimeout(() => {
        const control = document.getElementById(inputId(first));
        const focusTarget = control?.matches('input, textarea, button')
          ? control as HTMLElement
          : control?.querySelector<HTMLElement>('input, textarea, button');
        focusTarget?.focus();
      }, 0);
      return;
    }

    setBusy(true);
    setStatus(null);
    setMutationError(null);
    try {
      const submittedRoundId = await writableRoundId(round);
      const answerItems = round.items.filter((item) => item.item_kind === 'item');
      const operations: BriefingAnswerOperation[] = [];
      const changedItems: BriefingDirectiveItem[] = [];
      for (const item of answerItems) {
        const desired = draft[item.id] ?? null;
        const current = item.effective_response?.value ?? null;
        if (responseValuesEqual(desired, current)) continue;
        changedItems.push(item);
        operations.push({
          directive_key: item.client_item_key ?? item.id,
          operation: desired === null ? 'retract' : 'set',
          expected_response_event_id: item.effective_response?.response_event_id ?? null,
          ...(desired === null ? {} : { value: desired }),
        });
      }

      const answerResult = operations.length > 0
        ? await postBriefingAnswers(briefingId, submittedRoundId, operations)
        : { answer_event_ids: [] };
      if (answerResult.answer_event_ids.length !== operations.length) {
        throw new Error('The answer service returned an ambiguous answer-event result.');
      }
      const changedEventIds = new Map(changedItems.map((item, index) => [
        item.id,
        operations[index].operation === 'set' ? answerResult.answer_event_ids[index] : null,
      ]));
      const submissionAnswers: BriefingSubmissionAnswer[] = [];
      for (const item of answerItems) {
        if (changedEventIds.has(item.id)) {
          const eventId = changedEventIds.get(item.id);
          if (eventId) submissionAnswers.push({
            directive_key: item.client_item_key ?? item.id,
            response_event_id: eventId,
          });
        } else if (item.effective_response) {
          submissionAnswers.push({
            directive_key: item.client_item_key ?? item.id,
            response_event_id: item.effective_response.response_event_id,
          });
        }
      }
      const submission = await signed.run(briefingId, 'send', signal => postBriefingSubmission(briefingId, submittedRoundId, {
        ...(round.latest_submission_for_actor
          ? { supersedes_submission_id: round.latest_submission_for_actor.id }
          : {}),
        answers: submissionAnswers,
        comparison_target: comparisonTarget,
        annotations: (round.annotations ?? []).map((annotation) => ({
          annotation_event_id: annotation.annotation_event_id,
        })),
      }, signal));
      if (!submission) {
        if (mutationIsCurrent()) await reconcile(overlay);
        return;
      }
      const submittedScope = draftStorageScope(briefingId, round);
      if (submittedScope) saveBriefingDraft(storageOrNull(), userId, submittedScope, {});
      if (!mutationIsCurrent()) return;
      setOverlay(null);
      currentSelection.current = selectionKey(null);
      setResultId(submission.submission_id);
      setResultCopied(false);
      documentRef.current?.resetHistory();
      setSuggesting(false);
      const refreshed = await reconcile(null);
      if (refreshed) setDraft(effectiveDraft(refreshed.items));
      setStatus('Submitted.');
      setValidationErrors({});
    } catch (error) {
      if (!mutationIsCurrent()) return;
      const message = error instanceof Error ? error.message : String(error);
      setMutationError(isApiErrorStatus(error, 409) ? `The round changed. ${message}` : message);
      // The answer batch may have landed even when submit failed. Refetch both
      // ordinary failures and 409s, preserving the unsaved local draft.
      await reconcile(overlay);
    } finally {
      if (mutationIsCurrent()) setBusy(false);
    }
  };

  const selectSubmissionOverlay = (submission: BriefingSubmissionOverlaySummary | null) => {
    if (round && submission && submission.round_id !== round.selected_round_id) {
      onRoundChange?.(submission.round_id, submission.id);
      return;
    }
    setOverlay(submission && {
      roundId: submission.round_id, submissionId: submission.id, latestRoundId: roundId === null ? round?.latest_round_id ?? null : null,
    });
    setResultId(null);
    currentSelection.current = selectionKey(submission?.id ?? null);
  };

  const resetDraft = (projection: BriefingProjection) => {
    const nextDraft = effectiveDraft(projection.items);
    setDraft(nextDraft);
    const scope = draftStorageScope(briefingId, projection);
    if (scope) saveBriefingDraft(storageOrNull(), userId, scope, {});
    setValidationErrors({});
    setResultId(null);
    setResultCopied(false);
    setStatus('Draft cleared.');
  };

  const requestClear = () => {
    if (!round || busy || clearBusy || pendingSuggestion) return;
    setActionsOpen(false);
    if (round.selected_submission_overlay) {
      selectSubmissionOverlay(null);
      return;
    }
    if (pendingAnnotations.length === 0) {
      resetDraft(round);
      return;
    }
    if (canMutate) setClearConfirmOpen(true);
  };

  const confirmClear = async () => {
    if (!round || round.selected_round_id === null || !canMutate || clearBusy || pendingAnnotations.length === 0) return;
    const annotationIds = pendingAnnotations.map((annotation) => annotation.annotation_event_id);
    setClearBusy(true);
    setStatus(null);
    setMutationError(null);
    try {
      const result = await postBriefingAnnotations(briefingId, round.selected_round_id, annotationIds.map((annotationEventId) => ({
        operation: 'retract' as const,
        annotation_event_id: annotationEventId,
      })));
      if (result.annotation_event_ids.length !== annotationIds.length) {
        throw new Error('The annotation service returned an ambiguous clear result.');
      }
      const refreshed = await reconcile(null);
      resetDraft(refreshed ?? round);
      setClearConfirmOpen(false);
      setStatus(`${annotationIds.length} pending annotation${annotationIds.length === 1 ? '' : 's'} cleared.`);
    } catch (error) {
      setMutationError(error instanceof Error ? error.message : String(error));
      await reconcile(null);
    } finally {
      setClearBusy(false);
    }
  };

  const copyResultId = async () => {
    if (!resultId || !navigator.clipboard?.writeText) return;
    await navigator.clipboard.writeText(resultId);
    setResultCopied(true);
    window.setTimeout(() => setResultCopied(false), 1200);
  };

  const title = round?.title || briefingTitle || 'Briefing';
  const description = round?.description ?? briefingDescription;

  const openRename = () => {
    setActionsOpen(false);
    setRenameTitle(title);
    setRenameError(null);
    setRenameOpen(true);
  };

  const renameBriefing = async (event: FormEvent) => {
    event.preventDefault();
    const nextTitle = renameTitle.trim();
    if (!nextTitle || nextTitle === title || renameBusy) return;
    setRenameBusy(true);
    setRenameError(null);
    try {
      const updated = await updateBriefingTitle(briefingId, nextTitle);
      queryClient.setQueryData<BriefingProjection>(projectionKey, (current) => current ? { ...current, title: updated.title } : current);
      onTitleChange?.(updated.title);
      setRenameOpen(false);
      setStatus(updated.changed ? 'Briefing renamed.' : 'Briefing title unchanged.');
    } catch (error) {
      setRenameError(error instanceof Error ? error.message : String(error));
    } finally {
      setRenameBusy(false);
    }
  };

  const exportReviewedMarkdown = async () => {
    const submissionId = round?.latest_submission_for_actor?.id;
    if (!round || round.selected_round_id === null || !submissionId || exportBusy) return;
    setActionsOpen(false);
    setExportBusy(true);
    setExportError(null);
    try {
      const result = await getBriefingReviewedMarkdown(briefingId, round.selected_round_id, submissionId);
      const url = URL.createObjectURL(new Blob([result.markdown], { type: 'text/markdown;charset=utf-8' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = result.filename;
      anchor.click();
      URL.revokeObjectURL(url);
      setStatus(result.sha256 ? `Reviewed Markdown exported (${result.sha256.slice(0, 12)}…).` : 'Reviewed Markdown exported.');
    } catch (error) {
      setExportError(error instanceof Error ? error.message : String(error));
    } finally {
      setExportBusy(false);
    }
  };
  const roundOptions = briefingRoundOptions(round?.rounds ?? []);
  const selectedSummary = round?.rounds.find((candidate) => candidate.id === round.selected_round_id) ?? null;
  const unsentPrior = Boolean(selectedSummary && round?.rounds.some(candidate =>
    candidate.unsent_annotations && candidate.ordinal < selectedSummary.ordinal));
  const artifactVersionId = selectedSummary?.artifact_version_id ?? round?.document?.artifact_version_id ?? null;
  const artifactVersionRef = artifactVersionId
    ? artifactVersionId.startsWith('artifact-version:') ? artifactVersionId : `artifact-version:${artifactVersionId}`
    : null;
  const comparisonBranches = round?.document?.comparison_branches ?? [];
  const currentBranch = comparisonBranches.find(branch => branch.commit === comparisonCommit)
    ?? (comparisonCommit && comparisonBranch ? { name: comparisonBranch, commit: comparisonCommit } : null);
  const menuBranches = [
    ...currentBranch ? [currentBranch] : [],
    ...comparisonBranches.filter(branch => branch.name !== currentBranch?.name).slice(0, currentBranch ? 2 : 3),
  ];
  const defaultComparison = round?.document?.original_comparison_base
    ?? (!comparisonChoice ? round?.document?.comparison_base : null);
  const comparisonDefault = defaultComparison?.target;
  const comparisonVersionRef = comparisonDefault?.kind === 'artifact_version'
    ? comparisonDefault.artifact_version_id : defaultComparison?.artifact_version_id;
  const matchingRound = comparisonVersionRef ? roundOptions.find(({ round: version }) =>
    displayResourceRef(version.artifact_version_id) === displayResourceRef(comparisonVersionRef)) : undefined;
  const defaultComparisonLabel = displayContext?.proposalBundleId ? 'published version'
    : comparisonDefault?.kind === 'git_file'
      ? comparisonBranches.find(branch => branch.commit === comparisonDefault.commit)?.name ?? comparisonDefault.commit.slice(0, 8)
      : matchingRound && matchingRound.round.id === round?.document?.previous_round_id ? 'previous round'
        : matchingRound?.label ?? (comparisonVersionRef ? `version ${shortRouteId(comparisonVersionRef).replace(/^artifact-version:/, '')}` : null);
  const compareCommand = (key: string, title: string, value: string, checked: boolean): EntityCommand => ({
    id: `briefing.compare:${key}`, title, context: 'view', checked, enabled: true, run: () => chooseComparison(value),
  });
  const branchComparison = (branch: { name: string; commit: string }, title: string) =>
    compareCommand(branch.name, title, `${branch.name} ${branch.commit}`, comparisonCommit === branch.commit);
  const menuComparisons: EntityCommand[] = round ? [
    ...defaultComparisonLabel && (defaultComparison || displayContext?.proposalBundleId && comparisonChoice)
      ? [compareCommand('default', `Compare with ${defaultComparisonLabel}`, '', !comparisonChoice)] : [],
    ...menuBranches.map(branch => branchComparison(branch, `Compare with ${branch.name}`)),
  ] : [];
  const pickerComparisons = comparisonBranches.map(branch => branchComparison(branch, branch.name));
  const branchPickerBack: MandibleCommand = {
    id: 'briefing.closeBranchPicker', title: 'Compare with', icon: 'menuBack', enabled: true,
    run: () => { setBranchPicker(false); setActionsOpen(true); },
  };
  const branchPickerOpen: MandibleCommand = {
    id: 'briefing.openBranchPicker', title: 'Another branch…', enabled: true,
    run: () => { setBranchPicker(true); setActionsOpen(true); },
  };
  const attestations = new Map([round?.latest_submission_for_actor, round?.selected_submission_overlay]
    .flatMap(submission => submission?.attestation ? [[submission.id, submission.attestation] as const] : []));
  const clearDisabled = busy || clearBusy || pendingSuggestion
    || (!round?.selected_submission_overlay && pendingAnnotations.length > 0 && !canMutate);
  const briefingCommands: CatalogueCommand[] = round ? [
    ...userKind === 'human' ? [command('briefing.rename', { enabled: true, run: openRename })] : [],
    ...round.latest_submission_for_actor ? [command('briefing.exportReviewed', {
      display: exportBusy, ...unless(exportBusy && 'Exporting'), run: () => void exportReviewedMarkdown(),
    })] : [],
    ...round.valid ? [command('briefing.clear', { enabled: !clearDisabled, run: requestClear })] : [],
    ...resultId ? [command('briefing.copyResultId', { display: resultCopied, enabled: true, run: () => void copyResultId() })] : [],
  ] : [];
  const sourceCommand = round?.document ? command('briefing.toggleSource', {
    display: showSource, checked: showSource, enabled: true, run: () => setShowSource(current => !current),
  }) : null;
  useRegisterCommands([...briefingCommands, ...menuComparisons, ...sourceCommand ? [sourceCommand] : []]);
  const publishedAt = selectedSummary ? roundTimestamp(selectedSummary) : null;
  const artifactLink = round?.logical_artifact_id && (
    <a href={artifactDetailHref(displayResourceRef(round.logical_artifact_id))} {...appTip('Go to artifact')}>
      {displayResourceRef(round.logical_artifact_id)}
    </a>
  );
  const published = publishedAt === null ? null : `Published ${publishedFormatter.format(publishedAt)}`;
  const projects = projectIds.length > 0 ? projectIds.map(projectLabel).join(', ') : null;
  const metadata = metadataItems(projects, artifactLink, published);
  const menuMetadata = [
    ...description ? [{ label: 'Description', value: description }] : [],
    ...round?.selected_round_id ? [{
      label: 'Round ID',
      value: <DetailHeaderIdentity shortId={typedRef({ kind: 'briefing-round', id: round.selected_round_id })} copyValue={typedRef({ kind: 'briefing-round', id: round.selected_round_id })} />,
    }] : [],
    ...artifactVersionRef ? [{
      label: 'Pinned artifact version',
      value: <DetailHeaderIdentity shortId={displayResourceRef(artifactVersionRef)} copyValue={artifactVersionRef} copyLabel="Copy exact artifact-version ref" />,
    }] : [],
  ];
  const body = load.loading && !round
    ? null
    : load.error && !round
      ? <div className="briefing-empty">Briefing content is temporarily unavailable.</div>
      : !round
        ? <div className="briefing-empty" role="status">Briefing unavailable.</div>
        : !round.valid
          ? <div className="briefing-empty">The selected Briefing cannot be displayed.</div>
          : (
            <div className="briefing-document" data-testid="briefing-document-renderer">
              {Object.keys(validationErrors).length > 0 ? (
                <DetailPaneNotice severity="error" density="compact" source="briefing:validation">
                  Complete {Object.keys(validationErrors).length} required answer{Object.keys(validationErrors).length === 1 ? '' : 's'}.
                </DetailPaneNotice>
              ) : null}
              {round.document ? (
                <BriefingDocumentPanel key={`${shownTextKey(round)}:${selectedOverlayId ?? ''}`}
                  briefingId={briefingId} textKey={shownTextKey(round)} round={round} title={title}
                  postAnnotations={async operations => postBriefingAnnotations(briefingId, await writableRoundId(round), operations)}
                  canMutate={canEditRound && !busy && !clearBusy} draftIdentity={draftScope}
                  documentRef={documentRef} comments={comments} showChanges={showChanges} showSource={showSource}
                  suggesting={suggesting} onSuggest={() => setSuggesting(true)} onChangePosition={setChangePosition}
                  onRefresh={() => reconcile(overlay)} draft={draft}
                  validationErrors={validationErrors} onDirectiveValue={setValue}
                  onPendingSuggestionChange={setPendingSuggestion} onContentGateChange={setContentGate}
                  onDocumentFailureChange={setDocumentFailure} />
              ) : null}
              <div className="sr-only" role="status" aria-live="polite">{status}</div>
            </div>
          );
  return (
    <DetailPaneShell
      as="section"
      headerPlacement="frame"
      className="briefing-detail"
      headerClassName="briefing-detail__header"
      bodyClassName="briefing-detail__body"
      bodyRef={bodyRef}
      headerRef={headerRef}
      ariaBusy={load.loading}
      notice={<>
        <SignedActionNotice state={signed.states.get(briefingId)} source="briefing:signed-action"
          onDismiss={() => signed.dismiss(briefingId)} />
        {load.error || exportError || mutationError || (round && !round.valid) || documentFailure ? (
        <DetailPaneNotice severity="error" density="compact" title="Briefing needs attention">
          {[
            load.error,
            exportError,
            mutationError,
            round && !round.valid ? 'The selected Briefing projection is invalid or unsupported.' : null,
            documentFailure,
          ].filter(Boolean).join(' · ')}
        </DetailPaneNotice>
        ) : null}
      </>}
      header={(
        <DetailPaneHeader
          variant="entity"
          identity={{ kind: 'briefing', id: briefingId, link: { entity: 'briefing', ref: shortRouteId(briefingId) } }}
          title={<span {...appTip(title)}>{title}</span>}
          state={round && round.publication_mode !== 'published-report' ? { entry: STATES.briefingRound[round.state] } : undefined}
          menu={{ tags: { ref: `briefing:${briefingId}` }, metadata: menuMetadata }}
          versions={round ? {
            label: round.publication_mode === 'published-report' ? 'Report history' : 'Round occurrence',
            selected: round.selected_round_id ?? CURRENT_ENTRY,
            current: !round.current ? undefined
              : round.current.round_id ? { item: round.current.round_id } : { id: CURRENT_ENTRY },
            items: roundOptions.map(({ round: summary, label }, index) => ({
              id: summary.id, number: roundOptions.length - index, label, ref: { kind: 'briefing-round', id: summary.id },
              state: summary.unsent_annotations ? STATES.briefingAnnotations.unsent : undefined,
            })),
            onSelect: value => onRoundChange?.(value),
            follow: onRoundChange && { following: roundId === null, onFollow: () => onRoundChange(null) },
          } : undefined}
          actions={round ? (
            <>
              {round.document?.comparison_base && <DocumentChangeActions shown={showChanges} position={changePosition}
                onToggle={() => setShowChanges(current => !current)} onStep={direction => documentRef.current?.moveChange(direction)} />}
              {canEditRound && round.document?.source && !isLargeMarkdownDocument(round.document.source) && (
                <DetailPaneIconAction label="Suggest edits" aria-pressed={suggesting} disabled={contentGate !== ''}
                  onClick={() => setSuggesting(current => !current)}>
                  <Pencil className="app-icon" aria-hidden="true" />
                </DetailPaneIconAction>
              )}
              {round.document && <DocumentCommentsButton controller={comments} count={
                (round.annotations?.length ?? 0)
                + (round.standing_notes?.filter(note => !note.resolved).length ?? 0)
              } />}
              {unsentPrior && <StatusIndicator entry={STATES.briefingAnnotations.unsentPrior} display="icon" />}
              <SignedActionPending state={signed.states.get(briefingId)} onCancel={() => signed.cancel(briefingId)} />
              {round.valid && !round.selected_submission_overlay && <DetailPaneIconAction className="briefing-send" label={pendingAnnotations.length ? `Send (${pendingAnnotations.length})` : 'Send'}
                tip={sendRestriction ?? signedActionTip('send')} aria-disabled={submitDisabled} aria-busy={busy}
                onClick={() => { if (!submitDisabled) void submit(); }}>
                <ArrowUp className="app-icon" aria-hidden="true" />
                {pendingAnnotations.length > 0 && <span className="sidebar-search-filter__badge" aria-hidden="true">{pendingAnnotations.length}</span>}
              </DetailPaneIconAction>}
              <DetailPaneMenuTrigger buttonRef={actionsTriggerRef} label="Briefing actions" expanded={actionsOpen}
                onClick={() => { setBranchPicker(false); setActionsOpen(open => !open); }} />
              {actionsOpen ? (
                <div ref={actionsMenuRef} className="detail-pane-menu app-anchored-menu"
                  role="menu" popover="manual" style={actionsMenuStyle}>
                  {branchPicker ? <>
                    <CommandMenuItems commands={[branchPickerBack]} onClose={() => setActionsOpen(false)} />
                    <CommandMenuItems commands={pickerComparisons} onClose={() => setActionsOpen(false)} choices />
                  </> : <>
                    <CommandMenuItems commands={briefingCommands} onClose={() => setActionsOpen(false)} />
                    <CommandMenuItems commands={menuComparisons} onClose={() => setActionsOpen(false)} choices />
                    {comparisonBranches.length > 0 && <CommandMenuItems commands={[branchPickerOpen]} onClose={() => setActionsOpen(false)} />}
                    {sourceCommand && <CommandMenuItems commands={[sourceCommand]} onClose={() => setActionsOpen(false)} />}
                  </>}
                </div>
              ) : null}
            </>
          ) : undefined}
          actionsLabel="Briefing actions"
        />
      )}
      footer={round?.valid ? {
        content: <DetailPaneFooter view="briefing" ariaLabel="Briefing footer" tabs={[{
          id: 'annotation-sets', label: 'Annotation sets', icon: 'annotate',
          ...(round.submission_overlays.length ? {
            summary: { text: String(round.submission_overlays.length) },
            panel: <AnnotationSets sets={round.submission_overlays} selectedId={selectedOverlayId} attestations={attestations}
              onSelect={set => selectSubmissionOverlay(set.id === selectedOverlayId ? null : set)} />,
          } : { empty: true }),
        }]} />,
      } : undefined}
      overlays={(
        <>
          <DetailPaneModal
            open={renameOpen}
            onClose={() => { if (!renameBusy) setRenameOpen(false); }}
            titleId="briefing-rename-title"
            title="Rename Briefing"
            closeLabel="Close Rename Briefing"
            excludeAboveRef={headerRef}
            scrollOwnerSelector=".feedback-collection-shell__content"
            panelClassName="briefing-detail__rename"
          >
            <form className="briefing-detail__rename-form" onSubmit={(event) => void renameBriefing(event)}>
              <label htmlFor="briefing-rename-input">Briefing title</label>
              <input id="briefing-rename-input" autoFocus value={renameTitle}
                disabled={renameBusy} onChange={(event) => setRenameTitle(event.currentTarget.value)} />
              {renameError ? <DetailPaneNotice severity="error" title="Briefing rename failed">{renameError}</DetailPaneNotice> : null}
              <div className="briefing-detail__rename-actions">
                <button type="button" className="btn btn--ghost btn--sm" disabled={renameBusy} onClick={() => setRenameOpen(false)}>Cancel</button>
                <button type="submit" className="briefing-primary" disabled={renameBusy || !renameTitle.trim() || renameTitle.trim() === title}>
                  {renameBusy ? 'Saving…' : 'Save'}
                </button>
              </div>
            </form>
          </DetailPaneModal>
          <DetailPaneModal
            open={clearConfirmOpen}
            onClose={() => { if (!clearBusy) setClearConfirmOpen(false); }}
            titleId="briefing-clear-annotations-title"
            title={`Clear ${pendingAnnotations.length} annotation${pendingAnnotations.length === 1 ? '' : 's'}?`}
            closeLabel="Cancel clearing annotations"
            excludeAboveRef={headerRef}
            scrollOwnerSelector=".feedback-collection-shell__content"
            panelClassName="briefing-clear-confirmation"
          >
            <p>This will permanently delete exactly {pendingAnnotations.length} pending annotation{pendingAnnotations.length === 1 ? '' : 's'}. Submitted annotation sets remain unchanged.</p>
            <div className="briefing-clear-confirmation__actions">
              <button type="button" className="btn btn--ghost btn--sm" disabled={clearBusy} onClick={() => setClearConfirmOpen(false)}>Cancel</button>
              <button type="button" className="btn btn--danger btn--sm" disabled={clearBusy} onClick={() => void confirmClear()}>
                {clearBusy ? 'Deleting…' : `Delete ${pendingAnnotations.length} annotation${pendingAnnotations.length === 1 ? '' : 's'}`}
              </button>
            </div>
          </DetailPaneModal>
        </>
      )}
    >
      <DetailPaneReadingColumn metadata={metadata} prose>{body}</DetailPaneReadingColumn>
    </DetailPaneShell>
  );
}

/** Every round's annotation sets, newest round first; a set from another round opens that round. */
function AnnotationSets({ sets, selectedId, attestations, onSelect }: {
  sets: readonly BriefingSubmissionOverlaySummary[];
  selectedId: string | null;
  attestations: ReadonlyMap<string, SubmissionAttestationView>;
  onSelect(set: BriefingSubmissionOverlaySummary): void;
}): JSX.Element {
  return (
    <div className="briefing-annotation-sets" role="list" aria-label="Annotation sets">
      {sets.map(set => {
        const actor = set.actor.display_name || set.actor.slug;
        return (
          <button key={set.id} type="button" role="listitem" className="briefing-annotation-sets__row"
            aria-pressed={set.id === selectedId} aria-label={`Round ${set.round_ordinal} annotation set by ${actor}`}
            onClick={() => onSelect(set)}>
            <span className="briefing-annotation-sets__round">Round {set.round_ordinal}</span>
            <span className="briefing-annotation-sets__actor">
              {actor}
              {attestations.has(set.id) && <>{' '}<IdentityEvidenceMark evidence={submissionEvidence(attestations.get(set.id)!)} /></>}
            </span>
            <span className="briefing-annotation-sets__count">{set.annotation_count} annotation{set.annotation_count === 1 ? '' : 's'}</span>
            <time dateTime={new Date(set.created_at).toISOString()}>{occurrenceDateTimeFormatter.format(new Date(set.created_at))}</time>
          </button>
        );
      })}
    </div>
  );
}
