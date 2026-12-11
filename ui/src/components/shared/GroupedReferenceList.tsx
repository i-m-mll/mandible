import { useState, type HTMLAttributes, type ReactNode } from 'react';
import { FadeText } from '@window-shell/react/indicators';
import { DisclosureChevronIcon } from './DisclosureChevronIcon';
import { SidebarItemBadge } from './SidebarItemRow';
import type { SidebarFold } from './sidebar-fold';
import './GroupedReferenceList.css';

/**
 * One group of references: its heading, an optional state mark before the title, optional icon actions on the heading,
 * its rows in order, whether it starts folded, and whether it is shown without rows.
 */
export type ReferenceGroup = {
  key: string;
  title: string;
  status?: ReactNode;
  actions?: ReactNode;
  rows: readonly ReactNode[];
  foldedByDefault?: boolean;
  keepWhenEmpty?: boolean;
  /** The count its heading shows: its rows' by default, or the count of rows not loaded yet. */
  count?: number;
};

/** Who holds the groups' fold state: by default the list itself, for as long as it is mounted. */
export type ReferenceGroupFold = Pick<SidebarFold, 'expanded' | 'toggle'>;

function useLocalFold(): ReferenceGroupFold {
  const [state, setState] = useState<Readonly<Record<string, boolean>>>({});
  return {
    expanded: (key, byDefault = true) => state[key] ?? byDefault,
    toggle: (key, byDefault = true) => setState((current) => ({ ...current, [key]: !(current[key] ?? byDefault) })),
  };
}

/**
 * References grouped under headings that fold them and show their count. Empty groups are omitted unless kept.
 */
export function GroupedReferenceList({ groups, fold }: { groups: readonly ReferenceGroup[]; fold?: ReferenceGroupFold }): JSX.Element {
  const local = useLocalFold();
  const { expanded: isExpanded, toggle: toggleFold } = fold ?? local;
  return (
    <div className="grouped-reference-list">
      {groups.filter((group) => group.rows.length > 0 || group.keepWhenEmpty).map((group) => {
        const byDefault = !group.foldedByDefault;
        const expanded = isExpanded(group.key, byDefault);
        return (
          <section key={group.key} className="grouped-reference-list__group" aria-label={group.title}>
            <div className="grouped-reference-list__header">
              <button
                type="button"
                className="grouped-reference-list__heading"
                aria-expanded={expanded}
                onClick={() => toggleFold(group.key, byDefault)}
              >
                {group.status}
                <FadeText className="grouped-reference-list__title">{group.title}</FadeText>
                <SidebarItemBadge>{group.count ?? group.rows.length}</SidebarItemBadge>
                <DisclosureChevronIcon expanded={expanded} />
              </button>
              {group.actions ? <span className="grouped-reference-list__actions">{group.actions}</span> : null}
            </div>
            {expanded && <div className="grouped-reference-list__rows">{group.rows}</div>}
          </section>
        );
      })}
    </div>
  );
}

/**
 * A row of a grouped reference list: the reference, an optional one-line summary after it, content shown only while
 * the row is hovered or focused (icon actions, then hover-only facts), trailing state at the right edge, and an
 * optional detail below. The hover content takes its width from the reference and summary, never from `trailing`; the
 * detail spans the reference and hover columns, so revealing the hover content never reflows it.
 *
 * A row whose reference wraps (`wraps`) keeps the hover content's width reserved while it is hidden, transparent and
 * inert but still focusable, so the reference wraps to one width whether or not the row is hovered. Otherwise the
 * hidden hover content takes no width and the reference gives its width up only while the content shows.
 */
export function ReferenceRow({ reference, summary, hover, actions, trailing, detail, wraps = false, className, ...rest }: {
  reference: ReactNode;
  summary?: ReactNode;
  hover?: ReactNode;
  actions?: ReactNode;
  trailing?: ReactNode;
  detail?: ReactNode;
  wraps?: boolean;
} & HTMLAttributes<HTMLDivElement>): JSX.Element {
  const revealed = Boolean(hover || actions);
  return (
    <div className={`reference-row list-row${revealed ? ' contextual-action-owner' : ''}${wraps ? ' reference-row--wraps' : ''}${className ? ` ${className}` : ''}`} {...rest}>
      <div className="reference-row__main">
        <div className="reference-row__top">
          {reference}
          {summary}
        </div>
      </div>
      {revealed && (
        <div className="reference-row__hover contextual-hover contextual-action-scope">
          {actions && <div className="reference-row__actions contextual-action-group">{actions}</div>}
          {hover}
        </div>
      )}
      {trailing && <div className="reference-row__trailing">{trailing}</div>}
      {detail && <div className="reference-row__detail">{detail}</div>}
    </div>
  );
}
