import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Db } from '../../src/db';
import { ConversationSourceStore } from '../../src/conversations/source-store';
import { ConversationSourceReader } from '../../src/conversations/source-reader';
import { getConversationStructureCache } from '../../src/conversations/structure-cache';
import { readDisplayContext } from '../../src/conversations/display-context-read';
import { CURRENT_CONVERSATION_SOURCE_EPOCHS as epochs } from '../../src/conversations/source-types';
import type { ConversationParser, ParseResult } from '../../src/parsers/types';

export type ParsedBlock = ParseResult['blocks'][number];

/** A provider transcript as complete JSONL lines, published at `file`. */
export type SplitSource = { provider: 'claude_code' | 'codex'; session: string; parser: () => ConversationParser; lines: readonly string[]; file: string };

/**
 * Publishes the transcript's records in the slices ending at `cuts` the way ingestion does: a one-pass parse of the first slice,
 * then `parseIncremental` over each appended slice, linked to earlier blocks through the store's resolver. An append that yields
 * no blocks leaves the checkpoint where it was, so its records are read again with the next slice.
 */
export async function buildByAppends(db: Db, conversationId: string, source: SplitSource, cuts: readonly number[]) {
  fs.mkdirSync(path.dirname(source.file), { recursive: true });
  fs.writeFileSync(source.file, '');
  const published: ParsedBlock[] = [];
  const intents: ParseResult['intents'] = [];
  let snapshot: { byteLength: number } & Record<string, unknown> | undefined;
  let version = '';
  let written = 0;
  let consumed = 0;
  /** Each append's blocks re-derived from its base's resume position, and its publication time. */
  const appends: Array<{ resumed: number; ms: number }> = [];
  for (const to of cuts) {
    fs.appendFileSync(source.file, source.lines.slice(written, to).join(''));
    written = to;
    const raw = source.lines.slice(consumed, to).join('');
    const bytes = fs.readFileSync(source.file);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const first = !version;
    const store = new ConversationSourceStore(db);
    const parsed = first ? await source.parser().parse(source.file)
      : await source.parser().parseIncremental!({ filePath: source.file, raw, resolver: await store.priorBlocks(conversationId), baseBlockCount: published.length,
        baseRecordCount: consumed, sourceHash: hash, sourceMtime: 0 });
    if (!parsed?.blocks.length) continue;
    consumed = to;
    const count = published.length + parsed.blocks.length;
    const sourceSnapshot = first ? parsed.sourceSnapshot! : { ...snapshot!, kind: 'append' as const, byteLength: bytes.length, completeLineCount: to,
      tailHash: createHash('sha256').update(bytes.subarray(Math.max(0, bytes.length - 4096))).digest('hex'),
      appendRanges: [{ byteStart: snapshot!.byteLength, byteEnd: bytes.length, contentHash: createHash('sha256').update(bytes.subarray(snapshot!.byteLength)).digest('hex') }] };
    if (first) db.prepare(`INSERT INTO conversations(id,source,source_hash,source_mtime,title,started_at,session_id,block_count,created_at,updated_at)
      VALUES(?,?,?,0,'Split','2026-11-01',?,?,'2026-11-01','2026-11-01')`).run(conversationId, source.provider, hash, source.session, count);
    const resumed = first ? null : published.length - getConversationStructureCache(db).resume(conversationId, version, epochs)!.position;
    const started = performance.now();
    version = await store.recordConversation({ conversationId, provider: source.provider, nativeSessionId: source.session,
      filePath: source.file, blocks: parsed.blocks, sourceSnapshot, links: { intents: parsed.intents, cells: parsed.cells, carry: parsed.carry },
      ...(first ? {} : { structuralMode: 'append' as const, blockCount: count }), ...epochs });
    if (resumed !== null) appends.push({ resumed, ms: performance.now() - started });
    db.prepare('UPDATE conversations SET block_count = ?, source_hash = ? WHERE id = ?').run(count, hash, conversationId);
    published.push(...parsed.blocks);
    intents.push(...parsed.intents);
    snapshot = sourceSnapshot as typeof snapshot;
  }
  const cache = getConversationStructureCache(db);
  const n = published.length;
  // Unmasked: credential masking at the read boundary is not what the split property compares.
  const reader = new ConversationSourceReader(db, { maskCredentials: false });
  const read = n ? await reader.readRange(conversationId, 0, n - 1) : null;
  if (read && read.status !== 'source') throw new Error(read.reason);
  const facts = n ? { page: cache.readPage(conversationId, version, { offset: 0, limit: n, epochs }), presentation: cache.readPresentationIndex(conversationId, version, epochs),
    reading: cache.readReadingContext(conversationId, version, 0, n - 1, epochs) } : null;
  /** The owner observation a window holding only `position` receives. */
  const window = async (position: number) => {
    const plan = cache.readDisplayContext(conversationId, version, [position], epochs)!;
    const context = await readDisplayContext({ plan, conversationId, sourceVersionId: version, blockCount: n, reader,
      actionScope: at => cache.readReadingContext(conversationId, version, at, at, epochs)![0].action_scope });
    if (context.status !== 'source') throw new Error(context.reason);
    return context.value.owners.find(owner => owner.coordinate.position === position)?.item.observation;
  };
  const hydrated = (read?.value ?? []).map(block => ({ position: block.position, type: block.type, role: block.role, content: block.content, dag_uuid: block.dag_uuid,
    timestamp: block.timestamp, metadata: JSON.parse(block.metadata_json) }));
  return { blocks: published, intents, hydrated, facts, window, version, appends };
}

/** What every split must reproduce: parsed blocks, their addressed intents, hydrated blocks and the decoded cache facts. */
export function splitFacts(built: Awaited<ReturnType<typeof buildByAppends>>) {
  return { blocks: built.blocks, intents: built.intents, hydrated: built.hydrated, facts: built.facts };
}

/** A parsed block as hydration presents it: stored metadata, with the client intent addressed to its position. */
export function expectedHydration({ position, type, role, content, timestamp, metadata, dag_uuid }: ParsedBlock, intents: ParseResult['intents']) {
  const stored = JSON.parse(JSON.stringify(metadata));
  const intent = intents.find(value => value.position === position)?.clientId;
  return { position, type, role, content, dag_uuid: intent ?? dag_uuid ?? null, timestamp, metadata: intent ? { ...stored, client_intent_id: intent,
    chat_item: { ...stored.chat_item, identity: { ...stored.chat_item.identity, native_item_id: intent } } } : stored };
}
