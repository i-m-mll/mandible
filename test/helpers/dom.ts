/**
 * Testing Library for gate tests. Its async utilities (`waitFor`, `findBy*`)
 * give up after one second by default, which a loaded machine exceeds; here
 * they share the state deadline in ./wait-until.ts instead.
 */
import { act, configure } from '@testing-library/react';
import { vi } from 'vitest';
import { STATE_DEADLINE_MS, waitUntilPasses as waitUntilPassesOutsideReact } from './wait-until.js';
import { guardFixtureWork } from './strict-ui-fixture.js';
import { getConfig } from '@testing-library/dom';

// What Testing Library sets up itself only under Vitest globals: React flushes
// updates inside act() and reports state changes that escape it.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const actAsyncWrapper = getConfig().asyncWrapper;
configure({ asyncUtilTimeout: STATE_DEADLINE_MS, asyncWrapper: callback => guardFixtureWork(() => actAsyncWrapper(callback)) });

// jsdom has no layout, so it ships no ResizeObserver; the app frame observes its controls on mount.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
// Nor an IntersectionObserver: here nothing is ever displayed, so no agenda reports itself on screen.
globalThis.IntersectionObserver ??= class {
  readonly root = null; readonly rootMargin = ''; readonly thresholds = [];
  observe() {} unobserve() {} disconnect() {} takeRecords() { return []; }
} as unknown as typeof IntersectionObserver;

// jsdom has no top layer, so it ships no modal dialogs; the command palette opens one.
if (typeof HTMLDialogElement !== 'undefined' && !HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) { this.open = true; };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) { this.open = false; };
}

// jsdom has no layout, so every element is 0 px tall; a windowed sidebar tree would then mount no rows. Give its
// scroller the height of a tall sidebar, which mounts every row of an ordinary fixture.
const SIDEBAR_TREE_VIEWPORT_PX = 4000;
if (typeof HTMLElement !== 'undefined') {
  const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')!;
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains('sidebar-tree') ? SIDEBAR_TREE_VIEWPORT_PX : clientHeight.get!.call(this);
    },
  });
}

export * from '@testing-library/react';

/**
 * Advance fake timers inside act, so the renders and effects their callbacks
 * schedule flush before the test observes the DOM. React's scheduler runs on
 * the real event loop, which fake timers do not drive.
 */
export async function advanceTimers(ms: number): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

/**
 * `waitUntilPasses` for DOM tests. Like `waitFor`, it leaves the act
 * environment while it polls, so updates that land during the wait are expected
 * rather than reported as escaping act. Testing Library's own wrapper cannot
 * serve here: it drains on `setTimeout`, which fake timers freeze.
 */
export async function waitUntilPasses<T>(assertion: () => T | Promise<T>): Promise<T> {
  const scope = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = scope.IS_REACT_ACT_ENVIRONMENT;
  scope.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    return await guardFixtureWork(() => waitUntilPassesOutsideReact(assertion));
  } finally {
    scope.IS_REACT_ACT_ENVIRONMENT = previous;
  }
}
