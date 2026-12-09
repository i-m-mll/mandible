import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";

import { type Db } from "../../src/db.js";
import { addOrUpdateCheckout, addProject } from "../../src/ledger/project-registry.js";
import { protectionState, replaceProtectedBranches } from "../../src/protected-branches.js";
import { addCredential, createUser, setupOperator } from "../../src/users/store.js";
import { migratedFileDb } from "./ledger-fixtures.js";



// The fixture of the protected-branch guard tests (issue 5886596): real repositories, with throwaway keys standing
// in for the operator's two signing keys and an agent.
export const LAUNCHER = fileURLToPath(new URL("../../bin/mandible", import.meta.url));
export const INSTALLED_COMMAND = fileURLToPath(new URL("../../scripts/installed-command.mjs", import.meta.url));
export const GUARD_SCRIPT = fileURLToPath(new URL("../../hooks/git/reference-transaction", import.meta.url));

export interface Key {
  path: string;
  publicMaterial: string;
  fingerprint: string;
}

export let tempDir = "";
let keyDir = "";
export let mandibleHome = "";
export let guardDir = "";
export let db: Db;
export let origin = "";
export let work = "";
export let worktree = "";
export let operatorKey: Key;
export let secondKey: Key;
export let agentKey: Key;
export let operatorCredentialIds: string[] = [];
export let secondCredentialId = "";
export let agentCredentialId = "";
export let projectId = "";
export let anchor = "";

/** Rules anchoring each branch at the first commit of `work`'s history. */
export const rules = (...branches: string[]) => Object.fromEntries(branches.map((branch) => [branch, { anchor, tip: anchor }]));

export function gitEnv(): NodeJS.ProcessEnv {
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

export function git(cwd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv() });
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

export function gitOk(cwd: string, args: string[]): string {
  const result = git(cwd, args);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

export function signedBy(key: Key, args: string[]): string[] {
  return ["-c", "gpg.format=ssh", "-c", `user.signingkey=${key.path}`, "-c", "commit.gpgsign=true", ...args];
}

export function makeKey(name: string): Key {
  const keyPath = path.join(keyDir, name);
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
export function guardHooksDir(): string {
  const dir = path.join(tempDir, "hooks");
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "reference-transaction"), `#!/bin/sh\nexec '${LAUNCHER}' git-guard "$@"\n`, { mode: 0o755 });
  }
  return dir;
}

/** Rewrites `repo`'s commit-graph so that it records no parents for `sha`; the commits themselves are unchanged. */
export function graphWithoutParents(repo: string, sha: string): void {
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

export function commonDirOf(repo: string): string {
  return fs.realpathSync.native(path.join(repo, ".git"));
}

/**
 * Registers the fixture in the calling test file: three throwaway keys made once per file, and per test a migrated
 * ledger trusting the operator's two keys, an origin, a clone `work` with one commit pushed, and its worktree.
 */
export function useGuardFixture(): void {
  beforeAll(() => {
    keyDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-protected-guard-keys-"));
    operatorKey = makeKey("operator");
    secondKey = makeKey("second");
    agentKey = makeKey("agent");
  });
  afterAll(() => fs.rmSync(keyDir, { recursive: true, force: true }));
  beforeEach(setUp);
  afterEach(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
}

function setUp(): void {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-protected-guard-"));
  mandibleHome = path.join(tempDir, "mandible-home");
  guardDir = path.join(mandibleHome, "git-guard");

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
}
