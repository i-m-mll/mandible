import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import {
  artifactProjectIds,
  createApprovalProjectResolver,
  withBriefingProjects,
} from '../src/ledger/resource-projects.js';
import { insertRawLedgerCheckout, insertRawLedgerProject, migratedMemoryDb } from './helpers/ledger-fixtures.js';

let db: Db;
let alpha: string;
let beta: string;
const hash = 'a'.repeat(64);

function artifact(id: string, sourceProjectId: string | null = null): void {
  db.prepare(`INSERT INTO artifact (id, identity_key, source_project_id, created_at, updated_at)
    VALUES (?, ?, ?, 1, 1)`).run(id, `key:${id}`, sourceProjectId);
}

function associate(projectId: string, targetType: 'artifact' | 'artifact_version', targetId: string,
  status: 'active' | 'archived' = 'active'): void {
  db.prepare(`INSERT INTO project_artifact_associations
    (id, project_id, target_type, target_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)`)
    .run(`assoc:${projectId}:${targetId}`, projectId, targetType, targetId, status);
}

beforeEach(() => {
  db = migratedMemoryDb();
  alpha = insertRawLedgerProject(db, { name: 'alpha', projectKey: 'alpha' });
  beta = insertRawLedgerProject(db, { name: 'beta', projectKey: 'beta' });
  insertRawLedgerCheckout(db, { projectId: alpha, name: 'alpha', root: '/work/alpha' });
  insertRawLedgerCheckout(db, { projectId: beta, name: 'beta', root: '/work/beta' });
});

afterEach(() => db.close());

it('gives an artifact every project it belongs to, and none when it belongs to none', () => {
  artifact('artifact:none');
  artifact('artifact:owned', alpha);
  artifact('artifact:repo');
  db.prepare(`INSERT INTO artifact_source (artifact_id, source_json, revision, updated_at) VALUES (?, ?, 1, 1)`)
    .run('artifact:repo', JSON.stringify({ kind: 'repo', project_id: beta, path: 'doc.md' }));
  artifact('artifact:shared', alpha);
  associate(beta, 'artifact', 'artifact:shared');
  artifact('artifact:archived');
  associate(alpha, 'artifact', 'artifact:archived', 'archived');
  artifact('artifact:versioned');
  db.prepare(`INSERT INTO artifact_blob (id, content_hash, storage_uri, created_at) VALUES (?, ?, 'file:///blob', 1)`)
    .run(`artifact-blob:${hash}`, hash);
  db.prepare(`INSERT INTO artifact_version (id, artifact_id, version_no, blob_id, source_kind, content_hash, custody_mode, created_at)
    VALUES ('artifact-version:v1', 'artifact:versioned', 1, ?, 'managed', ?, 'managed', 1)`).run(`artifact-blob:${hash}`, hash);
  associate(beta, 'artifact_version', 'artifact-version:v1');

  const projects = artifactProjectIds(db, [
    'artifact:none', 'artifact:owned', 'artifact:repo', 'artifact:shared', 'artifact:archived', 'artifact:versioned',
  ]);
  expect(projects.get('artifact:none')).toBeUndefined();
  expect(projects.get('artifact:owned')).toEqual([alpha]);
  expect(projects.get('artifact:repo')).toEqual([beta]);
  expect(projects.get('artifact:shared')).toEqual([alpha, beta].sort());
  expect(projects.get('artifact:archived')).toBeUndefined();
  expect(projects.get('artifact:versioned')).toEqual([beta]);
});

it('gives a briefing the projects of its artifact, and none without one', () => {
  artifact('artifact:shared', alpha);
  associate(beta, 'artifact', 'artifact:shared');
  const rows = withBriefingProjects(db, [
    { id: 'with', logical_artifact_id: 'artifact:shared' },
    { id: 'without', logical_artifact_id: null },
  ]);
  expect(rows.map((row) => row.project_ids)).toEqual([[alpha, beta].sort(), []]);
});

it('resolves an approval repo to its registered project, and an unknown one to none', () => {
  const resolve = createApprovalProjectResolver(db);
  expect(resolve('alpha')).toEqual([alpha]);
  expect(resolve('/work/beta')).toEqual([beta]);
  expect(resolve('feature__old-worktree')).toEqual([]);
  expect(resolve(undefined)).toEqual([]);
});

it('gives an approval no project when its repo names several', () => {
  insertRawLedgerProject(db, { name: 'twin-a', projectKey: 'twin-a', displayName: 'twin' });
  insertRawLedgerProject(db, { name: 'twin-b', projectKey: 'twin-b', displayName: 'twin' });
  expect(createApprovalProjectResolver(db)('twin')).toEqual([]);
});
