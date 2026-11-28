import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

export function bundleShellTokens(): string {
  return buildSync({
    entryPoints: [fileURLToPath(new URL('../../ui/src/styles/tokens.css', import.meta.url))],
    bundle: true,
    write: false,
  }).outputFiles[0]!.text;
}
