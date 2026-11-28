/**
 * Testing Library for gate tests. Its async utilities (`waitFor`, `findBy*`)
 * give up after one second by default, which a loaded machine exceeds; here
 * they share the state deadline in ./wait-until.ts instead.
 */
import { configure } from '@testing-library/react';
import { STATE_DEADLINE_MS } from './wait-until.js';
import { guardFixtureWork } from './strict-ui-fixture.js';
import { getConfig } from '@testing-library/dom';

// What Testing Library sets up itself only under Vitest globals: React flushes
// updates inside act() and reports state changes that escape it.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const actAsyncWrapper = getConfig().asyncWrapper;
configure({ asyncUtilTimeout: STATE_DEADLINE_MS, asyncWrapper: callback => guardFixtureWork(() => actAsyncWrapper(callback)) });

// jsdom has no layout, so it ships no ResizeObserver; the app frame observes its controls on mount.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

export * from '@testing-library/react';
