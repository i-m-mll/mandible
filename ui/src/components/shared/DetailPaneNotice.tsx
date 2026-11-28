import { useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAppShell } from '../../app-shell';
import { NoticeBox, type NoticeBoxProps } from './NoticeBox';
import { type ShownNotice, useNoticeLogRecord } from './useNoticeLogRecord';

type DetailPaneNoticePlacement = 'outlet' | 'inline';

type DetailPaneNoticeProps = Omit<NoticeBoxProps, 'ref' | 'noticeSource'> & {
  /** Stable producer identity for the operational notice lifecycle. */
  source?: string;
  /** `inline` keeps the notice where it is rendered, for dialogs that cover the workspace outlet. */
  placement?: DetailPaneNoticePlacement;
};

function shownNotice(element: HTMLElement): ShownNotice {
  const title = element.querySelector('.detail-pane-notice__title')?.textContent?.trim();
  const text = element.querySelector('.detail-pane-notice__body')?.textContent?.trim() ?? '';
  return title ? { title, text } : { text };
}

/** Operational notices render in the app workspace's single anchored outlet, unless placed inline. */
export function DetailPaneNotice({ source, placement = 'outlet', ...box }: DetailPaneNoticeProps): JSX.Element | null {
  const { active, noticeHost } = useAppShell();
  const generatedSource = useId();
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const { severity } = box;
  useNoticeLogRecord(element, severity === 'error' || severity === 'warning' ? severity : null, source, shownNotice);
  const notice = <NoticeBox {...box} ref={setElement} noticeSource={source ?? generatedSource} />;
  if (!active) return null;
  if (placement === 'outlet' && (source !== undefined || severity === 'error' || severity === 'warning')) {
    return noticeHost ? createPortal(notice, noticeHost) : null;
  }
  return notice;
}
