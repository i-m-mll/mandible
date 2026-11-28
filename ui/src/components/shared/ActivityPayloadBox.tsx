import type { HTMLAttributes } from 'react';

export function ActivityPayloadBox({ children, className = '', ...attributes }: HTMLAttributes<HTMLDivElement>): JSX.Element {
  return <div {...attributes} className={`activity-payload-box${className ? ` ${className}` : ''}`}>{children}</div>;
}
