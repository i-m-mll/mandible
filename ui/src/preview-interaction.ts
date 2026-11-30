import { useEffect, useState } from 'react';
import { PREVIEW_INTERACTION_ROUTE } from '../../src/preview-interaction-route';
import { readBootInstanceInfo } from './boot-instance';
import { browserSessionFetch } from './client-auth-token';

export const INTERACTION_REPORT_INTERVAL_MS = 60_000;

const INPUT_EVENTS = ['pointerdown', 'pointermove', 'wheel', 'keydown', 'popstate'] as const;
const APP_RELOAD_KEY = 'mandible:app-reload';

/** Mark the next load of this tab as the app's own, so it is not reported as someone's navigation. */
export function markAppReload(): void {
  try {
    sessionStorage.setItem(APP_RELOAD_KEY, '1');
  } catch {
    // Without browser storage, the reload is reported as a navigation.
  }
}

function takeAppReload(): boolean {
  try {
    const marked = sessionStorage.getItem(APP_RELOAD_KEY) !== null;
    sessionStorage.removeItem(APP_RELOAD_KEY);
    return marked;
  } catch {
    return false;
  }
}

/**
 * Call `report` for input in this tab while it is visible, at most once per
 * interval. Opening the page is input unless the app reloaded itself. Events made
 * by scripts are not input, and neither is a pointer event at an unmoved
 * position, which browsers send when the page changes under a resting pointer.
 */
export function watchInteraction(report: () => void): () => void {
  let reportedAt = Number.NEGATIVE_INFINITY;
  let pointer: { x: number; y: number } | null = null;
  const interacted = () => {
    if (document.visibilityState !== 'visible') return;
    const now = performance.now();
    if (now - reportedAt < INTERACTION_REPORT_INTERVAL_MS) return;
    reportedAt = now;
    report();
  };
  const onInput = (event: Event) => {
    if (!event.isTrusted) return;
    if (event.type === 'pointermove') {
      const { screenX: x, screenY: y } = event as PointerEvent;
      const moved = pointer !== null && (pointer.x !== x || pointer.y !== y);
      pointer = { x, y };
      if (!moved) return;
    }
    interacted();
  };
  for (const type of INPUT_EVENTS) window.addEventListener(type, onInput, { capture: true, passive: true });
  if (!takeAppReload()) interacted();
  return () => {
    for (const type of INPUT_EVENTS) window.removeEventListener(type, onInput, { capture: true });
  };
}

async function sendInteraction(): Promise<string | null> {
  try {
    const response = await browserSessionFetch(PREVIEW_INTERACTION_ROUTE, { method: 'POST' });
    return response.ok ? null : `HTTP ${response.status}: ${await response.text()}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** In a preview, report this tab's input. Returns why the latest report failed, until one succeeds. */
export function usePreviewInteraction(): string | null {
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    if (readBootInstanceInfo()?.role !== 'preview') return undefined;
    return watchInteraction(() => { void sendInteraction().then(setFailure); });
  }, []);
  return failure;
}
