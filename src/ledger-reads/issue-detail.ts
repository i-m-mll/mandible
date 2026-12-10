import type { Db } from "../db.js";
import { buildLedgerIssueDetailInitialProjection, buildLedgerIssueDetailProjection, buildLedgerIssueDetailProjectionWithProfile } from "../ledger/issue-detail.js";
import { resolveLedgerIssueIdForRoute } from "../ledger/issue-projection.js";
import type { MarkdownBodyPolicyWarning } from "../ledger/markdown-body.js";
import { resolveOperationalIssueRef } from "../ledger/operational-links.js";
import type { RepoInfo } from "../repo-scanner.js";
import { reply, type ReadReply } from "./reply.js";

export function resolveLedgerIssueId(
  db: Db,
  issueRef: string,
): { ok: true; issue_id: string } | { ok: false; status: 404 | 409; error: string } {
  const resolved = resolveOperationalIssueRef(db, issueRef);
  if (resolved.ok) return { ok: true, issue_id: resolved.issue_id };
  if (resolved.error === "ambiguous") return { ok: false, status: 409, error: "ambiguous issue reference" };
  return { ok: false, status: 404, error: "ledger issue not found" };
}

export function withMarkdownBodyWarnings<T extends object>(
  payload: T,
  warnings: readonly MarkdownBodyPolicyWarning[],
): T & { markdown_body_warnings?: MarkdownBodyPolicyWarning[] } {
  return warnings.length > 0 ? { ...payload, markdown_body_warnings: [...warnings] } : payload;
}

export interface IssueDetailParams {
  ref: string;
  /** Resolve `ref` within one checkout, named as the issue routes of a repository name it. */
  checkout?: { repo: string; repos: RepoInfo[] };
  stage?: "initial" | "full";
  profile?: boolean;
  warnings?: readonly MarkdownBodyPolicyWarning[];
  extra?: Record<string, unknown>;
}

/** The canonical issue detail projection, as the issue routes answer. */
export function issueDetail(db: Db, params: IssueDetailParams): ReadReply {
  const { checkout } = params;
  const resolved = checkout
    ? resolveLedgerIssueIdForRoute(db, {
      getRepos: () => checkout.repos,
      getRepoById: (id: string) => checkout.repos.find((repo) => repo.id === id),
    }, checkout.repo, params.ref)
    : resolveLedgerIssueId(db, params.ref);
  if (!resolved.ok) return reply(resolved.status, { error: resolved.error });
  const warnings = params.warnings ?? [];
  try {
    if (params.profile) {
      const profiled = buildLedgerIssueDetailProjectionWithProfile(db, resolved.issue_id, { stage: params.stage ?? "full", includeProfile: true });
      return reply(200, withMarkdownBodyWarnings({ ...profiled.projection, profile: profiled.profile }, warnings));
    }
    const projection = params.stage === "initial"
      ? buildLedgerIssueDetailInitialProjection(db, resolved.issue_id)
      : buildLedgerIssueDetailProjection(db, resolved.issue_id);
    return reply(200, withMarkdownBodyWarnings({ ...projection, ...params.extra }, warnings));
  } catch (error) {
    return reply(404, { error: error instanceof Error ? error.message : "ledger issue not found" });
  }
}
