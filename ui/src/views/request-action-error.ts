import { ApiError, type RefusedRequestState } from '../api';

/** A request action that failed, kept beside the request until it no longer applies. */
export type RequestActionError<Retry extends { kind: string }> = {
  message: string;
  retry: Retry;
  /** False when the daemon named a remedy that acting again cannot satisfy. */
  retryable: boolean;
  /**
   * The request state the daemon refused against. It comes from the refusal, not the client's copy: the failing call
   * can itself advance the request, and its update can arrive after the error. Null when no response said.
   */
  against: RefusedRequestState | null;
  /** For an acceptance rerun, the acceptance state it failed against; acceptance does not advance the revision. */
  acceptance: string | null;
};

type RequestRow = {
  status?: string;
  lifecycle_revision?: number | null;
  candidate_acceptance?: { state: string } | null;
};

export function requestActionError<Retry extends { kind: string }>(
  error: unknown,
  fallback: string,
  retry: Retry,
  acceptance: string | null,
): RequestActionError<Retry> {
  const api = error instanceof ApiError ? error : null;
  return {
    message: error instanceof Error ? error.message : fallback,
    retry,
    retryable: !api?.refusal || api.refusal.remedy === 'approve_again',
    against: api?.request ?? null,
    acceptance: retry.kind === 'acceptance' ? acceptance : null,
  };
}

/**
 * Whether an action error still describes `request`: false once the request moved past the refused state (a later
 * revision, or a different status at the same revision) or its acceptance changed. A row behind the refusal predates it.
 */
export function actionErrorApplies(error: RequestActionError<{ kind: string }>, request: RequestRow): boolean {
  const { against } = error;
  if (against) {
    const order = request.lifecycle_revision != null && against.lifecycle_revision != null
      ? Math.sign(request.lifecycle_revision - against.lifecycle_revision)
      : 0;
    if (order > 0) return false;
    if (order === 0 && request.status !== undefined && request.status !== against.status) return false;
  }
  return error.acceptance === null || (request.candidate_acceptance?.state ?? null) === error.acceptance;
}
