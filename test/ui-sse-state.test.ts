import { describe, expect, it } from 'vitest';
import { appReducer, authEventRequiresProjectionRefresh, applySSEEvent, initialState, selectBadgeCounts, parseAuthOutputEvent, parseAuthResolvedId } from '../ui/src/state';
import { consoleLines, consoleRowKey, MAX_CONSOLE_LINES } from '../ui/src/components/console/console-output';

describe('SSE handling', () => {
  it('refetches canonical auth projections for every dependency transition event', () => {
    expect([
      'auth:new', 'auth:updated', 'auth:merged', 'auth:resolved', 'auth:finalized', 'auth:lifecycle',
    ].every(authEventRequiresProjectionRefresh)).toBe(true);
    expect(authEventRequiresProjectionRefresh('auth:output')).toBe(false);
  });

  it('updates badge counts from SSE events', () => {
    let state = initialState;
    state = applySSEEvent(state, {
      type: 'auth:new',
      data: { request: { id: 'a1', status: 'pending' } },
    });
    state = applySSEEvent(state, {
      type: 'repos:branch:updated',
      data: { repo_id: 'r1', branch: { name: 'main', status: 'dirty' } },
    });

    const badges = selectBadgeCounts(state);
    expect(badges.auth).toBe(1);
    expect(badges.projects).toBe(1);
  });

  it('appends streaming output as lines, joining a line split across chunks', () => {
    let state = initialState;
    for (const chunk of ['line1\nli', 'ne2\n', 'progress 10%\rprogress 90%\r\n', 'tail']) {
      state = appReducer(state, { type: 'authOutput', requestId: 'a1', chunk });
    }
    expect([...consoleLines(state.authOutputs.a1)]).toEqual(['line1', 'line2', 'progress 90%', 'tail']);
  });

  it('keeps the tail of a very long output and each kept line keeps its key', () => {
    let state = appReducer(initialState, { type: 'authOutput', requestId: 'a1', chunk: 'first\n' });
    const before = state.authOutputs.a1;
    const keyOfFirst = consoleRowKey(before, 0);
    state = appReducer(state, { type: 'authOutput', requestId: 'a1', chunk: 'x\n'.repeat(MAX_CONSOLE_LINES * 2) + 'TAIL\n' });
    const lines = [...consoleLines(state.authOutputs.a1)];
    expect(lines).toHaveLength(MAX_CONSOLE_LINES);
    expect(lines.at(-1)).toBe('TAIL');
    expect(consoleRowKey(state.authOutputs.a1, lines.length - 1)).toBe(keyOfFirst + MAX_CONSOLE_LINES * 2 + 1);
    expect([...consoleLines(before)]).toEqual(['first']);
  });

  it('routes auth:output SSE events through the reducer', () => {
    const state = applySSEEvent(initialState, {
      type: 'auth:output',
      data: { request_id: 'a1', text: '\x1b[31mred\x1b[0m line\n' },
    });
    expect([...consoleLines(state.authOutputs.a1)]).toEqual(['\x1b[31mred\x1b[0m line']);
  });

  it('parses auth:output and auth:resolved event shapes', () => {
    expect(
      parseAuthOutputEvent({
        type: 'auth:output',
        data: { request_id: 'a1', text: 'hello' },
      }),
    ).toEqual({ requestId: 'a1', text: 'hello' });
    expect(
      parseAuthResolvedId({
        type: 'auth:resolved',
        data: { request_id: 'a2', status: 'completed' },
      }),
    ).toBe('a2');
    expect(parseAuthResolvedId({ type: 'auth:resolved' })).toBe('');
  });
});
