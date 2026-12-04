// @vitest-environment node
import { expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { applicationIdentity, createPendingRelease, retainAcceptedRelease, resolveAcceptedRelease, disposeAcceptedRelease, disposePendingRelease, assertAcceptedReleaseAvailable, readAcceptedReleaseReceipt } from '../scripts/accepted-release.mjs';
import { installedFileIdentity, verifyApplicationRelease } from '../scripts/installed-release.mjs';
import { createOwnedRun, withOwnedRunLock, saveOwnedMetadata } from '../scripts/owned-run.mjs';
import { CandidateAcceptanceRuns } from '../src/candidate-acceptance.js';
import { diagnosticReplayPackage, finalizeAcceptance, acceptanceOwnedOutputs } from '../scripts/candidate-acceptance.mjs';
import { acceptancePhases } from '../scripts/acceptance-progress.mjs';
import { ACCEPTANCE_CERTIFICATE_SCHEMA, ACCEPTANCE_CERTIFICATE_LIMIT, acceptanceReceiptSchema } from '../scripts/acceptance-certificate.mjs';
import { assertApprovedRuntimePackage, readAcceptedInstalledRelease } from '../scripts/accepted-release.mjs';

const finalized = (result: Record<string, unknown>) => ({ result, phases: acceptancePhases(result, { write: () => {} }) });
function passingResult(shipped: unknown) {
  return finalized({
    status: 'passed', provenance: { shipped },
    phases: Object.fromEntries(['package_build', 'package_verification', 'readiness', 'desktop_interaction', 'health_coverage'].map(name => [name, { status: 'passed' }])),
    checks: { desktop_interaction: { passed: true, setup: { reloads: 2 } }, desktop_interaction_completed_at: 2,
      health_coverage: { observation: { startedAt: 1, mustCover: 2, completedAt: 3 }, periodic_windows_completed: 1 },
      shutdown: { daemon_exit: 0, daemon_signal: null, gateway_exit: 0, gateway_signal: null, desktop_exit: null, desktop_signal: 'SIGTERM' },
      log_failures: [], log_diagnostics: 'diagnostic detail 🐙'.repeat(10_000) },
  });
}
import { acceptedReleaseSelection } from '../src/accepted-release-selection.js';
import { createRequestCheckRepo, insertSiblingMergeRequest } from './helpers/request-queue-fixtures.js';
import { createMigratedDb } from './helpers/ledger-fixtures.js';

it('reads and acquires a previously sealed receipt larger than 1 MiB, preserving historical evidence', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'accepted-inventory-'));
  try {
    const pending = await createPendingRelease({ storage: path.join(base, 'packages'), ownership: { runId: 'large', instanceId: 'large', project: 'project', workUnit: 'unit' } });
    const files: Record<string, { sha256: string; size: number }> = {};
    // This boundary consumes a sealed inventory; only the small-app test below
    // materializes and verifies package members through sealing and resolution.
    for (let index = 0; index < 10000; index++) {
      const content = Buffer.from(`export default ${index};\n`);
      files[`plugins/plugin-${String(index).padStart(5, '0')}.js`] = {
        sha256: createHash('sha256').update(content).digest('hex'), size: content.length,
      };
    }
    const candidate = { pin_sha: 'a'.repeat(40), tree_sha: 'b'.repeat(40), base_sha: 'c'.repeat(40), head_sha: 'd'.repeat(40) };
    const shipped = { schema: 'mandible-installed-release@1', version: '1',
      target: `${process.platform}-${process.arch}`, layout: { kind: 'macos-app', roots: { resources: '.' } },
      provenance: { commit: candidate.pin_sha, source_digest: 'e'.repeat(64) }, entrypoints: { daemon: 'plugins/plugin-00000.js' }, native: {}, files };
    const evidence = path.join(base, 'acceptance.json'); fs.writeFileSync(evidence, JSON.stringify({ status: 'passed' }));
    const receipt = { schema: 'mandible-accepted-release@1', candidate, target: shipped.target, shipped,
      acceptance: { run_id: pending.runId, record_id: 'record', request_id: 'request' },
      package: { custody: 'owned-run', handle: { root: pending.root, runId: pending.runId }, path: 'Mandible.app', sha256: 'f'.repeat(64) },
      retention: { project: pending.ownership.project, work_unit: pending.ownership.workUnit, policy: 'Explicit owner disposal' },
      evidence: { receipt: evidence, sha256: installedFileIdentity(evidence).sha256 } };
    const file = path.join(path.dirname(pending.root), '.receipts', `${pending.runId}-accepted-release.json`);
    fs.mkdirSync(path.dirname(file));
    saveOwnedMetadata(file, receipt);
    const accepted = { receipt, reference: `accepted-release:${installedFileIdentity(file).sha256}:${Buffer.from(file).toString('base64url')}` };
    const bytes = fs.readFileSync(file);
    expect(bytes.length).toBeGreaterThan(1024 * 1024);
    const db = createMigratedDb({ path: path.join(base, 'ledger.db') });
    const repo = createRequestCheckRepo();
    try {
      insertSiblingMergeRequest(db, repo, 'request', 'main');
      db.prepare("INSERT INTO request_candidate_acceptances (id, request_id, pin_sha, tree_sha, base_sha, head_sha, status, started_at, finished_at, result_json) VALUES ('record', 'request', ?, ?, ?, ?, 'passed', 1, 2, ?)")
        .run(candidate.pin_sha, candidate.tree_sha, candidate.base_sha, candidate.head_sha, JSON.stringify({ receipt: accepted.reference }));
      const request = { id: 'request', merge_candidate_pin_sha: candidate.pin_sha, merge_candidate_tree_sha: candidate.tree_sha,
        merge_preflight_base_sha: candidate.base_sha, merge_head_sha: candidate.head_sha };
      const action = { kind: 'checkpoint_add', state: 'staged', payload: { kind: 'accepted-release', payload: { acceptanceId: 'record', reference: accepted.reference } } };
      const selected = () => acceptedReleaseSelection(db, request, [action], false);
      assertAcceptedReleaseAvailable(accepted.reference);
      expect(selected().selection.acceptanceId).toBe('record');
      expect(readAcceptedReleaseReceipt(accepted.reference, candidate).candidate).toEqual(candidate);

      fs.appendFileSync(file, '\n');
      expect(() => assertAcceptedReleaseAvailable(accepted.reference)).toThrow('receipt bytes changed');
      expect(selected).toThrow('receipt bytes changed');
      expect(() => readAcceptedReleaseReceipt(accepted.reference)).toThrow('receipt bytes changed');
      fs.writeFileSync(file, JSON.stringify({ ...accepted.receipt, schema: 'invalid' }));
      const invalid = `accepted-release:${installedFileIdentity(file).sha256}:${Buffer.from(file).toString('base64url')}`;
      expect(() => assertAcceptedReleaseAvailable(invalid)).toThrow('Invalid accepted release receipt');
      expect(() => readAcceptedReleaseReceipt(invalid)).toThrow('Invalid accepted release receipt');
      fs.writeFileSync(file, bytes);

      const evidenceBytes = fs.readFileSync(evidence);
      fs.appendFileSync(evidence, '\n');
      expect(() => readAcceptedReleaseReceipt(accepted.reference)).toThrow('evidence bytes changed');
      expect(selected).toThrow('evidence bytes changed');
      fs.writeFileSync(evidence, evidenceBytes);

      const metadataFile = path.join(pending.root, 'metadata.json');
      const metadata = JSON.parse(fs.readFileSync(metadataFile, 'utf8'));
      saveOwnedMetadata(metadataFile, { ...metadata, ownership: { ...metadata.ownership, workUnit: 'another-owner' } });
      expect(() => assertAcceptedReleaseAvailable(accepted.reference)).toThrow('owner changed');
      expect(selected).toThrow('owner changed');
      saveOwnedMetadata(metadataFile, { ...metadata, ownership: { ...metadata.ownership, state: 'terminal' } });
      expect(() => assertAcceptedReleaseAvailable(accepted.reference)).toThrow('claimed for disposal');
      expect(selected).toThrow('claimed for disposal');
      expect(readAcceptedReleaseReceipt(accepted.reference).acceptance.record_id).toBe('record');
      fs.renameSync(pending.root, `${pending.root}-removed`);
      expect(() => assertAcceptedReleaseAvailable(accepted.reference)).toThrow();
      expect(readAcceptedReleaseReceipt(accepted.reference).acceptance.record_id).toBe('record');
      expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    } finally { db.close(); fs.rmSync(repo, { recursive: true, force: true }); }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

it('verifies the sealed app after losing the acceptance cache and refuses changed evidence or application bytes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'accepted-release-'));
  try {
    const cache = path.join(root, 'cache');
    const scratch = path.join(cache, 'scratch');
    fs.mkdirSync(scratch, { recursive: true });
    const ownership = createOwnedRun({ root: scratch, instanceId: 'proof', project: 'project', workUnit: 'work-unit', disposable: true, outputs: acceptanceOwnedOutputs });
    const pending = await createPendingRelease({ storage: path.join(root, 'retained'), ownership });
    const { resources, app } = pending;
    fs.mkdirSync(resources, { recursive: true });
    const program = path.join(resources, 'program');
    fs.writeFileSync(program, 'accepted program');
    const candidate = { pin_sha: 'a'.repeat(40), tree_sha: 'b'.repeat(40), base_sha: 'c'.repeat(40), head_sha: 'd'.repeat(40) };
    fs.writeFileSync(path.join(resources, 'release.json'), JSON.stringify({ schema: 'mandible-installed-release@1', version: '1',
      target: `${process.platform}-${process.arch}`, layout: { kind: 'macos-app', roots: { resources: '.' } },
      provenance: { commit: candidate.pin_sha, source_digest: 'e'.repeat(64) }, entrypoints: { daemon: 'program' }, native: {}, files: { program: installedFileIdentity(program) } }));
    const failedReceipt = path.join(root, 'failed.json');
    const failed = { schema: 'mandible-owned-run@1', acceptance: { schema: 'mandible-candidate-acceptance@1', status: 'failed',
      candidate: candidate.pin_sha, provenance: { marker: { source_digest: 'e'.repeat(64) }, package_sha256: applicationIdentity(app) } } };
    fs.writeFileSync(failedReceipt, JSON.stringify(failed));
    expect(diagnosticReplayPackage(failedReceipt, app).candidate).toBe(candidate.pin_sha);
    failed.acceptance.candidate = 'f'.repeat(40);
    fs.writeFileSync(failedReceipt, JSON.stringify(failed));
    expect(() => diagnosticReplayPackage(failedReceipt, app)).toThrow('exact failed acceptance');
    const inode = fs.statSync(program).ino;
    const { release: shipped, digest } = verifyApplicationRelease(app);
    const diagnostic = path.join(cache, '.receipts', `${ownership.runId}-acceptance.json`);
    fs.mkdirSync(path.dirname(diagnostic));
    fs.writeFileSync(diagnostic, 'diagnostic data independent of release authority');
    const pendingReceipt = path.join(root, 'retained', '.receipts', `${pending.runId}-accepted-release.json`);
    const seal = { pending, candidate, shipped, acceptance: { record_id: null, request_id: null }, evidence: Buffer.from('{}'), expectedDigest: digest };
    await expect(retainAcceptedRelease({ ...seal, expectedDigest: '0'.repeat(64) })).rejects.toThrow('changed during acceptance');
    await expect(retainAcceptedRelease({ ...seal, evidence: Buffer.from('🐙'.repeat(20_000)) })).rejects.toThrow('exceeds 64 KiB');
    expect(fs.existsSync(pendingReceipt)).toBe(false);
    let reference = '';
    await withOwnedRunLock(scratch, async () => {
      const metadata = path.join(scratch, 'metadata.json');
      saveOwnedMetadata(metadata, { ownership });
      const result = await finalizeAcceptance({ metadataFile: metadata, run: scratch, ownership, pendingPackage: pending,
        candidateBinding: candidate, testedPackageDigest: digest, ...passingResult(shipped) });
      expect(result.status).toBe('passed');
      expect(result.checks.cleanup).toMatchObject({ action: 'delete-owned', remaining: [] });
      reference = result.receipt;
    });
    expect(fs.statSync(program).ino).toBe(inode);
    expect(fs.existsSync(scratch)).toBe(false);
    fs.rmSync(cache, { recursive: true });
    const legacy = resolveAcceptedRelease(reference, candidate).receipt;
    if (legacy.schema !== 'mandible-accepted-release@1') throw new Error('Legacy reader cannot open this bootstrap receipt.');
    expect(legacy.shipped).toEqual(shipped);
    const retainedProof = legacy.evidence.receipt;
    const proofBytes = fs.readFileSync(retainedProof);
    expect(proofBytes.length).toBeLessThanOrEqual(ACCEPTANCE_CERTIFICATE_LIMIT);
    expect(JSON.parse(proofBytes.toString())).toMatchObject({ status: 'passed', package_sha256: digest, gates: { runtime_scratch_cleanup: 'passed' } });
    expect(proofBytes.toString()).not.toContain('diagnostic detail');
    expect(reference.length).toBeLessThanOrEqual(512);
    const database = path.join(root, 'ledger.db');
    const db = createMigratedDb({ path: database, operator: { slug: 'request-test-operator' }, now: 1 });
    const repo = createRequestCheckRepo();
    let storedReference: string;
    try {
      insertSiblingMergeRequest(db, repo, 'request', 'main');
      const runs = new CandidateAcceptanceRuns(db, async () => ({ status: 'passed', result: { status: 'passed', receipt: reference, diagnostics: 'x'.repeat(70_000) }, error: null }), Date.now, () => {});
      runs.enqueue('request', candidate, () => ({ repoRoot: repo, pinSha: candidate.pin_sha, projectId: 'project', workUnitId: 'work-unit', env: {} }));
      await runs.idle();
      const row = db.prepare('SELECT status, result_json FROM request_candidate_acceptances WHERE request_id = ?').get('request') as { status: string; result_json: string };
      expect(row.status).toBe('passed');
      expect(row.result_json.length).toBeLessThan(64 * 1024);
      storedReference = JSON.parse(row.result_json).receipt;
      const request = { id: 'request', merge_candidate_pin_sha: candidate.pin_sha, merge_candidate_tree_sha: candidate.tree_sha,
        merge_preflight_base_sha: candidate.base_sha, merge_head_sha: candidate.head_sha };
      const acceptance = db.prepare('SELECT id FROM request_candidate_acceptances WHERE request_id = ?').get('request') as { id: string };
      const action = { kind: 'checkpoint_add', state: 'staged', payload: { kind: 'accepted-release', payload: { acceptanceId: acceptance.id, reference: storedReference } } };
      expect(acceptedReleaseSelection(db, request, [action]).receipt.candidate).toEqual(candidate);
      fs.appendFileSync(retainedProof, '\n');
      expect(() => acceptedReleaseSelection(db, request, [action], false)).toThrow('evidence bytes changed');
      expect(() => resolveAcceptedRelease(reference, candidate)).toThrow('evidence bytes changed');
      fs.writeFileSync(retainedProof, proofBytes);
      for (const actions of [[], [action, action], [{ ...action, state: 'vetoed' }]]) {
        expect(() => acceptedReleaseSelection(db, request, actions)).toThrow('Exactly one non-vetoed');
      }
      expect(() => acceptedReleaseSelection(db, { ...request, id: 'different-request' }, [action])).toThrow('exact request and candidate');
      expect(() => acceptedReleaseSelection(db, { ...request, merge_head_sha: 'f'.repeat(40) }, [action])).toThrow('exact request and candidate');
      db.prepare("UPDATE requests SET status = 'rejected' WHERE id = 'request'").run();
      const runtimeDir = path.join(root, 'home/config/local-sessions');
      fs.mkdirSync(runtimeDir, { recursive: true });
      const owner = path.join(runtimeDir, 'bundle-owner.json');
      const journal = path.join(runtimeDir, 'handoff/fixture-handoff/journal.json');
      const dispose = () => spawnSync(process.execPath, [path.resolve('scripts/dispose-accepted-release.mjs'), 'request', acceptance.id, 'Abandoned fixture'], {
        env: { ...process.env, MANDIBLE_HOME: path.join(root, 'home'), MANDIBLE_DB: database, MANDIBLE_RELEASE_ROOT: '' }, encoding: 'utf8', timeout: 5000,
      });
      fs.writeFileSync(program, 'changed program');
      fs.writeFileSync(owner, JSON.stringify({ acceptedRelease: reference }));
      await expect(disposeAcceptedRelease(reference, candidate, 'Installed fixture', { home: path.join(root, 'home') })).rejects.toThrow('installed release still owns these bytes');
      const installed = dispose();
      expect(installed.status).not.toBe(0);
      expect(installed.stderr).toContain('installed release still owns these bytes');
      expect(fs.existsSync(app)).toBe(true);
      fs.unlinkSync(owner);
      fs.mkdirSync(path.dirname(journal), { recursive: true });
      fs.writeFileSync(journal, JSON.stringify({ schema: 'mandible-runtime-handoff@1', phase: 'failed', binding: { acceptedRelease: { reference } } }));
      await expect(disposeAcceptedRelease(reference, candidate, 'Journal-owned fixture', { home: path.join(root, 'home') })).rejects.toThrow('unresolved handoff fixture-handoff');
      const unresolved = dispose();
      expect(unresolved.status).not.toBe(0);
      expect(unresolved.stderr).toContain('unresolved handoff fixture-handoff');
      expect(fs.existsSync(app)).toBe(true);
      fs.rmSync(path.dirname(journal), { recursive: true });
      fs.writeFileSync(program, 'accepted program');
    } finally { db.close(); fs.rmSync(repo, { recursive: true, force: true }); }
    const selected = resolveAcceptedRelease(storedReference!, candidate);
    expect(fs.readFileSync(path.join(selected.resources, 'program'), 'utf8')).toBe('accepted program');
    expect(() => resolveAcceptedRelease(reference, { ...candidate, head_sha: 'f'.repeat(40) })).toThrow('different candidate');
    await expect(disposeAcceptedRelease(reference, { ...candidate, head_sha: 'f'.repeat(40) }, 'Wrong candidate')).rejects.toThrow('different candidate');
    fs.writeFileSync(path.join(selected.resources, 'program'), 'changed program');
    expect(() => resolveAcceptedRelease(reference, candidate)).toThrow('application bytes changed');
    await withOwnedRunLock(selected.receipt.package.handle.root, async () => {
      await expect(disposeAcceptedRelease(reference, candidate, 'Locked fixture')).rejects.toThrow('locked');
    });
    expect(fs.existsSync(app)).toBe(true);
    fs.writeFileSync(path.join(selected.resources, 'program'), 'accepted program');
    fs.unlinkSync(program);
    expect(() => resolveAcceptedRelease(reference, candidate)).toThrow('application bytes changed');
    fs.writeFileSync(program, 'accepted program');
    const metadataFile = path.join(selected.receipt.package.handle.root, 'metadata.json');
    const metadataBytes = fs.readFileSync(metadataFile);
    const metadata = JSON.parse(metadataBytes.toString());
    metadata.ownership.workUnit = 'different-owner';
    fs.writeFileSync(metadataFile, JSON.stringify(metadata));
    expect(() => resolveAcceptedRelease(reference, candidate)).toThrow('owner changed');
    await expect(disposeAcceptedRelease(reference, candidate, 'Changed custody')).rejects.toThrow('owner changed');
    expect(fs.existsSync(app)).toBe(true);
    const originalMetadata = JSON.parse(metadataBytes.toString());
    saveOwnedMetadata(metadataFile, { ...originalMetadata, ownership: { ...originalMetadata.ownership, state: 'terminal' } });
    expect(() => resolveAcceptedRelease(reference, candidate)).toThrow('claimed for disposal');
    expect(readAcceptedReleaseReceipt(reference, candidate).candidate).toEqual(candidate);
    saveOwnedMetadata(metadataFile, { ...originalMetadata, ownership: { ...originalMetadata.ownership,
      processOwner: { pid: process.pid, startedAt: new Date(0).toISOString(), identity: 'settled acceptance fixture lifetime' } } });
    const receiptFile = Buffer.from(reference.split(':')[2], 'base64url').toString('utf8');
    const receiptBytes = fs.readFileSync(receiptFile);
    fs.writeFileSync(receiptFile, '{}');
    expect(() => resolveAcceptedRelease(reference, candidate)).toThrow('receipt bytes changed');
    await expect(disposeAcceptedRelease(reference, candidate, 'Changed receipt')).rejects.toThrow('receipt bytes changed');
    expect(fs.existsSync(app)).toBe(true);
    fs.writeFileSync(receiptFile, receiptBytes);
    fs.writeFileSync(path.join(selected.resources, 'program'), 'discarded software need not match its original bytes');
    const disposed = await disposeAcceptedRelease(reference, candidate, 'Delivery fixture complete', { database });
    expect(disposed.action).toBe('delete-owned');
    expect(disposed.remaining).toEqual([]);
    expect(fs.existsSync(selected.receipt.package.handle.root)).toBe(false);
    expect(fs.readFileSync(receiptFile).equals(receiptBytes)).toBe(true);
    expect(readAcceptedReleaseReceipt(reference, candidate)).toMatchObject({ evidence: { receipt: retainedProof } });
    expect(fs.readFileSync(retainedProof)).toEqual(proofBytes);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('seals negotiated v2 authority without cache, verifies its manifest on demand, and enforces the byte ceiling when reading', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acceptance-certificate-'));
  const cache = path.join(root, 'cache');
  const scratch = path.join(cache, 'scratch');
  const capability = ACCEPTANCE_CERTIFICATE_SCHEMA;
  try {
    expect(() => acceptanceReceiptSchema('mandible-accepted-release@99')).toThrow('Unsupported');
    fs.mkdirSync(scratch, { recursive: true });
    const ownership = createOwnedRun({ root: scratch, runId: 'record', instanceId: 'instance', project: 'project', workUnit: 'unit', disposable: true, outputs: acceptanceOwnedOutputs });
    const pending = await createPendingRelease({ storage: path.join(root, 'accepted-releases/.v2'), ownership });
    fs.mkdirSync(pending.resources, { recursive: true });
    const program = path.join(pending.resources, 'program');
    fs.writeFileSync(program, 'accepted program');
    const candidate = { pin_sha: 'a'.repeat(40), tree_sha: 'b'.repeat(40), base_sha: 'c'.repeat(40), head_sha: 'd'.repeat(40) };
    const manifest = path.join(pending.resources, 'release.json');
    fs.writeFileSync(manifest, JSON.stringify({ schema: 'mandible-installed-release@1', version: '1', target: `${process.platform}-${process.arch}`,
      layout: { kind: 'macos-app', roots: { resources: '.' } }, provenance: { commit: candidate.pin_sha, source_digest: 'e'.repeat(64) },
      entrypoints: { daemon: 'program' }, native: {}, files: { program: installedFileIdentity(program) }, package_metadata: 'large manifest 🐙'.repeat(10_000) }));
    const { release: shipped, digest } = verifyApplicationRelease(pending.app);
    const result = await withOwnedRunLock(scratch, async () => {
      const metadataFile = path.join(scratch, 'metadata.json');
      saveOwnedMetadata(metadataFile, { ownership });
      return finalizeAcceptance({ metadataFile, run: scratch, ownership, pendingPackage: pending, receiptCapability: capability,
        acceptance: { record_id: 'record', request_id: 'request' }, candidateBinding: candidate, testedPackageDigest: digest, ...passingResult(shipped) });
    });
    expect(result.status, String(result.cleanup_error ?? '')).toBe('passed');
    fs.rmSync(cache, { recursive: true });
    const reference = result.receipt as string;
    assertAcceptedReleaseAvailable(reference);
    const certificate = readAcceptedReleaseReceipt(reference, candidate);
    expect(certificate).toMatchObject({ schema: capability, acceptance: { run_id: 'record', record_id: 'record', request_id: 'request' },
      package: { sha256: digest }, manifest_sha256: installedFileIdentity(manifest).sha256, gates: { health_coverage: 'passed' } });
    expect(certificate).not.toHaveProperty('shipped');
    expect(certificate).not.toHaveProperty('evidence');
    expect(() => assertApprovedRuntimePackage(certificate, digest, candidate.pin_sha)).not.toThrow();
    expect(() => assertApprovedRuntimePackage(certificate, digest, 'f'.repeat(40))).toThrow('Terminal package identity differs');
    expect(resolveAcceptedRelease(reference, candidate).release).toEqual(shipped);
    fs.appendFileSync(manifest, '\n');
    expect(() => readAcceptedInstalledRelease(certificate, pending.resources)).toThrow('Installed manifest differs');
    const db = createMigratedDb({ path: path.join(root, 'ledger.db') });
    const repo = createRequestCheckRepo();
    try {
      insertSiblingMergeRequest(db, repo, 'request', 'main');
      db.prepare("INSERT INTO request_candidate_acceptances (id, request_id, pin_sha, tree_sha, base_sha, head_sha, status, started_at, finished_at, result_json) VALUES ('record', 'request', ?, ?, ?, ?, 'passed', 1, 2, ?)")
        .run(candidate.pin_sha, candidate.tree_sha, candidate.base_sha, candidate.head_sha, JSON.stringify({ receipt: reference }));
      const request = { id: 'request', custody_work_unit_id: 'unit', merge_candidate_pin_sha: candidate.pin_sha,
        merge_candidate_tree_sha: candidate.tree_sha, merge_preflight_base_sha: candidate.base_sha, merge_head_sha: candidate.head_sha };
      const action = { kind: 'checkpoint_add', state: 'staged', payload: { kind: 'accepted-release', payload: { acceptanceId: 'record', reference } } };
      expect(acceptedReleaseSelection(db, request, [action], false).receipt).toEqual(certificate);
      expect(() => acceptedReleaseSelection(db, request, [action])).toThrow('Accepted application bytes changed');
    } finally { db.close(); fs.rmSync(repo, { recursive: true, force: true }); }
    fs.rmSync(pending.root, { recursive: true });
    expect(readAcceptedReleaseReceipt(reference, candidate)).toEqual(certificate);

    const receiptFile = Buffer.from(reference.split(':')[2], 'base64url').toString('utf8');
    expect(fs.statSync(receiptFile).size).toBeLessThanOrEqual(ACCEPTANCE_CERTIFICATE_LIMIT);
    const text = JSON.stringify({ ...certificate, extra: '🐙'.repeat(20_000) });
    fs.writeFileSync(receiptFile, text);
    const oversized = `accepted-release:${installedFileIdentity(receiptFile).sha256}:${Buffer.from(receiptFile).toString('base64url')}`;
    expect(() => readAcceptedReleaseReceipt(oversized)).toThrow('exceeds 64 KiB');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('disposes only the exact pending package and preserves changed or unknown retained material', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-release-'));
  try {
    const pending = await createPendingRelease({ storage: root, ownership: { runId: 'pending', instanceId: 'proof', project: 'project', workUnit: 'unit' } });
    fs.mkdirSync(pending.app);
    const program = path.join(pending.app, 'program');
    fs.writeFileSync(program, 'exercised');
    const digest = applicationIdentity(pending.app);
    fs.writeFileSync(program, 'changed');
    await expect(disposePendingRelease(pending, digest, 'Failed acceptance')).rejects.toThrow('changed');
    expect(fs.existsSync(program)).toBe(true);
    fs.writeFileSync(program, 'exercised');
    fs.writeFileSync(path.join(pending.root, 'unknown'), 'preserve');
    const result = await disposePendingRelease(pending, digest, 'Failed acceptance');
    expect(result.remaining).toEqual(['unknown']);
    expect(fs.readFileSync(path.join(pending.root, 'unknown'), 'utf8')).toBe('preserve');
    const failed = await createPendingRelease({ storage: root, ownership: { runId: 'failed', instanceId: 'proof', project: 'project', workUnit: 'unit' } });
    fs.mkdirSync(failed.app);
    fs.writeFileSync(path.join(failed.app, 'partial-copy'), 'unaccepted');
    expect(await disposePendingRelease(failed, undefined, 'Copy failed')).toMatchObject({ action: 'delete-owned', remaining: [] });
    expect(fs.existsSync(failed.root)).toBe(false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('cleans disposable scratch independently when a failed pending package is disposed or preserved', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'failed-package-finalization-'));
  try {
    for (const changed of [false, true]) {
      const scratch = path.join(root, String(changed)); fs.mkdirSync(scratch);
      const ownership = createOwnedRun({ root: scratch, instanceId: 'proof', project: 'project', workUnit: 'unit', disposable: true, outputs: acceptanceOwnedOutputs });
      const pending = await createPendingRelease({ storage: path.join(root, 'packages'), ownership });
      fs.mkdirSync(pending.app);
      const program = path.join(pending.app, 'program'); fs.writeFileSync(program, 'exercised');
      const digest = applicationIdentity(pending.app);
      if (changed) fs.writeFileSync(program, 'changed');
      fs.writeFileSync(path.join(scratch, 'build.log'), 'scratch');
      const metadataFile = path.join(scratch, 'metadata.json');
      saveOwnedMetadata(metadataFile, { ownership });
      const result = await finalizeAcceptance({ metadataFile, run: scratch, ownership, pendingPackage: pending,
        testedPackageDigest: digest, ...finalized({ status: 'failed', provenance: {}, checks: {} }) });
      expect(result.status).toBe('failed');
      expect(result.checks.cleanup).toMatchObject({ action: 'delete-owned', remaining: [] });
      expect(fs.existsSync(scratch)).toBe(false);
      expect(fs.existsSync(pending.app)).toBe(changed);
      expect(result.checks.package_cleanup.action).toBe(changed ? 'skip' : 'delete-owned');
      expect(fs.existsSync(path.join(root, 'packages/.receipts', `${pending.runId}-accepted-release.json`))).toBe(false);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
