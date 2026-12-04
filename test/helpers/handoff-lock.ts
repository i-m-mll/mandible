/** A runtime handoff journal under `home` and the lock that names it, as a handoff in flight leaves them. */
import fs from "node:fs";
import path from "node:path";

import { bindingDigest } from "../../scripts/runtime-handoff.mjs";

export function writeHandoffLock(home: string, options: { phase: string; requestId: string; root: string; binding?: Record<string, unknown>; journal?: Record<string, unknown> }) {
  const executionId = "44059845-0000-4000-8000-000000000000";
  const dir = path.join(home, "config", "local-sessions", "handoff", `${options.requestId}-${executionId}`);
  fs.mkdirSync(dir, { recursive: true });
  const binding = { home, requestId: options.requestId, executionId, root: options.root, hookId: "builtin-mandible-rebuild", ...options.binding };
  const journal = { schema: "mandible-runtime-handoff@1", binding, bindingDigest: bindingDigest(binding), phase: options.phase,
    error: options.phase === "failed" ? "Candidate runtime readiness failed" : undefined, attempts: 1, updatedAt: 1, ...options.journal };
  const journalPath = path.join(dir, "journal.json");
  fs.writeFileSync(journalPath, `${JSON.stringify(journal)}\n`);
  const lockPath = path.join(home, "config", "local-sessions", "handoff-active.json");
  fs.writeFileSync(lockPath, JSON.stringify({ journal: journalPath, bindingDigest: journal.bindingDigest }));
  return { digest: journal.bindingDigest, journalPath, lockPath, dir };
}
