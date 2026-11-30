import { migratedFileDb } from './helpers/ledger-fixtures.js';
import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { testRuntimeRoot } from './helpers/runtime-isolation.js';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { setDb, migrate, type Db } from '../src/db.js';
import { ConversationSpawnService } from '../src/conversation-spawn/service.js';
import { ConversationControlStore } from '../src/conversation-control/store.js';
import { resolveConversationId } from '../src/conversations/identity.js';
import SqliteDatabase from '../src/sqlite.js';
import { migrateFixtureThrough } from './helpers/schema-snapshot.js';
import { resolveExactConversation } from '../src/conversations/freshness.js';
import { triggerTargetedIngest, ingestBatchForWorker } from '../src/ingestion.js';
import { registerConversationRoutes } from '../src/routes/conversations.js';
import { Router } from '../src/server.js';
import { ConversationControlService } from '../src/conversation-control/service.js';
import { registerConversationControlRoutes } from '../src/routes/conversation-control.js';
import { ClientAuthenticator } from '../src/client-auth/authenticator.js';
import { setupOperator } from '../src/users/store.js';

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

/** A file-backed ledger at v268, which still admitted a creation shell beside its transcript's row. */
function openPreRepairLedger(): void {
  db.close();
  const fixture = migrateFixtureThrough(268);
  const file = path.join(root, 'pre-repair.db');
  fs.writeFileSync(file, fixture.serialize());
  fixture.close();
  db = new SqliteDatabase(file);
  db.pragma('foreign_keys = ON');
  setDb(db);
}

/** A created chat; at v268 its shell row is written as that schema's spawn service wrote it. */
function shell(preRepair = false) {
  const service = new ConversationSpawnService(db);
  expect(service.reserve({ schema: 'mandible-conversation-spawn-request@3', provider: 'claude_code',
    idempotency_key: shellId, placement: { kind: 'projectless' } }).ok).toBe(true);
  expect(service.begin(shellId).ok).toBe(true);
  expect(service.assignRuntime(shellId, 1, 'creation-controller').ok).toBe(true);
  if (preRepair) {
    db.prepare(`INSERT INTO conversations (id, source, source_path, source_hash, source_mtime, title, started_at, block_count,
        session_id, project_path, cwd, starred, tags) VALUES (?, 'claude_code', ?, 'digest', 1, 'New Claude chat',
        '2026-10-06T00:00:00Z', 0, ?, '/tmp/project', '/tmp/project', 0, '[]')`).run(shellId, `mandible://chat/${shellId}`, nativeId);
  } else {
    expect(service.materializeConversationShell(shellId, 1, '/tmp/project', nativeId).ok).toBe(true);
  }
  expect(service.ready(shellId, 1, 'creation-controller', null, {}).ok).toBe(true);
}

/** At v268, the transcript's row with the source ingestion records for it; returns its id. */
function preRepairTranscriptRow(): string {
  const id = 'transcript-row';
  db.prepare(`INSERT INTO conversations (id, source, source_path, source_hash, source_mtime, title, started_at, block_count,
      session_id, project_path, cwd, tags) VALUES (?, 'claude_code', ?, 'h', 1, 'Testing identity', '2026-10-06T00:00:00Z', 1,
      ?, '/tmp/project', '/tmp/project', '[]')`).run(id, transcript, nativeId);
  db.prepare(`INSERT INTO conversation_sources (id, conversation_id, provider, native_session_id, parser_format, parser_version,
      normalization_version, availability, created_at, updated_at) VALUES ('transcript-source', ?, 'claude_code', ?, 'f', '1', '1', 'available', 1, 1)`)
    .run(id, nativeId);
  db.prepare(`INSERT INTO conversation_source_versions (id, source_id, content_sha256, byte_length, generation, parser_format,
      parser_version, normalization_version, availability, created_at) VALUES ('transcript-version', 'transcript-source', ?, 1,
      'sealed_sha256', 'f', '1', '1', 'available', 1)`).run('a'.repeat(64));
  db.prepare("UPDATE conversation_sources SET current_version_id = 'transcript-version' WHERE id = 'transcript-source'").run();
  db.prepare(`INSERT INTO conversation_source_aliases (id, source_id, root_kind, root_path, relative_path, path, alias_kind,
      availability, first_seen_at, last_seen_at) VALUES ('transcript-alias', 'transcript-source', 'provider', ?, ?, ?, 'provider', 'available', 1, 1)`)
    .run(path.dirname(transcript), path.basename(transcript), transcript);
  return id;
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

it('folds an exact historical pair without rekeying transcript material and preserves old routes, pins and newer settings', async () => {
  openPreRepairLedger();
  const canonical = { id: preRepairTranscriptRow() };
  const material = db.prepare('SELECT id, current_version_id FROM conversation_sources').all();
  shell(true);
  db.prepare("UPDATE conversations SET starred = 1, tags = '[\"keep\"]', notes = 'Shell note' WHERE id = ?").run(shellId);
  const controls = new ConversationControlStore(db);
  expect(controls.adoptNewController(shellId, 1, 'claude-agent-sdk-v1', 'old-controller', nativeId).ok).toBe(true);
  expect(controls.release(shellId, 1).ok).toBe(true);
  const journal = db.prepare('SELECT * FROM conversation_control_journal ORDER BY id').all() as Record<string, unknown>[];
  db.prepare(`INSERT INTO conversation_control_outbox
    (id, conversation_id, generation, turn_id, operation, message, idempotency_key, state, created_at, updated_at)
    VALUES ('delivery', ?, 1, 'turn', 'send', 'Preserve me', 'request', 'delivered', 100, 200)`).run(shellId);
  db.prepare("UPDATE conversations SET tags = '[\"transcript\"]', notes = 'Transcript note' WHERE id = ?").run(canonical.id);
  db.prepare("INSERT INTO conversation_runtime_settings VALUES (?, 1, '{\"model\":\"older\"}', 100)").run(canonical.id);
  db.prepare("INSERT INTO conversation_runtime_settings VALUES (?, 2, '{\"model\":\"newer\"}', 200)").run(shellId);
  migrate(db);
  expect(resolveConversationId(db, shellId)).toBe(canonical.id);
  expect(db.prepare('SELECT id FROM conversations WHERE id = ?').get(shellId)).toBeUndefined();
  expect(resolveExactConversation(db, nativeId).canonicalCandidates).toEqual([canonical.id]);
  expect(db.prepare('SELECT id, current_version_id FROM conversation_sources').all()).toEqual(material);
  expect(db.prepare('SELECT * FROM conversation_control_journal ORDER BY id').all())
    .toEqual(journal.map((entry) => ({ ...entry, conversation_id: canonical.id })));
  expect(db.prepare('SELECT conversation_id, message, state FROM conversation_control_outbox').get())
    .toEqual({ conversation_id: canonical.id, message: 'Preserve me', state: 'delivered' });
  expect(db.prepare('SELECT starred, tags, notes FROM conversations WHERE id = ?').get(canonical.id))
    .toEqual({ starred: 1, tags: '["transcript","keep"]', notes: 'Transcript note\n\nShell note' });
  expect(db.prepare('SELECT options_json FROM conversation_runtime_settings WHERE conversation_id = ?').get(canonical.id))
    .toEqual({ options_json: '{"model":"newer"}' });
  const proof = JSON.parse((db.prepare('SELECT proof_json FROM conversation_identity_aliases').get() as { proof_json: string }).proof_json);
  expect(proof.duplicate.id).toBe(shellId);
  expect(proof.collisions.find((row: { table: string }) => row.table === 'conversation_runtime_settings').rows).toHaveLength(2);
  expect(() => db.prepare('DELETE FROM conversation_identity_aliases').run()).toThrow('immutable');
  // The fixture's version records no file facts; reading the conversation re-reads its transcript.
  await triggerTargetedIngest({ transcriptPath: transcript, now: 2000 });
  expect(db.prepare('SELECT id FROM conversations').all()).toEqual([{ id: canonical.id }]);
  const operator = setupOperator(db, { slug: 'identity-operator', display_name: 'Operator' });
  const auth = new ClientAuthenticator(db, { secretsDir: path.join(root, 'auth') });
  const { token } = auth.mintApiToken(operator.id);
  const router = new Router({ clientAuth: auth });
  registerConversationControlRoutes(router, new ConversationControlService(db), { db });
  registerConversationRoutes(router, inlineLedgerReader());
  const oldRoute = await router.invoke({ method: 'GET', url: `/api/conversations/${shellId}` });
  expect(oldRoute.body).toMatchObject({ conversation: { id: canonical.id, starred: true }, total: 1 });
  for (const ref of [canonical.id, shellId, shellId.slice(0, 12)]) {
    const options = await router.invoke({ method: 'GET', url: `/api/conversations/${ref}/control/options`, transport: 'http', credential: token });
    expect(options.status).toBe(200);
    expect(options.body).toMatchObject({ ok: true, value: expect.arrayContaining([
      expect.objectContaining({ id: 'model', choices: expect.arrayContaining([expect.objectContaining({ value: 'newer' })]) }),
    ]) });
  }
  const pins = await router.invoke({ method: 'GET', url: `/api/conversations/sidebar?pinned_ids=${shellId}&exclude_subagents=true` });
  expect(JSON.stringify(pins.body)).toContain(canonical.id);
  const list = await router.invoke({ method: 'GET', url: '/api/conversations?exclude_subagents=true' });
  expect(list.body).toMatchObject({ total: 1 });
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

it('refuses to fold a pair whose identities both have active controllers, changing nothing', async () => {
  openPreRepairLedger();
  const canonical = { id: preRepairTranscriptRow() };
  shell(true);
  const controls = new ConversationControlStore(db);
  expect(controls.adoptNewController(shellId, 1, 'claude-agent-sdk-v1', 'controller-a', nativeId).ok).toBe(true);
  expect(controls.adoptNewController(canonical.id, 1, 'claude-agent-sdk-v1', 'controller-b', nativeId).ok).toBe(true);
  expect(() => migrate(db)).toThrow('Conflicting active controllers');
  expect(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({ value: '268' });
  expect(db.prepare('SELECT COUNT(*) AS count FROM conversation_identity_aliases').get()).toEqual({ count: 0 });
  expect(db.prepare('SELECT COUNT(*) AS count FROM conversation_control_state').get()).toEqual({ count: 2 });
});
