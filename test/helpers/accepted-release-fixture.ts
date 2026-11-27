import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import type { CandidateAcceptanceCandidate } from '../../src/candidate-acceptance.js';
import { spawn } from 'node:child_process';
import { createOwnedRun, saveOwnedMetadata } from '../../scripts/owned-run.mjs';
import { processIdentity } from '../../scripts/lifecycle-lock.mjs';
import { createPendingRelease, retainAcceptedRelease, applicationIdentity } from '../../scripts/accepted-release.mjs';
import { installedFileIdentity } from '../../scripts/installed-release.mjs';
import type Database from '../../src/sqlite.ts';

export const candidate = { pin_sha: 'a'.repeat(40), tree_sha: 'b'.repeat(40), base_sha: 'c'.repeat(40), head_sha: 'd'.repeat(40) };

/** The identity of a process that has exited: a producer whose lifetime is settled. */
export async function deadOwner() {
  const child = spawn('/bin/sleep', ['60']);
  await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  const record = { pid: child.pid, identity: processIdentity(child.pid) };
  const exited = new Promise(resolve => child.once('exit', resolve)); child.kill(); await exited;
  return record;
}

/**
 * A sealed accepted release with its request and passed acceptance in the
 * ledger. `native` adds runtime files to the shipped manifest by role.
 */
export async function retainedRelease(home: string, db: Database, id: string, status: string, producer: Awaited<ReturnType<typeof deadOwner>>,
  native: Record<string, string> = {}) {
  const pending = await createPendingRelease({ storage: path.join(home, 'accepted-releases'), ownership: { runId: id, instanceId: id, project: 'project', workUnit: 'unit' } });
  fs.mkdirSync(pending.resources, { recursive: true });
  const files: Record<string, unknown> = {};
  for (const relative of ['program', ...Object.values(native)]) {
    const file = path.join(pending.resources, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, relative);
    files[relative] = installedFileIdentity(file);
  }
  const shipped = { schema: 'mandible-installed-release@1', version: '1', target: `${process.platform}-${process.arch}`, layout: { kind: 'macos-app', roots: { resources: '.' } }, provenance: { commit: candidate.pin_sha, source_digest: 'e'.repeat(64) }, entrypoints: { daemon: 'program' }, native, files } as any;
  fs.writeFileSync(path.join(pending.resources, 'release.json'), JSON.stringify(shipped));
  const accepted = await retainAcceptedRelease({ pending, candidate, shipped, acceptance: { record_id: id, request_id: id }, evidence: Buffer.from('{}'), expectedDigest: applicationIdentity(pending.app) });
  const metadataFile = path.join(pending.root, 'metadata.json');
  const metadata = JSON.parse(fs.readFileSync(metadataFile, 'utf8')); metadata.ownership.processOwner = producer; saveOwnedMetadata(metadataFile, metadata);
  db.prepare("INSERT INTO auth_requests (id, status, merge_candidate_pin_sha, merge_candidate_tree_sha, merge_preflight_base_sha, merge_head_sha, command, title, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 'true', 'fixture', 1, 1, 100)").run(id, status, candidate.pin_sha, candidate.tree_sha, candidate.base_sha, candidate.head_sha);
  db.prepare('INSERT INTO auth_candidate_acceptances (id, auth_request_id, pin_sha, tree_sha, base_sha, head_sha, status, started_at, finished_at, result_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 2, ?)').run(id, id, ...Object.values(candidate), 'passed', 1, JSON.stringify({ receipt: accepted.reference }));
  return { ...accepted, metadataFile, evidence: accepted.receipt.evidence.receipt };
}

/** Bounded receipt/evidence fixture for metadata-only approval checks. Package
 * byte verification has its own real retained-app fixture in accepted-release.test. */
export function acceptedReleaseReceiptFixture(root: string, candidate: CandidateAcceptanceCandidate,
  acceptance: { record_id: string | null; request_id: string | null } = { record_id: null, request_id: null }, workUnit = 'fixture') {
  const runId = randomUUID();
  const evidence = path.join(root, `${runId}-evidence.json`);
  const evidenceBytes = JSON.stringify({ status: 'passed', candidate: candidate.pin_sha });
  fs.mkdirSync(path.join(root, '.receipts'), { recursive: true });
  const runRoot = path.join(fs.realpathSync(root), runId);
  fs.mkdirSync(runRoot);
  const ownership = createOwnedRun({ root: runRoot, runId, instanceId: 'fixture',
    project: 'fixture', workUnit, outputs: [{ path: 'Mandible.app', kind: 'deliverable' }] });
  fs.writeFileSync(path.join(runRoot, 'metadata.json'), JSON.stringify({ ownership }));
  fs.writeFileSync(evidence, evidenceBytes);
  const file = path.join(fs.realpathSync(root), '.receipts', `${runId}-accepted-release.json`);
  const bytes = JSON.stringify({ schema: 'mandible-accepted-release@1', candidate,
    acceptance: { ...acceptance, run_id: runId }, retention: { project: 'fixture', work_unit: workUnit },
    package: { custody: 'owned-run', path: 'Mandible.app', handle: { root: runRoot, runId } },
    evidence: { receipt: evidence, sha256: createHash('sha256').update(evidenceBytes).digest('hex') } });
  fs.writeFileSync(file, bytes);
  return `accepted-release:${createHash('sha256').update(bytes).digest('hex')}:${Buffer.from(file).toString('base64url')}`;
}
