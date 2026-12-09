/**
 * Shared fixtures for the request-queue test files (issue 9e40a31).
 *
 * `test/request-queue.test.ts` was one 6,122-line file holding 139 uniformly
 * expensive tests. Vitest parallelises across files, never within one, so that
 * file alone was 98.9% of the default gate's wall clock. It is now eight files
 * that share this module.
 *
 * Two costs are memoised per worker process:
 *
 * - The pristine Git repository. `createRequestCheckRepo()` used to run six git
 *   subprocesses per call, 83 times per run. It now copies one immutable
 *   template built once. The copy boundary is exactly the state after the
 *   initial commit: index and worktree agree, no signing key has been written,
 *   no hook installed, no ref rewritten and no linked worktree registered.
 *   Everything after that point is a clone-local mutation and must never reach
 *   the template.
 * - The migrated SQLite schema, through `ledger-fixtures.ts`, which migrates
 *   once per test process and hands out deserialised copies.
 *
 * Git configuration is isolated here rather than inherited. The previous
 * wrapper stripped only `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`, so a developer's
 * `core.hooksPath`, `init.templateDir` or signing defaults reached the fixture
 * and could change what these tests were actually exercising.
 */
import { deflateSync, inflateSync } from "node:zlib";
import SqliteDatabase from "../../src/sqlite.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acceptedReleaseReceiptFixture } from './accepted-release-fixture.js';
import { bindAcceptedRelease } from '../../src/accepted-release-selection.js';
import { afterAll, afterEach, expect, vi } from "vitest";
import { assessServiceObservation, serviceInstallationContext, type inspectServiceDefinitions } from "../../scripts/service-definitions.mjs";

import { RequestHookManager } from "../../src/request-hooks.js";
import { RequestQueue } from "../../src/request-queue.js";
import { repositoryIdentity } from "../../src/protection-anchors.js";
import type { SseEvent } from "../../src/contracts.js";
import type { Db } from "../../src/db.js";
import {
  createLedgerIssue as createSharedLedgerIssue,
  createLedgerProject as createSharedLedgerProject,
  createMigratedDb as createSharedMigratedDb,
  SYSTEM_ACTOR,
} from "./ledger-fixtures.js";
import { LedgerStore } from "../../src/ledger/store.js";
import { addOrUpdateCheckout, addProject, resolveProjectRef } from "../../src/ledger/project-registry.js";
import {
  addCredential,
  addEnclaveApprovalKey,
  getOperator,
  listCredentials,
} from "../../src/users/store.js";
import { waitUntil } from "./wait-until.js";
import { configureFixtureGit } from "./fixture-git-config.js";
import { approveAsFixtureOperator, fixtureOperatorSigning, installFixtureApprovalKey } from "./operator-signing-fixtures.js";

// --- temp-path custody -----------------------------------------------------
//
// Every path this module creates is tracked. Per-test paths are removed in
// `afterEach` and templates in `afterAll`, so a test that throws before its own
// `finally` cannot leak a repository, database, key, hook or linked worktree
// into the next test or past the end of the file. Individual tests keep their
// own `finally { fs.rmSync(repo) }` blocks; this is the backstop, and removal
// is idempotent.

const perTestPaths = new Set<string>();
const templatePaths = new Set<string>();

function removePath(target: string): void {
  fs.rmSync(target, { recursive: true, force: true });
}

/** Register a path for removal after the current test. */
export function trackTempPath(target: string): string {
  perTestPaths.add(target);
  return target;
}

/**
 * A unique path that is guaranteed not to exist, inside a tracked temporary
 * parent directory.
 *
 * Three cases used to derive such a path from `Date.now()` or from a fixed
 * constant. That was invisible while the file ran serially and is a collision
 * the moment two of them run in different forks in the same millisecond — the
 * same class of latent defect the `cli-instance-preflight` fix uncovered. A
 * timestamp is not a uniqueness primitive.
 *
 * The path must not exist, not merely be unique: `git worktree add` and
 * `fs.symlinkSync` both refuse an occupied destination, and the ENOENT
 * preflight case is only meaningful while nothing is there. So the parent is
 * created and tracked, and the returned child inside it is left absent.
 */
export function uniqueMissingPath(prefix: string): string {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  trackTempPath(parent);
  return path.join(parent, prefix);
}

/** Paths the fixture is currently holding — used by the isolation contract. */
export function trackedTempPaths(): { perTest: string[]; templates: string[] } {
  return { perTest: [...perTestPaths], templates: [...templatePaths] };
}

afterEach(() => {
  for (const target of perTestPaths) removePath(target);
  perTestPaths.clear();
});

afterAll(() => {
  for (const target of perTestPaths) removePath(target);
  perTestPaths.clear();
  // Before removal, while the bytes still exist to be compared.
  verifyTemplateIntegrity();
  for (const target of templatePaths) removePath(target);
  templatePaths.clear();
  pristineRepoTemplate = null;
  pristineRepoDigest = null;
  emptyGitTemplateDir = null;
});

// --- git -------------------------------------------------------------------

/**
 * An empty `--template` directory. Without it `git init` copies whatever
 * `init.templateDir` points at, plus Git's own sample hooks; with it the
 * template repository is both machine-independent and smaller to copy.
 *
 * `hooks/` and `info/` are present but empty. `git init` creates only what the
 * template contains, and a genuinely empty template therefore produces a
 * repository with no `.git/hooks` directory at all — which breaks the tests
 * that install a native hook by writing straight into it.
 */
let emptyGitTemplateDir: string | null = null;

function gitTemplateDir(): string {
  if (emptyGitTemplateDir) return emptyGitTemplateDir;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-git-template-"));
  fs.mkdirSync(path.join(dir, "hooks"));
  fs.mkdirSync(path.join(dir, "info"));
  templatePaths.add(dir);
  emptyGitTemplateDir = dir;
  return dir;
}

export function git(cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): string {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: "0",
    // Ambient configuration is not part of what these tests assert. Read
    // neither the system file nor the user's global file.
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_TERMINAL_PROMPT: "0",
    ...extraEnv,
  };
  delete env.GIT_CONFIG_COUNT;
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) delete env[key];
  }
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env,
  }).trim();
}

export function writeFile(repo: string, relativePath: string, content: string): void {
  const fullPath = path.join(repo, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf8");
}

/**
 * The exact construction the tests used before memoisation, run once. Kept as
 * its own function so the template is provably the same repository shape the
 * per-test copies used to be built from.
 */
function buildPristineRepo(destination: string): void {
  git(destination, ["init", "-b", "main", `--template=${gitTemplateDir()}`]);
  configureFixtureGit(destination, "Mandible Test", "mandible-test@localhost");
  writeFile(destination, "shared.txt", "base\n");
  git(destination, ["add", "."]);
  git(destination, ["commit", "-m", "init"]);
}

/**
 * The template must be copyable to any path. Anything that pins a repository
 * to its location — an absolute `core.worktree`, an object alternate, a linked
 * worktree's administrative record — would survive the copy and point at the
 * template.
 */
function assertRelocatable(repo: string): void {
  expect(git(repo, ["status", "--porcelain"])).toBe("");
  expect(git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
  // Read the config file rather than `git config --get`: a missing key exits
  // non-zero, and an assertion helper must not depend on a thrown subprocess.
  const localConfig = fs.readFileSync(path.join(repo, ".git", "config"), "utf8");
  expect(localConfig).not.toMatch(/^\s*worktree\s*=/m);
  expect(fs.existsSync(path.join(repo, ".git", "objects", "info", "alternates"))).toBe(false);
  expect(fs.existsSync(path.join(repo, ".git", "worktrees"))).toBe(false);
  expect(fs.existsSync(path.join(repo, ".git", "commondir"))).toBe(false);
  const hooks = path.join(repo, ".git", "hooks");
  const installedHooks = fs.existsSync(hooks)
    ? fs.readdirSync(hooks).filter((entry) => !entry.endsWith(".sample"))
    : [];
  expect(installedHooks).toEqual([]);
}

/**
 * Content digest of a directory tree: every path, and every file's bytes or
 * link target, in a stable order.
 *
 * The review asked for the template to be checksummed before and after each
 * use. That is the right property and the wrong place to check it: 83 copies
 * per file, each preceded and followed by a full tree hash, reinstates a large
 * share of the subprocess cost the memoisation just removed. The property —
 * the template is never mutated — is instead verified once per file in
 * `afterAll`, and explicitly by the fixture-isolation contract, which is where
 * a mutation would actually be introduced.
 */
function treeDigest(dir: string): string {
  const hash = createHash("sha256");
  const walk = (relative: string): void => {
    const entries = fs
      .readdirSync(path.join(dir, relative), { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const child = path.join(relative, entry.name);
      hash.update(child).update("\0");
      if (entry.isSymbolicLink()) hash.update(fs.readlinkSync(path.join(dir, child)));
      else if (entry.isDirectory()) walk(child);
      else hash.update(fs.readFileSync(path.join(dir, child)));
    }
  };
  walk(".");
  return hash.digest("hex");
}

let pristineRepoTemplate: string | null = null;
let pristineRepoDigest: string | null = null;

function pristineRepo(): string {
  if (pristineRepoTemplate) return pristineRepoTemplate;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-request-template-"));
  templatePaths.add(dir);
  buildPristineRepo(dir);
  assertRelocatable(dir);
  pristineRepoDigest = treeDigest(dir);
  pristineRepoTemplate = dir;
  return dir;
}

/**
 * The template is handed to `fs.cpSync` as a source and to nothing else. If its
 * bytes ever differ from the moment it was frozen, some test reached through a
 * copy and mutated the original, and every later copy in that file was silently
 * wrong. No-op when the file never built a template.
 */
export function verifyTemplateIntegrity(): void {
  if (!pristineRepoTemplate || !pristineRepoDigest) return;
  expect(treeDigest(pristineRepoTemplate)).toBe(pristineRepoDigest);
}

/**
 * A private, complete, writable copy of the pristine repository. Callers may
 * mutate it however they like — the template is never handed out and never
 * mutated.
 */
/** A private copy of the fixture repository, at its real path as Git and the registry record it. */
export function createRequestCheckRepo(): string {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mandible-request-check-")));
  fs.cpSync(pristineRepo(), repo, { recursive: true });
  return trackTempPath(repo);
}

/** Change a private loose object's bytes without renaming its content-addressed path. */
export function tamperLooseGitObject(repo: string, oid: string, edit: (object: Buffer) => void): () => void {
  const filename = path.join(repo, ".git", "objects", oid.slice(0, 2), oid.slice(2));
  const original = fs.readFileSync(filename);
  const mode = fs.statSync(filename).mode & 0o777;
  const replace = (bytes: Buffer) => {
    fs.rmSync(filename, { force: true });
    fs.writeFileSync(filename, bytes, { mode });
  };
  const object = inflateSync(original);
  edit(object);
  replace(deflateSync(object));
  return () => replace(original);
}

export function commitOnBranch(repo: string, branch: string, changes: Record<string, string>): void {
  git(repo, ["checkout", "-b", branch, "main"]);
  for (const [file, content] of Object.entries(changes)) {
    writeFile(repo, file, content);
  }
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", branch]);
  git(repo, ["checkout", "main"]);
}

export interface SubmoduleBump { path: string; base: string; bumped: string; worktree: string }

/**
 * Add submodule `vendor/sub` on main, initialized in the root checkout, then
 * point `branch` (reset to main) in a linked worktree at a submodule commit
 * that exists only in that worktree's submodule.
 */
export function commitSubmoduleBumpOnBranch(repo: string, branch: string): SubmoduleBump {
  const g = (cwd: string, args: string[]) => git(cwd, ["-c", "user.name=Mandible Test", "-c", "user.email=mandible-test@localhost",
    "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always", ...args]);
  const origin = path.join(repo, ".git", "submodule-origin");
  fs.mkdirSync(origin);
  g(origin, ["init", "-q", "-b", "main"]);
  writeFile(origin, "sub.txt", "base\n");
  g(origin, ["add", "."]);
  g(origin, ["commit", "-q", "-m", "sub base"]);
  const base = g(origin, ["rev-parse", "HEAD"]);
  g(repo, ["submodule", "add", "-q", origin, "vendor/sub"]);
  g(repo, ["commit", "-q", "-m", "add submodule"]);
  const worktree = trackTempPath(fs.mkdtempSync(path.join(os.tmpdir(), "mandible-submodule-head-")));
  fs.rmSync(worktree, { recursive: true });
  g(repo, ["worktree", "add", "-q", "-B", branch, worktree, "main"]);
  g(worktree, ["submodule", "update", "-q", "--init"]);
  const sub = path.join(worktree, "vendor", "sub");
  writeFile(sub, "sub.txt", "bumped\n");
  g(sub, ["commit", "-q", "-am", "sub bump"]);
  const bumped = g(sub, ["rev-parse", "HEAD"]);
  g(worktree, ["add", "vendor/sub"]);
  g(worktree, ["commit", "-q", "-m", `${branch} moves vendor/sub`]);
  return { path: "vendor/sub", base, bumped, worktree };
}

// --- databases -------------------------------------------------------------

export function createMigratedDb(): Db {
  return createSharedMigratedDb({
    operator: { slug: "request-test-operator", display_name: "Request Test Operator" },
    now: 1,
  });
}

/** The repository's project, registered at its real path so it is the project of the checkout merges run in. */
export function createLedgerProject(db: Db, root: string) {
  fs.mkdirSync(root, { recursive: true });
  const real = fs.realpathSync(root);
  const project = createSharedLedgerProject(db, real, { defaultBranch: "main", remoteUrl: "" });
  registerFixtureCheckout(db, real);
  return project;
}

/** A delivery issue whose work is done, so the merge that lands it closes it by default. */
export function createLedgerIssue(
  db: Db,
  projectId: string,
  shortId: string,
  title = `Issue ${shortId}`,
) {
  const issue = createSharedLedgerIssue(db, {
    project_id: projectId,
    title,
    kind: "feature",
    source: "mandible",
    aliases: [{ alias_kind: "git_bug_short", alias: shortId, source: "mandible", is_primary: true }],
  });
  return new LedgerStore(db).setWorkerStatus(issue.id, "done", SYSTEM_ACTOR);
}

export function createQueue(options: ConstructorParameters<typeof RequestQueue>[0] = {}) {
  const db = createMigratedDb();
  return new RequestQueue({ db, ...options });
}

export function registerWorkRepo(
  db: InstanceType<typeof SqliteDatabase>,
  repoRoot: string,
  defaultBranch = "main",
): void {
  db.prepare(
    `INSERT OR REPLACE INTO work_repos (id, root, name, default_branch, dir_exists, excluded)
     VALUES (?, ?, ?, ?, 1, 0)`
  ).run(path.basename(repoRoot), fs.realpathSync(repoRoot), path.basename(repoRoot), defaultBranch);
  registerFixtureCheckout(db, repoRoot, defaultBranch);
}

/** The repository's project checkout, named for its directory as a request's `repo` names it, whose project protects its default branch. */
export function registerFixtureCheckout(db: Db, repoRoot: string, defaultBranch = "main"): void {
  const root = fs.realpathSync(repoRoot);
  let existing = db.prepare("SELECT project_id FROM ledger_project_checkouts WHERE root = ?").get(root) as { project_id: string } | undefined;
  if (existing) {
    db.prepare("UPDATE ledger_project_checkouts SET default_branch = ? WHERE root = ?").run(defaultBranch, root);
  } else {
    const key = `fixture-${createHash("sha256").update(root).digest("hex").slice(0, 12)}`;
    if (!resolveProjectRef(db, key).ok) addProject(db, { project_key: key });
    existing = { project_id: addOrUpdateCheckout(db, key, { root, name: path.basename(root), default_branch: defaultBranch }).checkout.project_id };
  }
  protectFixtureBranch(db, existing.project_id, root, defaultBranch);
}

/**
 * Protect `branch` for `projectId`, anchored at the first commit of its history
 * in `repoRoot` as the signed change records it. A branch with no commits gets
 * an unanchored rule, which covers nothing, as the migration leaves one.
 */
export function protectFixtureBranch(db: Db, projectId: string, repoRoot: string, branch: string): void {
  const root = spawnSync("git", ["-C", repoRoot, "rev-list", "--first-parent", "--max-parents=0", `refs/heads/${branch}`], { encoding: "utf8" });
  const anchor = root.status === 0 ? root.stdout.trim() : null;
  db.prepare("INSERT OR IGNORE INTO project_protected_branches (project_id, branch, anchor_sha, repository, created_at) VALUES (?, ?, ?, ?, 0)")
    .run(projectId, branch, anchor || null, repositoryIdentity(repoRoot));
}

// --- users, credentials, evidence -----------------------------------------

export function executionEvidenceChain(
  db: InstanceType<typeof SqliteDatabase>,
  executionEvidenceId: string,
): {
  signature: { evidence_method: string; credential_id: string | null; details_json: string };
  authorization: { evidence_method: string; details_json: string };
} {
  const signature = db.prepare(
    "SELECT evidence_method, credential_id, details_json FROM attribution_evidence WHERE id = ?",
  ).get(executionEvidenceId) as {
    evidence_method: string;
    credential_id: string | null;
    details_json: string;
  };
  const authorizationId = JSON.parse(signature.details_json).authorization_evidence_id as string;
  const authorization = db.prepare(
    "SELECT evidence_method, details_json FROM attribution_evidence WHERE id = ?",
  ).get(authorizationId) as {
    evidence_method: string;
    details_json: string;
  };
  return { signature, authorization };
}

/**
 * Configures the repository's git signer. An `ssh_key` is the operator's
 * enrolled approval key, signed with by the software signer; one database has
 * one, shared by every repository it configures. The key lives in private Git
 * metadata so branch switches and broad fixture staging cannot delete or
 * commit its bytes.
 */
export function configureSigningCredential(
  db: InstanceType<typeof SqliteDatabase>,
  repo: string,
): { credentialId: string; keyPath: string; operatorId: string } {
  const keyPath = path.join(git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), "mandible-test-signing-key");
  const operator = getOperator(db)!;
  // One operator has one approval key: further repositories sign with the same key.
  const enrolled = listCredentials(db, operator.id).find((credential) => credential.custody === "enclave" && credential.status === "active");
  if (enrolled) {
    fs.copyFileSync(fixtureOperatorSigning(db).keyPath(enrolled.fingerprint), keyPath);
    fs.chmodSync(keyPath, 0o600);
    fs.writeFileSync(`${keyPath}.pub`, `${enrolled.public_material}\n`);
    git(repo, ["config", "gpg.format", "ssh"]);
    git(repo, ["config", "user.signingkey", keyPath]);
    return { credentialId: enrolled.id, keyPath, operatorId: operator.id };
  }
  execFileSync("ssh-keygen", ["-q", "-t", "ecdsa", "-b", "256", "-N", "", "-f", keyPath]);
  const publicMaterial = fs.readFileSync(`${keyPath}.pub`, "utf8").trim();
  const fingerprint = execFileSync("ssh-keygen", ["-lf", `${keyPath}.pub`, "-E", "sha256"], {
    encoding: "utf8",
  }).trim().split(/\s+/)[1]!;
  // The test key is both the enrolled approval key and the repo's git signer.
  const credential = addEnclaveApprovalKey(db, operator.id, { fingerprint, public_material: publicMaterial });
  // The enrollment record an approval key has; review submissions verify against it.
  db.prepare(`INSERT INTO operator_trust_changes (id, operator_user_id, kind, authorization, statement, signatures_json, created_at)
    VALUES (?, ?, 'approval_key_enrollment', 'bootstrap', '{}', ?, ?)`)
    .run(randomUUID(), operator.id, JSON.stringify([{ credential_id: credential.id, role: "new_key", signature: "" }]), Date.now());
  installFixtureApprovalKey(db, fingerprint, keyPath);
  git(repo, ["config", "gpg.format", "ssh"]);
  git(repo, ["config", "user.signingkey", keyPath]);
  return { credentialId: credential.id, keyPath, operatorId: operator.id };
}

// --- authorized-merge provenance -------------------------------------------

// Issue 08a5f04 (review F1) — helpers that advance main through a *genuine*
// authorized queue merge: a signed merge commit recorded by a successfully
// completed request (MANDIBLE_MERGE_RESULT marker + reviewed
// merge_head_sha), which is exactly what base-transition provenance
// verification demands. Requires configureSigningCredential on the repo first.
export function insertSiblingMergeRequest(
  db: InstanceType<typeof SqliteDatabase>,
  repo: string,
  requestId: string,
  sourceBranch: string,
  status: "executing" | "completed" = "executing",
): void {
  const now = 100;
  // Review F1 — recorded queue merges qualify as provenance only when their
  // signature verifies against the approving user's credentials, so the
  // fixture rows carry the operator (whose key configureSigningCredential
  // registered and configured for signing) as approver.
  const approverUserId = getOperator(db)?.id ?? null;
  db.prepare(
    `INSERT INTO requests (
      id, session_id, type, command, title, cwd, repo, base_branch, head_branch,
      merge_head_sha, status, created_at, updated_at, expires_at, output, execution_mode,
      files_changed, additions, deletions, approved_by_user_id
    ) VALUES (?, NULL, 'merge', ?, ?, ?, ?, 'main', ?, ?, ?, ?, ?, ?, '', 'daemon', 0, 0, 0, ?)`
  ).run(
    requestId,
    `mandible auth merge ${sourceBranch} --into main`,
    `Merge ${sourceBranch}`,
    repo,
    path.basename(repo),
    sourceBranch,
    git(repo, ["rev-parse", sourceBranch]),
    status,
    now,
    now,
    now + 100_000,
    approverUserId,
  );
}

export function signedMergeIntoMain(repo: string, sourceBranch: string): string {
  git(repo, ["checkout", "main"]);
  git(repo, ["merge", "--no-ff", "--no-edit", "-S", sourceBranch]);
  return git(repo, ["rev-parse", "main"]);
}

export function mergeResultOutput(mergeSha: string): string {
  return `MANDIBLE_MERGE_RESULT {"merge_sha":"${mergeSha}"}\n`;
}

// Authorized base advance recorded directly as a finalized completed request
// (no live finalizer involvement) — for approve-time recompute tests.
export function advanceMainViaAuthorizedMerge(
  db: InstanceType<typeof SqliteDatabase>,
  repo: string,
  sourceBranch: string,
  requestId: string,
): string {
  insertSiblingMergeRequest(db, repo, requestId, sourceBranch, "completed");
  const mergeSha = signedMergeIntoMain(repo, sourceBranch);
  const now = 100;
  db.prepare(
    "UPDATE requests SET exit_code = 0, resolved_at = ?, merge_finalized_at = ?, output = ? WHERE id = ?",
  ).run(now, now, mergeResultOutput(mergeSha), requestId);
  return mergeSha;
}

/**
 * A base advance recorded as a completed merge that needed no approval
 * (issue 672154b): an unsigned commit of the admitted candidate's tree,
 * parents and message. `message` overrides the commit's message only, to
 * model a commit that is not the admitted candidate.
 */
export function advanceMainViaUngatedMerge(
  db: InstanceType<typeof SqliteDatabase>,
  repo: string,
  sourceBranch: string,
  requestId: string,
  message?: string,
): string {
  insertSiblingMergeRequest(db, repo, requestId, sourceBranch, "completed");
  git(repo, ["checkout", "main"]);
  const base = git(repo, ["rev-parse", "main"]);
  const head = git(repo, ["rev-parse", sourceBranch]);
  const tree = git(repo, ["merge-tree", "--write-tree", base, head]);
  const admitted = `Merge ${sourceBranch}`;
  const mergeSha = git(repo, ["-c", "commit.gpgsign=false", "commit-tree", tree, "-p", base, "-p", head, "-m", message ?? admitted]);
  git(repo, ["merge", "--ff-only", mergeSha]);
  db.prepare(
    `UPDATE requests SET approval_required = 0, approved_by_user_id = NULL, requested_by_user_id = ?, commit_message = ?,
       merge_preflight_base_sha = ?, merge_candidate_tree_sha = ?, exit_code = 0, resolved_at = 100, merge_finalized_at = 100, output = ?
     WHERE id = ?`,
  ).run(getOperator(db)?.id ?? null, `${admitted}\n`, base, tree, mergeResultOutput(mergeSha), requestId);
  return mergeSha;
}

// --- sessions and work units -----------------------------------------------

/** Model an installed service state without inspecting the host's launchd jobs. */
export function createServiceDefinitionInspector() {
  const context = serviceInstallationContext();
  const record = { Label: context.backendLabel, ProgramArguments: ['/runtime/bun', `${context.runtimeDir}/production-runner.mjs`, 'run'],
    EnvironmentVariables: { MANDIBLE_HOME: context.home }, WorkingDirectory: context.runtimeDir,
    StandardOutPath: '/logs/backend.out', StandardErrorPath: '/logs/backend.err', KeepAlive: true };
  const backend = assessServiceObservation(context, 'backend', [], { loaded: true, pid: 42, argv: record.ProgramArguments,
    environment: record.EnvironmentVariables, workingDirectory: record.WorkingDirectory,
    stdoutPath: record.StandardOutPath, stderrPath: record.StandardErrorPath, keepAlive: true });
  if (!backend.ok) throw new Error(backend.refusal.message);
  return vi.fn<typeof inspectServiceDefinitions>().mockResolvedValue({ ok: true, observations: [backend.observation] });
}

export function createInstalledServiceHookManager(db: Db, options: ConstructorParameters<typeof RequestHookManager>[1] = {}): RequestHookManager {
  return new RequestHookManager(db, { serviceDefinitionInspector: createServiceDefinitionInspector(), ...options });
}

export async function waitForStatus(queue: RequestQueue, id: string, status: string) {
  return waitUntil(async () => {
    const request = (await queue.getRequest(id));
    return request?.status === status ? request : undefined;
  }, `request ${id} to reach status ${status}`, 20);
}

/** Observe Stage 2 completion without waiting for hooks, restart, or Stage 3. */
export async function awaitFixtureResolution<T>(queue: RequestQueue, id: string, operation: () => Promise<T>): Promise<T> {
  const internal = queue as unknown as { broadcast: (event: SseEvent) => void };
  const broadcast = internal.broadcast;
  let resolved = false;
  internal.broadcast = event => {
    broadcast(event);
    if (event.event === "request:resolved" && (event.data as { request_id?: string }).request_id === id) resolved = true;
  };
  try {
    const result = await operation();
    await waitUntil(() => resolved, `request ${id} to emit request:resolved`);
    return result;
  } finally { internal.broadcast = broadcast; }
}

export function insertMandibleSession(
  db: InstanceType<typeof SqliteDatabase>,
  id: string,
  status: string,
): void {
  db.prepare(
    "INSERT INTO sessions (id, app, status, created_at, updated_at) VALUES (?, 'codex', ?, datetime('now'), datetime('now'))",
  ).run(id, status);
}

export function insertConsoleSession(
  db: InstanceType<typeof SqliteDatabase>,
  input: {
    id: string;
    providerSessionId: string;
    mandibleSessionId?: string | null;
    status?: string;
  },
): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO console_sessions (
      id, label, command, args_json, provider_session_id, cwd, env_json, cols, rows,
      status, auto_restart, is_operator, interaction_mode, created_at, updated_at,
      backend_type, allowed_tools, mandible_session_id, resume_at_message
    ) VALUES (?, ?, 'codex', '[]', ?, NULL, '{}', 120, 30,
      ?, 0, 0, 'both', ?, ?, 'spawn', NULL, ?, NULL)`,
  ).run(
    input.id,
    input.id,
    input.providerSessionId,
    input.status ?? "stopped",
    now,
    now,
    input.mandibleSessionId ?? null,
  );
}

export function insertWorkUnit(
  db: InstanceType<typeof SqliteDatabase>,
  input: {
    id: string;
    issueShortId: string;
    ledgerIssueId: string;
    repoId: string;
    assignedSessionId: string;
    requestId: string;
  },
): void {
  db.prepare(
    `INSERT INTO work_units (
      id, issue_id, ledger_issue_id, repo_id, branch, kind, state, assigned_session_id,
      created_at, request_id
    ) VALUES (?, ?, ?, ?, 'feature/archive-worker', 'solo', 'committed', ?, ?, ?)`,
  ).run(
    input.id,
    input.issueShortId,
    input.ledgerIssueId,
    input.repoId,
    input.assignedSessionId,
    Date.now(),
    input.requestId,
  );
}

/**
 * Issue a09b4d2 — record that the request's current exact candidate passed
 * acceptance. Tests about later delivery stages state this precondition; the
 * acceptance gate itself is covered by test/runtime-self-update-gates.test.ts.
 */
export function recordPassingCandidateAcceptance(db: Db, requestId: string, selectPackage = false): void {
  const request = db.prepare("SELECT * FROM requests WHERE id = ?").get(requestId) as Record<string, string | null>;
  if (!request.merge_candidate_tree_sha || !request.merge_candidate_pin_sha || !request.merge_head_sha) return;
  const base = request.merge_preflight_base_sha ?? git(request.cwd!, ["rev-parse", request.base_branch!]);
  const id = randomUUID();
  const reference = selectPackage ? acceptedReleaseReceiptFixture(path.join(request.cwd!, '.git', 'accepted-fixture'),
    { pin_sha: request.merge_candidate_pin_sha, tree_sha: request.merge_candidate_tree_sha, base_sha: base, head_sha: request.merge_head_sha },
    { record_id: id, request_id: requestId }, request.custody_work_unit_id ?? 'fixture') : null;
  db.prepare(`INSERT INTO request_candidate_acceptances (id, request_id, pin_sha, tree_sha, base_sha, head_sha, status, started_at, finished_at, result_json)
    VALUES (?, ?, ?, ?, ?, ?, 'passed', ?, ?, ?)`).run(id, requestId, request.merge_candidate_pin_sha, request.merge_candidate_tree_sha, base, request.merge_head_sha, Date.now(), Date.now(), reference ? JSON.stringify({ receipt: reference }) : null);
  if (selectPackage) {
    const issue = db.prepare('SELECT id FROM ledger_issues LIMIT 1').get() as { id: string } | undefined;
    const target = issue?.id ?? createLedgerIssue(db, createLedgerProject(db, request.cwd!).project.id, 'accepted', 'Accepted fixture').id;
    bindAcceptedRelease(db, request as unknown as import('../../src/types.js').MandibleRequest, id, target, Date.now());
  }
}

/** Obtain genuine operator proof in a private fixture repository. */
export async function approveFixtureRequest(queue: RequestQueue, id: string): Promise<ReturnType<RequestQueue['approve']>> {
  const db = (queue as unknown as { db: Db }).db;
  recordPassingCandidateAcceptance(db, id, queue.candidateAcceptanceForRequest((await queue.getRequest(id))!) !== null);
  let request = (await queue.getRequest(id))!;
  // Command-state tests need a real signing context even when their command
  // has no repository semantics. Set it through the normal pending edit API.
  if (!request.cwd && !request.command.includes('merge')) {
    request = (await queue.update(id, { cwd: createRequestCheckRepo() }));
  }
  if (request.cwd && fs.existsSync(path.join(request.cwd, '.git')) &&
      !fs.existsSync(path.join(git(request.cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'mandible-test-signing-key'))) {
    configureSigningCredential(db, request.cwd);
  }
  return approveAsFixtureOperator(queue, id);
}

/** Stored historical rows test projections/recovery, never execution authority. */
export async function seedHistoricalRequestCompletion(queue: RequestQueue, id: string, output = '', exitCode = 0, error: string | null = null): Promise<void> {
  const db = (queue as unknown as { db: Db }).db;
  const request = (await queue.getRequest(id))!;
  db.prepare("UPDATE requests SET status = ?, exit_code = ?, error = ?, output = ?, resolved_at = ?, updated_at = ? WHERE id = ?")
    .run(exitCode === 0 ? 'completed' : 'failed', exitCode, error, output, request.created_at, request.created_at, id);
}

/** A historical interrupted process, without invented signing evidence. */
export async function seedHistoricalRequestExecution(queue: RequestQueue, id: string): Promise<void> {
  const db = (queue as unknown as { db: Db }).db;
  const request = (await queue.getRequest(id))!;
  db.prepare("UPDATE requests SET status = 'executing', approved_at = ?, updated_at = ? WHERE id = ?")
    .run(request.created_at, request.created_at, id);
}

/** A real signed exact-candidate receipt from the delivery fixture. */
export async function publishFixtureExecution(queue: RequestQueue, options: Parameters<NonNullable<ConstructorParameters<typeof RequestQueue>[0]['executor']>>[0]) {
  const { publishTestCandidate } = await import('./request-delivery-fixtures.js');
  const { output } = publishTestCandidate((queue as unknown as { db: Db }).db, options.cwd!, (await queue.getRequest(options.request_id))!);
  options.onOutput?.({ request_id: options.request_id, stream: 'stderr', text: output, timestamp: Date.now() });
  return { exit_code: 0, signal: null, stdout: '', stderr: output, output, started_at: Date.now(), finished_at: Date.now() };
}


const originalFixtureExecutors = new WeakMap<RequestQueue, NonNullable<ConstructorParameters<typeof RequestQueue>[0]['executor']>>();
const pausedFixtureExecutions = new WeakMap<RequestQueue, Map<string, (output: string) => void>>();
const pausedFixtureOptions = new Map<string, Parameters<NonNullable<ConstructorParameters<typeof RequestQueue>[0]['executor']>>[0]>();

/** What the queue handed the executor for a paused fixture request. */
export function pausedFixtureExecution(id: string) {
  const options = pausedFixtureOptions.get(id);
  if (!options) throw new Error('Fixture execution was not paused.');
  return options;
}

/** Pause the real execution boundary after genuine proof, retaining the ordinary result path. */
export async function approvePausedFixtureRequest(queue: RequestQueue, id: string): Promise<void> {
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  originalFixtureExecutors.set(queue, (queue as unknown as { executor: NonNullable<ConstructorParameters<typeof RequestQueue>[0]['executor']> }).executor);
  const releases = pausedFixtureExecutions.get(queue) ?? new Map();
  pausedFixtureExecutions.set(queue, releases);
  (queue as unknown as { executor: NonNullable<ConstructorParameters<typeof RequestQueue>[0]['executor']> }).executor = async options => {
    pausedFixtureOptions.set(options.request_id, options);
    const output = await new Promise<string>(resolve => {
      releases.set(options.request_id, resolve); started();
    });
    options.onOutput?.({ request_id: options.request_id, stream: 'stderr', text: output, timestamp: Date.now() });
    return { exit_code: 0, signal: null, stdout: '', stderr: output, output, started_at: Date.now(), finished_at: Date.now() };
  };
  await approveFixtureRequest(queue, id);
  await ready;
}

/** Publish exact signed bytes, then release the ordinary executor completion path. */
export async function completeFixturePublication(queue: RequestQueue, id: string): Promise<void> {
  const request = (await queue.getRequest(id))!;
  const output = request.type === 'merge'
    ? (await import('./request-delivery-fixtures.js')).publishTestCandidate((queue as unknown as { db: Db }).db, request.cwd!, request).output
    : 'ok';
  const release = pausedFixtureExecutions.get(queue)?.get(id);
  if (!release) throw new Error('Fixture execution was not paused.');
  await awaitFixtureResolution(queue, id, async () => {
    release(output);
    (queue as unknown as { executor: NonNullable<ConstructorParameters<typeof RequestQueue>[0]['executor']> }).executor = originalFixtureExecutors.get(queue)!;
    await waitForStatus(queue, id, 'completed');
  });
}

export const REQUEST_COMMAND_REVIEW = {
  commit_message: "Exercise the requested action in the isolated authorization fixture.",
};

/** A merge on the approved path; a test of a merge that needs no approval overrides `approval_required`. */
export const REQUEST_MERGE_REVIEW = {
  approval_required: true,
  commit_message: "Exercise the reviewed private merge.\n\nWhy:\nVerify the authorization contract against an isolated Git fixture.\n",
  verification: "The fixture validates the requested state transition.",
};
