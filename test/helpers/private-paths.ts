import path from "node:path";
import { expect } from "vitest";

import { getMandibleHome, getUserHome } from "../../src/platform-paths.js";
import { localCaPaths } from "../../scripts/local-ca-trust.mjs";
import { previewBaseDir } from "../../scripts/preview-custody.mjs";

/** Print every path a discard or branch removal resolves, and fail unless all are under `roots`. Call it before either can run. */
export function expectPrivatePaths(ledger: string, ...roots: string[]): void {
  const home = getMandibleHome();
  const paths = { userHome: getUserHome(), home, ledger, base: previewBaseDir(), gateway: localCaPaths(home).authorityDir };
  console.log("paths", JSON.stringify(paths));
  expect(Object.values(paths).filter(value => !roots.some(root => path.resolve(value).startsWith(root + path.sep)
    || path.resolve(value) === root))).toEqual([]);
}
