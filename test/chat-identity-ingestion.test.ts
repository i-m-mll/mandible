import { migratedFileDb } from './helpers/ledger-fixtures.js';
import { testRuntimeRoot } from './helpers/runtime-isolation.js';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { setDb, type Db } from '../src/db.js';
import { ConversationSpawnService } from '../src/conversation-spawn/service.js';
import { triggerTargetedIngest, ingestBatchForWorker } from '../src/ingestion.js';

let root: string;
let db: Db;
const shellId = '10000000-0000-4000-8000-000000000001';
const nativeId = '11111111-1111-4111-8111-111111111111';
let transcript: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(testRuntimeRoot, 'chat-identity-'));
  db = migratedFileDb(path.join(root, 'test.db'));
  setDb(db);
  transcript = path.join(root, '.claude', 'projects', '-tmp-project', `${nativeId}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, `${JSON.stringify({ uuid: 'u1', type: 'user', sessionId: nativeId,
    timestamp: '2026-10-06T00:00:00Z', cwd: '/tmp/project', message: { role: 'user', content: 'Testing identity' } })}\n`);
});
afterEach(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

/** A created chat. */
function shell() {
  const service = new ConversationSpawnService(db);
  expect(service.reserve({ schema: 'mandible-conversation-spawn-request@3', provider: 'claude_code',
    idempotency_key: shellId, placement: { kind: 'projectless' } }).ok).toBe(true);
  expect(service.begin(shellId).ok).toBe(true);
  expect(service.assignRuntime(shellId, 1, 'creation-controller').ok).toBe(true);
  expect(service.materializeConversationShell(shellId, 1, '/tmp/project', nativeId).ok).toBe(true);
  expect(service.ready(shellId, 1, 'creation-controller', null, {}).ok).toBe(true);
}

it('ingests into the creation identity even when the historical spawn native field is missing and excludes sidechains', async () => {
  shell();
  await triggerTargetedIngest({ transcriptPath: transcript, now: 1000 });
  expect(db.prepare('SELECT id, title FROM conversations WHERE is_sidechain = 0').all())
    .toEqual([{ id: shellId, title: 'Testing identity' }]);
  const child = path.join(path.dirname(transcript), nativeId, 'subagents', 'agent-child.jsonl');
  fs.mkdirSync(path.dirname(child), { recursive: true });
  fs.writeFileSync(child, `${JSON.stringify({ uuid: 'child-u1', type: 'user', sessionId: nativeId,
    isSidechain: true, timestamp: '2026-10-06T00:00:01Z', message: { role: 'user', content: 'Child task' } })}\n`);
  await triggerTargetedIngest({ transcriptPath: child, now: 2000 });
  await ingestBatchForWorker([transcript], true);
  expect(db.prepare('SELECT id FROM conversations WHERE is_sidechain = 0').all()).toEqual([{ id: shellId }]);
  expect(db.prepare('SELECT id, parent_conversation_id FROM conversations WHERE is_sidechain = 1').get())
    .toMatchObject({ id: expect.not.stringMatching(shellId), parent_conversation_id: shellId });
});
