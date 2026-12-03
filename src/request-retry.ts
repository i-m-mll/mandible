import { extractAtomicMergeState } from './request-signature-verification.js';
import type { MandibleRequest } from './types.js';

export function requestHasRetryableStatus(request: Pick<MandibleRequest, 'status'>): boolean {
  return request.status === 'failed' || request.status === 'expired' || request.status === 'needs_rebase';
}

export function requestCanRepeatExecution(request: Pick<MandibleRequest, 'output'>, ownsRuntimeHandoff: boolean): boolean {
  return !ownsRuntimeHandoff && !extractAtomicMergeState(request.output ?? '').prepared;
}
