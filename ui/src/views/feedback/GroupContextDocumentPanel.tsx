import { type ReactNode, useState } from 'react';
import type { GroupContextDocument } from '../../../../src/contracts';
import { isMarkdownFile } from '../../../../src/presentation/markdown-file';
import { MarkdownDocument, PlainTextDocument } from '../../components/MarkdownDocument';
import { CollapsiblePanel } from '../../components/shared/CollapsiblePanel';
import { DetailPaneNotice } from '../../components/shared/DetailPaneNotice';
import { BRIEFING_MARKDOWN_PREVIEW } from './BriefingDirectiveControls';

export function GroupContextDisclosure({ title, children }: { title: ReactNode; children: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  return <CollapsiblePanel title={title} expanded={expanded} onExpandedChange={setExpanded}>{children}</CollapsiblePanel>;
}

export function GroupContextDocumentPanel({ document }: { document: GroupContextDocument }) {
  const { path, project_key, commit_sha, content } = document;
  const Document = isMarkdownFile(path) ? MarkdownDocument : PlainTextDocument;
  return (
    <GroupContextDisclosure title={<>{path} · {project_key}{commit_sha ? ` · ${commit_sha.slice(0, 10)}` : ''}</>}>
      {content === null
        ? <DetailPaneNotice severity="warning" density="compact" title="File unavailable">{null}</DetailPaneNotice>
        : <Document value={content} readOnly ariaLabel={path} previewPolicy={BRIEFING_MARKDOWN_PREVIEW} />}
    </GroupContextDisclosure>
  );
}
