import { MAX_UI_NOTICES_PER_POST, type UiNoticeRecord } from '../../src/ui-notice';
import { browserSessionFetch, getClientAccessState, subscribeClientAccessState } from './client-auth-token';
import { acquireSharedSse, type SseHandle } from './sse-shared';

/**
 * Notices wait here until the daemon has kept them. Delivery goes straight to the daemon, never through the API
 * layer whose failures raise notices, and only while local access is ready, so it cannot itself raise one.
 */
const pending: UiNoticeRecord[] = [];
let sending = false;
let wake: { sse: SseHandle; stopAccess(): void } | null = null;

function waitForDaemon(): void {
  if (wake) return;
  const sse = acquireSharedSse();
  sse.onState((state) => { if (state === 'open') void flush(); });
  const stopAccess = subscribeClientAccessState((state) => { if (state.phase === 'ready') void flush(); });
  wake = { sse, stopAccess };
}

function stopWaiting(): void {
  if (!wake) return;
  wake.sse.close();
  wake.stopAccess();
  wake = null;
}

type Delivery = { kind: 'kept' } | { kind: 'unreachable' } | { kind: 'refused'; reason: string };

async function post(batch: UiNoticeRecord[]): Promise<Delivery> {
  let response: Response;
  try {
    response = await browserSessionFetch('/api/ui/notices', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ notices: batch }),
    });
  } catch {
    return { kind: 'unreachable' };
  }
  if (response.ok) return { kind: 'kept' };
  if (response.status === 400) return { kind: 'refused', reason: await response.text() };
  return { kind: 'unreachable' };
}

async function flush(): Promise<void> {
  if (sending || pending.length === 0) return;
  if (getClientAccessState().phase !== 'ready') {
    waitForDaemon();
    return;
  }
  sending = true;
  const batch = pending.slice(0, MAX_UI_NOTICES_PER_POST);
  const delivery = await post(batch);
  sending = false;
  if (delivery.kind === 'unreachable') {
    waitForDaemon();
    return;
  }
  pending.splice(0, batch.length);
  if (pending.length > 0) void flush();
  else stopWaiting();
  // A refusal means this client built a malformed record: a defect, not a delivery failure.
  if (delivery.kind === 'refused') throw new Error(`The daemon refused UI notices: ${delivery.reason}`);
}

/** Keep `notice` in the daemon log under its id; held in memory and resent until the daemon has it. */
export function recordUiNotice(notice: UiNoticeRecord): void {
  pending.push(notice);
  void flush();
}

/** Isolated fixture reset; never part of the product flow. */
export function __resetUiNoticeLogForTests(): void {
  pending.length = 0;
  sending = false;
  stopWaiting();
}
