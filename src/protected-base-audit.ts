/**
 * Issue 117ba80 — protected-base history audit.
 *
 * Runs only where Mandible already reads a protected base for a merge request
 * (submission, candidate refresh, and approval just before execution); a
 * merge into an unprotected branch has no audit (issue 45570ad). It
 * walks the base's first-parent history back to the newest recorded Mandible
 * merge into that repo and branch, the last tip Mandible knows, so it is
 * incremental and needs no state of its own beyond the stored result. A
 * recorded merge is the baseline only when it is the approved merge of the
 * request that recorded it; one that is not is audited like any other commit.
 * Every commit above the baseline must be signed with an operator `ssh_key`
 * (src/protected-branch-signers.ts); anything else is listed on the request
 * with what it is: an unapproved recorded merge, a known or unknown signer, an
 * invalid signature, or no signature (issue 5526be7).
 *
 * Issue 2ee4a7a — history at or below a tip the owner signed when protecting
 * the branch is what the owner protected. The walk stops there too, so the
 * baseline is the newer of the tip boundary and the newest approved merge
 * above it. A tip this repository does not hold counts as no tip.
 */

import { childOutput, observeChild } from "./child-observation.js";

import type { ProtectedBaseAudit, ProtectedBaseAuditCommit } from "./contracts.js";
import type { Db } from "./db.js";
import { readCommitSignatures } from "./protected-branch-signers.js";
import type { BranchProtection } from "./protected-branches.js";
import { historyGitEnv } from "./protection-anchors.js";

/** First-parent commits examined above the last known tip before the audit stops. */
export const PROTECTED_BASE_AUDIT_LIMIT = 100;
/** Newer recorded merges checked for presence in the base's history. */
const MISSING_MERGE_CHECK_LIMIT = 10;

export interface ProtectedBaseAuditInput {
  cwd: string;
  baseSha: string;
  /** Recorded Mandible merge commits into this repo and branch, with their requests and completion times. */
  recordedMerges: ReadonlyMap<string, RecordedMerge>;
  /** Whether a recorded merge commit is the approved merge of the request that recorded it. */
  isApprovedMerge(sha: string): Promise<boolean>;
  /** The branch's signed protection, or null for a row recorded without tips. */
  protection: BranchProtection | null;
  now: number;
}

export interface RecordedMerge {
  request_id: string;
  resolved_at: number;
}

export async function auditProtectedBase(db: Db, input: ProtectedBaseAuditInput): Promise<ProtectedBaseAudit> {
  const audit: ProtectedBaseAudit = {
    status: "clean",
    base_sha: input.baseSha,
    baseline_sha: null,
    checked_commits: 0,
    truncated: false,
    unexpected: [],
    missing_merges: [],
    error: null,
    checked_at: input.now,
  };
  const git = async (args: string[]): Promise<string> => (await childOutput("git", args, {
    cwd: input.cwd,
    encoding: "utf8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "pipe"],
    env: historyGitEnv({ ...process.env, GIT_OPTIONAL_LOCKS: "0" }),
  })).trim();
  try {
    const tips = await heldCommits(input.cwd, input.protection?.tips ?? []);
    if (input.recordedMerges.size === 0 && tips.length === 0) return { ...audit, status: "no_baseline" };
    const history = (await git(["rev-list", "--first-parent", "--parents", "-n", String(PROTECTED_BASE_AUDIT_LIMIT + 1), input.baseSha,
      ...(tips.length ? ["--not", ...tips] : [])]))
      .split("\n").filter(Boolean).map((line) => line.split(" "));
    const above: string[] = [];
    let baselineAt = -Infinity;
    for (const [sha] of history) {
      if (input.recordedMerges.has(sha!) && await input.isApprovedMerge(sha!)) {
        audit.baseline_sha = sha!;
        baselineAt = input.recordedMerges.get(sha!)!.resolved_at;
        break;
      }
      above.push(sha!);
    }
    // The walk ended at a commit at or below a signed tip: the first parent of
    // the last commit above it, or the base itself.
    if (!audit.baseline_sha && tips.length && history.length <= PROTECTED_BASE_AUDIT_LIMIT) {
      const boundary = history.length ? history.at(-1)![1] : input.baseSha;
      if (boundary) {
        audit.baseline_sha = boundary;
        baselineAt = input.protection!.protected_at;
      }
    }
    audit.truncated = !audit.baseline_sha && above.length > PROTECTED_BASE_AUDIT_LIMIT;
    const checked = above.slice(0, PROTECTED_BASE_AUDIT_LIMIT);
    audit.checked_commits = checked.length;
    const signatures = (await readCommitSignatures(db, input.cwd, checked)).filter((commit) => commit.status !== "operator");
    const signers = knownSigners(db, signatures.flatMap((commit) => commit.status === "other_signer" && commit.fingerprint ? [commit.fingerprint] : []));
    audit.unexpected = signatures.map((commit): ProtectedBaseAuditCommit => {
      const { sha, subject, fingerprint } = commit;
      const recorded = input.recordedMerges.get(sha);
      if (recorded) return { sha, subject, kind: "unapproved_merge", request_id: recorded.request_id };
      if (commit.status === "unsigned") return { sha, subject, kind: "unsigned" };
      if (commit.status === "other_signer" && fingerprint) {
        const signer = signers.get(fingerprint);
        return signer ? { sha, subject, kind: "known_signer", fingerprint, signer } : { sha, subject, kind: "unknown_signer", fingerprint };
      }
      return { sha, subject, kind: "invalid_signature", fingerprint };
    });
    const newer = [...input.recordedMerges]
      .filter(([, merge]) => merge.resolved_at > baselineAt)
      .sort((a, b) => b[1].resolved_at - a[1].resolved_at)
      .slice(0, MISSING_MERGE_CHECK_LIMIT);
    for (const [sha, merge] of newer) {
      try {
        (await git(["merge-base", "--is-ancestor", sha, input.baseSha]));
      } catch {
        audit.missing_merges.push({ sha, request_id: merge.request_id });
      }
    }
  } catch (error) {
    return { ...audit, status: "error", error: error instanceof Error ? error.message : String(error) };
  }
  audit.status = audit.unexpected.length || audit.missing_merges.length ? "unexpected" : "clean";
  return audit;
}

/** The ledger's name for each SSH key fingerprint it holds as a credential: its owner, and its label when it has one. */
export function knownSigners(db: Db, fingerprints: readonly string[]): Map<string, string> {
  if (fingerprints.length === 0) return new Map();
  const rows = db.prepare(
    `SELECT c.fingerprint, c.label, u.display_name FROM user_credentials c JOIN users u ON u.id = c.user_id
     WHERE c.type = 'ssh_key' AND c.fingerprint IN (SELECT value FROM json_each(?))
     ORDER BY c.status = 'active', c.created_at`,
  ).all(JSON.stringify([...new Set(fingerprints)])) as { fingerprint: string; label: string | null; display_name: string }[];
  return new Map(rows.map((row) => [row.fingerprint, row.label?.trim() ? `${row.display_name} (${row.label.trim()})` : row.display_name]));
}

/** The commits among `shas` that the repository at `cwd` holds. */
export async function heldCommits(cwd: string, shas: readonly string[]): Promise<string[]> {
  if (shas.length === 0) return [];
  const result = await observeChild("git", ["cat-file", "--batch-check=%(objectname) %(objecttype)"], {
    cwd, encoding: "utf8", timeout: 10_000, input: shas.map((sha) => `${sha}\n`).join(""),
    env: historyGitEnv({ ...process.env, GIT_OPTIONAL_LOCKS: "0" }),
  });
  if (result.status !== 0 || result.error) throw result.error ?? new Error(`git cat-file exited ${result.status}: ${result.stderr.trim()}`);
  return result.stdout.split("\n").flatMap((line) => {
    const [sha, type] = line.split(" ");
    return type === "commit" && sha ? [sha] : [];
  });
}

export function saveProtectedBaseAudit(db: Db, requestId: string, audit: ProtectedBaseAudit): void {
  db.prepare(
    `INSERT INTO request_base_audits (request_id, base_sha, result_json, checked_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(request_id) DO UPDATE SET
       base_sha = excluded.base_sha, result_json = excluded.result_json, checked_at = excluded.checked_at`,
  ).run(requestId, audit.base_sha, JSON.stringify(audit), audit.checked_at);
}

export function loadProtectedBaseAudit(db: Db, requestId: string): ProtectedBaseAudit | null {
  const row = db.prepare("SELECT result_json FROM request_base_audits WHERE request_id = ?")
    .get(requestId) as { result_json: string } | undefined;
  return row ? JSON.parse(row.result_json) as ProtectedBaseAudit : null;
}

/** Findings in `current` that `shown` did not already list. */
export function unseenBaseAuditFindings(
  shown: ProtectedBaseAudit | null,
  current: ProtectedBaseAudit,
): Pick<ProtectedBaseAudit, "unexpected" | "missing_merges"> {
  const seenCommits = new Set(shown?.unexpected.map((commit) => commit.sha) ?? []);
  const seenMissing = new Set(shown?.missing_merges.map((merge) => merge.sha) ?? []);
  return {
    unexpected: current.unexpected.filter((commit) => !seenCommits.has(commit.sha)),
    missing_merges: current.missing_merges.filter((merge) => !seenMissing.has(merge.sha)),
  };
}
