import { execFileSync } from "node:child_process";
import path from "node:path";
import { getDaemonLogger } from "../daemon-log.js";
import type { Db } from "../db.js";
import { mergeGated, mergeTargetCoverage, repoTargetMismatch } from "../merge-target.js";
import { defaultMergeTarget, normalizeExistingPath, requestGitEnv } from "../request-context.js";
import type { RequestMergeCheckInput } from "../request-queue.js";

/**
 * The target `request check` reads before it asks Git about the merge: the
 * payload with its repository and branch filled in as submission would, the
 * repository root, why `repo` does not name that target, and whether the merge
 * would wait for approval. Git runs synchronously here, on a reader.
 */
export function requestCheckTarget(db: Db, { payload, asked }: { payload: RequestMergeCheckInput; asked: boolean }) {
  const input = resolveRequestCheckPayload(db, payload);
  const target = { ...input, target_repo_root: input.cwd ? repoRootOf(input.cwd) : null };
  return {
    input,
    target_repo_root: target.target_repo_root,
    mismatch: repoTargetMismatch(db, target),
    gated: mergeGated(target, asked, () => mergeTargetCoverage(db, target)),
  };
}

function resolveRequestCheckPayload(db: Db, payload: RequestMergeCheckInput): RequestMergeCheckInput {
  const resolved = { ...payload };
  if (!resolved.cwd && resolved.repo) {
    resolved.cwd = registeredRequestCheckRepoRoot(db, resolved.repo);
  }
  if (resolved.cwd && !resolved.base_branch) {
    resolved.base_branch = detectMergeTarget(db, resolved.cwd, resolved.head_branch ?? undefined);
  }
  return resolved;
}

function registeredRequestCheckRepoRoot(db: Db, repoRef: string): string | null {
  const normalizedRef = normalizeExistingPath(repoRef);
  try {
    const rows = db
      .prepare(
        "SELECT id, root, name FROM work_repos WHERE dir_exists = 1 AND excluded = 0"
      )
      .all() as Array<{ id: string; root: string; name: string }>;
    for (const row of rows) {
      const normalizedRoot = normalizeExistingPath(row.root);
      if (!normalizedRoot) {
        continue;
      }
      if (
        row.id === repoRef ||
        row.name === repoRef ||
        row.root === repoRef ||
        normalizedRoot === normalizedRef ||
        path.basename(normalizedRoot) === repoRef
      ) {
        return normalizedRoot;
      }
    }
  } catch (error) {
    getDaemonLogger()("error", "request_check_repo_resolution_failed", {
      subsystem: "request",
      repo_ref: repoRef,
      error: String(error),
    });
  }
  return null;
}

/** The target of a request that names none, from the repository `cwd` is in (src/request-context.ts defaultMergeTarget). */
export function detectMergeTarget(db: Db, cwd: string, headBranch: string | undefined): string | null {
  const root = repoRootOf(cwd);
  return root === null ? null : defaultMergeTarget(db, root, headBranch);
}

/** The root of the repository `cwd` is in, from its Git common directory; null when Git cannot say. */
function repoRootOf(cwd: string): string | null {
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, env: requestGitEnv(),
    }).trim();
    return commonDir ? path.dirname(commonDir) : null;
  } catch {
    return null;
  }
}

