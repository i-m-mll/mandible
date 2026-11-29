import { expect, it } from 'vitest';
import { ARTIFACT_BUNDLE_MEDIA_TYPE, artifactContentKind } from '../src/artifact-file-kind';

it('tells bundles, images and source apart from the JSON, binary and text they are stored as', () => {
  expect(artifactContentKind(ARTIFACT_BUNDLE_MEDIA_TYPE, 'bundle.json')).toBe('bundle');
  expect(artifactContentKind('application/json', 'result.json')).toBe('json');
  expect(artifactContentKind('image/png', 'figure.png')).toBe('image');
  expect(artifactContentKind('image/svg+xml', 'figure.svg')).toBe('image');
  expect(artifactContentKind('text/plain', 'export.py')).toBe('source');
  expect(artifactContentKind('text/plain', 'notes.txt')).toBe('text');
  expect(artifactContentKind('text/markdown', 'plan.md')).toBe('markdown');
  expect(artifactContentKind('application/octet-stream', null)).toBe('binary');
});
