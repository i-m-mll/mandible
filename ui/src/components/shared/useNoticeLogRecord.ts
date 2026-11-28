import { useLayoutEffect } from 'react';
import { recordUiNotice } from '../../ui-notice-log';

export type LoggedNoticeSeverity = 'error' | 'warning';

/** What an error or warning element shows, read from its rendered DOM. */
export type ShownNotice = { title?: string; text: string };

/**
 * Gives an error or warning element the id of its log record. Each text the element shows, from mount on, gets a
 * new id, set as its `data-error-id` before paint and kept in the daemon log as a `ui_notice` record under that id.
 * Re-renders that leave the text unchanged record nothing.
 */
export function useNoticeLogRecord(
  element: HTMLElement | null,
  severity: LoggedNoticeSeverity | null,
  source: string | undefined,
  read: (element: HTMLElement) => ShownNotice,
): void {
  useLayoutEffect(() => {
    if (!element || !severity) return;
    let shown: string | null = null;
    const record = () => {
      const notice = read(element);
      const key = JSON.stringify([notice.title ?? null, notice.text]);
      if (key === shown) return;
      shown = key;
      const id = crypto.randomUUID();
      element.setAttribute('data-error-id', id);
      recordUiNotice({
        id,
        severity,
        ...(notice.title ? { title: notice.title } : {}),
        text: notice.text,
        ...(source ? { source } : {}),
        page_url: window.location.href,
        shown_at: Date.now(),
      });
    };
    record();
    const observer = new MutationObserver(record);
    observer.observe(element, { subtree: true, childList: true, characterData: true });
    return () => {
      observer.disconnect();
      element.removeAttribute('data-error-id');
    };
  }, [element, severity, source, read]);
}
