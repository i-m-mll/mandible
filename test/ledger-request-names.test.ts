// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { CURRENT_SCHEMA_VERSION, MINIMUM_SUPPORTED_SCHEMA_VERSION, migrate } from '../src/db-migrations.js';
import { ledgerRequestNames } from '../scripts/ledger-request-names.mjs';
import { acceptedReleaseDatabaseReferences } from '../scripts/accepted-release-retention.mjs';
import { retainAcceptedRelease } from '../scripts/accepted-release.mjs';
import { migrateFixtureThrough } from './helpers/schema-snapshot.js';
import { candidate, pendingPackage } from './helpers/accepted-release-fixture.js';
import type { Db } from '../src/db.js';

const columns = (db: Db, table: string) => (db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map(row => row.name);

it.each([['the floor', MINIMUM_SUPPORTED_SCHEMA_VERSION], ['the head', CURRENT_SCHEMA_VERSION]])('names only tables and columns that %s schema has', (_label, version) => {
  const db = migrateFixtureThrough(version);
  try {
    const { request_id, withRequestId, requests, ...children } = ledgerRequestNames(db);
    expect(columns(db, requests)).toContain('id');
    for (const table of Object.values(children)) {
      expect(columns(db, table)).toContain(request_id);
      expect(db.prepare(`SELECT ${withRequestId} FROM ${table} LIMIT 0`).columns().map(column => column.name)).toContain('request_id');
    }
  } finally { db.close(); }
});

it('keeps a release selected by a pending request retained across the rename migration', async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mandible-rename-retention-')));
  const db = migrateFixtureThrough(MINIMUM_SUPPORTED_SCHEMA_VERSION);
  try {
    const names = ledgerRequestNames(db);
    const id = 'predecessor-request';
    const accepted = await retainAcceptedRelease({ ...await pendingPackage(path.join(home, 'accepted-releases'), id, {}), evidence: Buffer.from('{}') });
    db.prepare(`INSERT INTO ${names.requests} (id, status, type, merge_candidate_pin_sha, merge_candidate_tree_sha, merge_preflight_base_sha, merge_head_sha, command, title, created_at, updated_at, expires_at)
      VALUES (?, 'pending', 'merge', ?, ?, ?, ?, 'true', 'fixture', 1, 1, 100)`).run(id, candidate.pin_sha, candidate.tree_sha, candidate.base_sha, candidate.head_sha);
    db.prepare(`INSERT INTO ${names.request_candidate_acceptances} (id, ${names.request_id}, pin_sha, tree_sha, base_sha, head_sha, status, started_at, finished_at, result_json)
      VALUES (?, ?, ?, ?, ?, ?, 'passed', 1, 2, ?)`).run(id, id, ...Object.values(candidate), JSON.stringify({ receipt: accepted.reference }));
    db.prepare(`INSERT INTO ${names.request_actions} (id, ${names.request_id}, ordinal, kind, target_issue_ref, payload, state, staged_at, updated_at)
      VALUES ('selection', ?, 0, 'checkpoint_add', 'issue', ?, 'staged', 1, 1)`).run(id, JSON.stringify({ kind: 'accepted-release', payload: { acceptanceId: id, reference: accepted.reference } }));
    const selected = [`selected by live request ${id}`];
    expect(acceptedReleaseDatabaseReferences(db, accepted.reference, accepted.receipt)).toEqual(selected);
    migrate(db);
    expect(acceptedReleaseDatabaseReferences(db, accepted.reference, accepted.receipt)).toEqual(selected);
  } finally { db.close(); fs.rmSync(home, { recursive: true, force: true }); }
});
