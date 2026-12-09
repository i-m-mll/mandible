/**
 * @vitest-environment node
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ALLOWED_SIGNERS_FILE,
  PROTECTED_REFS_FILE,
  buildProtectedBranchGuardProjection,
  startProtectedBranchGuardProjection,
  writeProtectedBranchGuardProjection,
} from "../src/protected-branch-guard.js";
import { revokeCredential } from "../src/users/store.js";
import { protectionState, replaceProtectedBranches } from "../src/protected-branches.js";
import {
  LAUNCHER,
  INSTALLED_COMMAND,
  GUARD_SCRIPT,
  agentCredentialId,
  agentKey,
  anchor,
  commonDirOf,
  db,
  git,
  gitEnv,
  gitOk,
  guardDir,
  guardHooksDir,
  operatorCredentialIds,
  operatorKey,
  origin,
  projectId,
  rules,
  secondCredentialId,
  secondKey,
  signedBy,
  tempDir,
  useGuardFixture,
  work,
  worktree,
} from "./helpers/protected-branch-guard-fixture.js";

// Issue 5886596 — the Git reference-transaction guard and the projection the daemon writes for it.
useGuardFixture();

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
