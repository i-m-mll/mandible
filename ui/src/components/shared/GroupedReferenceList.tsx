import type { HTMLAttributes, ReactNode } from 'react';
import './GroupedReferenceList.css';

/** One kind of reference: its heading, optional icon actions on the heading, and its rows in order. */
export type ReferenceGroup = { key: string; title: string; actions?: ReactNode; rows: readonly ReactNode[] };

/** References to entities grouped by their type, each group under its heading and count. Empty groups are omitted. */
export function GroupedReferenceList({ groups }: { groups: readonly ReferenceGroup[] }): JSX.Element {
  return (
    <div className="grouped-reference-list">
      {groups.filter((group) => group.rows.length > 0).map((group) => (
        <section key={group.key} className="grouped-reference-list__group" aria-label={group.title}>
          <h4 className="grouped-reference-list__heading">
            {group.title}
            <span className="grouped-reference-list__count">{group.rows.length}</span>
            {group.actions ? <span className="grouped-reference-list__actions">{group.actions}</span> : null}
          </h4>
          <div className="grouped-reference-list__rows">{group.rows}</div>
        </section>
      ))}
    </div>
  );
}

/**
 * A row of a grouped reference list: the reference, an optional one-line summary after it, trailing state or
 * controls, icon actions revealed while the row is hovered or focused, and an optional detail below.
 */
export function ReferenceRow({ reference, summary, trailing, actions, detail, className, ...rest }: {
  reference: ReactNode;
  summary?: ReactNode;
  trailing?: ReactNode;
  actions?: ReactNode;
  detail?: ReactNode;
} & HTMLAttributes<HTMLDivElement>): JSX.Element {
  return (
    <div className={`reference-row${actions ? ' contextual-action-owner' : ''}${className ? ` ${className}` : ''}`} {...rest}>
      <div className="reference-row__main">
        <div className="reference-row__top">
          {reference}
          {summary}
        </div>
        {detail}
      </div>
      {trailing && <div className="reference-row__trailing">{trailing}</div>}
      {actions && <div className="reference-row__actions contextual-action-group">{actions}</div>}
    </div>
  );
}
