import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'esbuild';

const diffWorkerAssetPlugin: Plugin = {
  name: 'mandible-diff-worker',
  setup(buildApi) {
    buildApi.onResolve({ filter: /^@pierre\/diffs\/worker\/worker-portable\.js\?url$/ }, () => ({
      path: fileURLToPath(import.meta.resolve('@pierre/diffs/worker/worker-portable.js')),
      namespace: 'diff-worker-asset',
    }));
    buildApi.onLoad({ filter: /.*/, namespace: 'diff-worker-asset' }, async ({ path: workerPath }) => ({
      contents: await fs.readFile(workerPath),
      loader: 'file',
      watchFiles: [workerPath],
    }));
  },
};

/** The plugins that resolve UI sources; every bundle of `ui/src` code applies them. */
export const sourcePlugins: Plugin[] = [diffWorkerAssetPlugin];
