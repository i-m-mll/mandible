// @vitest-environment jsdom
import { cleanup, render, screen } from './helpers/dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatSurface } from '../ui/src/chat/ChatSurface';
import { installReadingBrowserFixture } from './helpers/reading-browser-fixture';
import type { StreamEvent } from '../ui/src/components/stream-renderer/types';
import type { ChatItem } from '../src/parsers/types';

const generations = vi.hoisted(() => ({ refs: [] as WeakRef<object>[], seen: new WeakSet<object>() }));
vi.mock('../ui/src/chat/useReadingGeometry', async importOriginal => {
  const actual = await importOriginal<typeof import('../ui/src/chat/useReadingGeometry')>();
  return { ...actual, useReadingGeometry: (input: Parameters<typeof actual.useReadingGeometry>[0]) => {
    const result = actual.useReadingGeometry(input);
    const rows = result.geometry?.rows;
    if (rows && !generations.seen.has(rows)) { generations.seen.add(rows); generations.refs.push(new WeakRef(rows)); }
    return result;
  } };
});

function message(ordinal: number): StreamEvent {
  const item = {
    type: 'message', role: ordinal % 2 ? 'assistant' : 'user', parts: [{ type: 'text', text: `message ${ordinal}` }],
    identity: { provider: 'codex', session_id: 'retention', native_turn_id: `turn-${ordinal >> 1}`, source_record_ordinal: ordinal, source_sub_block_ordinal: 0, native_item_id: `item-${ordinal}` },
    provenance: { source: 'verified-provider-transcript', provider: 'codex', source_event_type: 'test' }, content_completion: 'complete',
  } as ChatItem;
  return { type: 'chat:item', item, source: { blockId: `block-${ordinal}`, position: ordinal } };
}

async function collect(): Promise<void> {
  for (let pass = 0; pass < 3; pass++) {
    Bun.gc(true);
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

let disposeBrowser: () => void;
beforeEach(() => { disposeBrowser = installReadingBrowserFixture(); });
afterEach(() => { cleanup(); disposeBrowser(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('releases superseded geometry generations while Chat stays mounted', async () => {
  const generationsDriven = 30;
  let events = [message(0)];
  const view = render(<ChatSurface events={events} streaming={false} />);
  await screen.findByText('message 0', { ignore: '[data-reading-measurement-host] *' });
  for (let ordinal = 1; ordinal <= generationsDriven; ordinal++) {
    events = [...events, message(ordinal)];
    view.rerender(<ChatSurface events={events} streaming={false} />);
    await screen.findByText(`message ${ordinal}`, { ignore: '[data-reading-measurement-host] *' });
  }
  expect(generations.refs.length).toBeGreaterThan(generationsDriven);
  await collect();
  const alive = generations.refs.filter(ref => ref.deref() !== undefined).length;
  expect(alive).toBeLessThanOrEqual(8);
});
