import type { ProtectedBaseAudit, ProtectedBaseAuditCommit, ProtectedBaseAuditMissingMerge } from "./contracts.js";
import type { Db } from "./db.js";
import type { Migration } from "./db-migrations.js";
import { knownSigners } from "./protected-base-audit.js";
import { extractSuccessfulMergeCommitSha, isValidCommitSha } from "./request-signature-verification.js";

/** A finding as audits before issue 5526be7 stored it. */
type LegacyCommit = { sha: string; subject: string; signer: string | null; reason: "unsigned" | "other_signer" | "invalid_signature" };
type StoredAudit = Omit<ProtectedBaseAudit, "unexpected" | "missing_merges"> & {
  unexpected: (ProtectedBaseAuditCommit | LegacyCommit)[];
  missing_merges: (ProtectedBaseAuditMissingMerge | string)[];
};

const isLegacyCommit = (commit: ProtectedBaseAuditCommit | LegacyCommit): commit is LegacyCommit => !("kind" in commit);

/**
 * Issue 5526be7 — rewrite stored base audits into the classified shape, by the
 * rules `auditProtectedBase` applies: a commit that a completed Mandible merge
 * or commit into the audited branch recorded (once) is an unapproved merge of
 * that request; otherwise another signer is known or unknown by the credentials
 * table. A missing merge gains the request that recorded it.
 */
function classifyLegacyBaseAudits(db: Db): void {
  const rows = (db.prepare(
    `SELECT a.request_id, a.result_json, r.base_branch FROM request_base_audits a JOIN requests r ON r.id = a.request_id`,
  ).all() as { request_id: string; result_json: string; base_branch: string | null }[])
    .map((row) => ({ ...row, audit: JSON.parse(row.result_json) as StoredAudit }))
    .filter(({ audit }) => audit.unexpected.some(isLegacyCommit) || audit.missing_merges.some((merge) => typeof merge === "string"));
  if (rows.length === 0) return;

  const recorders = new Map<string, string[]>();
  const merges = db.prepare(
    `SELECT r.id, r.base_branch, r.output, e.evidence_method, json_extract(e.details_json, '$.commit_sha') AS evidence_sha
     FROM requests r LEFT JOIN attribution_evidence e ON e.id = r.execution_evidence_id
     WHERE r.type IN ('merge', 'commit') AND r.status = 'completed' AND r.exit_code = 0`,
  ).all() as { id: string; base_branch: string | null; output: string; evidence_method: string | null; evidence_sha: unknown }[];
  for (const merge of merges) {
    const sha = merge.evidence_method === "credential_signature"
      ? (isValidCommitSha(merge.evidence_sha) ? merge.evidence_sha : null)
      : extractSuccessfulMergeCommitSha(merge.output);
    if (!sha) continue;
    const key = `${merge.base_branch}\0${sha}`;
    recorders.set(key, [...(recorders.get(key) ?? []), merge.id]);
  }
  const recorder = (row: { request_id: string; base_branch: string | null }, sha: string): string | null => {
    const ids = (recorders.get(`${row.base_branch}\0${sha}`) ?? []).filter((id) => id !== row.request_id);
    return ids.length === 1 ? ids[0]! : null;
  };

  const signers = knownSigners(db, rows.flatMap(({ audit }) => audit.unexpected.flatMap((commit) =>
    isLegacyCommit(commit) && commit.reason === "other_signer" && commit.signer ? [commit.signer] : [])));
  const update = db.prepare("UPDATE request_base_audits SET result_json = ? WHERE request_id = ?");
  for (const row of rows) {
    const unexpected = row.audit.unexpected.map((commit): ProtectedBaseAuditCommit => {
      if (!isLegacyCommit(commit)) return commit;
      const { sha, subject, signer: fingerprint, reason } = commit;
      const request_id = recorder(row, sha);
      if (request_id) return { sha, subject, kind: "unapproved_merge", request_id };
      if (reason === "unsigned") return { sha, subject, kind: "unsigned" };
      if (reason === "other_signer" && fingerprint) {
        const signer = signers.get(fingerprint);
        return signer ? { sha, subject, kind: "known_signer", fingerprint, signer } : { sha, subject, kind: "unknown_signer", fingerprint };
      }
      return { sha, subject, kind: "invalid_signature", fingerprint };
    });
    const missing_merges = row.audit.missing_merges.map((merge): ProtectedBaseAuditMissingMerge => {
      if (typeof merge !== "string") return merge;
      const request_id = recorder(row, merge);
      if (!request_id) throw new Error(`Base audit of request ${row.request_id} lists missing merge ${merge}, which no single request recorded`);
      return { sha: merge, request_id };
    });
    update.run(JSON.stringify({ ...row.audit, unexpected, missing_merges } satisfies ProtectedBaseAudit), row.request_id);
  }
}

export const BASE_AUDIT_SHAPE_MIGRATIONS: readonly Migration[] = [
  { version: 293, name: "classified_base_audits", backup: true, statements: [], apply: classifyLegacyBaseAudits },
];
