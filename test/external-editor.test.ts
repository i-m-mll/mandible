import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openBranchFileInEditor } from "../src/external-editor.js";

let tempDir = "";
afterEach(() => fs.rmSync(tempDir, { recursive: true, force: true }));

function repoWithBranchWorktree() {
  tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mandible-external-editor-")));
  const root = path.join(tempDir, "repo");
  const worktree = path.join(tempDir, "feature");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
  fs.mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, "a.txt"), "base\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "worktree", "add", "-q", "-b", "feature/x", worktree);
  fs.writeFileSync(path.join(worktree, "b.txt"), "new\n");
  return { root, worktree };
}

describe("opening a reviewed file in the external editor", () => {
  it("opens the file from the worktree where the branch is checked out", async () => {
    const { root, worktree } = repoWithBranchWorktree();
    const opener = vi.fn(async () => undefined);
    await expect(openBranchFileInEditor({ repoRoot: root, branch: "feature/x", file: "b.txt", editor: "Zed", opener }))
      .resolves.toEqual({ ok: true, path: path.join(worktree, "b.txt") });
    expect(opener).toHaveBeenCalledWith("Zed", path.join(worktree, "b.txt"));
  });

  it("refuses a branch that no worktree checks out and a path that leaves the worktree", async () => {
    const { root } = repoWithBranchWorktree();
    const opener = vi.fn(async () => undefined);
    await expect(openBranchFileInEditor({ repoRoot: root, branch: "gone", file: "a.txt", editor: "Zed", opener }))
      .resolves.toMatchObject({ ok: false, status: 409 });
    await expect(openBranchFileInEditor({ repoRoot: root, branch: "feature/x", file: "../repo/a.txt", editor: "Zed", opener }))
      .resolves.toMatchObject({ ok: false, status: 404 });
    expect(opener).not.toHaveBeenCalled();
  });
});
