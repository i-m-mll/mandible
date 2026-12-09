/**
 * @vitest-environment node
 */
import { spawnSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { buildProtectedBranchGuardProjection, writeProtectedBranchGuardProjection } from "../src/protected-branch-guard.js";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import { protectionState, replaceProtectedBranches } from "../src/protected-branches.js";
import { branchCoverage, readBranchAnchors } from "../src/protection-anchors.js";
import { RequestQueue } from "../src/request-queue.js";
import { createNoopHookManager } from "./helpers/noop-hook-manager.js";
import {
  LAUNCHER,
  anchor,
  commonDirOf,
  db,
  git,
  gitEnv,
  gitOk,
  graphWithoutParents,
  guardDir,
  guardHooksDir,
  operatorKey,
  origin,
  projectId,
  rules,
  signedBy,
  tempDir,
  useGuardFixture,
  work,
  worktree,
} from "./helpers/protected-branch-guard-fixture.js";

// Issue 60e5e03 (review bb36529d) — the guard reads the history its commits record, whatever a repository's
// shallow file, grafts or the caller's environment say, and reads a branch only from its own ref.
useGuardFixture();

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
