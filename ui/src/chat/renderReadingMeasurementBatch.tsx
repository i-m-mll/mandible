import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { MessageLinkContext } from '../components/shared/MessageActions';
import { ReadingRowView } from './ReadingRowView';
import { readingContentProps, type ReadingPresentation } from './readingContentProps';
import type { ReadingRow } from './readingProjection';
import type { MeasurementRequest } from './readingMeasurement';

/** Uses the same frame, content and props as visible Chat. */
export function createReadingRowBatchRenderer(presentation: ReadingPresentation): MeasurementRequest<ReadingRow>['renderBatch'] {
  return (host, rows, _layout, refs) => {
    const root = createRoot(host);
    try {
      flushSync(() => root.render(<>{rows.map((row, index) => {
        const rowProps = readingContentProps(presentation, row, refs[index]);
        return <MessageLinkContext.Provider key={row.key} value={rowProps.onCopyMessageLink ?? null}><ReadingRowView {...rowProps} row={row} /></MessageLinkContext.Provider>;
      })}</>));
    } catch (error) {
      root.unmount();
      throw error;
    }
    const elements = new Map<string, HTMLElement>();
    for (const element of host.children) {
      if (!(element instanceof HTMLElement)) continue;
      // Absolute rows share the visible canvas width without accumulating a giant layout tree.
      elements.set(element.dataset.readingKey!, element);
    }
    return { elements, dispose: () => root.unmount() };
  };
}
