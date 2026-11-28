import { type ReactNode, useId, useState } from 'react';
import { DisclosureChevronIcon } from './DisclosureChevronIcon';
import { OverflowFade } from './OverflowFade';

export type CollapsiblePanelAvailability = 'available' | 'unknown' | 'unavailable';

export type CollapsiblePanelProps = {
  availability?: CollapsiblePanelAvailability;
  title: ReactNode;
  expanded: boolean;
  onExpandedChange(expanded: boolean): void;
  actions?: ReactNode;
  persistentContent?: ReactNode;
  children: ReactNode;
  className?: string;
  headerClassName?: string;
  toggleClassName?: string;
  bodyClassName?: string;
};

/**
 * The disclosure use of the shared `detail-box` surface. The title and
 * canonical sidebar chevron stay together, and collapsed panels retain equal
 * padding above and below their header.
 */
export function CollapsiblePanel({
  availability = 'available',
  title,
  expanded,
  onExpandedChange,
  actions,
  persistentContent,
  children,
  className = '',
  headerClassName = '',
  toggleClassName = '',
  bodyClassName = '',
}: CollapsiblePanelProps): JSX.Element {
  const bodyId = useId();
  const titleId = useId();
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const available = availability === 'available';
  const showBody = available && expanded;

  return (
    <section
      className={`detail-box collapsible-panel${showBody ? ' collapsible-panel--expanded' : ''}${className ? ` ${className}` : ''}`}
      aria-labelledby={titleId}
    >
      <div className={`detail-box__header collapsible-panel__header${headerClassName ? ` ${headerClassName}` : ''}`}>
        {available ? (
          <button
            type="button"
            className={`collapsible-panel__toggle${toggleClassName ? ` ${toggleClassName}` : ''}`}
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => onExpandedChange(!expanded)}
          >
            <span id={titleId}>{title}</span>
            <DisclosureChevronIcon expanded={expanded} size={13} />
          </button>
        ) : <span id={titleId} className="collapsible-panel__title">{title}</span>}
        {availability === 'unavailable' || (available && actions) ? (
          <div className="collapsible-panel__actions">
            {availability === 'unavailable' && <span className="collapsible-panel__status">Unavailable</span>}
            {available && actions}
          </div>
        ) : null}
      </div>
      {available && persistentContent}
      {showBody ? (
        <OverflowFade scroller={scroller} className="collapsible-panel__overflow">
        <div ref={setScroller} id={bodyId} className={`collapsible-panel__body${bodyClassName ? ` ${bodyClassName}` : ''}`}>
          {children}
        </div>
        </OverflowFade>
      ) : null}
    </section>
  );
}
