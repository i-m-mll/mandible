import type { QueryKey } from '@tanstack/react-query';
import { TAG_INHERITED_FROM, TAGGABLE_KINDS, isTaggableKind, type TaggableKind } from '../../../src/tags/tag';
import { browserResourceKeys } from './browserResources';
import { conversationKeys } from './conversationKeys';
import { detailKeys } from './detailKeys';

export const TAG_UPDATED_SSE = 'ledger:tag:updated' as const;

export const tagKeys = {
  all: ['tags'] as const,
  vocabulary: ['tags', 'vocabulary'] as const,
  entity: (ref: string) => ['tags', 'entity', ref] as const,
};

/** The cached reads that hold an entity kind's list rows and details: GET path families and query keys. */
export const TAGGED_KIND_READS: Readonly<Record<TaggableKind, { api: readonly string[]; queries: readonly QueryKey[] }>> = {
  issue: { api: ['/api/issues', '/api/ledger'], queries: [detailKeys.issues] },
  artifact: { api: ['/api/artifacts'], queries: [detailKeys.artifacts] },
  briefing: { api: ['/api/briefings', '/api/briefing-bundles', '/api/briefing-groups'], queries: [browserResourceKeys.briefings] },
  request: { api: ['/api/requests'], queries: [] },
  conversation: { api: ['/api/conversations'], queries: [conversationKeys.all] },
  reminder: { api: ['/api/tasks'], queries: [] },
  space: { api: ['/api/spaces'], queries: [['space']] },
};

/**
 * The kinds whose tags a `ledger:tag:updated` event changed: the tagged entity's, and each kind that inherits from it.
 * A payload without a taggable `entity_kind` breaks the event contract.
 */
export function tagEventKinds(data: unknown): TaggableKind[] {
  const kind = data && typeof data === 'object' ? (data as { entity_kind?: unknown }).entity_kind : undefined;
  if (typeof kind !== 'string' || !isTaggableKind(kind)) throw new Error(`${TAG_UPDATED_SSE} without a taggable entity_kind`);
  return [kind, ...TAGGABLE_KINDS.filter((inheritor) => TAG_INHERITED_FROM[inheritor] === kind)];
}
