// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INTERACTION_REPORT_INTERVAL_MS, markAppReload, watchInteraction } from '../ui/src/preview-interaction';

let now: number;
let visibility: DocumentVisibilityState;
let stop: () => void;
let listeners: Map<string, (event: Event) => void>;

beforeEach(() => {
  now = 0;
  visibility = 'visible';
  listeners = new Map();
  stop = () => undefined;
  sessionStorage.clear();
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  // Only a browser can make a trusted event, so the test delivers its events to the registered listeners.
  vi.spyOn(window, 'addEventListener').mockImplementation((type: string, listener: unknown) => {
    listeners.set(type, listener as (event: Event) => void);
  });
});

afterEach(() => {
  stop();
  vi.restoreAllMocks();
});

function input(type: string, detail: Record<string, unknown> = {}): void {
  const listener = listeners.get(type);
  if (!listener) throw new Error(`${type} is not input`);
  listener({ type, isTrusted: true, ...detail } as unknown as Event);
}

function watch(): ReturnType<typeof vi.fn> {
  const report = vi.fn();
  stop = watchInteraction(report);
  return report;
}

describe('input in a preview tab', () => {
  it('reports opening the page and each kind of input, at most once a minute', () => {
    const report = watch();
    expect(report).toHaveBeenCalledTimes(1);
    let reports = 1;
    for (const type of ['pointerdown', 'wheel', 'keydown', 'popstate']) {
      now += INTERACTION_REPORT_INTERVAL_MS - 1;
      input(type);
      expect(report, type).toHaveBeenCalledTimes(reports);
      now += 1;
      input(type);
      input(type);
      expect(report, type).toHaveBeenCalledTimes(++reports);
    }
  });

  it('reports nothing while the tab is hidden, and nothing without input', () => {
    visibility = 'hidden';
    const report = watch();
    input('keydown');
    visibility = 'visible';
    now += 10 * INTERACTION_REPORT_INTERVAL_MS;
    expect(report).not.toHaveBeenCalled();
    input('keydown');
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('does not report the app reloading itself, script events or a resting pointer', () => {
    markAppReload();
    const report = watch();
    input('keydown', { isTrusted: false });
    input('pointermove', { screenX: 5, screenY: 5 });
    input('pointermove', { screenX: 5, screenY: 5 });
    expect(report).not.toHaveBeenCalled();
    input('pointermove', { screenX: 6, screenY: 5 });
    expect(report).toHaveBeenCalledTimes(1);
    stop();
    expect(watch()).toHaveBeenCalledTimes(1);
  });
});
