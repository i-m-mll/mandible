import { useEffect, useState, type RefObject } from 'react';
import { AGENDA_PRESENCE_PATH, type AgendaPresenceReport } from '../../../src/contracts';

/**
 * The page's report of the agendas it shows: one WebSocket per document, open while some mounted agenda is displayed,
 * sending the shown sessions and the document's visibility at connect and whenever either changes. The daemon drops
 * the report when the socket closes; a lost socket reconnects while an agenda is still displayed.
 */
const claims = new Map<symbol, string>();
let socket: WebSocket | null = null;
let sent: string | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;
let failures = 0;

const RETRY_MAX_MS = 30_000;

function report(): AgendaPresenceReport {
  return { sessions: [...new Set(claims.values())].sort(), visible: document.visibilityState === 'visible' };
}

function connect(): void {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${protocol}//${window.location.host}${AGENDA_PRESENCE_PATH}`);
  socket = ws;
  sent = null;
  ws.addEventListener('open', () => { failures = 0; sync(); });
  ws.addEventListener('close', () => {
    if (socket !== ws) return;
    socket = null;
    if (claims.size === 0 || retry) return;
    const delay = Math.min(RETRY_MAX_MS, 1_000 * 2 ** failures++);
    retry = setTimeout(() => { retry = null; sync(); }, delay);
  });
}

function disconnect(): void {
  if (retry) clearTimeout(retry);
  retry = null;
  const ws = socket;
  socket = null;
  sent = null;
  ws?.close();
}

function sync(): void {
  // A route change releases one claim and takes the next in one commit; the socket stays open across it.
  if (claims.size === 0) { queueMicrotask(() => { if (claims.size === 0) disconnect(); }); return; }
  if (!socket) { if (!retry) connect(); return; }
  if (socket.readyState !== WebSocket.OPEN) return;
  const text = JSON.stringify(report());
  if (text === sent) return;
  socket.send(text);
  sent = text;
}

if (typeof document !== 'undefined') document.addEventListener('visibilitychange', sync);

/** Whether the element is displayed: laid out and within the viewport, so not in a hidden view, tab or pane. */
function useDisplayed(ref: RefObject<Element | null>): boolean {
  const [displayed, setDisplayed] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new IntersectionObserver(entries => setDisplayed(entries.at(-1)!.isIntersecting));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return displayed;
}

/**
 * Reports to the daemon that the agenda of `session`, a `session` route parameter, is shown while `ref`'s element is
 * displayed; `null` shows no one session's agenda.
 */
export function useAgendaOnScreen(session: string | null, ref: RefObject<Element | null>): void {
  const displayed = useDisplayed(ref);
  const shown = displayed && session?.trim() ? session.trim() : null;
  useEffect(() => {
    if (!shown) return;
    const claim = Symbol(shown);
    claims.set(claim, shown);
    sync();
    return () => { claims.delete(claim); sync(); };
  }, [shown]);
}
