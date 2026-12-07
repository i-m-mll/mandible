import { expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import SqliteDatabase from '../src/sqlite';
import { ConversationStructureCache, STRUCTURE_RETENTION_WINDOW_MS } from '../src/conversations/structure-cache';
import { indexDisplayFragments } from '../src/conversations/display-indexing';
import { CURRENT_CONVERSATION_SOURCE_EPOCHS } from '../src/conversations/source-types';
import { testRuntimeRoot } from './helpers/runtime-isolation';
import type { ChatItem, ConversationBlock } from '../src/parsers/types';

type Block = Omit<ConversationBlock, 'id' | 'conversation_id'>;
const epochs = CURRENT_CONVERSATION_SOURCE_EPOCHS;
const manifest = (conversation: string, version: string, count: number) => ({ conversation_id: conversation, source_version_id: version, parser_format: epochs.parserFormat,
  parser_version: epochs.parserVersion, normalization_version: epochs.normalizationVersion, redaction_epoch: epochs.redactionEpoch, block_count: count });
const identity = (position: number, extra: Record<string, string> = {}) => ({ provider: 'codex' as const, session_id: 'session', native_turn_id: `turn-${Math.floor(position / 6)}`,
  source_record_ordinal: position, source_sub_block_ordinal: 0, ...extra });
const provenance = { provider: 'codex' as const, source: 'verified-provider-transcript' as const, source_event_type: 'fixture' };

/** A transcript whose tool results arrive two blocks after their calls, so an append often completes a call from an earlier one. */
function transcript(length: number): { blocks: Block[]; parent: Map<number, number> } {
  const blocks: Block[] = [];
  const parent = new Map<number, number>();
  for (let position = 0; position < length; position++) {
    const kind = position % 6;
    let item: ChatItem;
    if (kind === 0 || kind === 5) item = { type: 'message', role: kind === 0 ? 'user' : 'assistant', identity: identity(position, { native_item_id: `m-${position}` }), provenance,
      parts: [{ type: 'text', text: 'text' }], content_completion: 'complete' };
    else if (kind === 1 || kind === 2) item = { type: 'tool-call', role: 'assistant', phase: 'call', tool_id: `tool-${position}`, tool_name: kind === 1 ? 'Read' : 'Bash',
      input: { path: 'file' }, identity: identity(position, { native_tool_id: `tool-${position}` }), provenance, parts: [], content_completion: 'complete' };
    else {
      const owner = position - 2;
      parent.set(position, owner);
      item = { type: 'tool-call', role: 'tool', phase: 'result', tool_id: `tool-${owner}`, tool_name: kind === 3 ? 'Read' : 'Bash', output: kind === 4 ? 'failed' : 'ok',
        ...(kind === 4 ? { execution_outcome: 'failed' as const } : {}), identity: identity(position, { native_tool_id: `tool-${owner}` }), provenance, parts: [], content_completion: 'complete' };
    }
    const type = item.type === 'message' ? (item.role === 'user' ? 'user_message' : 'assistant_message') : item.type === 'tool-call' && item.phase === 'call' ? 'tool_use' : 'tool_result';
    blocks.push({ position, type, role: item.role, content: '', timestamp: null, metadata: { chat_item: item, ...(type === 'tool_result' ? { tool_id: (item as { tool_id: string }).tool_id } : {}) } });
  }
  return { blocks, parent };
}

/** Display facts as appends derive them: each from its own blocks, which changes some disclosure prefixes. */
function display(all: ReturnType<typeof transcript>, cuts: readonly number[]) {
  const parts = cuts.slice(1).map((to, index) => indexDisplayFragments(all.blocks.slice(cuts[index], to), 'conv', position => all.parent.get(position) ?? null));
  return { positions: parts.flatMap(part => part.positions), fragments: parts.flatMap(part => part.fragments), aliases: parts.flatMap(part => part.aliases) };
}

function publish(cache: ConversationStructureCache, conversation: string, version: string, all: ReturnType<typeof transcript>, from: number, to: number, prior?: string,
  derived = display(all, [from, to])): void {
  const blocks = all.blocks.slice(from, to);
  const parentOf = (position: number) => all.parent.get(position) ?? null;
  const rows = blocks.map(block => ({ position: block.position, type: block.type, role: block.role, parentPosition: parentOf(block.position),
    recordOffset: block.position * 10, recordLength: 10, recordOrdinal: block.position, subBlockOrdinal: 0 }));
  const tools = new Map(blocks.filter(block => block.type === 'tool_use').map(block => [`tool-${block.position}`, block.position]));
  cache.replaceRows(manifest(conversation, version, to), rows, tools, prior, derived);
}

function facts(cache: ConversationStructureCache, conversation: string, version: string) {
  const count = cache.blockCount(conversation, version, epochs);
  if (count === null) return null;
  return { page: cache.readPage(conversation, version, { offset: 0, limit: count, epochs }),
    presentation: cache.readPresentationIndex(conversation, version, epochs),
    reading: cache.readReadingContext(conversation, version, 0, count - 1, epochs) };
}

/** The same display facts written in one pass, so only the storage path differs. */
function onePass(conversation: string, version: string, all: ReturnType<typeof transcript>, cuts: readonly number[]) {
  const cache = new ConversationStructureCache(undefined, { cachePath: ':memory:' });
  try { publish(cache, conversation, version, all, 0, cuts[cuts.length - 1], undefined, display(all, cuts)); return facts(cache, conversation, version); } finally { cache.close(); }
}

it('decodes a conversation built by appends with late tool results to the facts of a one-pass build', () => {
  const all = transcript(23);
  const cache = new ConversationStructureCache(undefined, { cachePath: ':memory:' });
  try {
    publish(cache, 'conv', 'v1', all, 0, 4);
    publish(cache, 'conv', 'v2', all, 4, 9, 'v1');
    publish(cache, 'conv', 'v3', all, 9, 12, 'v2');
    publish(cache, 'conv', 'v4', all, 12, 23, 'v3');
    expect(facts(cache, 'conv', 'v4')).toEqual(onePass('conv', 'v4', all, [0, 4, 9, 12, 23]));
  } finally { cache.close(); }
});

it('decodes an append after an abandoned continuation to the facts of a clean build', () => {
  const all = transcript(15);
  const cache = new ConversationStructureCache(undefined, { cachePath: ':memory:' });
  try {
    publish(cache, 'conv', 'v1', all, 0, 4);
    publish(cache, 'conv', 'abandoned', all, 4, 11, 'v1');
    publish(cache, 'conv', 'v2', all, 4, 7, 'v1');
    expect(facts(cache, 'conv', 'abandoned')).toBeNull();
    publish(cache, 'conv', 'v3', all, 7, 15, 'v2');
    expect(facts(cache, 'conv', 'v3')).toEqual(onePass('conv', 'v3', all, [0, 4, 7, 15]));
  } finally { cache.close(); }
});

it('writes the same rows for an append whatever the length of the conversation it extends', () => {
  const appended = (length: number) => {
    const all = transcript(length + 20);
    const cache = new ConversationStructureCache(undefined, { cachePath: ':memory:' });
    try {
      publish(cache, 'conv', 'before', all, 0, length);
      const start = cache.totalChanges();
      publish(cache, 'conv', 'after', all, length, length + 20, 'before');
      return cache.totalChanges() - start;
    } finally { cache.close(); }
  };
  const short = appended(120);
  expect(short).toBeGreaterThan(20);
  expect(appended(3000)).toBe(short);
});

it('resolves a superseded version to its prefix inside the retention window and not after it', () => {
  const all = transcript(12);
  const cache = new ConversationStructureCache(undefined, { cachePath: ':memory:' });
  try {
    publish(cache, 'conv', 'v1', all, 0, 6);
    publish(cache, 'conv', 'v2', all, 6, 12, 'v1');
    const retained = [{ conversationId: 'conv', sourceVersionId: 'v2', epochs }];
    const supersededAt = Date.now();
    cache.sweep(retained, { now: supersededAt + STRUCTURE_RETENTION_WINDOW_MS - 1000 });
    expect(cache.readPage('conv', 'v1', { offset: 0, limit: 6, epochs })).toEqual(onePass('conv', 'v1', all, [0, 6])!.page);
    const coordinates = (index: ReturnType<ConversationStructureCache['readPresentationIndex']>) => ({
      positions: index!.positions.map(position => position.position), fragments: index!.fragments.map(fragment => [fragment.id, fragment.activity_run_id, fragment.paired_source_positions]) });
    expect(coordinates(cache.readPresentationIndex('conv', 'v1', epochs))).toEqual(coordinates(onePass('conv', 'v1', all, [0, 6])!.presentation));
    expect(cache.readReadingContext('conv', 'v1', 0, 5, epochs)).toEqual(onePass('conv', 'v1', all, [0, 6])!.reading);
    cache.sweep(retained, { now: supersededAt + STRUCTURE_RETENTION_WINDOW_MS + 1000 });
    expect(facts(cache, 'conv', 'v1')).toBeNull();
    expect(facts(cache, 'conv', 'v2')).toEqual(onePass('conv', 'v2', all, [0, 6, 12]));
  } finally { cache.close(); }
});

it('refuses a native id whose key collides with a different value in the same generation', () => {
  const root = path.join(testRuntimeRoot, 'structure-native-collision'); fs.mkdirSync(root, { recursive: true });
  const all = transcript(10);
  const cache = new ConversationStructureCache(undefined, { cachePath: path.join(root, 'cache') });
  try {
    publish(cache, 'conv', 'v1', all, 0, 4);
    const raw = new SqliteDatabase(cache.cachePath);
    try { expect(raw.prepare("UPDATE cache_native_ids SET value = 'colliding ' || value").run().changes).toBeGreaterThan(0); } finally { raw.close(); }
    expect(() => publish(cache, 'conv', 'v2', all, 4, 10, 'v1')).toThrow('native id collision');
    expect(facts(cache, 'conv', 'v2')).toBeNull();
  } finally { cache.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

