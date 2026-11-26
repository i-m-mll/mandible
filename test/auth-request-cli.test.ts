import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MERGE_CHANGE_MESSAGE_FLAGS } from "./helpers/auth-delivery-fixtures.js";
import { MAIN_CLI_INSTANCE_RESPONSE } from "./helpers/cli-instance-response.js";
import { answerProjectRef } from "./helpers/fake-project-registry.js";
import { authCliRepo } from "./helpers/prepared-git-fixture.js";

const CLI = path.join(process.cwd(), "bin", "mandible");

let tempDir = "";
let homeDir = "";

/**
 * Issue 4720024 — every merge request needs a canonical change message and
 * verification text. Supply them for merge-request cases that do not exercise
 * the message themselves.
 */
function withChangeMessage(args: string[]): string[] {
  const typeIndex = args.indexOf("--type");
  if (args[0] !== "auth" || args[1] !== "request" || (typeIndex >= 0 && args[typeIndex + 1] !== "merge")) return args;
  if (["--message", "--message-file", "--verification"].some((flag) => args.includes(flag))) return args;
  return [...args, ...MERGE_CHANGE_MESSAGE_FLAGS];
}

function run(
  args: string[],
  cwd = tempDir,
  extraEnv: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(CLI, withChangeMessage(args), {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: homeDir,
      MANDIBLE_PORT: "9",
      // Default to the dead test port; per-call extraEnv overrides still win.
      MANDIBLE_BASE: "http://127.0.0.1:9",
      ZELLIJ: "",
      TMUX: "",
      ...extraEnv,
    },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function runAsync(
  args: string[],
  cwd = tempDir,
  extraEnv: Record<string, string> = {},
  stdin = "",
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(CLI, withChangeMessage(args), {
      cwd,
      env: {
        ...process.env,
        HOME: homeDir,
        MANDIBLE_PORT: "9",
        // Default to the dead test port; per-call extraEnv overrides still win.
        MANDIBLE_BASE: "http://127.0.0.1:9",
        ZELLIJ: "",
        TMUX: "",
        ...extraEnv,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdin.end(stdin);
    child.on("close", (status) => {
      resolve({ status, stdout, stderr });
    });
  });
}

/**
 * `submitResponse` overrides the POST /api/auth/request reply so a test can
 * drive a non-201 path (Issue 608d1db — the duplicate refusal). Defaults to the
 * 201 success reply every pre-existing caller expects.
 */
function listenForAuthRequest(
  submitResponse: { status: number; body: Record<string, unknown> } = {
    status: 201,
    body: { request_id: "req_cli_close" },
  },
  /** Ref -> project key; "/" keys the cwd checkout (default: its directory name). */
  projects: Record<string, string> = {},
): Promise<{
  port: number;
  close: () => Promise<void>;
  bodies: Record<string, unknown>[];
  checkBodies: Record<string, unknown>[];
  urls: string[];
}> {
  const bodies: Record<string, unknown>[] = [];
  const checkBodies: Record<string, unknown>[] = [];
  const urls: string[] = [];
  const server = http.createServer((req, res) => {
    urls.push(req.url ?? "");
    if (req.method === "GET" && req.url === "/api/instance") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(MAIN_CLI_INSTANCE_RESPONSE));
      return;
    }
    if (answerProjectRef(req, res, projects["/"] ?? localRepoName(), projects)) return;
    if (req.method === "POST" && req.url === "/api/auth/check") {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        checkBodies.push(JSON.parse(raw));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          check: {
            status: "clean",
            repo: localRepoName(),
            base_branch: "main",
            head_branch: "feature/demo",
            checked_requests: 0,
            conflicts: [],
          }
        }));
      });
      return;
    }
    if (req.method === "POST" && req.url === "/api/auth/v2/request") {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        bodies.push(JSON.parse(raw));
        res.writeHead(submitResponse.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(submitResponse.body));
      });
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("test server did not bind a TCP port");
      }
      resolve({
        port: address.port,
        bodies,
        checkBodies,
        urls,
        close: () => new Promise<void>((done, reject) => {
          server.close((error) => (error ? reject(error) : done()));
        }),
      });
    });
  });
}

function git(args: string[], cwd = tempDir): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed:\n${result.stderr}`);
  }
  return result.stdout.trim();
}

function localRepoName(): string {
  return path.basename(tempDir);
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-auth-request-cli-"));
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-auth-request-home-"));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
  fs.rmSync(homeDir, { recursive: true, force: true });
});

function useGitRepo(): void {
  beforeEach(() => authCliRepo.copyInto(tempDir));
}

describe("action-specific request preparation", () => {
  it("omits an unspecified prerequisite set on supersession so the daemon inherits it", async () => {
    const server = await listenForAuthRequest();
    try {
      const result = await runAsync(["auth", "request", "--type", "config-change", "--command", "echo reviewed",
        "--repo", "example", "--cwd", tempDir, "--title", "Settings", "--issue", "settings123",
        "--message", "Apply reviewed settings.", "--supersedes", "prior123", "--expected-revision", "1",
        "--expected-custody-generation", "1"], tempDir, { MANDIBLE_BASE: `http://127.0.0.1:${server.port}` });
      expect(result.status, result.stderr).toBe(0);
      expect(server.bodies[0]).not.toHaveProperty("depends_on_ids");
    } finally { await server.close(); }
  });

  it("queues exact non-merge bytes outside Git without preparing or executing a merge", async () => {
    const server = await listenForAuthRequest();
    const executionDir = path.join(homeDir, "operation");
    fs.mkdirSync(executionDir);
    const command = "printf '%s\\n' 'reviewed $value `literal`' > should-not-exist";
    try {
      const result = await runAsync([
        "auth", "request", "--type", "config-change", "--command", command,
        "--cwd", ".", "--repo", "example", "--title", "Apply reviewed settings",
        "--issue", "settings123", "--message", "Apply the reviewed settings without changing application data.",
        "--depends-on", "source123", "--depends-on", "validation123",
      ], executionDir, { MANDIBLE_BASE: `http://127.0.0.1:${server.port}` });
      expect(result.status, result.stderr).toBe(0);
      expect(server.checkBodies).toEqual([]);
      expect(server.bodies).toHaveLength(1);
      expect(server.bodies[0]).toMatchObject({
        type: "config-change", command, repo: "example", base_branch: null,
        head_branch: null, target_repo_root: null, protected_root_dirty_action: null,
        canonical_message: false, issue_references: ["settings123"], actions: [],
        depends_on_ids: ["source123", "validation123"],
      });
      expect(fs.realpathSync(String(server.bodies[0].cwd))).toBe(fs.realpathSync(executionDir));
      expect(fs.existsSync(path.join(executionDir, "should-not-exist"))).toBe(false);
      // Issue 8d29144 — the request is still pending, and the command returned without watching it.
      expect(server.urls).not.toContain("/api/events/subscribe");
    } finally {
      await server.close();
    }
  });

  it.each([
    { args: ["--type", "data-delete"], error: "requires an explicit non-empty --command" },
    { args: ["--type", "merge", "feature/demo", "--command", "echo override"], error: "--command cannot override a merge" },
  ])("refuses ambiguous operation inputs: $error", async ({ args }) => {
    const server = await listenForAuthRequest();
    try {
      const result = await runAsync(["auth", "request", ...args, "--title", "Review", "--issue", "example"], tempDir, {
        MANDIBLE_BASE: `http://127.0.0.1:${server.port}`,
      });
      expect(result.status).toBe(2);
      expect(server.checkBodies).toEqual([]);
      expect(server.bodies).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("never executes a command when queue submission is unavailable", () => {
    const result = run([
      "auth", "request", "--type", "data-delete", "--command", "touch should-not-exist",
      "--cwd", homeDir, "--repo", "example", "--title", "Review", "--issue", "example", "--message", "Delete the explicitly reviewed private fixture.",
    ]);
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("request submitted");
    expect(fs.existsSync(path.join(homeDir, "should-not-exist"))).toBe(false);
  });
});

// Issue bbb6c2e — the cwd checkout and --repo are compared as registered
// projects, and the request carries the project key, not the directory name.
describe("auth request repo context validation", () => {
  useGitRepo();
  const merge = ["auth", "request", "feature/demo", "--title", "Merge feature/demo", "--issue", "bbb6c2e"];
  const differentKey = { "/": "demo-key", "demo-key": "demo-key", "other-key": "other-key" };

  async function submit(args: string[]) {
    const server = await listenForAuthRequest(undefined, differentKey);
    try {
      const result = await runAsync([...merge, ...args], tempDir, { MANDIBLE_BASE: `http://127.0.0.1:${server.port}` });
      return { result, bodies: server.bodies, checkBodies: server.checkBodies };
    } finally {
      await server.close();
    }
  }

  it.each([
    { name: "with --repo naming the key", args: ["--repo", "demo-key"] },
    { name: "without --repo", args: [] },
  ])("submits the project key when the directory name differs from it, $name", async ({ args }) => {
    expect(localRepoName()).not.toBe("demo-key");
    const { result, bodies, checkBodies } = await submit(args);
    expect(result.status, result.stderr).toBe(0);
    expect(checkBodies[0]).toMatchObject({ repo: "demo-key" });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ repo: "demo-key" });
  });

  it("rejects a --repo naming another project before request submission", async () => {
    const { result, bodies, checkBodies } = await submit(["--repo", "other-key"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("is project 'demo-key', which does not match target repo 'other-key'");
    expect(result.stderr).toContain("Run mandible auth request from the target repo worktree");
    expect(checkBodies).toEqual([]);
    expect(bodies).toEqual([]);
  });

  it("rejects an unregistered --repo before request submission", async () => {
    const { result, bodies } = await submit(["--repo", "target-repo"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("project not found: target-repo");
    expect(result.stderr).toContain("cannot resolve target repo 'target-repo' to a registered Mandible project");
    expect(bodies).toEqual([]);
  });
});

// Issue 608d1db — a duplicate 409 is a refusal, not an outcome. It used to
// echo the caller's own --title and branch under "Auth request (existing)" and
// exit 0, so a submitter read its own arguments back beside a foreign
// request's id and concluded the work was queued when nothing was.
describe("auth request duplicate refusal", () => {
  useGitRepo();
  const CALLER_TITLE = "Caller supplied title";
  const duplicate409 = {
    status: 409,
    body: {
      error:
        "Duplicate auth request — this repo already has a pending or approved " +
        "request for this branch. Nothing was queued.",
      request_id: "1e412da6-168e-424d-9e93-5e2f1c140c44",
      status: "pending",
      existing: {
        id: "1e412da6-168e-424d-9e93-5e2f1c140c44",
        status: "pending",
        title: "Stored request from another repo",
        repo: "other-repo",
        head_branch: "feature/demo",
        base_branch: "main",
        created_at: 1786845649435,
      },
    },
  };

  it("exits non-zero and reports the existing request's own identity", async () => {
    const server = await listenForAuthRequest(duplicate409);
    const narrative = "Review cafè custody.\r\n\r\n";
    const narrativePath = path.join(homeDir, "request reasons.md");
    fs.writeFileSync(narrativePath, narrative);
    try {
      const result = await runAsync([
        "auth", "request", "feature/demo",
        "--title", CALLER_TITLE,
        "--issue", "608d1db",
        "--narrative", narrativePath,
      ], tempDir, {
        MANDIBLE_PORT: String(server.port),
        MANDIBLE_BASE: `http://127.0.0.1:${server.port}`,
      });

      expect(server.bodies[0]?.narrative).toBe(narrative);
      expect(server.bodies[0]?.commit_message).not.toContain("cafè custody");
      // A refusal must never present as success.
      expect(result.status).not.toBe(0);
      expect(result.status).toBe(3);

      const output = `${result.stdout}${result.stderr}`;
      expect(output).toContain("REFUSED");
      expect(output).toContain("Nothing was queued");
      // The stored request's own identity, so the repo mismatch is visible.
      expect(output).toContain("1e412da6");
      expect(output).not.toContain("1e412da6-168e-424d-9e93-5e2f1c140c44");
      expect(output).toContain("Stored request from another repo");
      expect(output).toContain("other-repo");
      // Never the caller's own arguments echoed back as if they were stored.
      expect(output).not.toContain(CALLER_TITLE);
      // Nothing on stdout that a caller could parse as a submitted request.
      expect(result.stdout).toBe("");
    } finally {
      await server.close();
    }
  });

});


describe("auth request protected-root dirty policy", () => {
  useGitRepo();
  async function request(args: string[]) {
    const server = await listenForAuthRequest();
    try {
      return await runAsync(args, tempDir, { MANDIBLE_BASE: `http://127.0.0.1:${server.port}` });
    } finally {
      await server.close();
    }
  }
  it("blocks tracked dirty protected roots without restoring files", async () => {
    fs.writeFileSync(path.join(tempDir, "tracked.txt"), "dirty\n", "utf8");

    const result = await request([
      "auth",
      "request",
      "feature/demo",
      "--title",
      "Merge feature/demo",
      "--issue",
      "350817b",
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("protected branch worktree is dirty");
    expect(result.stderr).toContain("tracked.txt");
    expect(fs.readFileSync(path.join(tempDir, "tracked.txt"), "utf8")).toBe("dirty\n");
  });

  it("moves dirty protected-root state to a shelve branch when configured", async () => {
    fs.writeFileSync(
      path.join(tempDir, "mandible.toml"),
      [
        "[auth.protected_root_dirty]",
        'default_policy = "branch-off"',
        'branch_prefix = "shelve/protected-root-test"',
        "include_untracked = true",
        "",
      ].join("\n"),
      "utf8",
    );
    git(["add", "mandible.toml"]);
    git(["commit", "-m", "add mandible config"]);
    fs.writeFileSync(path.join(tempDir, "tracked.txt"), "dirty\n", "utf8");
    fs.writeFileSync(path.join(tempDir, "staged.txt"), "staged\n", "utf8");
    git(["add", "staged.txt"]);
    fs.writeFileSync(path.join(tempDir, "untracked.txt"), "local\n", "utf8");

    const result = await request([
      "auth",
      "request",
      "feature/demo",
      "--title",
      "Merge feature/demo",
      "--issue",
      "350817b",
    ]);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("Protected-root changes were moved to branch");
    expect(fs.readFileSync(path.join(tempDir, "tracked.txt"), "utf8")).toBe("base\n");
    expect(fs.existsSync(path.join(tempDir, "untracked.txt"))).toBe(false);

    const branches = git(["branch", "--list", "shelve/protected-root-test-*"]);
    const branch = branches.split(/\s+/).find((item) => item.includes("shelve/protected-root-test-"));
    expect(branch).toBeTruthy();
    const safeBranch = branch!.replace(/[/: .]/g, "_").replace(/[^A-Za-z0-9._-]/g, "");
    const shelveRoot = path.join(tempDir, "worktrees", safeBranch);
    expect(fs.readFileSync(path.join(shelveRoot, "tracked.txt"), "utf8")).toBe("dirty\n");
    expect(fs.readFileSync(path.join(shelveRoot, "untracked.txt"), "utf8")).toBe("local\n");
    expect(git(["status", "--porcelain=v1", "--", "staged.txt"], shelveRoot)).toBe("A  staged.txt");
    expect(git(["stash", "list"])).toBe("");
    expect(git(["for-each-ref", "refs/mandible/"])).toBe("");
  });

  it("preserves dirty protected-root state as a stash commit outside the shared stash", async () => {
    fs.writeFileSync(path.join(tempDir, "tracked.txt"), "dirty\n", "utf8");
    fs.writeFileSync(path.join(tempDir, "staged.txt"), "staged\n", "utf8");
    git(["add", "staged.txt"]);
    fs.writeFileSync(path.join(tempDir, "untracked.txt"), "local\n", "utf8");

    const result = await request([
      "auth",
      "request",
      "feature/demo",
      "--title",
      "Merge feature/demo",
      "--issue",
      "029661a",
      "--dirty-policy",
      "stash",
    ]);

    expect(result.stderr).toContain("Protected-root changes were preserved as stash commit");
    expect(git(["status", "--porcelain=v1"])).toBe("");
    expect(git(["stash", "list"])).toBe("");
    const snapshot = git(["for-each-ref", "--format=%(objectname)", "refs/mandible/protected-root-dirty/"]);
    expect(result.stderr).toContain(`stash apply --index ${snapshot}`);

    git(["stash", "apply", "--index", snapshot]);
    expect(fs.readFileSync(path.join(tempDir, "tracked.txt"), "utf8")).toBe("dirty\n");
    expect(fs.readFileSync(path.join(tempDir, "untracked.txt"), "utf8")).toBe("local\n");
    expect(git(["status", "--porcelain=v1", "--", "staged.txt"])).toBe("A  staged.txt");
  });
});

// Issue c8817ff — a protected branch with no commits yet can only receive its
// first history through an auth request.
it("submits a merge into an unborn protected branch", async () => {
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "Mandible Test"]);
  git(["config", "user.email", "mandible-test@localhost"]);
  git(["config", "commit.gpgsign", "false"]);
  fs.appendFileSync(path.join(tempDir, ".git", "info", "exclude"), "worktrees/\n");
  const tree = git(["write-tree"], tempDir);
  git(["update-ref", "refs/heads/feature/first", git(["commit-tree", tree, "-m", "First history"]), ""]);
  const worktree = path.join(tempDir, "worktrees", "feature__first");
  git(["worktree", "add", "-q", worktree, "feature/first"]);
  const server = await listenForAuthRequest();
  try {
    const result = await runAsync(["auth", "request", "feature/first", "--title", "First history", "--issue", "first123"],
      worktree, { MANDIBLE_BASE: `http://127.0.0.1:${server.port}` });
    expect(result.status, result.stderr).toBe(0);
    expect(server.bodies).toHaveLength(1);
    expect(server.bodies[0]).toMatchObject({ base_branch: "main", head_branch: "feature/first" });
  } finally {
    await server.close();
  }
});

// Issue 9904147 — the CLI stopped reading `git worktree list` once it found the
// protected worktree, git took SIGPIPE, and an ERR trap inherited by the
// reading subshell printed "stopped" while the request was still submitted.
describe("auth request with a long worktree listing", () => {
  useGitRepo();
  it("submits once and reports no failure", async () => {
    const adapterDir = fs.mkdtempSync(path.join(homeDir, "git-adapter-"));
    const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    const extra = path.join(adapterDir, "extra-worktrees");
    fs.writeFileSync(extra, Array.from({ length: 1500 }, (_, i) =>
      `worktree ${homeDir}/unrelated-worktree-${i}\nHEAD ${"0".repeat(40)}\nbranch refs/heads/unrelated/${i}\n\n`).join(""));
    fs.writeFileSync(path.join(adapterDir, "git"), [
      "#!/bin/sh",
      'case "$*" in',
      `  *"worktree list --porcelain"*) '${realGit}' "$@" || exit; cat '${extra}' ;;`,
      `  *) exec '${realGit}' "$@" ;;`,
      "esac",
      "",
    ].join("\n"), { mode: 0o755 });
    const server = await listenForAuthRequest();
    try {
      const result = await runAsync(["auth", "request", "feature/demo", "--title", "Merge feature/demo", "--issue", "9904147"],
        tempDir, { MANDIBLE_BASE: `http://127.0.0.1:${server.port}`, PATH: `${adapterDir}:${process.env.PATH}` });
      expect(result.status, result.stderr).toBe(0);
      expect(server.bodies).toHaveLength(1);
      expect(result.stderr).toBe("");
    } finally {
      await server.close();
    }
  });
});
