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
import { replaceProtectedBranches } from "../src/protected-branches.js";

/** Rules for branches the projection tests do not read history of. */
const rules = (...branches: string[]) => Object.fromEntries(branches.map((branch) => [branch, { anchor: "a".repeat(40), tip: "b".repeat(40) }]));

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

  projectId = addProject(db, { project_key: "guarded" }).id;
  addOrUpdateCheckout(db, "guarded", { root: work, default_branch: "release" });
  addOrUpdateCheckout(db, "guarded", { root: worktree, default_branch: "" });
  addOrUpdateCheckout(db, "guarded", { root: path.join(tempDir, "missing-checkout"), default_branch: "main" });
  replaceProtectedBranches(db, projectId, ["main", "trunk"], rules("main", "trunk"));
});

afterEach(() => {
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("protected-branch guard projection", () => {
  it("keys protected refs by repository and lists only the operator's signing keys", () => {
    const projection = buildProtectedBranchGuardProjection(db);
    const commonDir = commonDirOf(work);
    expect(projection.protectedRefs).toEqual([
      [commonDir, "refs/heads/main"],
      [commonDir, "refs/heads/trunk"],
    ]);
    // Only the checkout at the main working tree names the repository's default branch.
    expect(projection.defaultRefs).toEqual([[commonDir, "refs/heads/release"]]);
    const principals = projection.allowedSigners.map((line) => line.split(" ")[0]);
    expect(principals.sort()).toEqual([...operatorCredentialIds].sort());
    expect(principals).not.toContain(agentCredentialId);

    writeProtectedBranchGuardProjection(guardDir, projection);
    const refsLines = fs.readFileSync(path.join(guardDir, PROTECTED_REFS_FILE), "utf8").trimEnd().split("\n");
    expect(refsLines[1]).toBe("names\trefs/heads/main\trefs/heads/trunk");
    expect(refsLines.slice(2)).toEqual([
      `${commonDir}\trefs/heads/main`,
      `${commonDir}\trefs/heads/trunk`,
      `default\t${commonDir}\trefs/heads/release`,
    ]);
  });

  it("rewrites the projection when protection inputs change, without polling", async () => {
    const projector = startProtectedBranchGuardProjection({ db, logger: () => undefined, dir: guardDir });
    try {
      revokeCredential(db, secondCredentialId);
      replaceProtectedBranches(db, projectId, ["main", "trunk", "release"], rules("release"));
      await new Promise((resolve) => setImmediate(resolve));
      expect(fs.readFileSync(path.join(guardDir, ALLOWED_SIGNERS_FILE), "utf8")).not.toContain(secondCredentialId);
      expect(fs.readFileSync(path.join(guardDir, PROTECTED_REFS_FILE), "utf8")).toContain(
        `${commonDirOf(work)}\trefs/heads/release`,
      );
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

  it("answers git-guard check from the projection the hook enforces", () => {
    const check = (cwd: string, branch: string) => spawnSync(LAUNCHER, ["git-guard", "check", branch], { cwd, encoding: "utf8", env: gitEnv() }).status;
    expect(check(worktree, "main")).toBe(0);
    expect(check(work, "trunk")).toBe(0);
    expect(check(work, "release")).toBe(1);
    expect(check(tempDir, "main")).toBe(2);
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
    fs.writeFileSync(refsFile, fs.readFileSync(refsFile, "utf8").replace("projection v2.", "projection v1."));
    expect(target(work, "release")).toBe(2);
    startProtectedBranchGuardProjection({ db, logger: () => undefined, dir: guardDir }).stop();
    expect(target(work, "release")).toBe(0);
  });

  it("refuses the first commit of an unborn protected branch and says how to make it", () => {
    gitOk(work, ["switch", "-q", "--orphan", "trunk"]);
    const first = git(work, ["commit", "-q", "--allow-empty", "-m", "first"]);
    expect(first.status).not.toBe(0);
    expect(first.stderr).toContain("refusing to move protected branch 'trunk'");
    expect(first.stderr).toContain("has no commits yet");
    expect(first.stderr).not.toContain("mandible commit");
  });

  it("leaves unregistered repositories alone and allows everything silently without a projection", () => {
    const other = path.join(tempDir, "other");
    gitOk(tempDir, ["init", "-q", "-b", "main", other]);
    gitOk(other, ["config", "core.hooksPath", guardHooksDir()]);
    const unregistered = git(other, signedBy(agentKey, ["commit", "-q", "--allow-empty", "-m", "elsewhere"]));
    expect(unregistered).toMatchObject({ status: 0, stderr: "" });

    fs.rmSync(guardDir, { recursive: true });
    const unguarded = git(work, ["commit", "-q", "--allow-empty", "-m", "before setup"]);
    expect(unguarded).toMatchObject({ status: 0, stderr: "" });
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
