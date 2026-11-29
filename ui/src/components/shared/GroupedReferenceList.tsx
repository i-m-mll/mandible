import { useState, type HTMLAttributes, type ReactNode } from 'react';
import { DisclosureChevronIcon } from './DisclosureChevronIcon';
import { SidebarItemBadge } from './SidebarItemRow';
import './GroupedReferenceList.css';

/** One kind of reference: its heading, and its rows in order. */
export type ReferenceGroup = { key: string; title: string; rows: readonly ReactNode[] };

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
            <button
              type="button"
              className="grouped-reference-list__heading"
              aria-expanded={expanded}
              onClick={() => toggle(group.key)}
            >
              <DisclosureChevronIcon expanded={expanded} />
              <span className="grouped-reference-list__title">{group.title}</span>
              <SidebarItemBadge>{group.rows.length}</SidebarItemBadge>
            </button>
            {expanded && <div className="grouped-reference-list__rows">{group.rows}</div>}
          </section>
        );
      })}
    </div>
  );
}

/**
 * A row of a grouped reference list: the reference, an optional one-line summary after it, trailing state or
 * controls, and an optional detail below.
 */
export function ReferenceRow({ reference, summary, trailing, detail, className, ...rest }: {
  reference: ReactNode;
  summary?: ReactNode;
  trailing?: ReactNode;
  detail?: ReactNode;
} & HTMLAttributes<HTMLDivElement>): JSX.Element {
  return (
    <div className={`reference-row${className ? ` ${className}` : ''}`} {...rest}>
      <div className="reference-row__main">
        <div className="reference-row__top">
          {reference}
          {summary}
        </div>
        {detail}
      </div>
      {trailing && <div className="reference-row__trailing">{trailing}</div>}
    </div>
  );
}
