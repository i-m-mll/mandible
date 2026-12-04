import type { Tag } from '../../../../src/tags/tag';

export type FeedbackCollection = {
  id: string;
  collectionId: string;
  label: string;
  description: string | null;
  publicationMode: 'reviewed-document' | 'published-report' | null;
  unansweredDirectiveCount: number;
  latestRoundId: string;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
  /** The projects of the Briefing's logical Artifact. */
  projectIds: string[];
  /** Effective tags: the Briefing's own and its Artifact's. */
  tags: Tag[];
};

export function feedbackCollectionIdentity(briefingId: string): string {
  return `briefing:${encodeURIComponent(briefingId)}`;
}

/** Briefings in order of their latest activity, newest first. */
export function orderFeedbackCollections(briefings: readonly FeedbackCollection[]): FeedbackCollection[] {
  return [...briefings].sort((left, right) => (right.updatedAt - left.updatedAt) || left.id.localeCompare(right.id));
}
