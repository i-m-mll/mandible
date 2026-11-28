import { type ReactNode, type Ref } from 'react';

import './DetailPaneNotice.css';

export type NoticeSeverity = 'info' | 'success' | 'warning' | 'error';
export type NoticeDensity = 'default' | 'compact';

export type NoticeBoxProps = {
  severity: NoticeSeverity;
  density?: NoticeDensity;
  title?: ReactNode;
  children: ReactNode;
  actions?: ReactNode;
  className?: string;
  testId?: string;
  noticeSource?: string;
  ref?: Ref<HTMLDivElement>;
};

const semantics: Record<NoticeSeverity, { role: 'status' | 'alert'; live: 'polite' | 'assertive' }> = {
  info: { role: 'status', live: 'polite' },
  success: { role: 'status', live: 'polite' },
  warning: { role: 'status', live: 'polite' },
  error: { role: 'alert', live: 'assertive' },
};

function classNames(...values: Array<string | undefined>): string {
  return values.filter(Boolean).join(' ');
}

/**
 * The look and semantics of every notice. Inside the app, use `DetailPaneNotice`, which places the notice and
 * records errors and warnings; this alone renders in place and records nothing, for surfaces outside the app shell.
 */
export function NoticeBox({ severity, density = 'default', title, children, actions, className, testId, noticeSource, ref }: NoticeBoxProps): JSX.Element {
  const semantic = semantics[severity];
  return (
    <div
      ref={ref}
      className={classNames(
        'detail-pane-notice',
        `detail-pane-notice--${severity}`,
        density === 'compact' ? 'detail-pane-notice--compact' : undefined,
        className,
      )}
      data-severity={severity}
      data-testid={testId}
      data-notice-source={noticeSource}
      role={semantic.role}
      aria-live={semantic.live}
      aria-atomic="true"
    >
      <div className="detail-pane-notice__content">
        {title !== undefined && title !== null ? (
          <strong className="detail-pane-notice__title">{title}</strong>
        ) : null}
        <div className="detail-pane-notice__body">{children}</div>
      </div>
      {actions !== undefined && actions !== null ? (
        <div className="detail-pane-notice__actions">{actions}</div>
      ) : null}
    </div>
  );
}
