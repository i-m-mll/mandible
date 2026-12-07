import { useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { DocumentCommentSurface, useDocumentComments, type DocumentCommentThread } from '../../../ui/src/components/shared/DocumentComments';
import { PierreFileDiff, type PierreLineHandle } from '../../../ui/src/components/PierreFileDiff';

const before = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join('\n');
const after = before.replace('line 3', 'line three').replace('line 4', 'line four');
// The diff re-renders when its input changes identity, so the input is made once.
const input = { kind: 'contents' as const, before: { name: 'a.txt', contents: before }, after: { name: 'a.txt', contents: after } };
// A comment on lines 3–4 of the after side, as RequestReviewLineDiff passes it: a zero-based start and an exclusive end.
const thread: DocumentCommentThread = {
  id: 'thread', quote: 'line three', range: { start: 2, end: 4 }, author: 'Reviewer', body: 'A line comment.',
  onReply: async () => {}, onResolve: () => {},
};

function Fixture(): JSX.Element {
  const controller = useDocumentComments('fixture');
  const lineRef = useRef<PierreLineHandle>(null);
  return <div className="detail-pane-shell__body" style={{ inlineSize: '48rem', blockSize: '30rem', overflow: 'auto', margin: '2rem' }}>
    <DocumentCommentSurface controller={controller} threads={[thread]} selection={null} drawer={false} readingMeasure="document"
      position={range => lineRef.current?.bounds({ side: 'after', startLine: range.start + 1, endLine: range.end }) ?? null}>
      <PierreFileDiff input={input}
        mode="unified" wholeFile ariaLabel="a.txt" lineRef={lineRef}
        lineReview={{
          lines: [{ id: thread.id, side: 'after', startLine: 3, endLine: 4, active: controller.selected === thread.id }],
          onHover: controller.hover, onOpen: controller.select,
        }} />
    </DocumentCommentSurface>
  </div>;
}

createRoot(document.getElementById('host')!).render(<Fixture />);
