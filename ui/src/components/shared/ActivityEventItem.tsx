import type { ReactNode } from 'react';

/** One event owns the inset around its header and complete payload. */
export function ActivityEventItem({ header, children }: { header?: ReactNode; children?: ReactNode }): JSX.Element {
  return <div className={`activity-event-item${children != null ? ' activity-event-item--with-payload' : ''}`}>
    {header != null && <div className="activity-event-item__header">{header}</div>}
    {children}
  </div>;
}
