import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MERGE_CHANGE_MESSAGE_FLAGS } from "./helpers/request-delivery-fixtures.js";
import { MAIN_CLI_INSTANCE_RESPONSE } from "./helpers/cli-instance-response.js";
import { answerProjectRef } from "./helpers/fake-project-registry.js";
import { requestCliRepo } from "./helpers/prepared-git-fixture.js";

const CLI = path.join(process.cwd(), "bin", "mandible");

let tempDir = "";
let homeDir = "";

/**
 * Issue 4720024 — every merge request needs a canonical change message and
 * verification text. Supply them for merge-request cases that do not exercise
 * the message themselves.
 */
function withChangeMessage(args: string[]): string[] {
  if (args[0] !== "request" || args[1] !== "merge") return args;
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
 * `submitResponse` overrides the POST /api/requests reply so a test can
 * drive a non-201 path (Issue 608d1db — the duplicate refusal). Defaults to the
 * 201 success reply every pre-existing caller expects.
 */
function listenForRequest(
  submitResponse: { status: number; body: Record<string, unknown> } = {
    status: 201,
    body: { request_id: "req_cli_close" },
  },
  /** Ref -> project key; "/" keys the cwd checkout (default: its directory name). */
  projects: Record<string, string> = {},
  checkExtra: Record<string, unknown> = {},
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
    if (req.method === "POST" && req.url === "/api/requests/check") {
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
          },
          ...checkExtra,
        }));
      });
      return;
    }
    if (req.method === "POST" && req.url === "/api/requests") {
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
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-request-cli-"));
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-request-home-"));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
  fs.rmSync(homeDir, { recursive: true, force: true });
});

function useGitRepo(): void {
  beforeEach(() => requestCliRepo.copyInto(tempDir));
}

describe("request check --narrative", () => {
  useGitRepo();

  it("sends the narrative and fails while a change directive shows no change", async () => {
    const problem = 'Narrative line 3, :::change{path="a.md"}: its quote covers no changed line.';
    const server = await listenForRequest(undefined, {}, { narrative_problems: [problem] });
    const narrativePath = path.join(homeDir, "reasons.md");
    fs.writeFileSync(narrativePath, 'Why.\n\n:::change{path="a.md"}\nKept.\n:::\n');
    try {
      const result = await runAsync(["request", "check", "--narrative", narrativePath], tempDir,
        { MANDIBLE_BASE: `http://127.0.0.1:${server.port}` });
      expect(server.checkBodies[0]?.narrative).toBe(fs.readFileSync(narrativePath, "utf8"));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(problem);
    } finally { await server.close(); }
  });
});

describe("action-specific request preparation", () => {
  it("omits an unspecified prerequisite set on supersession so the daemon inherits it", async () => {
    const server = await listenForRequest();
    try {
      const result = await runAsync(["request", "config-change", "--command", "echo reviewed",
        "--repo", "example", "--cwd", tempDir, "--title", "Settings", "--issue", "settings123",
        "--message", "Apply reviewed settings.", "--supersedes", "prior123", "--expected-revision", "1",
        "--expected-custody-generation", "1"], tempDir, { MANDIBLE_BASE: `http://127.0.0.1:${server.port}` });
      expect(result.status, result.stderr).toBe(0);
      expect(server.bodies[0]).not.toHaveProperty("depends_on_ids");
    } finally { await server.close(); }
  });

  it("queues exact non-merge bytes outside Git without preparing or executing a merge", async () => {
    const server = await listenForRequest();
    const executionDir = path.join(homeDir, "operation");
    fs.mkdirSync(executionDir);
    const command = "printf '%s\\n' 'reviewed $value `literal`' > should-not-exist";
    try {
      const result = await runAsync([
        "request", "config-change", "--command", command,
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
        issue_references: ["settings123"], actions: [],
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

  it.each(["force-push", "branch-delete", "config-change", "data-delete"])("submits a %s request through its own verb", async (kind) => {
    const server = await listenForRequest();
    try {
      const result = await runAsync(["request", kind, "--command", "echo reviewed", "--cwd", ".", "--repo", "example",
        "--title", "Review", "--issue", "example", "--message", "Run the reviewed command."], tempDir, {
        MANDIBLE_BASE: `http://127.0.0.1:${server.port}`,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(server.bodies).toHaveLength(1);
      expect(server.bodies[0]).toMatchObject({ type: kind, command: "echo reviewed" });
    } finally {
      await server.close();
    }
  });

  it.each([
    { argv: ["request", "data-delete"], refused: "a command request without --command" },
    { argv: ["request", "merge", "feature/demo", "--command", "echo override"], refused: "--command on a merge request" },
    { argv: ["request", "merge", "feature/demo", "--type", "merge"], refused: "--type on a merge request" },
    { argv: ["request", "config-change", "--type", "config-change", "--command", "echo x", "--cwd", ".", "--repo", "example"], refused: "--type on a command request" },
  ])("refuses $refused", async ({ argv }) => {
    const server = await listenForRequest();
    try {
      const result = await runAsync([...argv, "--title", "Review", "--issue", "example", "--message", "Review it."], tempDir, {
        MANDIBLE_BASE: `http://127.0.0.1:${server.port}`,
      });
      expect(result.status).toBe(2);
      expect(server.checkBodies).toEqual([]);
      expect(server.bodies).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("refuses the retired `mandible auth` namespace without submitting", async () => {
    const server = await listenForRequest();
    try {
      const result = await runAsync(["auth", "request", "x", "--title", "Review", "--issue", "example"], tempDir, {
        MANDIBLE_BASE: `http://127.0.0.1:${server.port}`,
      });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("mandible request merge");
      expect(server.urls).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("never executes a command when queue submission is unavailable", () => {
    const result = run([
      "request", "data-delete", "--command", "touch should-not-exist",
      "--cwd", homeDir, "--repo", "example", "--title", "Review", "--issue", "example", "--message", "Delete the explicitly reviewed private fixture.",
    ]);
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("request submitted");
    expect(fs.existsSync(path.join(homeDir, "should-not-exist"))).toBe(false);
  });
});

// Issue bbb6c2e — the cwd checkout and --repo are compared as registered
// projects, and the request carries the project key, not the directory name.
describe("request repo context validation", () => {
  useGitRepo();
  const merge = ["request", "merge", "feature/demo", "--title", "Merge feature/demo", "--issue", "bbb6c2e"];
  const differentKey = { "/": "demo-key", "demo-key": "demo-key", "other-key": "other-key" };

  async function submit(args: string[]) {
    const server = await listenForRequest(undefined, differentKey);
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
    expect(result.stderr).toContain("Run mandible request merge from the target repo worktree");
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
// echo the caller's own --title and branch under "Request (existing)" and
// exit 0, so a submitter read its own arguments back beside a foreign
// request's id and concluded the work was queued when nothing was.
describe("request duplicate refusal", () => {
  useGitRepo();
  const CALLER_TITLE = "Caller supplied title";
  const duplicate409 = {
    status: 409,
    body: {
      error:
        "Duplicate request — this repo already has a pending or approved " +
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
    const server = await listenForRequest(duplicate409);
    const narrative = "Review cafè custody.\r\n\r\n";
    const narrativePath = path.join(homeDir, "request reasons.md");
    fs.writeFileSync(narrativePath, narrative);
    try {
      const result = await runAsync([
        "request", "merge", "feature/demo",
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


describe("request protected-root dirty policy", () => {
  useGitRepo();
  async function request(args: string[]) {
    const server = await listenForRequest();
    try {
      return await runAsync(args, tempDir, { MANDIBLE_BASE: `http://127.0.0.1:${server.port}` });
    } finally {
      await server.close();
    }
  }
  it("blocks tracked dirty protected roots without restoring files", async () => {
    fs.writeFileSync(path.join(tempDir, "tracked.txt"), "dirty\n", "utf8");

    const result = await request([
      "request",
      "merge",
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
        "[request.protected_root_dirty]",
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
      "request",
      "merge",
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
      "request",
      "merge",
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
// first history through a request.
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
  const server = await listenForRequest();
  try {
    const result = await runAsync(["request", "merge", "feature/first", "--title", "First history", "--issue", "first123"],
      worktree, { MANDIBLE_BASE: `http://127.0.0.1:${server.port}` });
    expect(result.status, result.stderr).toBe(0);
    expect(server.bodies).toHaveLength(1);
    // Without --target the daemon chooses the target; the CLI checked against the one it reported.
    expect(server.bodies[0]).toMatchObject({ base_branch: null, head_branch: "feature/first" });
  } finally {
    await server.close();
  }
});

// Issue 9904147 — the CLI stopped reading `git worktree list` once it found the
// protected worktree, git took SIGPIPE, and an ERR trap inherited by the
// reading subshell printed "stopped" while the request was still submitted.
describe("request with a long worktree listing", () => {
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
    const server = await listenForRequest();
    try {
      const result = await runAsync(["request", "merge", "feature/demo", "--title", "Merge feature/demo", "--issue", "9904147"],
        tempDir, { MANDIBLE_BASE: `http://127.0.0.1:${server.port}`, PATH: `${adapterDir}:${process.env.PATH}` });
      expect(result.status, result.stderr).toBe(0);
      expect(server.bodies).toHaveLength(1);
      expect(result.stderr).toBe("");
    } finally {
      await server.close();
    }
  });
});

// Issue 672154b — a merge into a target Mandible does not gate lands before
// `mandible request merge` returns: Mandible returns the admitted candidate, the
// CLI makes the merge commit with the caller's Git configuration, and Mandible
// lands it. A merge that does not land leaves no pending request behind.
describe("request into an ungated target", () => {
  useGitRepo();
  const REQUEST_ID = "6721540b-0000-4000-8000-000000000001";
  type ExecuteReply = { status: number; body: Record<string, unknown> };

  async function landing(execute: (sha: string) => ExecuteReply, args: string[] = [], env: Record<string, string> = {}) {
    const base = git(["rev-parse", "main"]);
    const head = git(["rev-parse", "feature/demo"]);
    const candidate = {
      base_sha: base, head_sha: head,
      tree_sha: git(["merge-tree", "--write-tree", "main", "feature/demo"]),
      message: "Merge feature/demo: Land the demo\n\nFixture outcome\n\nWhy:\nFixture.\n\nVerification:\nFixture checks pass.\n",
    };
    const submitted: Record<string, unknown>[] = [];
    const executed: string[] = [];
    const executeBodies: Record<string, unknown>[] = [];
    const withdrawn: Record<string, unknown>[] = [];
    const operations = structuredClone(MAIN_CLI_INSTANCE_RESPONSE) as { operations: { routes: unknown[] } };
    const withdrawRoute = operations.operations.routes.find((route) => JSON.stringify(route).includes("/api/requests/:id/withdraw"));
    operations.operations.routes.push(JSON.parse(JSON.stringify(withdrawRoute).replaceAll("/withdraw", "/execute")));
    const read = (req: http.IncomingMessage) => new Promise<Record<string, unknown>>((resolve) => {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => resolve(raw ? JSON.parse(raw) : {}));
    });
    const reply = (res: http.ServerResponse, status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const request = { id: REQUEST_ID, status: "pending", base_branch: "main", head_branch: "feature/demo", approval_required: false };
    const server = http.createServer(async (req, res) => {
      const url = req.url ?? "";
      if (req.method === "GET" && url === "/api/instance") return reply(res, 200, operations);
      if (answerProjectRef(req, res, localRepoName(), {})) return;
      if (req.method === "POST" && url === "/api/requests/check") {
        await read(req);
        return reply(res, 200, { check: { status: "clean", repo: localRepoName(), base_branch: "main", head_branch: "feature/demo", checked_requests: 0, conflicts: [] } });
      }
      if (req.method === "POST" && url === "/api/requests") {
        const body = await read(req);
        submitted.push(body);
        const gated = body.approval_required === true;
        return reply(res, 201, { request_id: REQUEST_ID, lifecycle_revision: 1, custody_generation: 3, files_changed: 1, additions: 1, deletions: 0,
          issue_accounting: null, request: { ...request, approval_required: gated }, gated, ...(gated ? {} : { candidate }) });
      }
      if (req.method === "POST" && url === `/api/requests/${REQUEST_ID}/execute`) {
        const body = await read(req);
        executeBodies.push(body);
        const sha = String(body.merge_commit_sha);
        executed.push(sha);
        const answer = execute(sha);
        return reply(res, answer.status, answer.body);
      }
      if (req.method === "GET" && url === `/api/requests/${REQUEST_ID}`) {
        return reply(res, 200, { ...request, lifecycle_revision: 1, responsibility: { custody_generation: 3 } });
      }
      if (req.method === "POST" && url === `/api/requests/${REQUEST_ID}/withdraw`) {
        withdrawn.push(await read(req));
        return reply(res, 200, { request_id: REQUEST_ID, status: "withdrawn" });
      }
      reply(res, 404, { error: "not found" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      const result = await runAsync(["request", "merge", "feature/demo", "--title", "Land the demo", "--issue", "672154b", ...args],
        tempDir, { MANDIBLE_BASE: `http://127.0.0.1:${port}`, ...env });
      return { result, candidate, submitted, executed, executeBodies, withdrawn };
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  const landed = (sha: string): ExecuteReply => ({ status: 200, body: { executed: true, request: { id: REQUEST_ID, status: "completed", merge_commit_sha: sha } } });

  it("makes the admitted merge commit and reports it landed", async () => {
    const { result, candidate, submitted, executed, executeBodies, withdrawn } = await landing(landed);
    expect(result.status, result.stderr).toBe(0);
    expect(submitted[0]).not.toHaveProperty("approval_required");
    expect(submitted[0]).toMatchObject({ base_branch: null });
    expect(executeBodies).toEqual([{ merge_commit_sha: executed[0], expected_revision: 1, expected_custody_generation: 3 }]);
    const commit = executed[0]!;
    expect(git(["rev-parse", `${commit}^{tree}`])).toBe(candidate.tree_sha);
    expect(git(["rev-list", "--parents", "-n", "1", commit]).split(" ").slice(1)).toEqual([candidate.base_sha, candidate.head_sha]);
    const raw = spawnSync("git", ["cat-file", "commit", commit], { cwd: tempDir, encoding: "utf8" }).stdout;
    expect(raw.slice(raw.indexOf("\n\n") + 2)).toBe(candidate.message);
    expect(result.stdout).toContain(commit);
    expect(withdrawn).toEqual([]);
  });

  it("withdraws the request when the merge commit cannot be signed, and never commits unsigned", async () => {
    const { result, executed, withdrawn } = await landing(landed, [], {
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "commit.gpgSign", GIT_CONFIG_VALUE_0: "true",
      GIT_CONFIG_KEY_1: "gpg.format", GIT_CONFIG_VALUE_1: "ssh",
      GIT_CONFIG_KEY_2: "user.signingkey", GIT_CONFIG_VALUE_2: path.join(homeDir, "missing-key"),
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("git commit-tree -S could not make the merge commit");
    expect(executed).toEqual([]);
    expect(withdrawn).toEqual([expect.objectContaining({ expected_revision: 1, expected_custody_generation: 3 })]);
  });

  it("withdraws the request when Mandible refuses the commit", async () => {
    const { result, executed, withdrawn } = await landing(() => ({ status: 422, body: { error: "merge commit does not match the candidate" } }));
    expect(result.status).not.toBe(0);
    expect(executed).toHaveLength(1);
    expect(withdrawn).toHaveLength(1);
    expect(result.stderr).toContain("merge commit does not match the candidate");
  });

  it("leaves the request pending for approval when the target became protected", async () => {
    const { result, withdrawn } = await landing(() => ({ status: 409, body: { error: "main is protected", code: "approval_required" } }));
    expect(result.status, result.stderr).toBe(0);
    expect(withdrawn).toEqual([]);
    expect(result.stdout).toContain("Waiting for approval");
  });

  it("only submits when approval is asked for", async () => {
    const { result, submitted, executed, withdrawn } = await landing(landed, ["--approval"]);
    expect(result.status, result.stderr).toBe(0);
    expect(submitted[0]).toMatchObject({ approval_required: true });
    expect(executed).toEqual([]);
    expect(withdrawn).toEqual([]);
  });
});
