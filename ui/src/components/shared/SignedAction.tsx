import { useCallback, useRef, useState } from 'react';
import type { ApprovalPhase } from '../../../../src/contracts';
import type { SigningRefusalCode } from '../../../../src/operator-signing/authority';
import type { SubmissionAttestationView } from '../../../../src/feedback/review-attestation';
import { ApiError } from '../../api';
import { viewHref } from '../../routing';
import { Icon } from '../icons/Icon';
import { StatusIndicator } from '@window-shell/react/indicators';
import { ContextualAction } from './ContextualAction';
import { DetailPaneIconAction } from './DetailPaneIconAction';
import { DetailPaneNotice } from './DetailPaneNotice';
import { relabel, STATES } from './status';
import './SignedAction.css';
import type { IdentityEvidence } from './DetailHeaderIdentity';

/** An operator outcome the approval key signs: one click, one Touch ID match. */
export type SignedVerb = 'approve' | 'return' | 'send';

/** Where a signed action stands before its Touch ID sheet resolves; the daemon reports the steps an approval takes first. */
export type SigningStep = 'checking' | ApprovalPhase;

type SigningRefusal = {
  title: string;
  /** Null when the daemon's own message is the explanation. */
  body: string | null;
  severity: 'info' | 'warning' | 'error';
  /** No usable approval key: the operator enrolls in Settings → Approvals. */
  setUp: boolean;
};

export type SignedActionState =
  | { kind: 'signing'; verb: SignedVerb; step: SigningStep }
  | { kind: 'refused'; verb: SignedVerb; refusal: SigningRefusal; detail: string };

const NOT_SET_UP: SigningRefusal = {
  title: 'Touch ID is not set up',
  body: 'Enroll in Settings, then try again.',
  severity: 'warning',
  setUp: true,
};

const REFUSALS: Record<SigningRefusalCode, SigningRefusal> = {
  cancelled: { title: 'Signing cancelled', body: 'Nothing was signed or changed.', severity: 'info', setUp: false },
  timed_out: { title: 'Touch ID timed out', body: 'Nothing was signed or changed.', severity: 'info', setUp: false },
  biometry_unavailable: {
    title: 'Touch ID unavailable',
    body: 'Touch ID cannot be used right now, for example with the lid closed and no Touch ID keyboard. There is no password fallback; try again once Touch ID is available.',
    severity: 'warning',
    setUp: false,
  },
  biometry_locked_out: {
    title: 'Touch ID is off',
    body: 'Touch ID appears to be switched off until you enter your password. Lock the screen and unlock it by typing your password. If the lock screen doesn\u2019t ask for your password, or this keeps happening, restart your Mac.',
    severity: 'warning',
    setUp: false,
  },
  no_interactive_session: {
    title: 'No login session',
    body: 'The Touch ID sheet needs a logged-in macOS session. Log in to this Mac, then try again.',
    severity: 'warning',
    setUp: false,
  },
  key_invalidated: NOT_SET_UP,
  key_missing: NOT_SET_UP,
  approval_key_required: NOT_SET_UP,
  operator_required: { title: 'No operator', body: 'Configure the local operator, then try again.', severity: 'error', setUp: false },
  bootstrap_confirmation_required: {
    title: 'Approval key failed',
    body: 'The approval key failed for a reason the helper could not classify. Enroll again in Settings.',
    severity: 'error',
    setUp: true,
  },
  untrusted_signature: {
    title: 'Signature rejected',
    body: 'The signature did not verify against the enrolled approval key, so nothing changed. If you did not expect a Touch ID sheet, report it.',
    severity: 'error',
    setUp: false,
  },
  signing_in_progress: {
    title: 'Another signature is waiting',
    body: 'A Touch ID sheet for another signed action is already open. Finish or cancel it, then try again.',
    severity: 'warning',
    setUp: false,
  },
  signing_failed: { title: 'Signing failed', body: null, severity: 'error', setUp: false },
  stale: { title: 'Changed while signing', body: 'Nothing was recorded. Review it again, then try again.', severity: 'warning', setUp: false },
};

const PREFIX = 'operator_signature_';

/** The Settings section where Touch ID is enrolled. */
export const APPROVAL_SETTINGS_SECTION = 'settings-approvals';

function signingRefusal(code: string | null): SigningRefusal | null {
  if (!code?.startsWith(PREFIX)) return null;
  return REFUSALS[code.slice(PREFIX.length) as SigningRefusalCode] ?? null;
}

const VERB_LABEL: Record<SignedVerb, string> = { approve: 'Approve', return: 'Return', send: 'Send' };

/** The hover tip of a control that starts a signed action. */
export function signedActionTip(verb: SignedVerb): string {
  return `${VERB_LABEL[verb]} with Touch ID`;
}

export type SignedActions = {
  states: ReadonlyMap<string, SignedActionState>;
  /**
   * Runs `operation` as the signed action of `key`, which holds one at a time. Resolves to its value, or to null
   * when it did not complete: cancelled, refused by the signer (the state then says why), or `key` was busy.
   * Any other failure rejects.
   */
  run<T>(key: string, verb: SignedVerb, operation: (signal: AbortSignal) => Promise<T>, step?: SigningStep): Promise<T | null>;
  /** Aborts the HTTP request, which closes the Touch ID sheet. */
  cancel(key: string): void;
  step(key: string, step: SigningStep): void;
  dismiss(key: string): void;
};

/** The signed actions of one view, keyed by their subject, so a request's state survives selecting another. */
export function useSignedActions(): SignedActions {
  const [states, setStates] = useState<ReadonlyMap<string, SignedActionState>>(() => new Map());
  const controllers = useRef(new Map<string, AbortController>());
  const put = useCallback((key: string, state: SignedActionState | null) => setStates((prev) => {
    if (!state && !prev.has(key)) return prev;
    const next = new Map(prev);
    if (state) next.set(key, state); else next.delete(key);
    return next;
  }), []);
  const run = useCallback(async <T,>(key: string, verb: SignedVerb, operation: (signal: AbortSignal) => Promise<T>,
    step: SigningStep = 'awaiting_signature'): Promise<T | null> => {
    if (controllers.current.has(key)) return null;
    const controller = new AbortController();
    controllers.current.set(key, controller);
    put(key, { kind: 'signing', verb, step });
    try {
      const value = await operation(controller.signal);
      put(key, null);
      return value;
    } catch (error) {
      const refusal = controller.signal.aborted ? null : error instanceof ApiError ? signingRefusal(error.code) : null;
      put(key, refusal ? { kind: 'refused', verb, refusal, detail: error instanceof Error ? error.message : '' } : null);
      if (controller.signal.aborted || refusal) return null;
      throw error;
    } finally {
      controllers.current.delete(key);
    }
  }, [put]);
  const cancel = useCallback((key: string) => controllers.current.get(key)?.abort(), []);
  const step = useCallback((key: string, next: SigningStep) => setStates((prev) => {
    const current = prev.get(key);
    if (current?.kind !== 'signing' || current.step === next) return prev;
    return new Map(prev).set(key, { ...current, step: next });
  }), []);
  const dismiss = useCallback((key: string) => { if (!controllers.current.has(key)) put(key, null); }, [put]);
  return { states, run, cancel, step, dismiss };
}

function stepTitle(state: Extract<SignedActionState, { kind: 'signing' }>): string {
  switch (state.step) {
    case 'checking': return 'Checking the request…';
    case 'awaiting_publication': return 'Waiting for the merge in progress…';
    case 'updating_candidate': return 'Base moved; updating the merge…';
    case 'awaiting_signature': return `Touch ID to ${state.verb}`;
  }
}

/**
 * A signed action waiting for its Touch ID sheet: a running mark whose tip names the step, and Cancel. It sits beside the
 * control that started it and takes no focus, because the Touch ID sheet stops matching while it is not frontmost.
 */
export function SignedActionPending({ state, onCancel }: {
  state: SignedActionState | undefined;
  onCancel(): void;
}): JSX.Element | null {
  if (state?.kind !== 'signing') return null;
  return (
    <span className="signed-action-pending">
      <StatusIndicator entry={relabel(STATES.step.running, stepTitle(state))} display="icon" />
      <DetailPaneIconAction label="Cancel" onClick={onCancel}><Icon name="dismiss" size={14} /></DetailPaneIconAction>
    </span>
  );
}

/** Why a signed action was refused; nothing while it waits or once it completed. */
export function SignedActionNotice({ state, source, onDismiss }: {
  state: SignedActionState | undefined;
  source: string;
  onDismiss(): void;
}): JSX.Element | null {
  if (state?.kind !== 'refused') return null;
  return (
    <DetailPaneNotice severity={state.refusal.severity} density="compact" source={source} title={state.refusal.title}
      actions={<ContextualAction aria-label="Dismiss" title="Dismiss" onClick={onDismiss}><Icon name="dismiss" /></ContextualAction>}>
      {state.refusal.body ?? state.detail}
      {state.refusal.setUp && <>{' '}<a href={viewHref('settings', { section: APPROVAL_SETTINGS_SECTION })}>Set up Touch ID</a></>}
    </DetailPaneNotice>
  );
}

/** How a review submission's attestation shows beside it. */
export function submissionEvidence(attestation: SubmissionAttestationView): IdentityEvidence {
  switch (attestation.state) {
    case 'signed':
      return { kind: 'seal', tip: 'Signed with the approval key after a Touch ID match' };
    case 'unattested':
      return {
        kind: 'exception',
        label: 'Unattested',
        tip: attestation.reason === 'legacy' ? 'Submitted before submissions were signed' : 'A checkpoint, not a signed outcome',
      };
    case 'invalid':
      return { kind: 'exception', label: 'Invalid signature', tip: `The signature did not verify: ${attestation.reason}` };
  }
}
