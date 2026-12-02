export function isFailedLikeStatus(status: string): boolean {
  return status === 'failed' || status === 'needs_rebase' || status === 'expired';
}
