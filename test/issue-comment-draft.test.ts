import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoredAttachmentFile } from '../src/conversation-control/attachments.js';

const uploads: Array<(file: File) => Promise<StoredAttachmentFile>> = [];
vi.mock('../ui/src/chat/attachmentApi', () => ({
  importAttachment: (file: File) => uploads.shift()!(file),
  issueAttachmentEndpoint: (issueId: string) => `/api/ledger/issues/${issueId}/attachments`,
}));

const draft = await import('../ui/src/components/ledger/issueCommentDraft.js');

const stored = (id: string, name: string, media_type: string): StoredAttachmentFile => ({ id, name, media_type, byte_length: 1, sha256: '' });
const file = (name: string) => new File(['x'], name);

afterEach(() => draft.clearCommentDraft('issue-1'));

describe('issue comment draft attachments', () => {
  it('keeps the text and the uploads that succeeded when a later upload fails', async () => {
    draft.setCommentDraftText('issue-1', 'Look');
    uploads.push(async () => stored('artifact:aaaaaaa', 'shot.png', 'image/png'), async () => { throw new Error('too large'); });
    await expect(draft.importCommentAttachments('issue-1', [file('shot.png'), file('big.txt')])).rejects.toThrow('too large');
    expect(draft.getCommentDraft('issue-1')).toEqual({
      text: 'Look',
      attachments: [{ kind: 'image', file: stored('artifact:aaaaaaa', 'shot.png', 'image/png') }],
    });
  });

  it('drops a removed attachment from what will be sent', async () => {
    uploads.push(async () => stored('artifact:aaaaaaa', 'a.md', 'text/markdown'), async () => stored('artifact:bbbbbbb', 'b.md', 'text/markdown'));
    await draft.importCommentAttachments('issue-1', [file('a.md'), file('b.md')]);
    draft.removeCommentDraftAttachment('issue-1', 0);
    expect(draft.getCommentDraft('issue-1').attachments.map((attachment) => attachment.file.id)).toEqual(['artifact:bbbbbbb']);
  });

  it('reads a posted comment back into its text and attachment pills', () => {
    const detail = { associated_artifacts: [{ refs: ['artifact:bbbbbbb'], media_type: 'image/png', logical_name: 'b.png', title: null, size_bytes: 3, content_hash: 'h' }] };
    const posted = draft.commentWithAttachments('Look\n\n[artifact:bbbbbbb]', detail as never);
    expect(posted.text).toBe('Look');
    expect(posted.attachments).toEqual([{ kind: 'image', file: { id: 'artifact:bbbbbbb', name: 'b.png', media_type: 'image/png', byte_length: 3, sha256: 'h' } }]);
  });
});
