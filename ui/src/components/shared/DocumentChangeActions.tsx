import { ChevronLeft, ChevronRight, FileDiff } from 'lucide-react';
import type { MarkdownChangePosition } from '../MarkdownDocument';
import { DetailPaneIconAction } from './DetailPaneIconAction';

export function DocumentChangeActions({ shown, position, onToggle, onStep }: {
  shown: boolean;
  position: MarkdownChangePosition;
  onToggle(): void;
  onStep(direction: -1 | 1): void;
}) {
  return <>
    <DetailPaneIconAction label="Show changes" aria-pressed={shown} onClick={onToggle}>
      <FileDiff className="app-icon" aria-hidden="true" />
    </DetailPaneIconAction>
    {shown && <DocumentChangeStepper position={position} onStep={onStep} />}
  </>;
}

/** Previous and next change with the selected change's position, shown only when there is more than one change. */
export function DocumentChangeStepper({ position, onStep }: {
  position: MarkdownChangePosition;
  onStep(direction: -1 | 1): void;
}) {
  if (position.total < 2) return null;
  return <div className="detail-pane-header__change-position">
    <DetailPaneIconAction label="Previous change" onClick={() => onStep(-1)}>
      <ChevronLeft className="app-icon" aria-hidden="true" />
    </DetailPaneIconAction>
    <span aria-live="polite">{position.index} / {position.total}</span>
    <DetailPaneIconAction label="Next change" onClick={() => onStep(1)}>
      <ChevronRight className="app-icon" aria-hidden="true" />
    </DetailPaneIconAction>
  </div>;
}
