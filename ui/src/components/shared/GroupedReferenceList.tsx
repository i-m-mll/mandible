import { useState, type HTMLAttributes, type ReactNode } from 'react';
import { FadeText } from '@window-shell/react/indicators';
import { DisclosureChevronIcon } from './DisclosureChevronIcon';
import { SidebarItemBadge } from './SidebarItemRow';
import './GroupedReferenceList.css';

/**
 * One kind of reference: its heading, an optional state mark before the title, optional icon actions on the heading,
 * and its rows in order.
 */
export type ReferenceGroup = { key: string; title: string; status?: ReactNode; actions?: ReactNode; rows: readonly ReactNode[] };

/**
 * References to entities grouped by their type, each group under a heading that folds it and shows its count. Groups
 * start open; empty groups are omitted.
 */
export function GroupedReferenceList({ groups }: { groups: readonly ReferenceGroup[] }): JSX.Element {
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (key: string) => setFolded((current) => {
    const next = new Set(current);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  return (
    <div className="grouped-reference-list">
      {groups.filter((group) => group.rows.length > 0).map((group) => {
        const expanded = !folded.has(group.key);
        return (
          <section key={group.key} className="grouped-reference-list__group" aria-label={group.title}>
            <div className="grouped-reference-list__header">
              <button
                type="button"
                className="grouped-reference-list__heading"
                aria-expanded={expanded}
                onClick={() => toggle(group.key)}
              >
                {group.status}
                <FadeText className="grouped-reference-list__title">{group.title}</FadeText>
                <SidebarItemBadge>{group.rows.length}</SidebarItemBadge>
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
 * optional detail below. The hover content takes its width from the reference and summary, never from `trailing`.
 */
export function ReferenceRow({ reference, summary, hover, actions, trailing, detail, className, ...rest }: {
  reference: ReactNode;
  summary?: ReactNode;
  hover?: ReactNode;
  actions?: ReactNode;
  trailing?: ReactNode;
  detail?: ReactNode;
} & HTMLAttributes<HTMLDivElement>): JSX.Element {
  const revealed = Boolean(hover || actions);
  return (
    <div className={`reference-row list-row${revealed ? ' contextual-action-owner' : ''}${className ? ` ${className}` : ''}`} {...rest}>
      <div className="reference-row__main">
        <div className="reference-row__top">
          {reference}
          {summary}
        </div>
        {detail}
      </div>
      {revealed && (
        <div className="reference-row__hover contextual-hover contextual-action-scope">
          {actions && <div className="reference-row__actions contextual-action-group">{actions}</div>}
          {hover}
        </div>
      )}
      {trailing && <div className="reference-row__trailing">{trailing}</div>}
    </div>
  );
}
