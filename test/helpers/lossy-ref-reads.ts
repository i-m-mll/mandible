import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Runs `fn` with a `git` on PATH whose `for-each-ref` exits 0 but loses output:
 * all of it (`empty`) or its last line (`truncated`), as a timed-out read did in
 * issue 543ec2d. Every other Git command runs unchanged.
 */
export async function withLossyRefReads<T>(loss: "empty" | "truncated", fn: () => Promise<T>): Promise<T> {
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "lossy-ref-reads-"));
  const read = loss === "empty" ? "exit 0" : `"${realGit}" "$@" | sed '$d'; exit 0`;
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ "$1" = for-each-ref ]; then ${read}; fi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previous}`;
  try { return await fn(); }
  finally { process.env.PATH = previous; fs.rmSync(bin, { recursive: true, force: true }); }
}
