import { expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { migratedMemoryDb } from './helpers/ledger-fixtures';
import { testRuntimeRoot } from './helpers/runtime-isolation';
import { buildByAppends, expectedHydration, splitFacts } from './helpers/append-split';
import { setDb } from '../src/db';
import { ClaudeParser } from '../src/parsers/claude';
import { CodexParser } from '../src/parsers/codex';
import { API_TOKEN_PREFIX } from '../src/client-auth/tokens';

/** A token-shaped string that reads mask but parsing does not; derivation must see what a one-pass parse sees. */
const UNVERIFIED_TOKEN = `${API_TOKEN_PREFIX}${'T'.repeat(43)}`;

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
  // A request record repeats earlier calls without defining them.
  claude({ type: 'api-request-blob', message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } }] } }),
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
  assistant('a9', 'm5', [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: 'Inspect settings', prompt: 'Look around', subagent_type: 'general-purpose' } }]),
  claude({ uuid: 'u8', type: 'user', toolUseResult: { agentId: 'agent-new', description: 'Inspect settings', status: 'async_launched' },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'Background agent launched' }] } }),
];

const turn = (id: string) => ({ internal_chat_message_metadata_passthrough: { turn_id: id } });
const codexMessage = (role: string, text: string, turnId: string) =>
  ({ type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }], ...turn(turnId) } });
const call = (id: string, name: string, args: string, turnId: string) =>
  ({ type: 'response_item', payload: { type: 'function_call', call_id: id, name, arguments: args, ...turn(turnId) } });
const output = (id: string, text: string) => ({ type: 'response_item', payload: { type: 'function_call_output', call_id: id, output: text } });
const yielded = (id: string, type: string, seconds: number) => ({ type: 'response_item', payload: { type, call_id: id, output: `Script running with cell ID 106\nWall time ${seconds} seconds\nOutput:\n` } });

/** A native turn whose assistant output resumes after an activity, results out of call order, and a second turn. */
const CODEX_SESSION = '019a0000-0000-7000-8000-000000000001';
const CODEX_ROWS = [
  { type: 'session_meta', payload: { id: CODEX_SESSION, cwd: '/tmp/project' } },
  { type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
  { type: 'turn_context', payload: { model: 'gpt-fixture', cwd: '/tmp/project' } },
  codexMessage('user', 'Please list files', 't1'),
  { type: 'event_msg', payload: { type: 'user_message', client_id: 'intent-1', message: 'Please list files' } },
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
  { type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'origin', name: 'exec', input: 'text(await sleep(90));' } },
  yielded('origin', 'custom_tool_call_output', 31),
  { type: 'response_item', payload: { type: 'function_call', call_id: 'continuation', name: 'wait', arguments: '{"cell_id":"106"}' } },
  yielded('continuation', 'function_call_output', 61),
  { type: 'response_item', payload: { type: 'function_call', call_id: 'terminal', name: 'wait', arguments: '{"cell_id":"106"}' } },
  output('terminal', 'Script completed\nWall time 12.3 seconds\nOutput:\nslept'),
  codexMessage('assistant', 'Checking the environment.', 't2'),
  { type: 'response_item', payload: { type: 'custom_tool_call', status: 'completed', call_id: 'env', name: 'exec', input: 'const r = await tools.exec_command({cmd:"env"}); text(r);', ...turn('t2') } },
  { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'env', ...turn('t2'),
    output: [{ type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }, { type: 'input_text', text: `MANDIBLE_TOKEN=${UNVERIFIED_TOKEN}` }] } },
  codexMessage('assistant', 'Found it.', 't2'),
].map((row, index) => ({ timestamp: `2026-07-02T00:00:${String(index).padStart(2, '0')}.000Z`, ...row }));

type Fixture = { provider: 'claude_code' | 'codex'; rows: readonly unknown[]; file: (root: string) => string; parser: () => ClaudeParser | CodexParser; session: string };
const FIXTURES: Fixture[] = [
  { provider: 'claude_code', rows: CLAUDE_ROWS, session: CLAUDE_SESSION, parser: () => new ClaudeParser(),
    file: root => path.join(root, '.claude', 'projects', '-tmp-project', `${CLAUDE_SESSION}.jsonl`) },
  { provider: 'codex', rows: CODEX_ROWS, session: CODEX_SESSION, parser: () => new CodexParser(),
    file: root => path.join(root, '.codex', 'sessions', `rollout-2026-07-02T00-00-00-${CODEX_SESSION}.jsonl`) },
];

async function build(fixture: Fixture, cuts: readonly number[]) {
  const root = fs.mkdtempSync(path.join(testRuntimeRoot, 'display-resume-'));
  const db = migratedMemoryDb();
  setDb(db);
  const built = await buildByAppends(db, 'conv', { ...fixture, lines: fixture.rows.map(row => `${JSON.stringify(row)}\n`), file: fixture.file(root) }, cuts);
  return { ...built, close: () => { db.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

async function facts(fixture: Fixture, cuts: readonly number[]) {
  const built = await build(fixture, cuts);
  try { return splitFacts(built); } finally { built.close(); }
}

for (const fixture of FIXTURES) {
  it(`parses and decodes ${fixture.provider} transcripts appended at every record boundary to the blocks and facts of one pass`, async () => {
    const records = fixture.rows.length;
    const reference = await facts(fixture, [records]);
    expect(reference.facts?.page?.rows.length).toBeGreaterThan(records / 2);
    expect(reference.hydrated).toEqual(reference.blocks.map(block => expectedHydration(block, reference.intents)));
    if (fixture.provider === 'codex') {
      expect(reference.intents).toHaveLength(1);
      expect(reference.blocks.filter(block => block.type === 'assistant_message').every(block => block.metadata.model === 'gpt-fixture')).toBe(true);
    }
    const splits = [Array.from({ length: records }, (_, index) => index + 1),
      ...Array.from({ length: records - 1 }, (_, index) => [index + 1, records])];
    for (const cuts of splits) expect(await facts(fixture, cuts), `cuts ${cuts.join(',')}`).toEqual(reference);
  });
}

it('gives a window holding only a call the outcome and targets of its later result', async () => {
  for (const fixture of FIXTURES) {
    const built = await build(fixture, [fixture.rows.length]);
    try {
      const call = (id: string) => built.blocks.find(block => block.type === 'tool_use' && block.metadata.tool_id === id)!.position;
      if (fixture.provider === 'claude_code') {
        expect((await built.window(call('tool-3')))?.execution.state).toBe('failed');
        expect((await built.window(call('agent-1')))?.targets).toEqual([expect.objectContaining({ kind: 'subagent', agentId: 'agent-new' })]);
      } else {
        expect((await built.window(call('c1')))?.execution).toEqual({ state: 'completed', provenance: 'paired-result' });
        // Each continuation keeps its own frame's state: the origin yielded a running cell, which is not current execution without the live session,
        // and the terminal wait completed it.
        expect((await built.window(call('origin')))?.execution.state).toBe('unknown');
        expect((await built.window(call('terminal')))?.execution.state).toBe('completed');
      }
    } finally { built.close(); }
  }
});

it('publishes a record longer than a read chunk at its byte range, in one pass and appended', async () => {
  const long = `README.md ${'x'.repeat(200_000)}`;
  const rows = CLAUDE_ROWS.map(row => (row as { uuid?: string }).uuid === 'u2'
    ? { ...row, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: long }] } } : row);
  const fixture = { ...FIXTURES[0], rows };
  const reference = await facts(fixture, [rows.length]);
  expect(reference.hydrated).toEqual(reference.blocks.map(block => expectedHydration(block, reference.intents)));
  expect(reference.hydrated.some(block => block.content.includes(long))).toBe(true);
  expect(await facts(fixture, [5, rows.length])).toEqual(reference);
});
