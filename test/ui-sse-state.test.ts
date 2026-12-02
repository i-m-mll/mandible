import { describe, expect, it } from 'vitest';
import { appReducer, requestEventRequiresProjectionRefresh, applySSEEvent, initialState, selectBadgeCounts, parseRequestOutputEvent, parseRequestResolvedId } from '../ui/src/state';
import { consoleLines, consoleRowKey, MAX_CONSOLE_LINES } from '../ui/src/components/console/console-output';

describe('SSE handling', () => {
  it('refetches canonical request projections for every dependency transition event', () => {
    expect([
      'request:new', 'request:updated', 'request:merged', 'request:resolved', 'request:finalized', 'request:lifecycle',
    ].every(requestEventRequiresProjectionRefresh)).toBe(true);
    expect(requestEventRequiresProjectionRefresh('request:output')).toBe(false);
  });

  it('updates badge counts from SSE events', () => {
    let state = initialState;
    state = applySSEEvent(state, {
      type: 'request:new',
      data: { request: { id: 'a1', status: 'pending' } },
    });
    state = applySSEEvent(state, {
      type: 'repos:branch:updated',
      data: { repo_id: 'r1', branch: 'main', is_dirty: true },
    });

    const badges = selectBadgeCounts(state);
    expect(badges.request).toBe(1);
    expect(badges.projects).toBe(1);
  });

  it('appends streaming output as lines, joining a line split across chunks', () => {
    let state = initialState;
    for (const chunk of ['line1\nli', 'ne2\n', 'progress 10%\rprogress 90%\r\n', 'tail']) {
      state = appReducer(state, { type: 'requestOutput', requestId: 'a1', chunk });
    }
    expect([...consoleLines(state.requestOutputs.a1)]).toEqual(['line1', 'line2', 'progress 90%', 'tail']);
  });

  it('keeps the tail of a very long output and each kept line keeps its key', () => {
    let state = appReducer(initialState, { type: 'requestOutput', requestId: 'a1', chunk: 'first\n' });
    const before = state.requestOutputs.a1;
    const keyOfFirst = consoleRowKey(before, 0);
    state = appReducer(state, { type: 'requestOutput', requestId: 'a1', chunk: 'x\n'.repeat(MAX_CONSOLE_LINES * 2) + 'TAIL\n' });
    const lines = [...consoleLines(state.requestOutputs.a1)];
    expect(lines).toHaveLength(MAX_CONSOLE_LINES);
    expect(lines.at(-1)).toBe('TAIL');
    expect(consoleRowKey(state.requestOutputs.a1, lines.length - 1)).toBe(keyOfFirst + MAX_CONSOLE_LINES * 2 + 1);
    expect([...consoleLines(before)]).toEqual(['first']);
  });

  it('routes request:output SSE events through the reducer', () => {
    const state = applySSEEvent(initialState, {
      type: 'request:output',
      data: { request_id: 'a1', text: '\x1b[31mred\x1b[0m line\n' },
    });
    expect([...consoleLines(state.requestOutputs.a1)]).toEqual(['\x1b[31mred\x1b[0m line']);
  });

  it('parses request:output and request:resolved event shapes', () => {
    expect(
      parseRequestOutputEvent({
        type: 'request:output',
        data: { request_id: 'a1', text: 'hello' },
      }),
    ).toEqual({ requestId: 'a1', text: 'hello' });
    expect(
      parseRequestResolvedId({
        type: 'request:resolved',
        data: { request_id: 'a2', status: 'completed' },
      }),
    ).toBe('a2');
    expect(parseRequestResolvedId({ type: 'request:resolved' })).toBe('');
  });
});
