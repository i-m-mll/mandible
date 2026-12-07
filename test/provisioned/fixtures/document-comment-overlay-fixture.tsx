import { createRoot } from 'react-dom/client';
import { DocumentCommentSurface, useDocumentComments, type DocumentCommentThread } from '../../../ui/src/components/shared/DocumentComments';
import type { MarkdownSourceRange } from '../../../ui/src/components/MarkdownDocument';

const thread: DocumentCommentThread = {
  id: 'thread', quote: 'thread anchor', range: { start: 2000, end: 2013 }, author: 'Reviewer', body: 'A thread.',
  onReply: async () => {}, onResolve: () => {},
};
const filler = 'Paragraph text that only exists so the document is tall enough to scroll in its pane. '.repeat(6);

function position(range: MarkdownSourceRange): DOMRect | null {
  return document.getElementById(range.start === thread.range!.start ? 'thread-anchor' : 'selection-anchor')?.getBoundingClientRect() ?? null;
}

/** `?layout=margin` gives the pane room for margin cards and puts the selection on the thread's line. */
const margin = new URLSearchParams(location.search).get('layout') === 'margin';

function Fixture(): JSX.Element {
  const controller = useDocumentComments('fixture');
  if (margin) return <div className="detail-pane-shell__body" style={{ inlineSize: '80rem', blockSize: '24rem', overflow: 'auto', margin: '1rem' }}>
    <DocumentCommentSurface controller={controller} threads={[thread]} drawer={false} position={position}
      selection={{ range: { start: 1000, end: 1009 }, onComment: async () => {} }}>
      <p><span id="selection-anchor">selection</span> <span id="thread-anchor" data-markdown-range-id="thread" tabIndex={0}
        role="button" aria-label="Open comment">thread anchor</span> {filler}</p>
    </DocumentCommentSurface>
  </div>;
  return <div className="detail-pane-shell__body" style={{ inlineSize: '32rem', blockSize: '24rem', overflow: 'auto', margin: '4rem' }}>
    <DocumentCommentSurface controller={controller} threads={[thread]} drawer={false} position={position}
      selection={{ range: { start: 1000, end: 1009 }, onComment: async () => {} }}>
      {Array.from({ length: 6 }, (_, index) => <p key={index}>{filler}</p>)}
      <p><span id="selection-anchor">selection</span> {filler}</p>
      {Array.from({ length: 2 }, (_, index) => <p key={index}>{filler}</p>)}
      <p>{filler} <span id="thread-anchor" data-markdown-range-id="thread" tabIndex={0} role="button" aria-label="Open comment">thread anchor</span></p>
      {Array.from({ length: 6 }, (_, index) => <p key={index}>{filler}</p>)}
    </DocumentCommentSurface>
  </div>;
}

createRoot(document.getElementById('host')!).render(<Fixture />);
