// @vitest-environment node
import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertAcceptedReleaseAvailable, disposeAcceptedRelease, resolveAcceptedRelease, retainAcceptedRelease } from '../scripts/accepted-release.mjs';
import { createOwnedRun, saveOwnedMetadata } from '../scripts/owned-run.mjs';
import { cleanupNativePreview, stopNativePreview } from '../scripts/native-preview.mjs';
import { acquirePreviewConsumer, publishPreviewConsumer } from '../scripts/preview-custody.mjs';
import { withLifecycleLock } from '../scripts/lifecycle-lock.mjs';
import { deadOwner, pendingPackage } from './helpers/accepted-release-fixture.js';
import { bootVariants, withDevice } from './helpers/reboot.mjs';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const temporary = (prefix: string) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(root);
  return root;
};

it.each(bootVariants)('a retained release stays selectable and disposable when its records are $name', async ({ write, read }) => {
  const home = temporary('durable-release-');
  const storage = path.join(home, 'accepted-releases');
  const id = randomUUID();
  const producer = await deadOwner();
  const { reference, root } = await withDevice(write, async () => {
    const accepted = await retainAcceptedRelease({ ...await pendingPackage(storage, id, {}), evidence: Buffer.from('{}') });
    const metadataFile = path.join(accepted.root, 'metadata.json');
    const metadata = JSON.parse(fs.readFileSync(metadataFile, 'utf8'));
    metadata.ownership.processOwner = producer;
    await withLifecycleLock(accepted.root, () => saveOwnedMetadata(metadataFile, metadata));
    return accepted;
  });
  await withDevice(read, async () => {
    expect(() => assertAcceptedReleaseAvailable(reference)).not.toThrow();
    expect(resolveAcceptedRelease(reference).app).toBe(path.join(root, 'Mandible.app'));
    expect(await disposeAcceptedRelease(reference, undefined, 'Superseded', { home, claim: (mark: () => void) => mark(), inspect: () => ({ idle: true }) }))
      .toMatchObject({ action: 'delete-owned', remaining: [] });
  });
  expect(fs.existsSync(root)).toBe(false);
});

it.each(bootVariants)('a native preview receipt authorizes stop and cleanup when its records are $name', async ({ write, read }) => {
  const base = temporary('durable-native-');
  const { file, parentFile } = await withDevice(write, async () => {
    const runId = randomUUID();
    const root = path.join(base, `native-${runId}`); fs.mkdirSync(root);
    const profile = path.join(root, 'profile'); fs.mkdirSync(profile);
    const file = path.join(root, 'metadata.json');
    const ownership = createOwnedRun({ root, runId, instanceId: 'fixture', project: 'fixture', workUnit: 'fixture',
      outputs: [{ path: 'profile', kind: 'interactive' }, { path: 'build', kind: 'generated' }] });
    const receipt: Record<string, any> = { schema: 'mandible-native-preview@1', attemptId: randomUUID(), ownership, receipt: file, profile,
      executable: path.join(root, 'app/native') };
    const save = () => withLifecycleLock(root, () => saveOwnedMetadata(file, receipt));
    const parentRoot = path.join(base, 'backend'); fs.mkdirSync(parentRoot);
    const parentOwnership = createOwnedRun({ root: parentRoot, instanceId: 'fixture', project: 'fixture', workUnit: 'fixture', outputs: [] });
    const source = { commit: 'a'.repeat(40), source_digest: 'b'.repeat(64) };
    Object.assign(parentOwnership, { state: 'active', lifecycle: { phase: 'ready' }, source });
    const parentFile = path.join(parentRoot, 'metadata.json');
    await withLifecycleLock(parentRoot, () => saveOwnedMetadata(parentFile, { ownership: parentOwnership, instanceEnv: { MANDIBLE_BACKEND_GENERATION: source.commit } }));
    const parent = { root: parentRoot, runId: parentOwnership.runId };
    Object.assign(receipt, { parent, build: source, status: 'stopped' });
    await save();
    const reservation = await acquirePreviewConsumer(parent, { consumerId: runId, runId, root, rootIdentity: ownership.rootIdentity,
      metadataFile: file, borrowedBackend: true, attemptId: receipt.attemptId, expectedGeneration: source.commit, expectedSource: source });
    await publishPreviewConsumer(reservation, { build: source });
    receipt.reservation = reservation;
    await save();
    return { file, parentFile };
  });
  await withDevice(read, async () => {
    await stopNativePreview(file);
    await cleanupNativePreview(file);
  });
  expect(JSON.parse(fs.readFileSync(parentFile, 'utf8')).ownership.consumers[0].state).toBe('released');
});
