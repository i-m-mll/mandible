import type { ConversationSourceCoordinate } from '../query/conversationData';
import { appSessionStore, type AppSessionStore } from '../app-session-storage';

export type RowReadingAnchor = { kind: 'row'; rowKey: string; memberKey: string; position: number | null; offset: number };
export type ReadingAnchor = RowReadingAnchor | (ConversationSourceCoordinate & { kind: 'source' });
export type ReadingRestore = { positionSpaceId: string; anchor: RowReadingAnchor };
export type ReadingState = {
  version: 4;
  positionSpaceId: string;
  following: boolean;
  anchor: ReadingAnchor | null;
  disclosures: Record<string, boolean>;
};
const PREFIX = 'mandible:chat-reading:';
let retiredDurableChoices = false;
function store(): AppSessionStore {
  if (!retiredDurableChoices) {
    retiredDurableChoices = true;
    try {
      for (const name of Object.keys(window.localStorage)) if (name.startsWith(PREFIX)) window.localStorage.removeItem(name);
    } catch { /* Retiring inaccessible durable choices must not prevent session storage. */ }
  }
  return appSessionStore(PREFIX);
}
export function readReadingState(conversationId: string): ReadingState | null {
  try {
    const value = JSON.parse(store().get(conversationId) ?? 'null');
    if (value?.version !== 4 || typeof value.positionSpaceId !== 'string' || typeof value.following !== 'boolean') return null;
    if (!value.disclosures || typeof value.disclosures !== 'object' || Array.isArray(value.disclosures)) return null;
    const anchor = value.anchor;
    if (anchor !== null) {
      if (!anchor || typeof anchor !== 'object' || !Number.isFinite(anchor.offset ?? 0)) return null;
      if (anchor.kind === 'row') {
        if (!Number.isFinite(anchor.offset) || typeof anchor.rowKey !== 'string' || !anchor.rowKey || typeof anchor.memberKey !== 'string' || !anchor.memberKey
          || (anchor.position !== null && (!Number.isSafeInteger(anchor.position) || anchor.position < 0))) return null;
      } else if (anchor.kind !== 'source' || anchor.conversationId !== conversationId || anchor.positionSpaceId !== value.positionSpaceId
        || !Number.isSafeInteger(anchor.position) || anchor.position < 0) return null;
    }
    const entries = Object.entries(value.disclosures).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean');
    return { positionSpaceId: value.positionSpaceId, following: value.following, version: 4,
      anchor, disclosures: Object.fromEntries(entries.slice(-100)) };
  } catch { return null; }
}
export function writeReadingState(conversationId: string, value: ReadingState): void {
  store().set(conversationId, JSON.stringify(value));
}
