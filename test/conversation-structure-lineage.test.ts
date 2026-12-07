import { expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import SqliteDatabase from '../src/sqlite';
import { ConversationStructureCache, STRUCTURE_RETENTION_WINDOW_MS } from '../src/conversations/structure-cache';
import { blockRevision, indexDisplayFragments } from '../src/conversations/display-indexing';
import { CURRENT_CONVERSATION_SOURCE_EPOCHS } from '../src/conversations/source-types';
import { testRuntimeRoot } from './helpers/runtime-isolation';
import { CONVERSATION_CACHE_FORMAT, cacheEncoder } from '../src/conversations/index-storage';
import type { ChatItem, ConversationBlock } from '../src/parsers/types';
import type { ParsedLinks } from '../src/conversations/source-types';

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

const rows = (all: ReturnType<typeof transcript>, from: number, to: number) => all.blocks.slice(from, to).map(block => ({ position: block.position, type: block.type, role: block.role,
  parentPosition: all.parent.get(block.position) ?? null, recordOffset: block.position * 10, recordLength: 10, recordOrdinal: block.position, subBlockOrdinal: 0 }));
const tools = (all: ReturnType<typeof transcript>, from: number, to: number) =>
  new Map(all.blocks.slice(from, to).filter(block => block.type === 'tool_use').map(block => [`tool-${block.position}`, block.position]));
const derive = (all: ReturnType<typeof transcript>, from: number, to: number, seed = {}) =>
  indexDisplayFragments(all.blocks.slice(from, to), 'conv', position => all.parent.get(position) ?? null, seed);

/** Publishes blocks [0, to) as a first build. */
function build(cache: ConversationStructureCache, conversation: string, version: string, all: ReturnType<typeof transcript>, to: number, links?: ParsedLinks): void {
  cache.replaceRows(manifest(conversation, version, to), rows(all, 0, to), tools(all, 0, to), derive(all, 0, to), links);
}

/** Publishes blocks [from, to) as an append to ledger version `prior`, the way the source store does; returns the base it continued, or null when it must rebuild. */
function append(cache: ConversationStructureCache, conversation: string, version: string, all: ReturnType<typeof transcript>, from: number, to: number, prior: string, incoming = all, links?: ParsedLinks) {
  const appended = rows(incoming, from, to);
  const base = cache.appendBase(conversation, prior, epochs, appended.map(row => ({ position: row.position, revision: blockRevision(incoming.blocks[row.position], row.parentPosition),
    recordOffset: row.recordOffset, recordLength: row.recordLength })));
  if (!base) return null;
  cache.appendRows(manifest(conversation, version, to), base, appended, tools(incoming, from, to), derive(incoming, base.resume.position, to, base.resume.seed), links);
  return base;
}

function facts(cache: ConversationStructureCache, conversation: string, version: string) {
  const count = cache.blockCount(conversation, version, epochs);
  if (count === null) return null;
  return { page: cache.readPage(conversation, version, { offset: 0, limit: count, epochs }),
    presentation: cache.readPresentationIndex(conversation, version, epochs),
    reading: cache.readReadingContext(conversation, version, 0, count - 1, epochs) };
}

/** The same transcript built in one pass. */
function onePass(conversation: string, version: string, all: ReturnType<typeof transcript>, to: number, links?: ParsedLinks) {
  const cache = new ConversationStructureCache(undefined, { cachePath: ':memory:' });
  try { build(cache, conversation, version, all, to, links); return facts(cache, conversation, version); } finally { cache.close(); }
}

it('continues an unpublished continuation that a longer append matches, writing only the blocks past it', () => {
  const all = transcript(15);
  const cache = new ConversationStructureCache(undefined, { cachePath: ':memory:' });
  try {
    build(cache, 'conv', 'v1', all, 4);
    append(cache, 'conv', 'abandoned', all, 4, 11, 'v1');
    const base = append(cache, 'conv', 'v2', all, 4, 15, 'v1');
    expect(base).toMatchObject({ versionId: 'abandoned', count: 11 });
    expect(facts(cache, 'conv', 'v2')).toEqual(onePass('conv', 'v2', all, 15));
  } finally { cache.close(); }
});

it('rebuilds when an append disagrees with the unpublished continuation or ends inside it', () => {
  const all = transcript(15);
  const changed = transcript(15);
  changed.blocks[6] = { ...changed.blocks[6], content: 'rewritten' };
  for (const [incoming, to] of [[changed, 15], [all, 7]] as const) {
    const cache = new ConversationStructureCache(undefined, { cachePath: ':memory:' });
    try {
      build(cache, 'conv', 'v1', all, 4);
      append(cache, 'conv', 'abandoned', all, 4, 11, 'v1');
      expect(append(cache, 'conv', 'v2', all, 4, to, 'v1', incoming)).toBeNull();
      expect(facts(cache, 'conv', 'v1')).toBeNull();
      build(cache, 'conv', 'v2', incoming, to);
      expect(facts(cache, 'conv', 'v2')).toEqual(onePass('conv', 'v2', incoming, to));
    } finally { cache.close(); }
  }
});

it('writes the same rows for an append whatever the length of the conversation it extends', () => {
  const appended = (length: number) => {
    const all = transcript(length + 20);
    const cache = new ConversationStructureCache(undefined, { cachePath: ':memory:' });
    try {
      build(cache, 'conv', 'before', all, length);
      const start = cache.totalChanges();
      append(cache, 'conv', 'after', all, length, length + 20, 'before');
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
    build(cache, 'conv', 'v1', all, 6);
    append(cache, 'conv', 'v2', all, 6, 12, 'v1');
    const retained = [{ conversationId: 'conv', sourceVersionId: 'v2', epochs }];
    const supersededAt = Date.now();
    cache.sweep(retained, { now: supersededAt + STRUCTURE_RETENTION_WINDOW_MS - 1000 });
    expect(cache.readPage('conv', 'v1', { offset: 0, limit: 6, epochs })).toEqual(onePass('conv', 'v1', all, 6)!.page);
    const coordinates = (index: ReturnType<ConversationStructureCache['readPresentationIndex']>) => ({
      positions: index!.positions.map(position => position.position), fragments: index!.fragments.map(fragment => [fragment.id, fragment.activity_run_id, fragment.paired_source_positions]) });
    expect(coordinates(cache.readPresentationIndex('conv', 'v1', epochs))).toEqual(coordinates(onePass('conv', 'v1', all, 6)!.presentation));
    expect(cache.readReadingContext('conv', 'v1', 0, 5, epochs)).toEqual(onePass('conv', 'v1', all, 6)!.reading);
    cache.sweep(retained, { now: supersededAt + STRUCTURE_RETENTION_WINDOW_MS + 1000 });
    expect(facts(cache, 'conv', 'v1')).toBeNull();
    expect(facts(cache, 'conv', 'v2')).toEqual(onePass('conv', 'v2', all, 12));
  } finally { cache.close(); }
});

it('refuses a native id whose key collides with a different value in the same generation', () => {
  const root = path.join(testRuntimeRoot, 'structure-native-collision'); fs.mkdirSync(root, { recursive: true });
  const all = transcript(10);
  const cache = new ConversationStructureCache(undefined, { cachePath: path.join(root, 'cache') });
  try {
    build(cache, 'conv', 'v1', all, 4);
    const raw = new SqliteDatabase(cache.cachePath);
    try { expect(raw.prepare("UPDATE cache_native_ids SET value = 'colliding ' || value").run().changes).toBeGreaterThan(0); } finally { raw.close(); }
    expect(() => append(cache, 'conv', 'v2', all, 4, 10, 'v1')).toThrow('native id collision');
    expect(facts(cache, 'conv', 'v2')).toBeNull();
  } finally { cache.close(); fs.rmSync(root, { recursive: true, force: true }); }
});


it('builds a first generation in batches that stay unreadable until the last, and discards one abandoned between batches', () => {
  const all = transcript(1200);
  const cache = new ConversationStructureCache(undefined, { cachePath: ':memory:' });
  try {
    const batches = cache.replaceRowsInBatches(manifest('conv', 'v1', 1200), rows(all, 0, 1200), tools(all, 0, 1200), derive(all, 0, 1200));
    batches.next();
    expect(facts(cache, 'conv', 'v1')).toBeNull();
    batches.return();
    for (const _ of cache.replaceRowsInBatches(manifest('conv', 'v1', 1200), rows(all, 0, 1200), tools(all, 0, 1200), derive(all, 0, 1200))) expect(facts(cache, 'conv', 'v1')).toBeNull();
    expect(facts(cache, 'conv', 'v1')).toEqual(onePass('conv', 'v1', all, 1200));
  } finally { cache.close(); }
});

it('rebuilds an append whose unpublished continuation the sweep removed, instead of failing on every retry', () => {
  const all = transcript(15);
  const cache = new ConversationStructureCache(undefined, { cachePath: ':memory:' });
  try {
    build(cache, 'conv', 'v1', all, 4);
    append(cache, 'conv', 'abandoned', all, 4, 11, 'v1');
    const retained = [{ conversationId: 'conv', sourceVersionId: 'v1', epochs }];
    const now = Date.now();
    cache.sweep(retained, { now });
    cache.sweep(retained, { now: now + STRUCTURE_RETENTION_WINDOW_MS + 1000 });
    expect(append(cache, 'conv', 'v2', all, 4, 15, 'v1')).toBeNull();
    build(cache, 'conv', 'v2', all, 15);
    expect(facts(cache, 'conv', 'v2')).toEqual(onePass('conv', 'v2', all, 15));
  } finally { cache.close(); }
});

it('does not reuse a dictionary code whose insert was rolled back', () => {
  const db = new SqliteDatabase(':memory:');
  try {
    db.exec(CONVERSATION_CACHE_FORMAT.schema);
    const encoder = () => cacheEncoder(db, 0);
    expect(() => db.transaction(() => { encoder().word('Bash'); throw new Error('rolled back'); })()).toThrow('rolled back');
    const read = db.transaction(() => encoder().word('Read'))();
    const bash = db.transaction(() => encoder().word('Bash'))();
    const decode = (code: number | null) => (db.prepare('SELECT value FROM cache_dictionary WHERE code=?').get(code) as { value: string } | undefined)?.value;
    expect([decode(read), decode(bash)]).toEqual(['Read', 'Bash']);
  } finally { db.close(); }
});

it('applies a client intent in the overlap of a matched continuation once', () => {
  const all = transcript(15);
  const links: ParsedLinks = { intents: [{ position: 6, clientId: 'intent-1' }], cells: [], carry: { awaitingIntent: null, model: null } };
  const cache = new ConversationStructureCache(undefined, { cachePath: ':memory:' });
  try {
    build(cache, 'conv', 'v1', all, 4);
    append(cache, 'conv', 'abandoned', all, 4, 11, 'v1', all, links);
    expect(append(cache, 'conv', 'v2', all, 4, 15, 'v1', all, links)).toMatchObject({ versionId: 'abandoned' });
    expect(facts(cache, 'conv', 'v2')).toEqual(onePass('conv', 'v2', all, 15, links));
  } finally { cache.close(); }
});

it('keeps a first build that the ledger has not published yet through a sweep, while it is written and after it completes', () => {
  const all = transcript(1200);
  const cache = new ConversationStructureCache(undefined, { cachePath: ':memory:' });
  try {
    const batches = cache.replaceRowsInBatches(manifest('conv', 'v1', 1200), rows(all, 0, 1200), tools(all, 0, 1200), derive(all, 0, 1200));
    batches.next();
    cache.sweep([]);
    for (const _ of batches) cache.sweep([]);
    cache.sweep([]);
    expect(facts(cache, 'conv', 'v1')).toEqual(onePass('conv', 'v1', all, 1200));
    cache.sweep([], { now: Date.now() + STRUCTURE_RETENTION_WINDOW_MS + 1000 });
    expect(facts(cache, 'conv', 'v1')).toBeNull();
  } finally { cache.close(); }
});

it('reports an assistant segment whose native turn was rendered before another turn, the case a resumed fold keys differently', () => {
  const assistant = (position: number, turn: string): Block => ({ position, type: 'assistant_message', role: 'assistant', content: '', timestamp: null, metadata: { chat_item: {
    type: 'message', role: 'assistant', identity: { ...identity(position, { native_item_id: `m-${position}` }), native_turn_id: turn }, provenance,
    parts: [{ type: 'text', text: 'text' }], content_completion: 'complete' } } });
  const recurring = (turns: string[]) => indexDisplayFragments(turns.map((turn, position) => assistant(position, turn)), 'conv', () => null).recurringTurns;
  expect(recurring(['A', 'B', 'A', 'B'])).toEqual(['A', 'B']);
  expect(recurring(['A', 'A', 'B', 'B'])).toEqual([]);
});
