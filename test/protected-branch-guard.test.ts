import { migratedFileDb } from './helpers/ledger-fixtures.js';
/**
 * @vitest-environment node
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type Db } from "../src/db.js";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import {
  ALLOWED_SIGNERS_FILE,
  PROTECTED_REFS_FILE,
  buildProtectedBranchGuardProjection,
  startProtectedBranchGuardProjection,
  writeProtectedBranchGuardProjection,
} from "../src/protected-branch-guard.js";
import { addCredential, createUser, revokeCredential, setupOperator } from "../src/users/store.js";
import { protectionState, replaceProtectedBranches } from "../src/protected-branches.js";
import { branchCoverage, readBranchAnchors } from "../src/protection-anchors.js";
import { RequestQueue } from "../src/request-queue.js";
import { createNoopHookManager } from "./helpers/noop-hook-manager.js";


// Issue 5886596 — the Git reference-transaction guard and the projection the
// daemon writes for it. The guard runs against real repositories here, with
// throwaway keys standing in for the operator's two signing keys and an
// agent.
const LAUNCHER = fileURLToPath(new URL("../bin/mandible", import.meta.url));
const INSTALLED_COMMAND = fileURLToPath(new URL("../scripts/installed-command.mjs", import.meta.url));
const GUARD_SCRIPT = fileURLToPath(new URL("../hooks/git/reference-transaction", import.meta.url));

interface Key {
  path: string;
  publicMaterial: string;
  fingerprint: string;
}

let tempDir = "";
let mandibleHome = "";
let guardDir = "";
let db: Db;
let origin = "";
let work = "";
let worktree = "";
let operatorKey: Key;
let secondKey: Key;
let agentKey: Key;
let operatorCredentialIds: string[] = [];
let secondCredentialId = "";
let agentCredentialId = "";
let projectId = "";
let anchor = "";

/** Rules anchoring each branch at the first commit of `work`'s history. */
const rules = (...branches: string[]) => Object.fromEntries(branches.map((branch) => [branch, { anchor, tip: anchor }]));

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    MANDIBLE_HOME: mandibleHome,
    GIT_AUTHOR_NAME: "Guard Test",
    GIT_AUTHOR_EMAIL: "guard-test@example.invalid",
    GIT_COMMITTER_NAME: "Guard Test",
    GIT_COMMITTER_EMAIL: "guard-test@example.invalid",
  };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/.test(key) || key === "GIT_DIR" || key === "MANDIBLE_RELEASE_ROOT") delete env[key];
  }
  return env;
}

function git(cwd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv() });
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

function gitOk(cwd: string, args: string[]): string {
  const result = git(cwd, args);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

function signedBy(key: Key, args: string[]): string[] {
  return ["-c", "gpg.format=ssh", "-c", `user.signingkey=${key.path}`, "-c", "commit.gpgsign=true", ...args];
}

function makeKey(name: string): Key {
  const keyPath = path.join(tempDir, name);
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", keyPath]);
  return {
    path: keyPath,
    publicMaterial: fs.readFileSync(`${keyPath}.pub`, "utf8").trim(),
    fingerprint: execFileSync("ssh-keygen", ["-lf", `${keyPath}.pub`, "-E", "sha256"], { encoding: "utf8" })
      .trim()
      .split(/\s+/)[1]!,
  };
}

/** A hooks directory whose reference-transaction hook takes the dispatcher's route, `mandible git-guard`. */
function guardHooksDir(): string {
  const dir = path.join(tempDir, "hooks");
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "reference-transaction"), `#!/bin/sh\nexec '${LAUNCHER}' git-guard "$@"\n`, { mode: 0o755 });
  }
  return dir;
}

/** Rewrites `repo`'s commit-graph so that it records no parents for `sha`; the commits themselves are unchanged. */
function graphWithoutParents(repo: string, sha: string): void {
  gitOk(repo, ["commit-graph", "write", "--reachable"]);
  const file = path.join(repo, ".git/objects/info/commit-graph");
  fs.chmodSync(file, 0o644);
  const graph = fs.readFileSync(file);
  const hashLength = graph[5] === 2 ? 32 : 20;
  const chunk = (id: string) => {
    for (let index = 0; index < graph[6]!; index += 1) {
      const at = 8 + index * 12;
      if (graph.toString("latin1", at, at + 4) === id) return Number(graph.readBigUInt64BE(at + 4));
    }
    throw new Error(`commit-graph has no ${id} chunk`);
  };
  const count = graph.readUInt32BE(chunk("OIDF") + 255 * 4);
  const oids = chunk("OIDL");
  const position = Array.from({ length: count }, (_, index) => graph.toString("hex", oids + index * hashLength, oids + (index + 1) * hashLength)).indexOf(sha);
  if (position < 0) throw new Error(`commit-graph does not hold ${sha}`);
  const entry = chunk("CDAT") + position * (hashLength + 16) + hashLength;
  graph.writeUInt32BE(0x70000000, entry);
  graph.writeUInt32BE(0x70000000, entry + 4);
  fs.writeFileSync(file, graph);
}

function commonDirOf(repo: string): string {
  return fs.realpathSync.native(path.join(repo, ".git"));
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-protected-guard-"));
  mandibleHome = path.join(tempDir, "mandible-home");
  guardDir = path.join(mandibleHome, "git-guard");
  operatorKey = makeKey("operator");
  secondKey = makeKey("second");
  agentKey = makeKey("agent");

  db = migratedFileDb(path.join(tempDir, "mandible.db"));
  const operator = setupOperator(db, { slug: "operator", display_name: "Operator" });
  const operatorCredential = addCredential(db, operator.id, {
    type: "ssh_key",
    fingerprint: operatorKey.fingerprint,
    public_material: operatorKey.publicMaterial,
  });
  const second = addCredential(db, operator.id, {
    type: "ssh_key",
    fingerprint: secondKey.fingerprint,
    public_material: secondKey.publicMaterial,
  });
  operatorCredentialIds = [operatorCredential.id, second.id];
  secondCredentialId = second.id;
  const agent = createUser(db, { slug: "agent-worker", kind: "agent", display_name: "Agent" });
  agentCredentialId = addCredential(db, agent.id, {
    type: "ssh_key",
    fingerprint: agentKey.fingerprint,
    public_material: agentKey.publicMaterial,
  }).id;

  origin = path.join(tempDir, "origin.git");
  work = path.join(tempDir, "work");
  worktree = path.join(tempDir, "work-feature");
  gitOk(tempDir, ["init", "-q", "--bare", "-b", "main", origin]);
  gitOk(tempDir, ["clone", "-q", origin, work]);
  gitOk(work, ["commit", "-q", "--allow-empty", "-m", "base"]);
  gitOk(work, ["push", "-q", "origin", "main"]);
  gitOk(work, ["worktree", "add", "-q", "-b", "feature", worktree]);
  anchor = gitOk(work, ["rev-parse", "main"]);

  projectId = addProject(db, { project_key: "guarded" }).id;
  addOrUpdateCheckout(db, "guarded", { root: work, default_branch: "release" });
  addOrUpdateCheckout(db, "guarded", { root: worktree, default_branch: "" });
  addOrUpdateCheckout(db, "guarded", { root: path.join(tempDir, "missing-checkout"), default_branch: "main" });
  replaceProtectedBranches(db, projectId, protectionState(db, projectId), ["main", "trunk"], rules("main", "trunk"), commonDirOf(work));
});

afterEach(() => {
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("protected-branch guard projection", () => {
  it("keys protected refs by anchor and lists only the operator's signing keys", () => {
    const projection = buildProtectedBranchGuardProjection(db);
    const commonDir = commonDirOf(work);
    expect(projection.protectedRefs).toEqual([
      [anchor, "refs/heads/main"],
      [anchor, "refs/heads/trunk"],
    ]);
    // Only the checkout at the main working tree names the repository's default branch.
    expect(projection.defaultRefs).toEqual([[commonDir, "refs/heads/release"]]);
    const principals = projection.allowedSigners.map((line) => line.split(" ")[0]);
    expect(principals.sort()).toEqual([...operatorCredentialIds].sort());
    expect(principals).not.toContain(agentCredentialId);
  });

  it("rewrites the projection when protection inputs change, without polling", async () => {
    const projector = startProtectedBranchGuardProjection({ db, logger: () => undefined, dir: guardDir });
    try {
      revokeCredential(db, secondCredentialId);
      replaceProtectedBranches(db, projectId, protectionState(db, projectId), ["main", "trunk", "release"], rules("release"), commonDirOf(work));
      await new Promise((resolve) => setImmediate(resolve));
      expect(fs.readFileSync(path.join(guardDir, ALLOWED_SIGNERS_FILE), "utf8")).not.toContain(secondCredentialId);
      expect(fs.readFileSync(path.join(guardDir, PROTECTED_REFS_FILE), "utf8")).toContain(`${anchor}\trefs/heads/release`);
    } finally {
      projector.stop();
    }
  });
});

describe("protected-branch guard hook", () => {
  beforeEach(() => {
    writeProtectedBranchGuardProjection(guardDir, buildProtectedBranchGuardProjection(db));
    gitOk(work, ["config", "core.hooksPath", guardHooksDir()]);
  });

  it("moves a protected branch only to operator-signed commits or upstream fast-forwards", () => {
    expect(git(worktree, signedBy(agentKey, ["commit", "-q", "--allow-empty", "-m", "agent work"])).status).toBe(0);
    expect(git(work, signedBy(operatorKey, ["merge", "-q", "--no-ff", "-m", "Merge feature", "feature"])).status).toBe(0);
    expect(git(work, signedBy(secondKey, ["commit", "-q", "--allow-empty", "-m", "second key merge"])).status).toBe(0);

    const agentCommit = git(work, signedBy(agentKey, ["commit", "-q", "--allow-empty", "-m", "direct"]));
    expect(agentCommit.status).not.toBe(0);
    expect(agentCommit.stderr).toContain("refusing to move protected branch 'main'");
    expect(agentCommit.stderr).toContain("mandible request merge");
    expect(git(work, ["commit", "-q", "--allow-empty", "-m", "unsigned"]).status).not.toBe(0);
    expect(git(work, ["update-ref", "refs/heads/main", "feature"]).status).not.toBe(0);
    expect(git(worktree, ["update-ref", "refs/heads/main", "feature"]).status).not.toBe(0);

    expect(git(work, ["branch", "trunk", "main"]).status).toBe(0);
    const deletion = git(work, ["branch", "-D", "trunk"]);
    expect(deletion.status).not.toBe(0);
    expect(deletion.stderr).toContain("refusing to delete protected branch 'trunk'");
    expect(git(work, ["pack-refs", "--all"]).status).toBe(0);

    // A collaborator's unsigned commits reach main only by fast-forwarding to
    // what the upstream already contains.
    gitOk(work, ["push", "-q", "origin", "main"]);
    const collaborator = path.join(tempDir, "collaborator");
    gitOk(tempDir, ["clone", "-q", origin, collaborator]);
    gitOk(collaborator, ["commit", "-q", "--allow-empty", "-m", "collaborator"]);
    gitOk(collaborator, ["push", "-q", "origin", "main"]);
    expect(git(work, ["pull", "-q", "--ff-only"]).status).toBe(0);
    expect(gitOk(work, ["rev-parse", "main"])).toBe(gitOk(work, ["rev-parse", "origin/main"]));
  });

  it("answers git-guard check with the hook's test, in any copy of the repository", () => {
    const check = (cwd: string, branch: string) => spawnSync(LAUNCHER, ["git-guard", "check", branch], { cwd, encoding: "utf8", env: gitEnv() }).status;
    expect(check(worktree, "main")).toBe(0);
    expect(check(work, "release")).toBe(1);
    // A branch with no commits has no history to anchor.
    expect(check(work, "trunk")).toBe(1);
    expect(check(tempDir, "main")).toBe(2);
    const clone = path.join(tempDir, "unregistered-clone");
    gitOk(tempDir, ["clone", "-q", work, clone]);
    expect(check(clone, "main")).toBe(0);
    fs.rmSync(guardDir, { recursive: true });
    expect(check(work, "main")).toBe(2);
  });

  // Issue 672154b — `wt merge` asks this to refuse a branch that work reaches only through a merge request.
  it("answers request target with protected and default branches from the same projection, rewritten at daemon start", () => {
    const target = (cwd: string, branch: string) => spawnSync(LAUNCHER, ["request", "target", branch], { cwd, encoding: "utf8", env: gitEnv() }).status;
    expect(target(worktree, "main")).toBe(0);
    expect(target(worktree, "release")).toBe(0);
    expect(target(work, "feature")).toBe(1);
    expect(target(tempDir, "release")).toBe(2);
    const refsFile = path.join(guardDir, PROTECTED_REFS_FILE);
    fs.writeFileSync(refsFile, fs.readFileSync(refsFile, "utf8").replace("projection v4.", "projection v3."));
    expect(target(work, "release")).toBe(2);
    startProtectedBranchGuardProjection({ db, logger: () => undefined, dir: guardDir }).stop();
    expect(target(work, "release")).toBe(0);
  });

  it("refuses an orphan history on a protected branch and its recreation away from the remote, in an unregistered clone", () => {
    const clone = path.join(tempDir, "orphan-clone");
    gitOk(tempDir, ["clone", "-q", origin, clone]);
    gitOk(clone, ["config", "core.hooksPath", guardHooksDir()]);
    // An unborn branch is not protected: its first commit has no anchor in its history.
    gitOk(clone, ["switch", "-q", "--orphan", "trunk"]);
    expect(git(clone, ["commit", "-q", "--allow-empty", "-m", "first"]).status).toBe(0);
    gitOk(clone, ["switch", "-q", "--detach", "origin/main"]);
    const orphan = git(clone, ["update-ref", "refs/heads/main", "trunk"]);
    expect(orphan.status).not.toBe(0);
    expect(orphan.stderr).toContain("refusing to move protected branch 'main'");

    gitOk(clone, ["-c", "core.hooksPath=/dev/null", "update-ref", "-d", "refs/heads/main"]);
    gitOk(clone, ["commit", "-q", "--allow-empty", "-m", "unsigned"]);
    const recreated = git(clone, ["branch", "main", "HEAD"]);
    expect(recreated.stderr).toContain("refusing to move protected branch 'main'");
    expect(git(clone, ["branch", "main", "origin/main"]).status).toBe(0);

    // The documented limit: a forged remote-tracking ref passes for a branch the repository does not have yet.
    gitOk(clone, ["-c", "core.hooksPath=/dev/null", "update-ref", "-d", "refs/heads/main"]);
    gitOk(clone, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    expect(git(clone, ["branch", "main", "origin/main"]).status).toBe(0);
  });

  it("protects every copy of the history, and nothing else, with no registration", () => {
    const hooked = (cwd: string, args: string[]) => git(cwd, ["-c", `core.hooksPath=${guardHooksDir()}`, ...args]);
    const other = path.join(tempDir, "other");
    gitOk(tempDir, ["init", "-q", "-b", "main", other]);
    expect(hooked(other, signedBy(agentKey, ["commit", "-q", "--allow-empty", "-m", "elsewhere"]))).toMatchObject({ status: 0, stderr: "" });
    expect(hooked(other, ["switch", "-q", "-c", "side"]).status).toBe(0);
    expect(hooked(other, ["branch", "-D", "main"]).status).toBe(0);

    // The upstream moves with a collaborator's unsigned commits, as a hosted remote does.
    const collaborator = path.join(tempDir, "collaborator");
    gitOk(tempDir, ["clone", "-q", origin, collaborator]);
    gitOk(collaborator, ["commit", "-q", "--allow-empty", "-m", "collaborator"]);
    gitOk(collaborator, ["push", "-q", "origin", "main", "main:topic"]);

    const clone = path.join(tempDir, "clone");
    expect(hooked(tempDir, ["clone", "-q", origin, clone]).status).toBe(0);
    gitOk(clone, ["config", "core.hooksPath", guardHooksDir()]);
    expect(git(clone, ["worktree", "add", "-q", "-b", "work", path.join(tempDir, "clone-work")]).status).toBe(0);
    expect(git(clone, ["worktree", "add", "-q", "--detach", path.join(tempDir, "clone-detached"), "origin/main"]).status).toBe(0);
    const topic = path.join(tempDir, "topic-clone");
    expect(hooked(tempDir, ["clone", "-q", "-b", "topic", origin, topic]).status).toBe(0);
    expect(hooked(topic, ["checkout", "-q", "-b", "main", "origin/main"]).status).toBe(0);
    gitOk(collaborator, ["commit", "-q", "--allow-empty", "-m", "collaborator again"]);
    gitOk(collaborator, ["push", "-q", "origin", "main"]);
    expect(git(clone, ["pull", "-q", "--ff-only"]).status).toBe(0);
    expect(gitOk(clone, ["rev-parse", "main"])).toBe(gitOk(collaborator, ["rev-parse", "main"]));

    // Copies Git writes refs/heads into straight from the remote are refused, as a push into a local repository is.
    for (const kind of ["--bare", "--mirror"]) {
      expect(hooked(tempDir, ["clone", "-q", kind, origin, path.join(tempDir, `copy${kind}.git`)]).stderr).toContain("refusing to move protected branch 'main'");
    }

    expect(git(clone, ["commit", "-q", "--allow-empty", "-m", "unsigned"]).stderr).toContain("refusing to move protected branch 'main'");
    const moved = path.join(tempDir, "moved");
    fs.renameSync(clone, moved);
    gitOk(moved, ["worktree", "repair"]);
    expect(git(moved, ["commit", "-q", "--allow-empty", "-m", "unsigned"]).stderr).toContain("refusing to move protected branch 'main'");
    const second = gitOk(moved, ["rev-list", "--first-parent", "--reverse", "main"]).split("\n")[1]!;
    gitOk(moved, ["replace", "--graft", second]);
    expect(git(moved, ["commit", "-q", "--allow-empty", "-m", "unsigned"]).stderr).toContain("refusing to move protected branch 'main'");
  });

  it("allows everything silently without a projection", () => {
    fs.rmSync(guardDir, { recursive: true });
    const unguarded = git(work, ["commit", "-q", "--allow-empty", "-m", "before setup"]);
    expect(unguarded).toMatchObject({ status: 0, stderr: "" });
  });
});

// Issue 60e5e03 (review bb36529d) — the guard reads the history its commits record, whatever a repository's
// shallow file, grafts or the caller's environment say, and reads a branch only from its own ref.
describe("protected-branch guard against history files and look-alike names", () => {
  const check = (cwd: string, branch: string, env: NodeJS.ProcessEnv = {}) =>
    spawnSync(LAUNCHER, ["git-guard", "check", branch], { cwd, encoding: "utf8", env: { ...gitEnv(), ...env } }).status;
  const value = (cwd: string, ref: string) => git(cwd, ["rev-parse", "--verify", "--quiet", ref]).stdout;
  /** Runs a refused command and returns its exit code, after checking that `ref` kept its value. */
  const refused = (cwd: string, args: string[], ref = "refs/heads/main", env: NodeJS.ProcessEnv = {}) => {
    const before = value(cwd, ref);
    const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...gitEnv(), ...env } });
    expect(value(cwd, ref)).toBe(before);
    return result.status;
  };
  const hooked = (cwd: string, args: string[]) => git(cwd, ["-c", `core.hooksPath=${guardHooksDir()}`, ...args]);
  const clone = (name: string, ...options: string[]) => {
    const dir = path.join(tempDir, name);
    expect(hooked(tempDir, ["clone", "-q", ...options, `file://${origin}`, dir]).status).toBe(0);
    gitOk(dir, ["config", "core.hooksPath", guardHooksDir()]);
    return dir;
  };
  const unrelated = (name: string) => {
    const dir = path.join(tempDir, name);
    gitOk(tempDir, ["init", "-q", "-b", "main", dir]);
    for (const message of ["one", "two", "three"]) gitOk(dir, ["commit", "-q", "--allow-empty", "-m", message]);
    return dir;
  };
  const unsignedChild = (cwd: string, parent: string) =>
    gitOk(cwd, ["commit-tree", gitOk(cwd, ["rev-parse", `${parent}^{tree}`]), "-p", parent, "-m", "unsigned"]);

  beforeEach(() => {
    writeProtectedBranchGuardProjection(guardDir, buildProtectedBranchGuardProjection(db));
    gitOk(work, ["config", "core.hooksPath", guardHooksDir()]);
    for (const message of ["second", "third"]) gitOk(work, signedBy(operatorKey, ["commit", "-q", "--allow-empty", "-m", message]));
    gitOk(work, ["push", "-q", "origin", "main"]);
  });

  it("keeps main protected after a depth-1 fetch, a shallow file, a grafts line, or graft and shallow files the caller names", () => {
    const tip = gitOk(work, ["rev-parse", "main"]);
    const fetched = clone("fetched");
    gitOk(fetched, ["fetch", "-q", "--depth=1", "origin"]);
    const shallow = clone("shallow");
    fs.writeFileSync(path.join(shallow, ".git/shallow"), `${tip}\n`);
    const grafted = clone("grafted");
    fs.writeFileSync(path.join(grafted, ".git/info/grafts"), `${tip}\n`);
    for (const repo of [fetched, shallow, grafted]) {
      expect(refused(repo, ["commit", "-q", "--allow-empty", "-m", "unsigned"])).toBe(128);
      expect(check(repo, "main")).toBe(0);
    }
    const named = clone("named");
    const file = path.join(tempDir, "tip-only");
    fs.writeFileSync(file, `${tip}\n`);
    const env = { GIT_GRAFT_FILE: file, GIT_SHALLOW_FILE: file };
    expect(refused(named, ["commit", "-q", "--allow-empty", "-m", "unsigned"], "refs/heads/main", env)).toBe(128);
    expect(check(named, "main", env)).toBe(0);
  });

  it("cannot tell in a depth-1 clone of the protected history, and leaves a depth-1 clone of another history alone", () => {
    expect(check(clone("truncated", "--depth", "1"), "main")).toBe(2);
    const other = unrelated("other");
    const copy = path.join(tempDir, "other-copy");
    expect(hooked(tempDir, ["clone", "-q", "--depth", "1", `file://${other}`, copy]).status).toBe(0);
    expect(hooked(copy, ["commit", "-q", "--allow-empty", "-m", "unsigned"]).status).toBe(0);
  });

  it("reads a default-branch line as no rule, even where a tag is named default", () => {
    const defaulted = unrelated("defaulted");
    addProject(db, { project_key: "defaulted" });
    addOrUpdateCheckout(db, "defaulted", { root: defaulted, default_branch: "main" });
    writeProtectedBranchGuardProjection(guardDir, buildProtectedBranchGuardProjection(db));
    const other = unrelated("tagged");
    gitOk(other, ["tag", "default", "main~2"]);
    expect(hooked(other, ["commit", "-q", "--allow-empty", "-m", "unsigned"]).status).toBe(0);
    expect(check(other, "main")).toBe(1);
  });

  /** A clone whose objects are all loose, so that one can be removed. */
  const loose = (name: string) => {
    const dir = clone(name);
    const packs = path.join(dir, ".git/objects/pack");
    for (const pack of fs.readdirSync(packs).filter((file) => file.endsWith(".pack"))) {
      const data = fs.readFileSync(path.join(packs, pack));
      for (const file of fs.readdirSync(packs).filter((file) => file.startsWith(pack.slice(0, -".pack".length)))) fs.rmSync(path.join(packs, file));
      execFileSync("git", ["unpack-objects", "-q"], { cwd: dir, input: data, env: gitEnv() });
    }
    return dir;
  };
  const removeObject = (dir: string, sha: string) => fs.rmSync(path.join(dir, ".git/objects", sha.slice(0, 2), sha.slice(2)));
  const present = (dir: string, sha: string) => spawnSync("git", ["cat-file", "-e", sha], { cwd: dir, env: { ...gitEnv(), GIT_NO_LAZY_FETCH: "1" } }).status === 0;
  const withQueue = async (use: (queue: RequestQueue) => void) => {
    const queue = new RequestQueue({ db, hookManager: createNoopHookManager(),
      executor: async () => ({ exit_code: 1, signal: null, stdout: "", stderr: "", output: "", started_at: 0, finished_at: 0 }) });
    try {
      use(queue);
    } finally {
      await queue.dispose();
    }
  };

  // Issue 60e5e03 (review d7ea0d10) — a walk that meets a missing commit refuses in the hook and is not confirmed in the daemon.
  it("refuses, cannot tell, and gates where a commit between the anchor and the tip is missing", async () => {
    const cut = loose("cut");
    const unsigned = unsignedChild(cut, "main");
    removeObject(cut, gitOk(cut, ["rev-parse", "main~1"]));
    expect(refused(cut, ["update-ref", "refs/heads/main", unsigned])).toBe(128);
    expect(check(cut, "main")).toBe(2);
    expect(branchCoverage(db, cut, "main")).toEqual({ kind: "not_confirmed", reason: "incomplete_history" });
    await withQueue((queue) => expect(queue.mergeGated({ cwd: cut, base_branch: "main" }, false)).toBe(true));
  });

  // Git reads an unreadable object as missing, so the failure here is Git's own: a hook's `git` comes first from
  // GIT_EXEC_PATH, and this one fails every object read.
  it("refuses where Git cannot read the repository's objects", () => {
    const copy = clone("unreadable");
    const unsigned = unsignedChild(copy, "main");
    const exec = path.join(tempDir, "failing-git");
    fs.mkdirSync(exec);
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(exec, "git"), [
      "#!/bin/sh",
      `for a in "$@"; do [ "$a" = cat-file ] && { echo 'fatal: cannot read objects' >&2; exit 128; }; done`,
      "unset GIT_EXEC_PATH",
      `exec '${real}' "$@"`, ""].join("\n"), { mode: 0o755 });
    expect(refused(copy, ["update-ref", "refs/heads/main", unsigned], "refs/heads/main", { GIT_EXEC_PATH: exec })).toBe(128);
    expect(check(copy, "main", { GIT_EXEC_PATH: exec, PATH: `${exec}:${process.env.PATH}` })).toBe(2);
  });

  it("re-reads a no without the commit-graph, where the graph records no parents for the tip", () => {
    const copy = clone("graph");
    const tip = gitOk(copy, ["rev-parse", "main"]);
    graphWithoutParents(copy, tip);
    expect(git(copy, ["merge-base", "--is-ancestor", anchor, tip]).status).toBe(1);
    expect(refused(copy, ["update-ref", "refs/heads/main", unsignedChild(copy, "main")])).toBe(128);
    expect(branchCoverage(db, copy, "main").kind).toBe("protected");
    expect(readBranchAnchors(copy, ["main"])).toEqual({ ok: true, value: { main: { anchor, tip } } });
  });

  it("never fetches a missing commit in a promisor repository", async () => {
    const partial = loose("partial");
    gitOk(partial, ["config", "core.repositoryformatversion", "1"]);
    gitOk(partial, ["config", "extensions.partialClone", "origin"]);
    gitOk(partial, ["config", "remote.origin.promisor", "true"]);
    const unsigned = unsignedChild(partial, "main");
    const middle = gitOk(partial, ["rev-parse", "main~1"]);
    removeObject(partial, middle);
    expect(refused(partial, ["update-ref", "refs/heads/main", unsigned])).toBe(128);
    expect(check(partial, "main")).toBe(2);
    expect(branchCoverage(db, partial, "main")).toEqual({ kind: "not_confirmed", reason: "incomplete_history" });
    await withQueue((queue) => expect(queue.mergeGated({ cwd: partial, base_branch: "main" }, false)).toBe(true));
    expect(present(partial, middle)).toBe(false);
    // Git's walk never fetches; reading which anchors are present would, without GIT_NO_LAZY_FETCH.
    removeObject(partial, anchor);
    check(partial, "main");
    branchCoverage(db, partial, "main");
    expect(present(partial, anchor)).toBe(false);
  });

  it("reads the repository's own objects when the caller names another object directory", () => {
    const copy = clone("object-directory");
    const outside = path.join(tempDir, "outside-objects");
    fs.mkdirSync(outside);
    const unsigned = execFileSync("git", ["commit-tree", gitOk(copy, ["rev-parse", "main^{tree}"]), "-p", "main", "-m", "unsigned"], {
      cwd: copy, encoding: "utf8", env: { ...gitEnv(), GIT_OBJECT_DIRECTORY: outside, GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(copy, ".git/objects") },
    }).trim();
    expect(present(copy, unsigned)).toBe(false);
    expect(refused(copy, ["update-ref", "refs/heads/main", unsigned], "refs/heads/main", { GIT_OBJECT_DIRECTORY: outside })).toBe(128);
  });

  // The filesystem decides which file a ref name is; core.ignorecase only says what Git assumes.
  it.skipIf(!fs.existsSync(os.tmpdir().toUpperCase()))(
    "checks a ref stored in a protected ref's file as that ref, packed, whatever core.ignorecase says", () => {
      gitOk(work, ["branch", "master", "main"]);
      replaceProtectedBranches(db, projectId, protectionState(db, projectId), ["main", "master", "trunk"], rules("master"), commonDirOf(work));
      writeProtectedBranchGuardProjection(guardDir, buildProtectedBranchGuardProjection(db));
      gitOk(work, ["pack-refs", "--all"]);
      const unsigned = unsignedChild(work, "main");
      const attempts = (prefix: string[]) => {
        expect(refused(work, [...prefix, "update-ref", "refs/heads/MAIN", unsigned])).toBe(128);
        expect(refused(work, [...prefix, "update-ref", "refs/heads/ma\u017Fter", unsigned], "refs/heads/master")).toBe(128);
      };
      gitOk(work, ["config", "core.ignorecase", "false"]);
      attempts([]);
      gitOk(work, ["config", "--unset", "core.ignorecase"]);
      attempts([]);
      gitOk(work, ["config", "core.ignorecase", "true"]);
      attempts(["-c", "core.ignorecase=false"]);
    });

  // Issue 60e5e03 (review 41f0e626 T1) — a spelling of the refs/heads/ prefix outside ASCII is the same file too.
  it.skipIf(!fs.existsSync(os.tmpdir().toUpperCase()))(
    "checks refs/headſ/main, refſ/heads/main and a symbolic ref to refs/headſ/main as main, loose and packed", () => {
      const unsigned = unsignedChild(work, "main");
      gitOk(work, ["symbolic-ref", "refs/heads/alias", "refs/head\u017F/main"]);
      for (const packed of [false, true]) {
        if (packed) gitOk(work, ["pack-refs", "--all"]);
        expect(refused(work, ["update-ref", "refs/head\u017F/main", unsigned])).toBe(128);
        expect(refused(work, ["update-ref", "ref\u017F/heads/main", unsigned])).toBe(128);
        expect(refused(work, ["update-ref", "refs/heads/alias", unsigned])).toBe(128);
      }
    });

  // The temporary directory's volume decides whether Git sets core.ignorecase.
  it.skipIf(!fs.existsSync(os.tmpdir().toUpperCase()))(
    "checks a name that differs from main only by case as main on a case-insensitive filesystem", () => {
      const unsigned = unsignedChild(work, "main");
      expect(refused(work, ["update-ref", "refs/heads/MAIN", unsigned])).toBe(128);
      expect(refused(work, ["update-ref", "refs/HEADS/Main", unsigned])).toBe(128);
      expect(refused(worktree, ["branch", "-f", "MAIN", unsigned])).toBe(128);
    });

  it("reads main only from refs/heads/main, never from a tag of that name", () => {
    const copy = clone("tag-named-main");
    gitOk(copy, ["checkout", "-q", "--detach"]);
    gitOk(copy, ["-c", "core.hooksPath=/dev/null", "update-ref", "-d", "refs/heads/main"]);
    const orphan = gitOk(copy, ["commit-tree", gitOk(copy, ["rev-parse", "HEAD^{tree}"]), "-m", "orphan"]);
    gitOk(copy, ["tag", "refs/heads/main", orphan]);
    const unsigned = unsignedChild(copy, "HEAD");
    expect(refused(copy, ["branch", "main", unsigned])).toBe(128);
    expect(git(copy, ["show-ref", "--verify", "--quiet", "refs/heads/main"]).status).toBe(1);
  });

  it("takes no upstream from a remote without a URL, the repository itself, or a remote-tracking ref of no remote", () => {
    const copy = clone("upstreams");
    const unsigned = unsignedChild(copy, "main");
    gitOk(copy, ["checkout", "-q", "--detach"]);
    gitOk(copy, ["config", "remote.nourl.fetch", "+refs/heads/*:refs/remotes/nourl/*"]);
    gitOk(copy, ["update-ref", "refs/remotes/nourl/main", unsigned]);
    gitOk(copy, ["update-ref", "refs/remotes/ghost/main", unsigned]);
    gitOk(copy, ["branch", "side", unsigned]);
    gitOk(copy, ["config", "branch.main.merge", "refs/heads/main"]);
    for (const remote of ["nourl", "ghost"]) {
      gitOk(copy, ["config", "branch.main.remote", remote]);
      expect(refused(copy, ["update-ref", "refs/heads/main", unsigned])).toBe(128);
    }
    gitOk(copy, ["config", "branch.main.remote", "."]);
    gitOk(copy, ["config", "branch.main.merge", "refs/heads/side"]);
    expect(refused(copy, ["update-ref", "refs/heads/main", unsigned])).toBe(128);

    gitOk(copy, ["-c", "core.hooksPath=/dev/null", "update-ref", "-d", "refs/heads/main"]);
    for (const start of ["nourl/main", "ghost/main", "side"]) expect(refused(copy, ["branch", "main", start])).toBe(128);
  });

  it("lets ordinary work through when the upstream's tip is not operator-signed", () => {
    const collaborator = clone("collaborator");
    const push = () => {
      gitOk(collaborator, ["-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "-m", "collaborator"]);
      gitOk(collaborator, ["push", "-q", "origin", "main"]);
    };
    push();
    const full = clone("full");
    const shallow = clone("shallow-work", "--depth", "1");
    push();
    expect(git(full, ["pull", "-q", "--rebase"]).status).toBe(0);
    expect(git(shallow, ["pull", "-q", "--ff-only"]).status).toBe(0);
    push();
    gitOk(full, ["checkout", "-q", "--detach"]);
    expect(git(full, ["fetch", "-q", "origin", "main:main"]).status).toBe(0);
    expect(value(full, "refs/heads/main")).toBe(value(collaborator, "refs/heads/main"));
    expect(git(full, ["worktree", "add", "-q", "-b", "topic", path.join(tempDir, "full-topic")]).status).toBe(0);
    expect(git(full, ["pack-refs", "--all"]).status).toBe(0);
    expect(git(full, ["gc", "-q"]).status).toBe(0);
    expect(value(full, "refs/heads/main")).toBe(value(collaborator, "refs/heads/main"));
  });
});

describe("mandible git-guard in the installed layout", () => {
  let resources = "";
  let runtimeMarker = "";

  function writeExecutable(file: string, content: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { mode: 0o755 });
  }

  function guard(transaction: string, env: NodeJS.ProcessEnv = {}) {
    const result = spawnSync(path.join(resources, "bin/mandible"), ["git-guard", "prepared"], {
      cwd: work,
      input: transaction,
      encoding: "utf8",
      env: { ...gitEnv(), ...env },
    });
    return { status: result.status, stderr: result.stderr };
  }

  beforeEach(() => {
    resources = path.join(tempDir, "Mandible.app/Contents/Resources");
    runtimeMarker = path.join(tempDir, "runtime-started");
    writeExecutable(path.join(resources, "../MacOS/mandible-bun"), `#!/bin/sh\ntouch '${runtimeMarker}'\nexit 97\n`);
    writeExecutable(path.join(resources, "bin/mandible"), fs.readFileSync(LAUNCHER, "utf8"));
    writeExecutable(path.join(resources, "hooks/git/reference-transaction"), fs.readFileSync(GUARD_SCRIPT, "utf8"));
    fs.writeFileSync(path.join(resources, "release.json"), "{}\n");
    writeProtectedBranchGuardProjection(guardDir, buildProtectedBranchGuardProjection(db));
  });

  afterEach(() => {
    expect(fs.existsSync(runtimeMarker)).toBe(false);
  });

  it("decides every transaction with the release's own guard and never starts the runtime", () => {
    const zero = "0".repeat(40);
    gitOk(worktree, ["commit", "-q", "--allow-empty", "-m", "unsigned"]);
    const unsigned = gitOk(worktree, ["rev-parse", "HEAD"]);
    const protectedUpdate = `${zero} ${unsigned} refs/heads/main\n`;
    const unprotectedUpdate = `${zero} ${unsigned} refs/heads/scratch\n`;

    expect(guard(`${zero} ${unsigned} refs/mandible/trash/x\n`).status).toBe(0);
    expect(guard(unprotectedUpdate).status).toBe(0);
    const linked = path.join(tempDir, "path-bin/mandible");
    fs.mkdirSync(path.dirname(linked));
    fs.symlinkSync(path.join(resources, "bin/mandible"), linked);
    expect(spawnSync(linked, ["git-guard", "prepared"], { cwd: work, input: unprotectedUpdate, env: gitEnv() }).status).toBe(0);

    for (const transaction of [protectedUpdate, unprotectedUpdate + protectedUpdate]) {
      const refused = guard(transaction);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain("refusing to move protected branch 'main'");
    }

    const otherRelease = path.join(tempDir, "other-release");
    writeExecutable(path.join(otherRelease, "hooks/git/reference-transaction"), "#!/bin/sh\nexit 42\n");
    expect(guard(unprotectedUpdate, { MANDIBLE_RELEASE_ROOT: otherRelease }).status).toBe(42);
    expect(guard(unprotectedUpdate, { MANDIBLE_RELEASE_ROOT: path.relative(work, otherRelease) }).status).toBe(1);

    fs.rmSync(path.join(resources, "hooks/git/reference-transaction"));
    expect(guard(unprotectedUpdate).status).not.toBe(0);
  });

  it("guards through scripts/installed-command.mjs, the route of launchers that predate the environment fragment", () => {
    const runtime = spawnSync("/bin/sh", [fileURLToPath(new URL("../scripts/bun-runtime.sh", import.meta.url)), "--bun-only"], { encoding: "utf8" });
    expect(runtime.status, runtime.stderr).toBe(0);
    fs.mkdirSync(path.join(resources, "scripts"));
    fs.copyFileSync(INSTALLED_COMMAND, path.join(resources, "scripts/installed-command.mjs"));
    gitOk(worktree, ["commit", "-q", "--allow-empty", "-m", "unsigned"]);
    const update = (ref: string) => `${"0".repeat(40)} ${gitOk(worktree, ["rev-parse", "HEAD"])} ${ref}\n`;
    const viaOldLauncher = (transaction: string) =>
      spawnSync(runtime.stdout.trim(), ["--no-install", path.join(resources, "scripts/installed-command.mjs"), "git-guard", "prepared"],
        { cwd: work, input: transaction, encoding: "utf8", env: gitEnv() });
    expect(viaOldLauncher(update("refs/heads/scratch")).status).toBe(0);
    const refused = viaOldLauncher(update("refs/heads/main"));
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("refusing to move protected branch 'main'");
  });
});
