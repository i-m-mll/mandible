// @vitest-environment jsdom
import { useRef } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from './helpers/dom';
import { usePersistedScrollPosition, type ScrollLifetime, type ScrollRestoration } from '../ui/src/hooks/usePersistedScrollPosition';

let maxScroll = 1000;
let shown = true;
let resizeCallbacks: Array<() => void> = [];
const resized = () => { for (const callback of [...resizeCallbacks]) callback(); };
function Body({ scope, content = 'Review content', restoration, lifetime }: { scope: string; content?: string; restoration?: ScrollRestoration; lifetime?: ScrollLifetime }) {
  const ref = useRef<HTMLDivElement>(null);
  usePersistedScrollPosition(ref, scope, restoration, lifetime);
  return <div ref={node => {
    ref.current = node;
    if (!node || Object.hasOwn(node, 'scrollHeight')) return;
    let top = 0;
    Object.defineProperties(node, {
      scrollHeight: { get: () => shown ? maxScroll + 300 : 0 },
      clientHeight: { get: () => shown ? 300 : 0 },
      scrollTop: { get: () => shown ? top : (top = 0), set: value => { top = shown ? Math.max(0, Math.min(value, maxScroll)) : 0; } },
    });
  }} data-testid="body">{content}</div>;
}

beforeEach(() => {
  const rows = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => rows.get(key) ?? null,
    setItem: (key: string, value: string) => rows.set(key, value),
  } });
  maxScroll = 1000;
  shown = true;
  resizeCallbacks = [];
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: () => void) {}
    observe() { if (!resizeCallbacks.includes(this.callback)) resizeCallbacks.push(this.callback); }
    unobserve() {}
    disconnect() { resizeCallbacks = resizeCallbacks.filter(callback => callback !== this.callback); }
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.sessionStorage.clear(); });

it('keeps an app-session position apart from durable storage, restores it on remount and when the hidden owner is shown again', () => {
  const view = render(<Body scope="briefing:round-1" lifetime="app-session" />);
  const body = view.getByTestId('body');
  body.scrollTop = 184;
  fireEvent.scroll(body);
  expect(window.localStorage.getItem('briefing:round-1')).toBeNull();
  shown = false;
  resized();
  fireEvent.scroll(body);
  shown = true;
  resized();
  expect(body.scrollTop).toBe(184);
  view.rerender(<Body scope="briefing:round-2" lifetime="app-session" />);
  expect(body.scrollTop).toBe(0);
  view.unmount();
  const revisit = render(<Body scope="briefing:round-1" lifetime="app-session" />);
  expect(revisit.getByTestId('body').scrollTop).toBe(184);
});

it('flushes actual movement synchronously and restores independent request/tab offsets across refetch, selection and remount', () => {
  const view = render(<Body scope="request-a:info" />);
  const body = view.getByTestId('body');
  body.scrollTop = 184;
  fireEvent.scroll(body);
  expect(window.localStorage.getItem('request-a:info')).toBe('184');
  view.rerender(<Body scope="request-a:info" content="Refetched content" />);
  expect(body.scrollTop).toBe(184);
  view.rerender(<Body scope="request-a:diff" />);
  expect(body.scrollTop).toBe(0);
  body.scrollTop = 72;
  fireEvent.scroll(body);
  view.rerender(<Body scope="request-b:info" />);
  body.scrollTop = 39;
  fireEvent.scroll(body);
  view.rerender(<Body scope="request-a:info" />);
  expect(body.scrollTop).toBe(184);
  view.rerender(<Body scope="request-a:diff" />);
  expect(body.scrollTop).toBe(72);
  body.scrollTop = 81;
  window.dispatchEvent(new Event('pagehide'));
  expect(window.localStorage.getItem('request-a:diff')).toBe('81');
  view.unmount();
  const reload = render(<Body scope="request-a:info" />);
  expect(reload.getByTestId('body').scrollTop).toBe(184);
  expect(window.localStorage.getItem('request-b:info')).toBe('39');
});

it('retains saved intent through initial clamping and restores when delayed content becomes tall enough', async () => {
  window.localStorage.setItem('delayed', '184');
  maxScroll = 0;
  const view = render(<Body scope="delayed" />);
  const body = view.getByTestId('body');
  expect(body.scrollTop).toBe(0);
  fireEvent.scroll(body);
  expect(window.localStorage.getItem('delayed')).toBe('184');
  maxScroll = 500;
  view.rerender(<Body scope="delayed" content="Delayed review arrived" />);
  await waitFor(() => expect(body.scrollTop).toBe(184));
});

it('lets new user movement supersede a pending restore instead of jumping when content arrives', async () => {
  window.localStorage.setItem('interrupted', '184');
  maxScroll = 100;
  const view = render(<Body scope="interrupted" />);
  const body = view.getByTestId('body');
  expect(body.scrollTop).toBe(100);
  fireEvent.scroll(body);
  expect(window.localStorage.getItem('interrupted')).toBe('184');
  body.scrollTop = 40;
  fireEvent.scroll(body);
  expect(window.localStorage.getItem('interrupted')).toBe('40');
  maxScroll = 500;
  view.rerender(<Body scope="interrupted" content="Later content" />);
  await waitFor(() => expect(body.textContent).toBe('Later content'));
  expect(body.scrollTop).toBe(40);
});

it('keeps an applied explicit target and an in-memory override authoritative through unmount and ordinary remount', () => {
  window.localStorage.setItem('target', '39');
  const target = render(<Body scope="target" restoration={{ target: { token: 'exact-file', resolve: () => 250 } }} />);
  expect(target.getByTestId('body').scrollTop).toBe(250);
  target.unmount();
  expect(window.localStorage.getItem('target')).toBe('250');
  const revisit = render(<Body scope="target" />);
  expect(revisit.getByTestId('body').scrollTop).toBe(250);
  revisit.unmount();
  const history = render(<Body scope="target" restoration={{ initialPosition: 184 }} />);
  expect(history.getByTestId('body').scrollTop).toBe(184);
  history.unmount();
  expect(window.localStorage.getItem('target')).toBe('184');
  const ordinary = render(<Body scope="target" />);
  expect(ordinary.getByTestId('body').scrollTop).toBe(184);
});
