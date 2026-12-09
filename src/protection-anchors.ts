/**
 * Issue 2ee4a7a — what a protection is anchored to. A protected branch is
 * identified by its name and its anchor: the end of its first-parent chain,
 * the first commit of its history. The signed change also records the tip, the
 * commit the branch held when the owner protected it; history at or below the
 * tip is what the owner protected. Both are read from one repository, the one
 * the owner is acting in.
 *
 * Issue 60e5e03 — whether a commit is an ancestor of another is a fact about
 * the two commits. Every Git call here, and every walk of a protected branch's
 * history elsewhere, runs with HISTORY_GIT_ENV, which switches off the three
 * files that can make Git state other parents than the commits do (replace
 * objects, grafts, a shallow file) and the fetching of missing objects.
 */
import { spawnSync } from "node:child_process";
import { observeChild } from "./child-observation.js";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";

/** Git environment under which parents are the ones the commits record. */
export const HISTORY_GIT_ENV = {
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: "/dev/null",
  GIT_SHALLOW_FILE: "",
  GIT_NO_LAZY_FETCH: "1",
} as const;

/** `base` with Git's history overrides applied. */
export function historyGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, ...HISTORY_GIT_ENV };
}

/** One Git start: its exit code and output, or why it did not finish. */
export type GitOutcome = { kind: "exit"; code: number; stdout: string } | { kind: "failed"; detail: string };
export type GitRunner = (repository: string, args: readonly string[], input?: string) => GitOutcome;

export type AsyncGitRunner = (repository: string, args: readonly string[], input?: string) => Promise<GitOutcome>;

function gitEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return historyGitEnv({ ...env, GIT_OPTIONAL_LOCKS: "0", LANG: "C", LC_ALL: "C" });
}

export const runGit: GitRunner = (repository, args, input) => {
  const result = spawnSync("git", ["-C", repository, ...args], {
    encoding: "utf8", timeout: 10_000, input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"], env: gitEnv(),
  });
  if (result.error || result.status === null) return { kind: "failed", detail: result.error?.message ?? `git exited on ${result.signal}` };
  return { kind: "exit", code: result.status, stdout: result.stdout.trim() };
};

/** `runGit` without occupying the daemon's event loop. */
export const runGitAsync: AsyncGitRunner = async (repository, args, input) => {
  const result = await observeChild("git", ["-C", repository, ...args], { encoding: "utf8", timeout: 10_000, input, env: gitEnv() });
  if (result.error || result.status === null) return { kind: "failed", detail: result.error?.message ?? `git exited on ${result.signal}` };
  return { kind: "exit", code: result.status, stdout: result.stdout.trim() };
};

/** One Git start a read asks for. */
interface GitCall {
  repository: string;
  args: readonly string[];
  input?: string;
}

/**
 * A read written once as the Git starts it asks for, each answered with its
 * outcome; `readNow` answers them in the caller's turn, `readLater` without
 * occupying the event loop.
 */
type GitRead<T> = Generator<GitCall, T, GitOutcome>;

function readNow<T>(read: GitRead<T>, run: GitRunner): T {
  let step = read.next();
  while (!step.done) step = read.next(run(step.value.repository, step.value.args, step.value.input));
  return step.value;
}

async function readLater<T>(read: GitRead<T>, run: AsyncGitRunner): Promise<T> {
  let step = read.next();
  while (!step.done) step = read.next(await run(step.value.repository, step.value.args, step.value.input));
  return step.value;
}

/**
 * The repository at `repository` as a protection rule records it: its Git
 * common directory as Git reports it, through the native realpath, so a
 * worktree or a subdirectory names its repository. Null when Git cannot say.
 */
export function repositoryIdentity(repository: string, run: GitRunner = runGit): string | null {
  return readNow(identityRead(repository), run);
}

export function repositoryIdentityAsync(repository: string, run: AsyncGitRunner = runGitAsync): Promise<string | null> {
  return readLater(identityRead(repository), run);
}

function* identityRead(repository: string): GitRead<string | null> {
  const common = yield { repository, args: ["rev-parse", "--path-format=absolute", "--git-common-dir"] };
  if (common.kind === "failed" || common.code !== 0 || !common.stdout) return null;
  try {
    return realpathSync.native(common.stdout);
  } catch {
    return null;
  }
}

/** One branch as the owner protects it. */
export interface BranchAnchor {
  anchor: string;
  tip: string;
}

export type AnchorRefusal =
  | { code: "not_a_repository"; repository: string }
  | { code: "shallow_repository"; repository: string }
  | { code: "branch_has_no_commits"; repository: string; branch: string };

export type AnchorRead = { ok: true; value: Record<string, BranchAnchor> } | { ok: false; error: AnchorRefusal };

/** Each branch's value, read from exactly `refs/heads/<branch>`: never a tag or remote ref Git would resolve the name to. */
export function readBranchValues(repository: string, branches: readonly string[], run: GitRunner = runGit): Map<string, { sha: string; type: string }> | null {
  return readNow(branchValuesRead(repository, branches), run);
}

export function readBranchValuesAsync(repository: string, branches: readonly string[], run: AsyncGitRunner = runGitAsync): Promise<Map<string, { sha: string; type: string }> | null> {
  return readLater(branchValuesRead(repository, branches), run);
}

function* branchValuesRead(repository: string, branches: readonly string[]): GitRead<Map<string, { sha: string; type: string }> | null> {
  const refs = branches.map((branch) => `refs/heads/${branch}`);
  const listed = yield { repository, args: ["for-each-ref", "--format=%(objectname) %(objecttype) %(refname)", ...refs] };
  if (listed.kind === "failed" || listed.code !== 0) return null;
  const values = new Map<string, { sha: string; type: string }>();
  for (const line of listed.stdout.split("\n")) {
    const [sha, type, ref] = line.split(" ");
    if (sha && type && ref && refs.includes(ref)) values.set(ref.slice("refs/heads/".length), { sha, type });
  }
  return values;
}

/** The anchor and tip of each branch in the repository at `repository`. */
export function readBranchAnchors(repository: string, branches: readonly string[], run: GitRunner = runGit): AnchorRead {
  return readNow(branchAnchorsRead(repository, branches), run);
}

export function readBranchAnchorsAsync(repository: string, branches: readonly string[], run: AsyncGitRunner = runGitAsync): Promise<AnchorRead> {
  return readLater(branchAnchorsRead(repository, branches), run);
}

function* branchAnchorsRead(repository: string, branches: readonly string[]): GitRead<AnchorRead> {
  const values = yield* branchValuesRead(repository, branches);
  if (!values) return { ok: false, error: { code: "not_a_repository", repository } };
  const anchors: Record<string, BranchAnchor> = {};
  for (const branch of branches) {
    const value = values.get(branch);
    if (value?.type !== "commit") return { ok: false, error: { code: "branch_has_no_commits", repository, branch } };
    // The commit-graph is a fourth place that states parents.
    const root = yield { repository, args: ["-c", "core.commitGraph=false", "rev-list", "--first-parent", "--max-parents=0", value.sha] };
    if (root.kind === "failed") return { ok: false, error: { code: "not_a_repository", repository } };
    // The walk met a commit this repository does not hold.
    if (root.code !== 0) return { ok: false, error: { code: "shallow_repository", repository } };
    if (!root.stdout || root.stdout.includes("\n")) throw new Error(`git rev-list found no single first-parent root for ${value.sha} in ${repository}`);
    anchors[branch] = { anchor: root.stdout, tip: value.sha };
  }
  return { ok: true, value: anchors };
}

export function describeAnchorRefusal(refusal: AnchorRefusal): string {
  switch (refusal.code) {
    case "not_a_repository": return `${refusal.repository} could not be read as a Git repository.`;
    case "shallow_repository": return `${refusal.repository} does not hold the whole history of the branch; fetch it in full and try again.`;
    case "branch_has_no_commits": return `${refusal.branch} has no commits in ${refusal.repository}; a branch is protected from its first commit.`;
  }
}

interface Reader {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

/** One signed rule for a branch name: the branch is protected wherever its history contains the anchor. */
export interface ProtectionRule {
  project_id: string;
  anchor: string;
  tip: string | null;
  created_at: number;
}

/**
 * Issue 60e5e03 — whether a branch of one repository is protected.
 *
 * - protected: a rule's anchor is an ancestor of the branch's value.
 * - not_confirmed, when it is not protected and: the repository cannot be
 *   read (`unreadable`); the walk met a commit the repository lacks, or no
 *   anchor is present and the repository is shallow (`incomplete_history`);
 *   or a rule row for the branch's name carries this repository, the one its
 *   signed change was read from (`listed`). A merge treats it as protected.
 * - unprotected: otherwise.
 */
export type BranchCoverage =
  | { kind: "protected"; rules: ProtectionRule[] }
  | { kind: "not_confirmed"; reason: "unreadable" | "incomplete_history" | "listed" }
  | { kind: "unprotected" };

type Ancestry = "yes" | "no" | "incomplete" | "unreadable";

/** Anchor-in-history answers that were yes; a commit's parents never change, so they stay yes. */
const contained = new Set<string>();

function* ancestry(repository: string, anchor: string, sha: string): GitRead<Ancestry> {
  const key = `${anchor} ${sha}`;
  if (contained.has(key)) return "yes";
  function* ask(args: readonly string[]): GitRead<Ancestry> {
    const outcome = yield { repository, args: [...args, "merge-base", "--is-ancestor", anchor, sha] };
    if (outcome.kind === "failed") return "unreadable";
    return outcome.code === 0 ? "yes" : outcome.code === 1 ? "no" : "incomplete";
  }
  let answer = yield* ask([]);
  // A "no" is believed only when the commits themselves say so, without the commit-graph.
  if (answer === "no") answer = yield* ask(["-c", "core.commitGraph=false"]);
  if (answer === "yes") {
    if (contained.size >= 4096) contained.clear();
    contained.add(key);
  }
  return answer;
}

export function branchCoverage(db: Reader, repository: string, branch: string, run: GitRunner = runGit): BranchCoverage {
  return readNow(coverageRead(db, repository, branch), run);
}

/** `branchCoverage` without occupying the daemon's event loop while Git runs. */
export function branchCoverageAsync(db: Reader, repository: string, branch: string, run: AsyncGitRunner = runGitAsync): Promise<BranchCoverage> {
  return readLater(coverageRead(db, repository, branch), run);
}

function* coverageRead(db: Reader, repository: string, branch: string): GitRead<BranchCoverage> {
  const rules = (db.prepare(`SELECT project_id, anchor_sha AS anchor, protected_tip_sha AS tip, created_at
    FROM project_protected_branches WHERE branch = ? AND anchor_sha IS NOT NULL ORDER BY project_id, anchor_sha`)
    .all(branch) as ProtectionRule[]);
  const unreadable: BranchCoverage = { kind: "not_confirmed", reason: "unreadable" };
  let identity: string | null | undefined;
  function* here(): GitRead<string | null> {
    if (identity === undefined) identity = yield* identityRead(repository);
    return identity;
  }
  // A branch is listed in the repositories its rule rows carry; a repository Git cannot name is not confirmed.
  const listedIn = (id: string) => db.prepare("SELECT 1 FROM project_protected_branches WHERE branch = ? AND repository = ? LIMIT 1").all(branch, id).length > 0;
  function* otherwise(): GitRead<BranchCoverage> {
    if (db.prepare("SELECT 1 FROM project_protected_branches WHERE branch = ? AND repository IS NOT NULL LIMIT 1").all(branch).length === 0) return { kind: "unprotected" };
    const id = yield* here();
    if (id === null) return unreadable;
    return listedIn(id) ? { kind: "not_confirmed", reason: "listed" } : { kind: "unprotected" };
  }
  if (rules.length === 0) return yield* otherwise();
  const anchors = [...new Set(rules.map((rule) => rule.anchor))];
  const objects = yield { repository, args: ["cat-file", "--batch-check=%(objecttype)"], input: anchors.join("\n") + "\n" };
  if (objects.kind === "failed" || objects.code !== 0) return unreadable;
  const types = objects.stdout.split("\n");
  const present = anchors.filter((_, index) => types[index] === "commit");
  if (present.length === 0) {
    const id = yield* here();
    if (id === null) return unreadable;
    if (listedIn(id)) return { kind: "not_confirmed", reason: "listed" };
    return isShallow(id) ? { kind: "not_confirmed", reason: "incomplete_history" } : { kind: "unprotected" };
  }
  const values = yield* branchValuesRead(repository, [branch]);
  if (!values) return unreadable;
  const value = values.get(branch);
  if (!value) return yield* otherwise();
  const answers = new Map<string, Ancestry>();
  for (const anchor of present) answers.set(anchor, yield* ancestry(repository, anchor, value.sha));
  const covering = present.filter((anchor) => answers.get(anchor) === "yes");
  if (covering.length) return { kind: "protected", rules: rules.filter((rule) => covering.includes(rule.anchor)) };
  const seen = [...answers.values()];
  if (seen.includes("unreadable")) return unreadable;
  if (seen.includes("incomplete")) return { kind: "not_confirmed", reason: "incomplete_history" };
  return yield* otherwise();
}

function isShallow(commonDir: string): boolean {
  return (statSync(path.join(commonDir, "shallow"), { throwIfNoEntry: false })?.size ?? 0) > 0;
}
