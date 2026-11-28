import type { ChatSurfaceProps } from './ChatSurface';
import type { ReadingContentProps } from './ReadingContent';
import type { MeasurementRow } from './readingMeasurement';
import type { ReadingActionRun, ReadingRow } from './readingProjection';
import { readingRowPrimaryActions, readingRowTurnId } from './readingRowActions';
import { readingTargetLabels } from './useCompleteReading';

/** The data Chat rows are rendered from; a geometry keeps the presentation it was measured with. */
export type ReadingPresentation = {
  props: ChatSurfaceProps;
  expandedBlocks: Readonly<Record<string, boolean>>;
  actionRuns: ReadonlyMap<string, ReadingActionRun>;
  lastAssistantTurnId?: string;
};

const ignore = () => {};

export function readingContentProps(presentation: ReadingPresentation, row: ReadingRow, ref?: MeasurementRow): ReadingContentProps {
  const { props, expandedBlocks } = presentation;
  return { ...props, row, targetLabels: readingTargetLabels(ref), expandedBlocks, setBlockExpanded: ignore,
    preparing: row.sources.some(source => expandedBlocks[`reveal:${source.position}`]),
    primaryActions: readingRowPrimaryActions({ copy: ignore, open: ignore, turnId: readingRowTurnId(row, presentation.actionRuns), selectedMessageId: props.selectedMessageId, select: props.onSelectMessageInfo }),
    lastAssistantTurnId: presentation.lastAssistantTurnId, onActivityGroupExpandedChange: ignore };
}
