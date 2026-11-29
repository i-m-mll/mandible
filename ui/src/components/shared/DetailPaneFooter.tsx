import { useState, type ReactNode } from 'react';
import { OverflowEdgeFades } from './OverflowFade';
import { usePersistedViewState } from '../../hooks/usePersistedViewState';
import { Icon, type IconName } from '../icons/Icon';
import { DetailPaneIconAction } from './DetailPaneIconAction';
import { TabLine, type TabLineSummary } from './TabLine';
import './DetailPaneFooter.css';

export type DetailPaneFooterSummary = TabLineSummary;

/** A footer tab. An empty tab has nothing to show: it stays on the tab line, muted, and cannot be chosen. */
export type DetailPaneFooterTab = { id: string; label: string; icon: IconName } & (
  | { empty: true }
  | {
    empty?: false;
    summary?: DetailPaneFooterSummary;
    panel: ReactNode;
  }
);

type FilledFooterTab = Extract<DetailPaneFooterTab, { panel: ReactNode }>;

const filled = (tab: DetailPaneFooterTab): tab is FilledFooterTab => !tab.empty;

const foldedNormalizer = (value: unknown) => value === true;
const tabNormalizer = (value: unknown) => typeof value === 'string' ? value : null;

/**
 * The detail pane's footer: tabs that fold from their own line, and trailing controls that belong to the whole
 * entity. The fold and the active tab are per-view preferences kept in the browser; a tab chosen while folded
 * unfolds it. While the chosen tab is empty the first tab with content shows, and the choice is kept for when the
 * chosen tab has content again.
 */
export function DetailPaneFooter({ view, tabs, controls, ariaLabel = 'Detail footer' }: {
  /** Names the per-view fold and tab preferences. */
  view: string;
  tabs: readonly DetailPaneFooterTab[];
  controls?: ReactNode;
  ariaLabel?: string;
}): JSX.Element {
  const [folded, setFolded] = usePersistedViewState(`mandible.detail-footer.folded.${view}`, foldedNormalizer, false);
  const [chosen, setChosen] = usePersistedViewState(`mandible.detail-footer.tab.${view}`, tabNormalizer, null);
  const choosable = tabs.filter(filled);
  const active = choosable.find(tab => tab.id === chosen) ?? choosable[0] ?? null;
  const [panelScroller, setPanelScroller] = useState<HTMLDivElement | null>(null);
  return (
    <div className="detail-pane-footer" data-folded={folded || undefined}>
      <TabLine className="detail-pane-footer__line" ariaLabel={ariaLabel} tabs={tabs} edge="top"
        active={active?.id ?? null} selected={!folded}
        onActivate={(id) => {
          setChosen(id);
          if (folded) setFolded(false);
        }}
        controls={controls}
        trailing={active && (
          <DetailPaneIconAction label={folded ? 'Unfold footer' : 'Fold footer'} aria-expanded={!folded} onClick={() => setFolded(!folded)}>
            <Icon name={folded ? 'disclosureLess' : 'disclosureMore'} size={16} />
          </DetailPaneIconAction>
        )} />
      {!folded && active && (
        <div className="detail-pane-footer__panel-frame">
          <div className="detail-pane-footer__panel" role="tabpanel" aria-label={active.label} ref={setPanelScroller}>{active.panel}</div>
          <OverflowEdgeFades scroller={panelScroller} />
        </div>
      )}
    </div>
  );
}
