import { StatusIndicator } from '@window-shell/react/indicators';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { OverflowEdgeFades } from './OverflowFade';
import { usePersistedViewState } from '../../hooks/usePersistedViewState';
import { Icon, type IconName } from '../icons/Icon';
import { appTip } from './AppHoverTips';
import { DetailPaneIconAction } from './DetailPaneIconAction';
import type { StatusEntry } from './status';
import './DetailPaneFooter.css';

/** A short state, such as a count or a duration, and its tone. It stays visible at every width. */
export type DetailPaneFooterSummary = { state?: StatusEntry; text?: string };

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

/**
 * How the footer fits its width, widest first: every label on the tab line with the controls; only the active tab's
 * label; the controls on their own line above the tabs; no labels.
 */
type FooterFit = 'labels' | 'active-label' | 'controls-above' | 'icons';

type FooterWidths = {
  /** Width of the tab line available to the tabs and the controls, after the fold toggle. */
  available: number;
  gap: number;
  controls: number;
  /** Each tab's width without its label, and its label's width. */
  tabs: readonly { bare: number; label: number }[];
  active: number;
};

function footerFit({ available, gap, controls, tabs, active }: FooterWidths): FooterFit {
  const bare = tabs.reduce((sum, tab) => sum + tab.bare, 0);
  const all = bare + tabs.reduce((sum, tab) => sum + tab.label, 0);
  const one = bare + (tabs[active]?.label ?? 0);
  const withControls = controls > 0 ? controls + gap : 0;
  if (all + withControls <= available) return 'labels';
  if (one + withControls <= available) return 'active-label';
  if (one <= available) return 'controls-above';
  return 'icons';
}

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
  const chosenIndex = tabs.findIndex(tab => tab.id === chosen && filled(tab));
  const activeIndex = chosenIndex >= 0 ? chosenIndex : tabs.findIndex(filled);
  const active = activeIndex >= 0 ? tabs[activeIndex] as FilledFooterTab : null;
  const [panelScroller, setPanelScroller] = useState<HTMLDivElement | null>(null);
  const hasControls = controls !== undefined && controls !== null;
  const fit = useFooterFit(activeIndex, tabs.length, hasControls, active !== null);
  return (
    <div className="detail-pane-footer" ref={fit.footerRef} data-fit={fit.value} data-folded={folded || undefined}>
      <div className="detail-pane-footer__tabs" role="tablist" aria-label={ariaLabel}>
        {tabs.map((tab, index) => {
          const labelled = fit.value === 'labels' || (index === activeIndex && fit.value !== 'icons');
          return (
            <button key={tab.id} type="button" role="tab" aria-selected={!folded && index === activeIndex} aria-label={tab.label}
              aria-disabled={tab.empty || undefined}
              className="detail-pane-footer__tab" data-labelled={labelled || undefined}
              {...appTip(tab.label)}
              onClick={() => {
                if (tab.empty) return;
                setChosen(tab.id);
                if (folded) setFolded(false);
              }}>
              <span className="detail-pane-footer__tab-icon" aria-hidden="true"><Icon name={tab.icon} /></span>
              <span className="detail-pane-footer__tab-label" aria-hidden="true"><span>{tab.label}</span></span>
              {!tab.empty && tab.summary && (
                <span className="detail-pane-footer__tab-summary">
                  {tab.summary.state && <StatusIndicator entry={tab.summary.state} display="icon" />}
                  {tab.summary.text}
                </span>
              )}
            </button>
          );
        })}
      </div>
      {hasControls && (
        <div className="detail-pane-footer__controls">
          <div className="detail-pane-footer__controls-content">{controls}</div>
        </div>
      )}
      {active && (
        <DetailPaneIconAction label={folded ? 'Unfold footer' : 'Fold footer'} className="detail-pane-footer__fold"
          aria-expanded={!folded} onClick={() => setFolded(!folded)}>
          <Icon name={folded ? 'disclosureLess' : 'disclosureMore'} size={16} />
        </DetailPaneIconAction>
      )}
      {!folded && active && (
        <div className="detail-pane-footer__panel-frame">
          <div className="detail-pane-footer__panel" role="tabpanel" aria-label={active.label} ref={setPanelScroller}>{active.panel}</div>
          <OverflowEdgeFades scroller={panelScroller} />
        </div>
      )}
    </div>
  );
}

/**
 * Measures the footer's widths and chooses its fit. Every width it reads is intrinsic, the same in every fit: a label's
 * width whether or not it is shown, and the controls' content rather than their row, which spans the footer once the
 * controls move above the tabs. So the fit at a width does not depend on the fit before it.
 */
function useFooterFit(active: number, tabCount: number, hasControls: boolean, foldable: boolean) {
  const [value, setValue] = useState<FooterFit>('labels');
  const footerRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const footer = footerRef.current!;
    const tabList = footer.querySelector<HTMLElement>('.detail-pane-footer__tabs')!;
    const fold = footer.querySelector<HTMLElement>('.detail-pane-footer__fold');
    const controls = footer.querySelector<HTMLElement>('.detail-pane-footer__controls-content');
    const measure = () => {
      const style = getComputedStyle(footer);
      const gap = Number.parseFloat(style.columnGap) || 0;
      const inner = footer.clientWidth - (Number.parseFloat(style.paddingLeft) || 0) - (Number.parseFloat(style.paddingRight) || 0);
      const tabs = Array.from(tabList.children, (tab) => {
        const label = tab.querySelector<HTMLElement>('.detail-pane-footer__tab-label')!;
        return { bare: tab.getBoundingClientRect().width - label.getBoundingClientRect().width, label: label.scrollWidth };
      });
      setValue(footerFit({
        available: inner - (fold ? fold.getBoundingClientRect().width + gap : 0),
        gap,
        controls: controls?.getBoundingClientRect().width ?? 0,
        tabs,
        active,
      }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(footer);
    if (controls) observer.observe(controls);
    for (const tab of tabList.children) observer.observe(tab);
    return () => observer.disconnect();
  }, [active, tabCount, hasControls, foldable]);

  return { value, footerRef };
}
