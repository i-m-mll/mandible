import { expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { migratedMemoryDb } from './helpers/ledger-fixtures';
import { testRuntimeRoot } from './helpers/runtime-isolation';
import { setDb } from '../src/db';
import { ConversationSourceStore } from '../src/conversations/source-store';
import { getConversationStructureCache } from '../src/conversations/structure-cache';
import { CURRENT_CONVERSATION_SOURCE_EPOCHS as epochs } from '../src/conversations/source-types';
import { ClaudeParser } from '../src/parsers/claude';
import { CodexParser } from '../src/parsers/codex';

const CLAUDE_SESSION = '11111111-1111-4111-8111-111111111111';
const claude = (row: Record<string, unknown>) => ({ sessionId: CLAUDE_SESSION, timestamp: '2026-05-16T00:00:00.000Z', cwd: '/tmp/project', ...row });
const assistant = (uuid: string, id: string, content: unknown[]) => claude({ uuid, type: 'assistant', message: { id, role: 'assistant', model: 'claude-opus', content } });
const result = (uuid: string, tool: string, content: string, error = false) =>
  claude({ uuid, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool, content, ...(error ? { is_error: true } : {}) }] } });

/** An assistant message split across records, results out of call order, a failed result, and a result that arrives after its turn closed. */
const CLAUDE_ROWS = [
  claude({ uuid: 'u1', type: 'user', message: { role: 'user', content: 'Please list files' } }),
  assistant('a1', 'm1', [{ type: 'thinking', thinking: 'Considering the listing.' }]),
  assistant('a2', 'm1', [{ type: 'text', text: 'I will inspect.' }]),
  assistant('a3', 'm1', [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } }]),
  result('u2', 'tool-1', 'README.md'),
  assistant('a4', 'm2', [{ type: 'tool_use', id: 'tool-2', name: 'Read', input: { file_path: '/tmp/project/README.md' } }]),
  assistant('a5', 'm2', [{ type: 'tool_use', id: 'tool-3', name: 'Bash', input: { command: 'false' } }]),
  result('u3', 'tool-3', 'exit 1', true),
  result('u4', 'tool-2', 'contents'),
  assistant('a6', 'm3', [{ type: 'text', text: 'Done.' }]),
  claude({ uuid: 'u5', type: 'user', message: { role: 'user', content: 'Thanks' } }),
  assistant('a7', 'm4', [{ type: 'tool_use', id: 'tool-4', name: 'Bash', input: { command: 'sleep 1' } }]),
  assistant('a8', 'm4', [{ type: 'text', text: 'Waiting.' }]),
  claude({ uuid: 'u6', type: 'user', message: { role: 'user', content: 'Status?' } }),
  result('u7', 'tool-4', 'slept'),
];

const turn = (id: string) => ({ internal_chat_message_metadata_passthrough: { turn_id: id } });
const codexMessage = (role: string, text: string, turnId: string) =>
  ({ type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }], ...turn(turnId) } });
const call = (id: string, name: string, args: string, turnId: string) =>
  ({ type: 'response_item', payload: { type: 'function_call', call_id: id, name, arguments: args, ...turn(turnId) } });
const output = (id: string, text: string) => ({ type: 'response_item', payload: { type: 'function_call_output', call_id: id, output: text } });

/** A native turn whose assistant output resumes after an activity, results out of call order, and a second turn. */
const CODEX_SESSION = '019a0000-0000-7000-8000-000000000001';
const CODEX_ROWS = [
  { type: 'session_meta', payload: { id: CODEX_SESSION, cwd: '/tmp/project' } },
  { type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
  codexMessage('user', 'Please list files', 't1'),
  { type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Listing first.' }], ...turn('t1') } },
  codexMessage('assistant', 'I will inspect.', 't1'),
  call('c1', 'shell', '{"command":["ls"]}', 't1'),
  call('c2', 'shell', '{"command":["false"]}', 't1'),
  output('c2', 'exit 1'),
  output('c1', 'README.md'),
  codexMessage('assistant', 'Listed.', 't1'),
  { type: 'event_msg', payload: { type: 'warning', message: 'Slow disk' } },
  codexMessage('assistant', 'Continuing after the warning.', 't1'),
  { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Continuing after the warning.' } },
  { type: 'event_msg', payload: { type: 'task_started', turn_id: 't2' } },
  codexMessage('user', 'Thanks', 't2'),
  call('c3', 'shell', '{"command":["sleep","1"]}', 't2'),
  codexMessage('assistant', 'Waiting.', 't2'),
  output('c3', 'slept'),
].map((row, index) => ({ timestamp: `2026-07-02T00:00:${String(index).padStart(2, '0')}.000Z`, ...row }));

type Fixture = { provider: 'claude_code' | 'codex'; rows: readonly unknown[]; file: (root: string) => string; parser: () => ClaudeParser | CodexParser; session: string };
const FIXTURES: Fixture[] = [
  { provider: 'claude_code', rows: CLAUDE_ROWS, session: CLAUDE_SESSION, parser: () => new ClaudeParser(),
    file: root => path.join(root, '.claude', 'projects', '-tmp-project', `${CLAUDE_SESSION}.jsonl`) },
  { provider: 'codex', rows: CODEX_ROWS, session: CODEX_SESSION, parser: () => new CodexParser(),
    file: root => path.join(root, '.codex', 'sessions', `rollout-2026-07-02T00-00-00-${CODEX_SESSION}.jsonl`) },
];

/**
 * Publishes the transcript's records in the given slices through the ingestion append path and decodes the cached facts of the last version.
 * Each slice carries the one-pass parser's blocks for its records, so only storage and display derivation differ from one pass.
 */
async function build(fixture: Fixture, cuts: readonly number[]) {
  const root = fs.mkdtempSync(path.join(testRuntimeRoot, 'display-resume-'));
  const db = migratedMemoryDb();
  setDb(db);
  try {
    const file = fixture.file(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = fixture.rows.map(row => `${JSON.stringify(row)}\n`);
    fs.writeFileSync(file, lines.join(''));
    const parsedAll = (await fixture.parser().parse(file))!.blocks;
    fs.writeFileSync(file, '');
    let blocks = 0;
    let snapshot: { byteLength: number } & Record<string, unknown> | undefined;
    let version = '';
    let written = 0;
    for (const to of cuts) {
      fs.appendFileSync(file, lines.slice(written, to).join(''));
      written = to;
      const bytes = fs.readFileSync(file);
      const hash = createHash('sha256').update(bytes).digest('hex');
      const first = !version;
      const parsed = { blocks: parsedAll.filter(block => (block.metadata.source_record_ordinal ?? -1) < to && block.position >= blocks) };
      if (!parsed.blocks.length) continue;
      const count = blocks + parsed.blocks.length;
      const sourceSnapshot = first ? (await fixture.parser().parse(file))!.sourceSnapshot! : { ...snapshot!, kind: 'append' as const, byteLength: bytes.length, completeLineCount: to,
        tailHash: createHash('sha256').update(bytes.subarray(Math.max(0, bytes.length - 4096))).digest('hex'),
        appendRanges: [{ byteStart: snapshot!.byteLength, byteEnd: bytes.length, contentHash: createHash('sha256').update(bytes.subarray(snapshot!.byteLength)).digest('hex') }] };
      if (first) db.prepare(`INSERT INTO conversations(id,source,source_hash,source_mtime,title,started_at,session_id,block_count,created_at,updated_at)
        VALUES('conv',?,?,0,'Resume','2026-11-01',?,?,'2026-11-01','2026-11-01')`).run(fixture.provider, hash, fixture.session, count);
      version = await new ConversationSourceStore(db).recordConversation({ conversationId: 'conv', provider: fixture.provider, nativeSessionId: fixture.session,
        filePath: file, blocks: parsed.blocks, sourceSnapshot, ...(first ? {} : { structuralMode: 'append' as const, blockCount: count }), ...epochs });
      db.prepare("UPDATE conversations SET block_count = ?, source_hash = ? WHERE id = 'conv'").run(count, hash);
      blocks = count;
      snapshot = sourceSnapshot as typeof snapshot;
    }
    const cache = getConversationStructureCache(db);
    return { page: cache.readPage('conv', version, { offset: 0, limit: blocks, epochs }), presentation: cache.readPresentationIndex('conv', version, epochs),
      reading: cache.readReadingContext('conv', version, 0, blocks - 1, epochs) };
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
}

for (const fixture of FIXTURES) {
  it(`decodes ${fixture.provider} transcripts built by appends at every record boundary to the facts of one pass`, async () => {
    const records = fixture.rows.length;
    const reference = await build(fixture, [records]);
    expect(reference.page?.rows.length).toBeGreaterThan(records / 2);
    const splits = [Array.from({ length: records }, (_, index) => index + 1),
      ...Array.from({ length: records - 1 }, (_, index) => [index + 1, records])];
    for (const cuts of splits) expect(await build(fixture, cuts), `cuts ${cuts.join(',')}`).toEqual(reference);
  }, 60_000);
}
