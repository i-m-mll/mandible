import { childOutput } from "./child-observation.js";
import { realpathSync } from "node:fs";
import path from "node:path";

import type { Db } from "./db.js";
import { protectedBranchNames } from "./protected-branches.js";
import { branchCoverage } from "./protection-anchors.js";
import { resolveProjectRef } from "./ledger/project-registry.js";
import { collectRequestMergeReview } from "./request-change-report.js";
import type { RequestChangeReport } from "./contracts.js";

export interface RequestMergeContextInput {
  type?: string | null;
  command?: string | null;
  cwd?: string | null;
  target_repo_root?: string | null;
  repo?: string | null;
  base_branch?: string | null;
  head_branch?: string | null;
}

export interface RequestMergeExecutionContext {
  targetRepoRoot: string;
  executionCwd: string;
  repoName: string | null;
  baseBranch: string;
  headBranch: string;
  baseSha: string;
  headSha: string;
}

export interface RequestMergeReviewMetadata {
  filesChanged: number;
  additions: number;
  deletions: number;
  changeReport: RequestChangeReport;
}

export class RequestExecutionContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestExecutionContextError";
  }
}

const SAFE_BRANCH_NAME = /^[A-Za-z0-9._/-]+$/;
const GIT_REF_TIMEOUT_MS = 5000;

/**
 * Issue 2205073 — every git spawn on the approval path runs with
 * GIT_OPTIONAL_LOCKS=0. Read-only probes must never take the index lock: on a
 * busy repo the lock contention is exactly the kind of transient failure that
 * used to be reported as "branch does not exist".
 */
export function requestGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  return {
    ...env,
    HOME: "/dev/null",
    XDG_CONFIG_HOME: "/dev/null",
    LANG: "C",
    LC_ALL: "C",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
}

/**
 * Issue 2205073 — how a git invocation failed, told apart honestly.
 *
 * `execFileSync` throws one error shape for three very different worlds:
 *  - the process ran and exited non-zero (`status` is a number) — a real git
 *    answer, e.g. `show-ref --verify` exiting 1 for a ref that is absent;
 *  - the process was killed by the timeout (`code === "ETIMEDOUT"`) — git
 *    never answered, so nothing was learned about the repo;
 *  - the process could not be spawned at all (`code` is an errno such as
 *    EMFILE, EAGAIN, ENOENT, ENOMEM) — a daemon-health failure that says
 *    nothing about the repository.
 *
 * Collapsing all three into "the branch does not exist" is the defect this
 * classifier exists to prevent: a real EMFILE from watcher fd exhaustion was
 * reported to the operator as a missing `main` branch on a healthy repo.
 */
export type GitFailure =
  | { kind: "exit"; status: number; stderr: string }
  | { kind: "timeout"; timeoutMs: number | null; stderr: string }
  | { kind: "spawn"; errno: string | null; stderr: string };

export function classifyGitFailure(error: unknown, timeoutMs: number | null = null): GitFailure {
  const record = (error ?? {}) as {
    status?: unknown;
    code?: unknown;
    signal?: unknown;
    stderr?: unknown;
  };
  const stderr = typeof record.stderr === "string"
    ? record.stderr.trim()
    : Buffer.isBuffer(record.stderr)
      ? record.stderr.toString("utf-8").trim()
      : "";
  if (typeof record.status === "number") {
    return { kind: "exit", status: record.status, stderr };
  }
  if (record.code === "ETIMEDOUT") {
    return { kind: "timeout", timeoutMs, stderr };
  }
  return {
    kind: "spawn",
    errno: typeof record.code === "string" ? record.code : null,
    stderr,
  };
}

/**
 * Issue 2205073 — a human-readable cause plus the fix that actually applies.
 * Never asserts anything about repository contents for a failure that never
 * reached the repository.
 *
 * `retryAction` names the operation the reader should retry. It defaults to
 * "approval" because that is where these failures were first observed; the
 * submission-time gates pass "submission" so the advice matches the step that
 * actually failed.
 */
export function describeGitFailure(failure: GitFailure, retryAction: string = "approval"): string {
  const detail = failure.stderr ? ` git said: ${truncate(failure.stderr, 300)}` : "";
  switch (failure.kind) {
    case "timeout":
      return (
        `git timed out${failure.timeoutMs ? ` after ${failure.timeoutMs}ms` : ""} and never answered, ` +
        `so this is not evidence about the repository. Retry the ${retryAction}; if it keeps timing out, ` +
        `check daemon health and repo load.${detail}`
      );
    case "spawn":
      return (
        `git could not be executed (${failure.errno ?? "unknown spawn failure"}), ` +
        `so this is not evidence about the repository. Retry the ${retryAction}; if it persists, check ` +
        "daemon health — process/file-descriptor exhaustion (EMFILE/EAGAIN/ENOMEM) is the usual cause." +
        detail
      );
    case "exit":
      return `git exited with status ${failure.status}.${detail}`;
  }
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}...`;
}

function isSafeBranchName(value: string): boolean {
  return (
    SAFE_BRANCH_NAME.test(value) &&
    !value.startsWith("-") &&
    !value.includes("..") &&
    !value.includes("//") &&
    !value.endsWith("/") &&
    !value.endsWith(".")
  );
}

/**
 * Issue 2205073 (review F8) — the repo-root probe is a git invocation like any
 * other, and it fails in the same three worlds the classifier tells apart.
 *
 * `root` is set only when git actually answered with a git-common-dir.
 * `failure` carries how git failed, so callers can tell "git says this is not a
 * repository" (exit) apart from "git never answered" (timeout/spawn errno).
 * Collapsing the latter into a null root is what let the approval path report a
 * healthy, registered repository as an invalid or unregistered `cwd`.
 */
export interface RepoRootProbe {
  root: string | null;
  failure: GitFailure | null;
}

export async function probeRepoRootFromGitCommonDir(cwd: string): Promise<RepoRootProbe> {
  try {
    const gitCommonDir = (await childOutput(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      {
        cwd,
        encoding: "utf-8",
        timeout: GIT_REF_TIMEOUT_MS,
        env: requestGitEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      }
    )).trim();
    return { root: gitCommonDir ? path.dirname(gitCommonDir) : null, failure: null };
  } catch (error) {
    return { root: null, failure: classifyGitFailure(error, GIT_REF_TIMEOUT_MS) };
  }
}

/*
 * Issue 2205073 (review F8, residual) — the `repoRootFromGitCommonDir(cwd):
 * string | null` convenience wrapper that used to live here is gone. It was a
 * footgun with exactly one honest use (best-effort metadata enrichment) and one
 * dishonest one: the submission-time issue-reference gate called it and read
 * every null as "invalid cwd", which is a claim about the path that a timeout
 * or a spawn errno never supports. Callers that only enrich metadata now read
 * `probeRepoRootFromGitCommonDir(cwd).root` explicitly, which keeps the
 * discarded failure visible at the call site.
 */

export async function resolveRequestMergeExecutionContext(
  db: Db,
  input: RequestMergeContextInput
): Promise<RequestMergeExecutionContext> {
  const baseBranch = requireValidBranch("base_branch", input.base_branch ?? null);
  const headBranch = requireValidBranch("head_branch", input.head_branch ?? null);
  const repo = (await resolveRegisteredTargetRepo(db, input));

  validateProtectedBaseBranch(db, repo, baseBranch);
  let refs: Map<string, string>;
  try {
    refs = (await readCommitRefs(repo.root, [`refs/heads/${baseBranch}`, `refs/heads/${headBranch}`]));
  } catch (error) {
    throw new RequestExecutionContextError(
      `Unable to verify 'base_branch' branch '${baseBranch}' in ${repo.root}: ${describeGitFailure(classifyGitFailure(error, GIT_REF_TIMEOUT_MS))}`,
    );
  }
  const branchCommit = (field: "base_branch" | "head_branch", branch: string): string => {
    const oid = refs.get(`refs/heads/${branch}`);
    if (!oid) throw new RequestExecutionContextError(`Invalid '${field}' for merge execution context: local branch '${branch}' does not exist in ${repo.root}.`);
    return oid;
  };
  const headSha = branchCommit("head_branch", headBranch);
  const baseSha = refs.has(`refs/heads/${baseBranch}`) || !(await branchIsUnborn(repo.root, baseBranch))
    ? branchCommit("base_branch", baseBranch)
    : (await resolveTargetBranchSha(repo.root, baseBranch));
  if (!isUnbornBase(baseSha)) (await verifyHeadAheadOfBase(repo.root, baseBranch, headBranch, baseSha, headSha));

  const executionCwd = (await resolveBaseBranchWorktree(repo.root, baseBranch));
  return {
    targetRepoRoot: repo.root,
    executionCwd,
    repoName: repo.name,
    baseBranch,
    headBranch,
    baseSha,
    headSha,
  };
}

export async function resolveBranchHeadSha(repoRoot: string, branch: string): Promise<string> {
  return (await resolveRefCommit(repoRoot, `refs/heads/${branch}`, branch));
}

/**
 * Issue c8817ff — Git's null object id stands for a merge target that has no
 * commits yet: it is the old value `git update-ref` takes to require that the
 * ref does not exist.
 */
export function isUnbornBase(sha: string): boolean {
  return /^0+$/.test(sha);
}

/** The parents of the reviewed merge: the base and head, or the head alone when the base is unborn. */
export function mergeParents(base: string, head: string): [string] | [string, string] {
  return isUnbornBase(base) ? [head] : [base, head];
}

async function gitRead(repoRoot: string, args: string[]): Promise<string> {
  return (await childOutput("git", args, {
    cwd: repoRoot,
    encoding: "utf-8",
    timeout: GIT_REF_TIMEOUT_MS,
    env: requestGitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  })).trim();
}

/** The tree of `rev`, or the empty tree when `rev` is an unborn base. */
export async function baseTree(repoRoot: string, rev: string): Promise<string> {
  return isUnbornBase(rev)
    ? gitRead(repoRoot, ["hash-object", "-t", "tree", "/dev/null"])
    : gitRead(repoRoot, ["rev-parse", "--verify", `${rev}^{tree}`]);
}

/**
 * The commit a merge target branch is at, or the null object id when the
 * branch is unborn: some worktree has it checked out, but it has no commits.
 */
export async function resolveTargetBranchSha(repoRoot: string, branch: string): Promise<string> {
  try {
    return (await resolveBranchHeadSha(repoRoot, branch));
  } catch (error) {
    if (!(await branchIsUnborn(repoRoot, branch))) throw error;
    const format = await gitRead(repoRoot, ["rev-parse", "--show-object-format"]);
    return "0".repeat(format === "sha256" ? 64 : 40);
  }
}

async function branchIsUnborn(repoRoot: string, branch: string): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  try {
    await gitRead(repoRoot, ["show-ref", "--verify", "--quiet", ref]);
    return false;
  } catch (error) {
    const failure = classifyGitFailure(error, GIT_REF_TIMEOUT_MS);
    if (failure.kind !== "exit" || failure.status !== 1) throw error;
  }
  const entries = parseWorktreePorcelain(await gitRead(repoRoot, ["worktree", "list", "--porcelain"]));
  return entries.some((entry) => entry.branch === ref);
}

/** A ref's commit id, or null when the ref does not name a commit. */
export type CommitRefReader = (ref: string) => string | null | Promise<string | null>;

/** Reads each ref with a synchronous Git child when it is asked. */
export function liveCommitRefReader(repoRoot: string | null | undefined): CommitRefReader {
  return async (ref) => {
    if (!repoRoot) return null;
    try {
      return (await resolveRefCommit(repoRoot, ref, ref));
    } catch {
      return null;
    }
  };
}


/**
 * The commit ids of `refs` read by one asynchronous Git child, so the event
 * loop keeps serving requests while it runs. A ref that is absent or does not
 * name a commit is absent from the result.
 */
export async function readCommitRefs(repoRoot: string, refs: readonly string[]): Promise<Map<string, string>> {
  const stdout = await childOutput("git", ["for-each-ref", "--format=%(objectname) %(objecttype) %(refname)", ...refs], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: GIT_REF_TIMEOUT_MS,
    env: requestGitEnv(),
  });
  return commitRefsFromOutput(stdout, refs);
}

function commitRefsFromOutput(stdout: string, refs: readonly string[]): Map<string, string> {
  const wanted = new Set(refs);
  const commits = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const [oid, type, ref] = line.split(" ");
    if (oid && type === "commit" && ref && wanted.has(ref)) commits.set(ref, oid);
  }
  return commits;
}

async function resolveRefCommit(repoRoot: string, ref: string, label: string): Promise<string> {
  let sha: string;
  try {
    sha = (await childOutput(
      "git",
      ["rev-parse", "--verify", `${ref}^{commit}`],
      {
        cwd: repoRoot,
        encoding: "utf-8",
        timeout: GIT_REF_TIMEOUT_MS,
        env: requestGitEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      }
    )).trim();
  } catch (error) {
    // Issue 2205073 — say whether git answered "no such ref" or never ran.
    throw new RequestExecutionContextError(
      `Unable to resolve merge head commit for ${label}: ` +
        describeGitFailure(classifyGitFailure(error, GIT_REF_TIMEOUT_MS))
    );
  }
  if (sha) {
    return sha;
  }
  throw new RequestExecutionContextError(
    `Unable to resolve merge head commit for ${label}: git resolved the ref to an empty value.`
  );
}

/**
 * Issue 1512471 — the one derivation of "the change this merge candidate makes".
 *
 * Three dots, always: `base...head` is the diff from the merge base to the head,
 * which is what the merge will actually apply. `base..head` is the diff between
 * the two tips, so every commit that landed on the base after the branch was cut
 * appears inverted — work another lane merged is rendered as this branch
 * *deleting* it. The error is silent and grows as the base advances, which is
 * precisely when an approver most needs the number to be true.
 *
 * The conflict/independence file set and the operator-facing counts and preview
 * are the same question about the same pair of refs, so they share this one
 * answer rather than each spelling out a range that can drift apart again.
 *
 * Callers pass whatever ref form they already use; only the range semantics are
 * shared, not the ref qualification.
 */
export function requestReviewDiffRange(baseRef: string, headRef: string): string {
  return `${baseRef}...${headRef}`;
}

export async function computeRequestMergeReviewMetadata(
  repoRoot: string,
  baseRef: string,
  headRef: string,
): Promise<RequestMergeReviewMetadata> {
  const baseSha = isUnbornBase(baseRef) ? baseRef : (await resolveCommitSha(repoRoot, baseRef));
  const headSha = (await resolveCommitSha(repoRoot, headRef));
  const mergeBaseSha = isUnbornBase(baseSha) ? (await baseTree(repoRoot, baseSha)) : (await resolveMergeBaseSha(repoRoot, baseSha, headSha));
  const collected = await collectRequestMergeReview(
    repoRoot,
    { base_sha: baseSha, head_sha: headSha, merge_base_sha: mergeBaseSha },
  );
  if (!collected.ok) throw new RequestExecutionContextError(collected.error.message);

  const report = collected.value.report;
  return {
    changeReport: report,
    filesChanged: report.totals.files,
    additions: report.totals.additions,
    deletions: report.totals.deletions,
  };
}

export async function resolveCommitSha(repoRoot: string, ref: string): Promise<string> {
  try {
    const sha = (await childOutput("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: GIT_REF_TIMEOUT_MS,
      env: requestGitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    })).trim();
    if (sha) return sha;
  } catch (error) {
    throw new RequestExecutionContextError(
      `Unable to resolve request review commit ${ref}: ${describeGitFailure(classifyGitFailure(error, GIT_REF_TIMEOUT_MS))}`,
    );
  }
  throw new RequestExecutionContextError(`Unable to resolve request review commit ${ref}: git returned an empty value.`);
}

export async function resolveMergeBaseSha(repoRoot: string, baseSha: string, headSha: string): Promise<string> {
  try {
    const sha = (await childOutput("git", ["merge-base", baseSha, headSha], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: GIT_REF_TIMEOUT_MS,
      env: requestGitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    })).trim();
    if (sha) return sha;
  } catch (error) {
    throw new RequestExecutionContextError(
      `Unable to resolve request review merge base: ${describeGitFailure(classifyGitFailure(error, GIT_REF_TIMEOUT_MS))}`,
    );
  }
  throw new RequestExecutionContextError("Unable to resolve request review merge base: git returned an empty value.");
}

function requireValidBranch(field: "base_branch" | "head_branch", value: string | null): string {
  if (!value) {
    throw new RequestExecutionContextError(
      `Merge requests require '${field}' so the server can resolve execution context.`
    );
  }
  if (!isSafeBranchName(value)) {
    throw new RequestExecutionContextError(
      `Invalid '${field}' for merge execution context: ${value}`
    );
  }
  return value;
}

async function resolveRegisteredTargetRepo(
  db: Db,
  input: RequestMergeContextInput
): Promise<{ root: string; name: string | null; defaultBranch: string | null }> {
  const explicitTarget = input.target_repo_root?.trim() || null;
  if (explicitTarget) {
    const normalized = normalizeExistingPath(explicitTarget);
    if (!normalized) {
      throw new RequestExecutionContextError(
        `Invalid or unregistered 'target_repo_root' for merge execution context: ${explicitTarget}`
      );
    }
    const repo = findRegisteredRepo(db, normalized);
    if (!repo) {
      throw new RequestExecutionContextError(
        `Invalid or unregistered 'target_repo_root' for merge execution context: ${explicitTarget}`
      );
    }
    return repo;
  }

  const cwd = input.cwd?.trim() || null;
  if (!cwd) {
    const repo = input.repo?.trim() ? findRegisteredRepoByRef(db, input.repo.trim()) : null;
    if (repo) {
      return repo;
    }
    throw new RequestExecutionContextError(
      "Merge requests require target_repo_root, repo, or cwd; raw-route submissions must identify a registered work repo."
    );
  }

  // Issue 2205073 (review F8) — a raw/local request may identify its repository
  // only through cwd. When `git rev-parse` times out or cannot be spawned
  // (EMFILE from fd exhaustion, EAGAIN, ENOMEM), nothing was learned about this
  // path: saying it is "invalid or unregistered" sends the operator to register
  // an already-registered repo while the real cause is daemon/process health.
  const cwdProbe = (await probeRepoRootFromGitCommonDir(cwd));
  if (cwdProbe.failure && cwdProbe.failure.kind !== "exit") {
    throw new RequestExecutionContextError(
      `Unable to resolve the repository for 'cwd' ${cwd}: ${describeGitFailure(cwdProbe.failure)}`
    );
  }
  const cwdRepoRoot = cwdProbe.root;
  if (!cwdRepoRoot) {
    throw new RequestExecutionContextError(
      `Invalid or unregistered 'cwd' for merge execution context: ${cwd}`
    );
  }

  const repo = findRegisteredRepo(db, cwdRepoRoot);
  if (!repo) {
    throw new RequestExecutionContextError(
      `Invalid or unregistered 'cwd' for merge execution context: ${cwd}`
    );
  }
  return repo;
}

function findRegisteredRepoByRef(
  db: Db,
  repoRef: string
): { root: string; name: string | null; defaultBranch: string | null } | null {
  const normalizedRef = normalizeExistingPath(repoRef);
  const rows = db
    .prepare(
      "SELECT id, root, name, default_branch FROM work_repos WHERE dir_exists = 1 AND excluded = 0"
    )
    .all() as Array<{ id: string; root: string; name: string | null; default_branch: string | null }>;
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
      return {
        root: normalizedRoot,
        name: row.name ?? null,
        defaultBranch: row.default_branch ?? null,
      };
    }
  }
  return null;
}

function findRegisteredRepo(
  db: Db,
  repoRoot: string
): { root: string; name: string | null; defaultBranch: string | null } | null {
  const normalized = normalizeExistingPath(repoRoot);
  if (!normalized) {
    return null;
  }

  const exact = db
    .prepare(
      "SELECT root, name, default_branch FROM work_repos WHERE root = ? AND dir_exists = 1 AND excluded = 0 LIMIT 1"
    )
    .get(normalized) as { root: string; name: string | null; default_branch: string | null } | undefined;
  if (exact?.root) {
    return {
      root: normalized,
      name: exact.name ?? null,
      defaultBranch: exact.default_branch ?? null,
    };
  }

  const rows = db
    .prepare("SELECT root, name, default_branch FROM work_repos WHERE dir_exists = 1 AND excluded = 0")
    .all() as Array<{ root: string; name: string | null; default_branch: string | null }>;
  for (const row of rows) {
    if (normalizeExistingPath(row.root) === normalized) {
      return {
        root: normalized,
        name: row.name ?? null,
        defaultBranch: row.default_branch ?? null,
      };
    }
  }

  return null;
}

/**
 * Issue c98cd80 — the branches a merge request into this registered
 * repository may target: its project's protected branches and its checkout's
 * default branch, with that project. Null when no checkout of a project has
 * this root.
 */
export function mergeBaseBranches(db: Db, repoRoot: string): { projectId: string; protectedBranches: Set<string>; defaultBranch: string | null } | null {
  const normalized = normalizeExistingPath(repoRoot) ?? path.resolve(repoRoot);
  const rows = db.prepare("SELECT root, project_id, default_branch FROM ledger_project_checkouts").all() as Array<{ root: string; project_id: string; default_branch: string }>;
  const checkout = rows.find((row) => row.root === normalized) ?? rows.find((row) => normalizeExistingPath(row.root) === normalized);
  if (!checkout) return null;
  return { projectId: checkout.project_id, protectedBranches: protectedBranchNames(db, checkout.project_id), defaultBranch: checkout.default_branch.trim() || null };
}

/** The base a merge request names none for: the checkout's default branch, else the project's only protected branch. */
export function defaultMergeBase(db: Db, repoRoot: string): string | null {
  const bases = mergeBaseBranches(db, repoRoot);
  if (!bases) return null;
  if (bases.defaultBranch) return bases.defaultBranch;
  return bases.protectedBranches.size === 1 ? [...bases.protectedBranches][0]! : null;
}

/**
 * Issue 672154b — the target of a merge request that names none: the parent
 * branch recorded on the head branch's unresolved work units when it was cut,
 * else the repository's merge base. Units that disagree on the parent leave
 * the caller to name the target.
 */
export function defaultMergeTarget(db: Db, repoRoot: string, headBranch: string | null | undefined): string | null {
  const normalized = normalizeExistingPath(repoRoot) ?? path.resolve(repoRoot);
  const checkouts = db.prepare("SELECT root, project_id FROM ledger_project_checkouts").all() as Array<{ root: string; project_id: string }>;
  const checkout = checkouts.find((row) => row.root === normalized) ?? checkouts.find((row) => normalizeExistingPath(row.root) === normalized);
  if (checkout && headBranch) {
    const parents = new Set((db.prepare(
      "SELECT repo_id, parent_branch FROM work_units WHERE branch = ? AND resolved_at IS NULL AND parent_branch IS NOT NULL AND parent_branch <> ''",
    ).all(headBranch) as Array<{ repo_id: string; parent_branch: string }>)
      .filter((row) => { const project = resolveProjectRef(db, row.repo_id); return project.ok && project.project.id === checkout.project_id; })
      .map((row) => row.parent_branch));
    if (parents.size > 1) {
      throw new RequestExecutionContextError(`The work units on ${headBranch} record different parent branches (${[...parents].sort().join(", ")}); name the target.`);
    }
    if (parents.size === 1) return [...parents][0]!;
  }
  return defaultMergeBase(db, repoRoot);
}

/** A merge lands on a branch protected in this repository (issue 60e5e03), or on its checkout's default branch. */
function validateProtectedBaseBranch(db: Db, repo: { root: string }, baseBranch: string): void {
  if (mergeBaseBranches(db, repo.root)?.defaultBranch === baseBranch) return;
  if (branchCoverage(db, repo.root, baseBranch).kind === "unprotected") {
    throw new RequestExecutionContextError(
      `Invalid 'base_branch' for merge execution context: ${baseBranch} is neither protected nor the default branch in ${repo.root}.`
    );
  }
}

async function verifyHeadAheadOfBase(repoRoot: string, baseBranch: string, headBranch: string, baseSha: string, headSha: string): Promise<void> {
  let output: string;
  try {
    output = (await childOutput(
      "git",
      ["rev-list", "--count", `${baseSha}..${headSha}`],
      {
        cwd: repoRoot,
        encoding: "utf-8",
        timeout: 10000,
        env: requestGitEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      }
    )).trim();
  } catch (error) {
    throw new RequestExecutionContextError(
      `Unable to validate merge branch ancestry for ${headBranch} onto ${baseBranch}: ` +
        describeGitFailure(classifyGitFailure(error, 10000))
    );
  }
  const count = Number(output);
  if (!Number.isFinite(count) || count <= 0) {
    throw new RequestExecutionContextError(
      `Invalid 'head_branch' for merge execution context: ${headBranch} is not ahead of ${baseBranch}.`
    );
  }
}

async function resolveBaseBranchWorktree(repoRoot: string, baseBranch: string): Promise<string> {
  let porcelain: string;
  try {
    porcelain = (await childOutput("git", ["worktree", "list", "--porcelain"], {
      cwd: repoRoot,
      encoding: "utf-8",
      timeout: 10000,
      env: requestGitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    }));
  } catch (error) {
    // Issue 2205073 — a failed worktree listing is not evidence that the base
    // branch is unchecked-out.
    throw new RequestExecutionContextError(
      `Unable to list worktrees for ${repoRoot} while resolving base_branch '${baseBranch}': ` +
        describeGitFailure(classifyGitFailure(error, 10000))
    );
  }
  const entries = parseWorktreePorcelain(porcelain);
  const expectedBranch = `refs/heads/${baseBranch}`;
  const match = entries.find((entry) => entry.branch === expectedBranch);
  if (!match) {
    const branches = entries
      .map((entry) => entry.branch?.replace(/^refs\/heads\//, "") ?? "(detached)")
      .join(", ");
    throw new RequestExecutionContextError(
      `Merge execution context could not resolve base_branch '${baseBranch}' to a checked-out worktree for ${repoRoot}. Checked-out branches: ${branches || "(none)"}.`
    );
  }
  const normalized = normalizeExistingPath(match.worktree);
  if (!normalized) {
    throw new RequestExecutionContextError(
      `Merge execution worktree for base_branch '${baseBranch}' does not exist: ${match.worktree}`
    );
  }
  return normalized;
}

export function parseWorktreePorcelain(output: string): Array<{ worktree: string; branch: string | null }> {
  const entries: Array<{ worktree: string; branch: string | null }> = [];
  let current: { worktree: string; branch: string | null } | null = null;

  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current) {
        entries.push(current);
      }
      current = { worktree: line.slice("worktree ".length), branch: null };
      continue;
    }
    if (current && line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length);
    }
  }

  if (current) {
    entries.push(current);
  }
  return entries;
}

export function normalizeExistingPath(value: string): string | null {
  try {
    return realpathSync(path.resolve(value));
  } catch {
    return null;
  }
}
