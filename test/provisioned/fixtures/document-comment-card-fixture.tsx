import { createRoot } from 'react-dom/client';
import { DocumentCommentCard, useDocumentComments, type DocumentCommentThread } from '../../../ui/src/components/shared/DocumentComments';

const now = Date.now();
const thread: DocumentCommentThread = {
  id: 'thread',
  quote: 'quoted text',
  range: { start: 0, end: 6 },
  author: 'Reviewer',
  createdAt: now - 5 * 60_000,
  body: 'A comment body long enough to wrap across several lines of the card at its narrowest width.',
  origin: { label: 'Round 2', tip: 'Made on round 2' },
  replies: [{ id: 'reply', author: 'Agent', createdAt: now - 60_000, body: 'A reply that also wraps onto a second line of the card.' }],
  onReply: async () => {},
  onEdit: async () => {},
  onResolve: () => {},
  onDelete: () => {},
};

function Cards(): JSX.Element {
  const controller = useDocumentComments('fixture');
  return <>
    {[16, 12].map(rem => <div key={rem} data-width={rem} style={{ inlineSize: `${rem}rem`, margin: '1rem' }}>
      <DocumentCommentCard controller={controller} thread={thread} />
    </div>)}
  </>;
}

createRoot(document.getElementById('host')!).render(<Cards />);
