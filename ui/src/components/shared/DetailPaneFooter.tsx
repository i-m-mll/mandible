import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { usePersistedViewState } from '../../hooks/usePersistedViewState';
import { Icon } from '../icons/Icon';
import { appTip } from './AppHoverTips';
import { DetailPaneIconAction } from './DetailPaneIconAction';
import './DetailPaneFooter.css';

export type DetailPaneFooterTab = {
  id: string;
  label: string;
  icon: ReactNode;
  /** A short state such as a count or a duration. It stays visible at every width. */
  summary?: ReactNode;
  panel: ReactNode;
};

/**
 * How the footer fits its width, widest first: every label on the tab line with the controls; only the active tab's
 * label; the controls on their own line above the tabs; no labels.
 */
export type FooterFit = 'labels' | 'active-label' | 'controls-above' | 'icons';

export type FooterWidths = {
  /** Width of the tab line available to the tabs and the controls, after the fold toggle. */
  available: number;
  gap: number;
  controls: number;
  /** Each tab's width without its label, and its label's width. */
  tabs: readonly { bare: number; label: number }[];
  active: number;
};

export function footerFit({ available, gap, controls, tabs, active }: FooterWidths): FooterFit {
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

/**
 * The detail pane's footer: tabs that fold from their own line, and trailing controls that belong to the whole
 * entity. Folding is a per-view preference kept in the browser; a tab chosen while folded unfolds it.
 */
export function DetailPaneFooter({ view, tabs, controls, ariaLabel = 'Detail footer' }: {
  /** Names the per-view fold preference. */
  view: string;
  tabs: readonly DetailPaneFooterTab[];
  controls?: ReactNode;
  ariaLabel?: string;
}): JSX.Element {
  const [folded, setFolded] = usePersistedViewState(`mandible.detail-footer.folded.${view}`, foldedNormalizer, false);
  const [chosen, setChosen] = useState<string | null>(null);
  const activeIndex = Math.max(0, tabs.findIndex(tab => tab.id === chosen));
  const active = tabs[activeIndex];
  const hasControls = controls !== undefined && controls !== null;
  const fit = useFooterFit(activeIndex, tabs.length, hasControls);
  return (
    <div className="detail-pane-footer" ref={fit.footerRef} data-fit={fit.value} data-folded={folded || undefined}>
      <div className="detail-pane-footer__tabs" role="tablist" aria-label={ariaLabel}>
        {tabs.map((tab, index) => {
          const labelled = fit.value === 'labels' || (index === activeIndex && fit.value !== 'icons');
          return (
            <button key={tab.id} type="button" role="tab" aria-selected={!folded && index === activeIndex} aria-label={tab.label}
              className="detail-pane-footer__tab" data-labelled={labelled || undefined}
              {...appTip(tab.label)}
              onClick={() => {
                setChosen(tab.id);
                if (folded) setFolded(false);
              }}>
              <span className="detail-pane-footer__tab-icon" aria-hidden="true">{tab.icon}</span>
              <span className="detail-pane-footer__tab-label" aria-hidden="true"><span>{tab.label}</span></span>
              {tab.summary !== undefined && tab.summary !== null && (
                <span className="detail-pane-footer__tab-summary">{tab.summary}</span>
              )}
            </button>
          );
        })}
      </div>
      {hasControls && <div className="detail-pane-footer__controls">{controls}</div>}
      <DetailPaneIconAction label={folded ? 'Unfold footer' : 'Fold footer'} className="detail-pane-footer__fold"
        aria-expanded={!folded} onClick={() => setFolded(!folded)}>
        <Icon name={folded ? 'disclosureLess' : 'disclosureMore'} size={16} />
      </DetailPaneIconAction>
      {!folded && active && <div className="detail-pane-footer__panel" role="tabpanel" aria-label={active.label}>{active.panel}</div>}
    </div>
  );
}

/** Measures the footer's widths and chooses its fit; label widths are read whether or not the label is shown. */
function useFooterFit(active: number, tabCount: number, hasControls: boolean) {
  const [value, setValue] = useState<FooterFit>('labels');
  const footerRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const footer = footerRef.current!;
    const tabList = footer.querySelector<HTMLElement>('.detail-pane-footer__tabs')!;
    const fold = footer.querySelector<HTMLElement>('.detail-pane-footer__fold')!;
    const controls = footer.querySelector<HTMLElement>('.detail-pane-footer__controls');
    const measure = () => {
      const style = getComputedStyle(footer);
      const gap = Number.parseFloat(style.columnGap) || 0;
      const inner = footer.clientWidth - (Number.parseFloat(style.paddingLeft) || 0) - (Number.parseFloat(style.paddingRight) || 0);
      const tabs = Array.from(tabList.children, (tab) => {
        const label = tab.querySelector<HTMLElement>('.detail-pane-footer__tab-label')!;
        return { bare: tab.getBoundingClientRect().width - label.getBoundingClientRect().width, label: label.scrollWidth };
      });
      setValue(footerFit({
        available: inner - fold.getBoundingClientRect().width - gap,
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
  }, [active, tabCount, hasControls]);

  return { value, footerRef };
}
