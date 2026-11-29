import { StatusIndicator } from '@window-shell/react/indicators';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '../icons/Icon';
import { appTip } from './AppHoverTips';
import type { StatusEntry } from './status';
import './TabLine.css';

/** A short state, such as a count or a duration, and its tone. It stays visible at every width. */
export type TabLineSummary = { state?: StatusEntry; text?: string };

/** A tab. An empty tab has nothing to show: it stays on the line, muted, and cannot be chosen. */
export type TabLineTab = {
  id: string;
  /** Accessible name and hover tip; shown beside the icon when the line's fit allows. */
  label: string;
  icon: IconName;
  /** Short text shown beside the icon at every width, such as an entity's short ref. */
  text?: string;
  /** A replaceable tab; its text is set in italics. */
  transient?: boolean;
  /** Present on closable tabs. */
  onClose?(): void;
} & (
  | { empty: true }
  | { empty?: false; summary?: TabLineSummary }
);

/**
 * How the line fits its width, widest first: every label beside the controls; only the active tab's label; the
 * controls on their own row above the tabs; no labels.
 */
type TabLineFit = 'labels' | 'active-label' | 'controls-above' | 'icons';

type TabLineWidths = {
  /** Width available to the tabs and the controls, after the trailing slot. */
  available: number;
  gap: number;
  controls: number;
  /** Each tab's width without its label, and its label's width. */
  tabs: readonly { bare: number; label: number }[];
  active: number;
};

function tabLineFit({ available, gap, controls, tabs, active }: TabLineWidths): TabLineFit {
  const bare = tabs.reduce((sum, tab) => sum + tab.bare, 0);
  const all = bare + tabs.reduce((sum, tab) => sum + tab.label, 0);
  const one = bare + (tabs[active]?.label ?? 0);
  const withControls = controls > 0 ? controls + gap : 0;
  if (all + withControls <= available) return 'labels';
  if (one + withControls <= available) return 'active-label';
  if (one <= available) return 'controls-above';
  return 'icons';
}

const NAVIGATION_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);

/**
 * A line of tabs. The owner decides which tab is active and is told when the user chooses another. Labels show as the
 * width allows; `controls` move to their own row above the tabs when they no longer fit beside the active label, while
 * `trailing` stays at the end of the line.
 */
export function TabLine({
  ariaLabel,
  tabs,
  active,
  onActivate,
  selected = true,
  labels = 'fit',
  edge,
  idPrefix,
  onTabMenu,
  controls,
  trailing,
  className,
}: {
  ariaLabel: string;
  tabs: readonly TabLineTab[];
  /** The id of the tab whose content is shown, or null when none is. */
  active: string | null;
  onActivate(id: string): void;
  /** Whether the active tab is marked selected; false while its content is folded away. */
  selected?: boolean;
  /** `fit` shows labels as the width allows; `hidden` never shows them. */
  labels?: 'fit' | 'hidden';
  /** The edge on which the active tab's marker sits. */
  edge: 'top' | 'bottom';
  /** Gives each tab the id `<idPrefix>-tab-<id>` and points it at the panel `<idPrefix>-panel-<id>`. */
  idPrefix?: string;
  /** Opens tab `id`'s menu beside `item`, from a right-click or the context-menu key; false when the tab has none. */
  onTabMenu?(id: string, item: HTMLElement): boolean;
  controls?: ReactNode;
  trailing?: ReactNode;
  className?: string;
}): JSX.Element {
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const activeIndex = tabs.findIndex(tab => tab.id === active);
  const focusable = activeIndex >= 0 ? activeIndex : tabs.findIndex(tab => !tab.empty);
  const hasControls = controls !== undefined && controls !== null && controls !== false;
  const hasTrailing = trailing !== undefined && trailing !== null && trailing !== false;
  const fit = useTabLineFit(activeIndex, tabs.map(tab => tab.id).join('\n'), hasControls, hasTrailing);
  const showLabels = labels === 'fit';

  const step = (from: number, key: string) => {
    const choosable = tabs.flatMap((tab, index) => tab.empty ? [] : [index]);
    if (choosable.length === 0) return null;
    if (key === 'Home') return choosable[0]!;
    if (key === 'End') return choosable.at(-1)!;
    const position = choosable.indexOf(from);
    const delta = key === 'ArrowRight' ? 1 : -1;
    const next = position < 0 ? (delta > 0 ? 0 : choosable.length - 1) : (position + delta + choosable.length) % choosable.length;
    return choosable[next]!;
  };

  return (
    <div className={`tab-line${className ? ` ${className}` : ''}`} ref={fit.rootRef} data-fit={fit.value} data-edge={edge}
      data-labels={labels}>
      <div className="tab-line__tabs" role="tablist" aria-label={ariaLabel}>
        {tabs.map((tab, index) => {
          const isActive = index === activeIndex;
          const labelled = showLabels && (fit.value === 'labels' || (isActive && fit.value !== 'icons'));
          return (
            <div key={tab.id} className="tab-line__item" role="presentation" data-active={isActive || undefined}
              data-selected={(selected && isActive) || undefined}
              data-transient={tab.transient || undefined}
              onContextMenu={onTabMenu ? event => { if (onTabMenu(tab.id, event.currentTarget)) event.preventDefault(); } : undefined}>
              <button type="button" role="tab" className="tab-line__tab"
                ref={node => { if (node) tabRefs.current.set(tab.id, node); else tabRefs.current.delete(tab.id); }}
                id={idPrefix ? `${idPrefix}-tab-${tab.id}` : undefined}
                aria-controls={idPrefix ? `${idPrefix}-panel-${tab.id}` : undefined}
                aria-selected={selected && isActive} aria-label={tab.label} aria-disabled={tab.empty || undefined}
                tabIndex={index === focusable ? 0 : -1}
                data-labelled={labelled || undefined}
                {...appTip(tab.label)}
                onClick={() => { if (!tab.empty) onActivate(tab.id); }}
                onKeyDown={event => {
                  if (event.key === 'Delete' && tab.onClose) {
                    event.preventDefault();
                    tab.onClose();
                    return;
                  }
                  if (onTabMenu && (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) {
                    if (onTabMenu(tab.id, event.currentTarget.parentElement!)) event.preventDefault();
                    return;
                  }
                  if (!NAVIGATION_KEYS.has(event.key)) return;
                  event.preventDefault();
                  const next = step(index, event.key);
                  if (next === null) return;
                  const target = tabs[next]!;
                  onActivate(target.id);
                  tabRefs.current.get(target.id)?.focus();
                }}>
                <span className="tab-line__icon" aria-hidden="true"><Icon name={tab.icon} /></span>
                {tab.text && <span className="tab-line__text" aria-hidden="true">{tab.text}</span>}
                {showLabels && <span className="tab-line__label" aria-hidden="true"><span>{tab.label}</span></span>}
                {!tab.empty && tab.summary && (
                  <span className="tab-line__summary">
                    {tab.summary.state && <StatusIndicator entry={tab.summary.state} display="icon" />}
                    {tab.summary.text}
                  </span>
                )}
              </button>
              {tab.onClose && (
                <button type="button" className="tab-line__close" tabIndex={-1} aria-hidden="true" {...appTip(`Close ${tab.label}`)}
                  onClick={() => tab.onClose!()}>
                  <Icon name="dismiss" />
                </button>
              )}
            </div>
          );
        })}
      </div>
      {hasControls && (
        <div className="tab-line__controls">
          <div className="tab-line__controls-content">{controls}</div>
        </div>
      )}
      {hasTrailing && <div className="tab-line__trailing">{trailing}</div>}
    </div>
  );
}

/**
 * Measures the line's widths and chooses its fit. Every width it reads is intrinsic, the same in every fit: a label's
 * width whether or not it is shown, and the controls' content rather than their row, which spans the line once the
 * controls move above the tabs. So the fit at a width does not depend on the fit before it.
 */
function useTabLineFit(active: number, tabIds: string, hasControls: boolean, hasTrailing: boolean) {
  const [value, setValue] = useState<TabLineFit>('labels');
  const rootRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const root = rootRef.current!;
    const tabList = root.querySelector<HTMLElement>('.tab-line__tabs')!;
    const trailing = root.querySelector<HTMLElement>(':scope > .tab-line__trailing');
    const controls = root.querySelector<HTMLElement>(':scope > .tab-line__controls > .tab-line__controls-content');
    const measure = () => {
      const style = getComputedStyle(root);
      const gap = Number.parseFloat(style.columnGap) || 0;
      const inner = root.clientWidth - (Number.parseFloat(style.paddingLeft) || 0) - (Number.parseFloat(style.paddingRight) || 0);
      const tabs = Array.from(tabList.children, (item) => {
        const label = item.querySelector<HTMLElement>('.tab-line__label');
        const labelWidth = label?.getBoundingClientRect().width ?? 0;
        return { bare: item.getBoundingClientRect().width - labelWidth, label: label?.scrollWidth ?? 0 };
      });
      setValue(tabLineFit({
        available: inner - (trailing ? trailing.getBoundingClientRect().width + gap : 0),
        gap,
        controls: controls?.getBoundingClientRect().width ?? 0,
        tabs,
        active,
      }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    if (controls) observer.observe(controls);
    for (const item of tabList.children) observer.observe(item);
    return () => observer.disconnect();
  }, [active, tabIds, hasControls, hasTrailing]);

  return { value, rootRef };
}
