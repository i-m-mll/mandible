import { useSyncExternalStore } from 'react';
import { MAX_MESSAGE_ATTACHMENTS, type ChatAttachment } from '../../../../src/conversation-control/attachments';
import { splitCommentAttachments } from '../../../../src/ledger/comment-attachments';
import type { LedgerIssueDetailProjection } from '../../api';
import { importAttachment, issueAttachmentEndpoint } from '../../chat/attachmentApi';

/** A comment's attachments are uploaded files; annotations stay with Chat and interface notes. */
export type IssueCommentAttachment = Extract<ChatAttachment, { kind: 'file' | 'image' }>;
export type IssueCommentDraft = { text: string; attachments: readonly IssueCommentAttachment[] };

const EMPTY_DRAFT: IssueCommentDraft = { text: '', attachments: [] };
const drafts = new Map<string, IssueCommentDraft>();
const listeners = new Set<() => void>();

function setDraft(issueId: string, draft: IssueCommentDraft): void {
  if (draft.text || draft.attachments.length) drafts.set(issueId, draft);
  else drafts.delete(issueId);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getCommentDraft(issueId: string): IssueCommentDraft {
  return drafts.get(issueId) ?? EMPTY_DRAFT;
}

/** The unsent comment for an issue, kept for the page's lifetime across selection changes and refetches. */
export function useCommentDraft(issueId: string): IssueCommentDraft {
  return useSyncExternalStore(subscribe, () => getCommentDraft(issueId));
}

export function setCommentDraftText(issueId: string, text: string): void {
  setDraft(issueId, { ...getCommentDraft(issueId), text });
}

export function removeCommentDraftAttachment(issueId: string, index: number): void {
  const draft = getCommentDraft(issueId);
  setDraft(issueId, { ...draft, attachments: draft.attachments.filter((_, position) => position !== index) });
}

export function clearCommentDraft(issueId: string): void {
  setDraft(issueId, EMPTY_DRAFT);
}

/** Uploads files as artifacts of the issue and adds them to its draft; each upload that succeeds is kept. */
export async function importCommentAttachments(issueId: string, files: readonly File[]): Promise<void> {
  if (getCommentDraft(issueId).attachments.length + files.length > MAX_MESSAGE_ATTACHMENTS) {
    throw new Error(`A comment can have at most ${MAX_MESSAGE_ATTACHMENTS} attachments.`);
  }
  for (const file of files) {
    const stored = await importAttachment(file, issueAttachmentEndpoint(issueId));
    const draft = getCommentDraft(issueId);
    setDraft(issueId, { ...draft, attachments: [...draft.attachments, { kind: stored.media_type.startsWith('image/') ? 'image' : 'file', file: stored }] });
  }
}

/** A posted comment's text and its attachments, resolved against the issue's associated artifacts. */
export function commentWithAttachments(body: string, detail: Pick<LedgerIssueDetailProjection, 'associated_artifacts'>): {
  text: string;
  attachments: IssueCommentAttachment[];
} {
  const { text, artifactRefs } = splitCommentAttachments(body);
  return {
    text,
    attachments: artifactRefs.map((ref): IssueCommentAttachment => {
      const artifact = detail.associated_artifacts.find((candidate) => candidate.refs.includes(ref));
      const mediaType = artifact?.media_type ?? 'application/octet-stream';
      return {
        kind: mediaType.startsWith('image/') ? 'image' : 'file',
        file: { id: ref, name: artifact?.logical_name ?? artifact?.title ?? ref, media_type: mediaType, byte_length: artifact?.size_bytes ?? 0, sha256: artifact?.content_hash ?? '' },
      };
    }),
  };
}
