import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { REQUEST_MERGE_REVIEW } from "./helpers/request-queue-fixtures.js";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RequestQueue } from "../src/request-queue.js";
import { extractAtomicMergeState } from "../src/request-signature-verification.js";
import { configureDaemonLogger, flushDaemonLogger } from "../src/daemon-log.js";
import { resetDb } from "../src/db.js";
import { registerRequestRoutes } from "../src/routes/request.js";
import { createServer, Router } from "../src/server.js";
import { SseManager } from "../src/sse.js";
import { setupOperator } from "../src/users/store.js";
import { describeRequestExecutionFailure } from "../src/contracts.js";
import { createRequestCheckRepo, commitOnBranch, commitSubmoduleBumpOnBranch } from "./helpers/request-queue-fixtures.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";
import { preparedGitFixture } from "./helpers/prepared-git-fixture.js";
import { buildCommit, signedCommitObject } from "../src/commit-object.js";

const REQUEST_MERGE = path.join(process.cwd(), "cli", "request-land.sh");

it("persists independently parseable prepared and applied checkpoint lines", () => {
  const prepared = { merge_sha: "a".repeat(40), base_sha: "b".repeat(40), head_sha: "c".repeat(40), tree_sha: "d".repeat(40) };
  const applied = { merge_sha: prepared.merge_sha, base_sha: prepared.base_sha };
  const result = spawnSync("bash", ["-c", [
    "export MANDIBLE_REQUEST_MERGE_SOURCE_ONLY=1 MANDIBLE_REQUEST_ID=checkpoint-test",
    'source "$MANDIBLE_TEST_REQUEST_MERGE"',
    'request_merge_http_request() { printf \'%s\\n\' "$3" >> "$MANDIBLE_TEST_CHECKPOINTS"; }',
    'persist_atomic_marker "$MANDIBLE_TEST_PREPARED"',
    'persist_atomic_marker "$MANDIBLE_TEST_APPLIED"',
  ].join("\n")], {
    encoding: "utf8",
    env: { ...process.env, MANDIBLE_TEST_REQUEST_MERGE: REQUEST_MERGE,
      MANDIBLE_TEST_CHECKPOINTS: path.join(repo, "checkpoints.jsonl"),
      MANDIBLE_TEST_PREPARED: `MANDIBLE_MERGE_PREPARED ${JSON.stringify(prepared)}`,
      MANDIBLE_TEST_APPLIED: `MANDIBLE_MERGE_APPLIED ${JSON.stringify(applied)}` },
  });
  expect(result.status, result.stderr).toBe(0);
  const chunks = fs.readFileSync(path.join(repo, "checkpoints.jsonl"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line).chunk as string);
  expect(extractAtomicMergeState(chunks.join(""))).toEqual({ prepared, applied, invalid: false });
});

let repo = "";
let key = "";

function git(args: string[], cwd = repo, env: Record<string, string> = {}): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", ...env },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed:\n${result.stderr}`);
  return result.stdout.trim();
}

function write(name: string, content: string): void {
  const target = path.join(repo, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function commit(message: string): string {
  git(["add", "."]);
  git(["-c", "commit.gpgsign=false", "commit", "-m", message]);
  return git(["rev-parse", "HEAD"]);
}

function candidate(base: string, head: string, requestId = "atomic-test"): {
  tree: string;
  pin: string;
  ref: string;
} {
  const tree = git(["merge-tree", "--write-tree", base, head]).split(/\s+/)[0]!;
  const pin = git(
    ["commit-tree", tree, "-p", base, "-p", head, "-m", `mandible request candidate pin ${requestId}`],
    repo,
    {
      GIT_AUTHOR_NAME: "Mandible",
      GIT_AUTHOR_EMAIL: "mandible@localhost",
      GIT_COMMITTER_NAME: "Mandible",
      GIT_COMMITTER_EMAIL: "mandible@localhost",
      GIT_AUTHOR_DATE: "1970-01-01T00:00:00 +0000",
      GIT_COMMITTER_DATE: "1970-01-01T00:00:00 +0000",
    },
  );
  const ref = `refs/mandible/request-candidates/${requestId}`;
  git(["update-ref", ref, pin]);
  return { tree, pin, ref };
}

/** The approval-time commit: built and signed outside the executor, written with no ref change. */
function signedMerge(base: string, head: string, tree: string, signingKey: string | null = key,
  message = "Merge branch 'feature/atomic'\n"): string {
  const unsigned = buildCommit({ tree, parents: [base, head], message,
    identity: { name: "Approval Test", email: "approval@example.invalid" }, time: { seconds: 1_794_700_000, offset_minutes: -300 } });
  let object = unsigned;
  if (signingKey) {
    const signed = spawnSync("ssh-keygen", ["-q", "-Y", "sign", "-n", "git", "-f", signingKey], { input: unsigned, encoding: "buffer" });
    if (signed.status !== 0) throw new Error(signed.stderr.toString());
    object = signedCommitObject(unsigned, signed.stdout.toString("utf8"));
  }
  const written = spawnSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: repo, input: object, encoding: "utf8" });
  if (written.status !== 0) throw new Error(written.stderr);
  return written.stdout.trim();
}

function allowedSigner(keyPath = key, principal = "credential-test"): string {
  return `${principal} ${fs.readFileSync(`${keyPath}.pub`, "utf8").trim()}`;
}

function atomicInvocation(
  base: string,
  head: string,
  cached: { tree: string; pin: string; ref: string },
  extraEnv: Record<string, string>,
  stubCheckpoint: boolean,
): { args: string[]; options: { cwd: string; env: NodeJS.ProcessEnv } } {
  const snippet = [
    "export MANDIBLE_REQUEST_MERGE_SOURCE_ONLY=1",
    `source ${JSON.stringify(REQUEST_MERGE)}`,
    "run_merge_preflight() { :; }",
    ...(stubCheckpoint ? ["persist_atomic_marker() { printf '%s\\n' \"$1\" >&2; }"] : []),
    "collect_declared_issues() { :; }",
    "main feature/atomic --into main",
  ].join("\n");
  return {
    args: ["-c", snippet],
    options: {
      cwd: repo,
      env: {
        ...process.env,
        GIT_OPTIONAL_LOCKS: "0",
        MANDIBLE_CLI_DIR: path.dirname(REQUEST_MERGE),
        MANDIBLE_REQUEST_ATOMIC: "1",
        MANDIBLE_REQUEST_ID: "atomic-test",
        MANDIBLE_REQUEST_CANDIDATE_TREE_SHA: cached.tree,
        MANDIBLE_REQUEST_CANDIDATE_PIN_SHA: cached.pin,
        MANDIBLE_REQUEST_CANDIDATE_BASE_SHA: base,
        MANDIBLE_REQUEST_CANDIDATE_HEAD_SHA: head,
        MANDIBLE_REQUEST_CANDIDATE_REF: cached.ref,
        MANDIBLE_REQUEST_ALLOWED_SIGNERS: allowedSigner(),
        MANDIBLE_REQUEST_SIGNED_MERGE_SHA: extraEnv.MANDIBLE_REQUEST_SIGNED_MERGE_SHA ?? signedMerge(base, head, cached.tree),
        ...extraEnv,
      },
    },
  };
}

function runAtomic(
  base: string,
  head: string,
  cached: { tree: string; pin: string; ref: string },
  extraEnv: Record<string, string> = {},
  stubCheckpoint = true,
): ReturnType<typeof spawnSync> {
  const { args, options } = atomicInvocation(base, head, cached, extraEnv, stubCheckpoint);
  return spawnSync("bash", args, { ...options, encoding: "utf8" });
}

/** For a run whose checkpoints reach a server on this process's event loop. */
function runAtomicAsync(
  base: string,
  head: string,
  cached: { tree: string; pin: string; ref: string },
  extraEnv: Record<string, string>,
): Promise<{ status: number | null; stderr: string }> {
  const { args, options } = atomicInvocation(base, head, cached, extraEnv, false);
  return new Promise((resolve, reject) => {
    const child = spawn("bash", args, options);
    let stderr = "";
    child.stdout.resume();
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stderr }));
  });
}

const atomicRepo = preparedGitFixture("request-atomic", (root) => {
  const repo = createRequestCheckRepo();
  const key = path.join(repo, ".git", "signing-key");
  const keygen = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], {
    encoding: "utf8", timeout: 5_000,
  });
  if (keygen.status !== 0) throw new Error(keygen.stderr);
  commitOnBranch(repo, "feature/atomic", { "feature.txt": "feature\n" });
  fs.appendFileSync(path.join(repo, ".git", "config"), "\n[gpg]\n format = ssh\n[commit]\n gpgsign = true\n");
  fs.cpSync(repo, root, { recursive: true });
});

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-request-atomic-"));
});

afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

describe("atomic merge", () => {
  beforeEach(() => {
    atomicRepo.copyInto(repo);
    key = path.join(repo, ".git", "signing-key");
    // Ambient git signing names a key that does not exist: publication never signs.
    fs.appendFileSync(path.join(repo, ".git", "config"), "\n[user]\n signingkey = /nonexistent/ambient-signing-key\n");
  });

  it("creates the exact trusted merge commit, CAS-updates, safely syncs, and preserves untracked files", () => {
    const base = git(["rev-parse", "main"]);
    const head = git(["rev-parse", "feature/atomic"]);
    const cached = candidate(base, head);
    write("scratch.txt", "keep\n");

    const result = runAtomic(base, head, cached);

    expect(result.status).toBe(0);
    const merged = git(["rev-parse", "main"]);
    expect(git(["show", "-s", "--format=%P", merged])).toBe(`${base} ${head}`);
    expect(git(["rev-parse", `${merged}^{tree}`])).toBe(cached.tree);
    expect(git(["show", "-s", "--format=%B", merged])).toBe("Merge branch 'feature/atomic'");
    expect(git(["status", "--porcelain", "--untracked-files=no"])).toBe("");
    expect(fs.readFileSync(path.join(repo, "scratch.txt"), "utf8")).toBe("keep\n");
    expect(result.stderr).toContain("Good \"git\" signature");
    expect(result.stderr.indexOf("MANDIBLE_MERGE_PREPARED")).toBeLessThan(
      result.stderr.indexOf("MANDIBLE_MERGE_APPLIED"),
    );
    expect(result.stderr).toContain("MANDIBLE_MERGE_RESULT");
  });

  it("brings a submodule whose gitlink the merge moves to the merged commit, fetching it from the head worktree", () => {
    const bump = commitSubmoduleBumpOnBranch(repo, "feature/atomic");
    const sub = path.join(repo, bump.path);
    expect(spawnSync("git", ["-C", sub, "cat-file", "-e", `${bump.bumped}^{commit}`]).status).not.toBe(0);
    const base = git(["rev-parse", "main"]);
    const head = git(["rev-parse", "feature/atomic"]);

    const result = runAtomic(base, head, candidate(base, head));

    expect(result.status, String(result.stderr)).toBe(0);
    expect(git(["rev-parse", "HEAD"], sub)).toBe(bump.bumped);
    expect(git(["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=none"])).toBe("");
    expect(result.stderr).toContain("MANDIBLE_MERGE_APPLIED");
  });

  it("refuses with nothing changed when a moved gitlink's commit cannot be fetched", () => {
    const bump = commitSubmoduleBumpOnBranch(repo, "feature/atomic");
    git(["worktree", "remove", "--force", bump.worktree]);
    const base = git(["rev-parse", "main"]);
    const head = git(["rev-parse", "feature/atomic"]);

    const result = runAtomic(base, head, candidate(base, head));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Submodule ${bump.path}: commit ${bump.bumped} is missing`);
    expect(result.stderr).not.toContain("MANDIBLE_MERGE_PREPARED");
    expect(git(["rev-parse", "main"])).toBe(base);
    expect(git(["rev-parse", "HEAD"], path.join(repo, bump.path))).toBe(bump.base);
  });

  describe("local edits in the protected checkout (issue 860330d)", () => {
    /** Add a commit to feature/atomic that sets (or, for null, deletes) the given files. */
    function extendFeature(files: Record<string, string | null>): void {
      const index = path.join(repo, ".git", "extend-index");
      const env = { GIT_INDEX_FILE: index };
      git(["read-tree", "feature/atomic"], repo, env);
      for (const [name, content] of Object.entries(files)) {
        if (content === null) { git(["update-index", "--force-remove", "--", name], repo, env); continue; }
        const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, input: content, encoding: "utf8" }).stdout.trim();
        git(["update-index", "--add", "--cacheinfo", `100644,${blob},${name}`], repo, env);
      }
      const tree = git(["write-tree"], repo, env);
      fs.rmSync(index);
      const next = git(["commit-tree", tree, "-p", "feature/atomic", "-m", "extend"], repo,
        { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@localhost", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@localhost" });
      git(["update-ref", "refs/heads/feature/atomic", next]);
    }
    const read = (name: string) => fs.readFileSync(path.join(repo, name), "utf8");
    function land(edit?: string) {
      const base = git(["rev-parse", "main"]);
      const head = git(["rev-parse", "feature/atomic"]);
      const index = fs.readFileSync(path.join(repo, ".git", "index"));
      const invocation = atomicInvocation(base, head, candidate(base, head), {}, true);
      if (edit) {
        invocation.args[1] = invocation.args[1]!.replace("run_merge_preflight() { :; }\n", `run_merge_preflight() { ${edit}; }\n`);
      }
      const result = spawnSync("bash", invocation.args, { ...invocation.options, encoding: "utf8", timeout: 10_000 });
      return { result, base, index };
    }
    function expectUnchanged({ result, base, index }: ReturnType<typeof land>) {
      expect(result.status, result.stderr).toBe(1);
      expect(git(["rev-parse", "main"])).toBe(base);
      expect(fs.readFileSync(path.join(repo, ".git", "index"))).toEqual(index);
      expect(result.stderr).not.toContain("MANDIBLE_MERGE_PREPARED");
    }

    it("lands past an edit of a file the merge does not change, keeping and naming it", () => {
      write("shared.txt", "owner edit\n");
      const { result, base } = land();
      expect(result.status, result.stderr).toBe(0);
      expect(git(["rev-parse", "main^1"])).toBe(base);
      expect(read("feature.txt")).toBe("feature\n");
      expect(read("shared.txt")).toBe("owner edit\n");
      expect(git(["diff", "--name-only"])).toBe("shared.txt");
      expect(git(["diff", "--cached", "--name-only"])).toBe("");
      expect(result.stderr).toMatch(/left in place[^\n]*\n\s+shared\.txt/);
    });

    it("refuses an edit of a file the merge changes, naming only that file and changing nothing", () => {
      extendFeature({ "shared.txt": "merged\n" });
      write("shared.txt", "owner edit\n");
      write("other.txt", "untracked\n");
      const landing = land();
      expectUnchanged(landing);
      expect(landing.result.stderr).toContain("shared.txt: has uncommitted changes, and the merge changes it");
      expect(landing.result.stderr).not.toContain("other.txt");
      expect(read("shared.txt")).toBe("owner edit\n");
    });

    it("refuses staged changes even on a file the merge does not change", () => {
      write("shared.txt", "staged edit\n");
      git(["add", "shared.txt"]);
      const landing = land();
      expectUnchanged(landing);
      expect(landing.result.stderr).toContain("staged [M ]: shared.txt");
      expect(read("shared.txt")).toBe("staged edit\n");
    });

    it("adopts files whose bytes on disk already equal the merged content", () => {
      extendFeature({ "shared.txt": "merged\n" });
      write("shared.txt", "merged\n");
      write("feature.txt", "feature\n");
      const { result } = land();
      expect(result.status, result.stderr).toBe(0);
      expect(git(["rev-parse", "main^{tree}"])).toBe(git(["rev-parse", "feature/atomic^{tree}"]));
      expect(git(["status", "--porcelain"])).toBe("");
    });

    it("judges an edit made after the preflight by the same rule at execution", () => {
      extendFeature({ "shared.txt": "merged\n" });
      const overlapping = land("printf 'late edit\\n' > shared.txt");
      expectUnchanged(overlapping);
      expect(overlapping.result.stderr).toContain("shared.txt: has uncommitted changes, and the merge changes it");
      expect(read("shared.txt")).toBe("late edit\n");

      git(["checkout", "--", "shared.txt"]);
      fs.writeFileSync(path.join(repo, "untouched.txt"), "base\n");
      git(["add", "untouched.txt"]);
      git(["-c", "commit.gpgsign=false", "-c", "user.name=T", "-c", "user.email=t@localhost", "commit", "-qm", "untouched"]);
      const disjoint = land("printf 'late edit\\n' > untouched.txt");
      expect(disjoint.result.status, disjoint.result.stderr).toBe(0);
      expect(read("untouched.txt")).toBe("late edit\n");
      expect(read("shared.txt")).toBe("merged\n");
    });
  });

  it("publishes only the approval-signed reviewed merge, refusing an unsigned or different commit", () => {
    const base = git(["rev-parse", "main"]);
    const head = git(["rev-parse", "feature/atomic"]);
    const cached = candidate(base, head);
    const index = git(["write-tree"]);
    const cases: Array<[string, string]> = [
      ["", "No merge commit was supplied"],
      [signedMerge(base, head, cached.tree, null), "not trusted for the approving user"],
      [signedMerge(head, base, cached.tree), "is not the reviewed merge"],
      [signedMerge(base, head, git(["rev-parse", `${base}^{tree}`])), "is not the reviewed merge"],
    ];
    for (const [sha, refusal] of cases) {
      const result = runAtomic(base, head, cached, { MANDIBLE_REQUEST_SIGNED_MERGE_SHA: sha });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(refusal);
      expect(git(["rev-parse", "main"])).toBe(base);
      expect(git(["write-tree"])).toBe(index);
      expect(fs.existsSync(path.join(repo, "feature.txt"))).toBe(false);
      expect(result.stderr).not.toContain("MANDIBLE_MERGE_APPLIED");
    }
  });

  it("publishes a submitter's unsigned merge without approval only when it is the admitted candidate", () => {
    const base = git(["rev-parse", "main"]);
    const head = git(["rev-parse", "feature/atomic"]);
    const tree = git(["merge-tree", "--write-tree", base, head]).split(/\s+/)[0]!;
    const index = git(["write-tree"]);
    const ungated = (sha: string) => runAtomic(base, head, { tree, pin: "", ref: "" }, {
      MANDIBLE_REQUEST_ATOMIC: "", MANDIBLE_REQUEST_UNGATED: "1", MANDIBLE_REQUEST_MERGE_SHA: sha,
      MANDIBLE_REQUEST_CANDIDATE_PIN_SHA: "", MANDIBLE_REQUEST_CANDIDATE_REF: "", MANDIBLE_REQUEST_ALLOWED_SIGNERS: "",
      MANDIBLE_REQUEST_SIGNED_MERGE_SHA: "",
    });
    for (const sha of [signedMerge(head, base, tree, null), signedMerge(base, head, git(["rev-parse", `${base}^{tree}`]), null)]) {
      const refused = ungated(sha);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain("is not the reviewed merge");
      expect(git(["rev-parse", "main"])).toBe(base);
      expect(git(["write-tree"])).toBe(index);
    }
    const merge = signedMerge(base, head, tree, null);
    const published = ungated(merge);
    expect(published.status, String(published.stderr)).toBe(0);
    expect(git(["rev-parse", "main"])).toBe(merge);
    expect(fs.readFileSync(path.join(repo, "feature.txt"), "utf8")).toBe("feature\n");
  });

  it("durably checkpoints PREPARED and APPLIED through the real output endpoint", async () => {
    const base = git(["rev-parse", "main"]);
    const head = git(["rev-parse", "feature/atomic"]);
    const cached = candidate(base, head);
    const db = migratedMemoryDb();
    setupOperator(db, { slug: "atomic-endpoint", display_name: "Atomic Endpoint" });
    const queue = new RequestQueue({ db, backgroundMaintenance: false });
    const request = (await queue.submit({ ...REQUEST_MERGE_REVIEW,  command: "echo checkpoint", title: "Atomic checkpoint" }));
    // Issue 08a5f04 (review F1) — the output endpoint is lifecycle-locked to
    // executing requests; the real merge posts its checkpoints mid-execution.
    db.prepare("UPDATE requests SET status = 'executing' WHERE id = ?").run(request.id);
    const router = new Router();
    // Issue e9cd064 — routes bound to the queue's database never reach the singleton.
    resetDb({ reason: "request routes must use the queue's database" });
    registerRequestRoutes(router, queue, inlineLedgerReader(() => queue.db));
    const server = createServer({
      db,
      sse: new SseManager(),
      logger: configureDaemonLogger(db, { persist: false }),
      version: "test",
      router,
      getStartupInfo: () => null,
    });
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resolve(typeof address === "object" && address ? address.port : 0);
      });
    });

    try {
      const result = await runAtomicAsync(base, head, cached, {
        MANDIBLE_REQUEST_ID: request.id,
        MANDIBLE_BASE: `http://127.0.0.1:${port}`,
      });
      expect(result.status, result.stderr).toBe(0);
      const output = (await queue.getRequest(request.id))?.output ?? "";
      expect(output).toContain("MANDIBLE_MERGE_PREPARED");
      expect(output).toContain("MANDIBLE_MERGE_APPLIED");
      expect(output.indexOf("MANDIBLE_MERGE_PREPARED")).toBeLessThan(
        output.indexOf("MANDIBLE_MERGE_APPLIED"),
      );
      expect(git(["rev-parse", "main"])).not.toBe(base);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      (await queue.dispose());
      flushDaemonLogger();
      db.close();
    }
  });

  it("does not move the target when the durable checkpoint endpoint is unreachable", () => {
    const base = git(["rev-parse", "main"]);
    const head = git(["rev-parse", "feature/atomic"]);
    const cached = candidate(base, head);

    const result = runAtomic(base, head, cached, {
      MANDIBLE_REQUEST_ID: "unreachable-checkpoint",
      MANDIBLE_BASE: "http://127.0.0.1:1",
    }, false);

    expect(result.status).not.toBe(0);
    expect(git(["rev-parse", "main"])).toBe(base);
    expect(result.stderr).toContain("Could not durably record the prepared merge commit");
  });

  it("rejects an unauthorized signer before CAS and leaves the worktree untouched", () => {
    const base = git(["rev-parse", "main"]);
    const head = git(["rev-parse", "feature/atomic"]);
    const cached = candidate(base, head);
    const other = path.join(repo, "other-key");
    spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", other]);

    const result = runAtomic(base, head, cached, {
      MANDIBLE_REQUEST_ALLOWED_SIGNERS: allowedSigner(other, "other-credential"),
    });

    expect(result.status).not.toBe(0);
    expect(git(["rev-parse", "main"])).toBe(base);
    expect(git(["status", "--porcelain", "--untracked-files=no"])).toBe("");
    expect(result.stderr).toContain("not trusted for the approving user");
  });

  it("ignores a repository-provided ssh verifier program during the trust gate", () => {
    const base = git(["rev-parse", "main"]);
    const head = git(["rev-parse", "feature/atomic"]);
    const cached = candidate(base, head);
    const fakeVerifier = path.join(repo, "fake-verifier");
    fs.writeFileSync(fakeVerifier, [
      "#!/bin/sh",
      "case \" $* \" in *\" -Y verify \"*) exit 0 ;; esac",
      "exec /usr/bin/ssh-keygen \"$@\"",
      "",
    ].join("\n"), { mode: 0o755 });
    git(["config", "gpg.ssh.program", fakeVerifier]);
    const other = path.join(repo, "other-key");
    spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", other]);

    const result = runAtomic(base, head, cached, {
      MANDIBLE_REQUEST_ALLOWED_SIGNERS: allowedSigner(other, "other-credential"),
    });

    expect(result.status).not.toBe(0);
    expect(git(["rev-parse", "main"])).toBe(base);
    expect(result.stderr).toContain("not trusted for the approving user");
  });

  it("rejects reviewed-head drift before signing or ref mutation", () => {
    const base = git(["rev-parse", "main"]);
    const reviewedHead = git(["rev-parse", "feature/atomic"]);
    const cached = candidate(base, reviewedHead);
    git(["checkout", "feature/atomic"]);
    write("moved.txt", "moved\n");
    commit("move head");
    git(["checkout", "main"]);

    const result = runAtomic(base, reviewedHead, cached);

    expect(result.status).not.toBe(0);
    expect(git(["rev-parse", "main"])).toBe(base);
    expect(result.stderr).toContain("moved since request submission");
  });

  it("rejects a missing retained pin with otherwise unchanged reviewed inputs", () => {
    const base = git(["rev-parse", "main"]);
    const head = git(["rev-parse", "feature/atomic"]);
    const cached = candidate(base, head);
    git(["update-ref", "-d", cached.ref, cached.pin]);

    const result = runAtomic(base, head, cached);

    expect(result.status).not.toBe(0);
    expect(git(["rev-parse", "main"])).toBe(base);
    expect(result.stderr).toContain("stale or unavailable");
    expect(result.stderr).not.toContain("MANDIBLE_MERGE_PREPARED");
  });

  it("refuses before the ref advance when a hidden skip-worktree edit would block the checkout sync", () => {
    const base = git(["rev-parse", "main"]);
    const shared = git(["ls-tree", "--name-only", "main"]).split("\n")[0]!;
    git(["checkout", "-q", "feature/atomic"]);
    write(shared, "changed by the merge\n");
    const head = commit("change a shared file");
    git(["checkout", "-q", "main"]);
    const cached = candidate(base, head);
    git(["update-index", "--skip-worktree", shared]);
    write(shared, "local edit\n");
    expect(git(["status", "--porcelain", "--untracked-files=no"])).toBe("");

    const result = runAtomic(base, head, cached);

    expect(result.status).toBe(1);
    expect(git(["rev-parse", "main"])).toBe(base);
    expect(fs.readFileSync(path.join(repo, shared), "utf8")).toBe("local edit\n");
    expect(result.stderr).toContain(`${shared}: marked skip-worktree`);
    expect(result.stderr).toContain(`update-index --no-skip-worktree -- '${shared}'`);
    expect(result.stderr).toContain("Merge not applied");
    expect(result.stderr).not.toContain("MANDIBLE_MERGE_PREPARED");
  });

  it("restores the ref when the checkout changes between the preflight and the ref advance", () => {
    const base = git(["rev-parse", "main"]);
    const head = git(["rev-parse", "feature/atomic"]);
    const cached = candidate(base, head);
    const realGit = spawnSync("bash", ["-lc", "command -v git"], { encoding: "utf8" }).stdout.trim();
    const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-atomic-sync-race-"));
    fs.writeFileSync(path.join(fakeBin, "git"), [
      "#!/usr/bin/env bash",
      "if [[ \"$1\" == update-ref && \"$*\" == *\"--stdin\"* && ! -e feature.txt ]]; then",
      "  printf 'editor wrote this\\n' > feature.txt",
      "fi",
      "exec \"$MANDIBLE_REAL_GIT\" \"$@\"",
      "",
    ].join("\n"), { mode: 0o755 });

    try {
      const result = runAtomic(base, head, cached, {
        PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        MANDIBLE_REAL_GIT: realGit,
      });
      expect(result.status).toBe(1);
      expect(git(["rev-parse", "main"])).toBe(base);
      expect(git(["write-tree"])).toBe(git(["rev-parse", `${base}^{tree}`]));
      expect(fs.readFileSync(path.join(repo, "feature.txt"), "utf8")).toBe("editor wrote this\n");
      expect(result.stderr).toContain("feature.txt: untracked file where the merge adds a different one");
      expect(result.stderr).toContain("MANDIBLE_MERGE_PREPARED");
      expect(result.stderr).toContain(`main was restored to ${base.slice(0, 10)}`);
      expect(result.stderr).not.toContain("MANDIBLE_MERGE_APPLIED");
      expect(extractAtomicMergeState(result.stderr as string).applied).toBeNull();
    } finally {
      fs.rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  it("refuses a CAS race without applying the signed candidate", () => {
    const base = git(["rev-parse", "main"]);
    const head = git(["rev-parse", "feature/atomic"]);
    const cached = candidate(base, head);
    git(["checkout", "-b", "race", "main"]);
    write("race.txt", "race\n");
    const raceSha = commit("race");
    git(["checkout", "main"]);
    const realGit = spawnSync("bash", ["-lc", "command -v git"], { encoding: "utf8" }).stdout.trim();
    const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-atomic-race-"));
    const marker = path.join(fakeBin, "raced");
    const wrapper = path.join(fakeBin, "git");
    fs.writeFileSync(wrapper, [
      "#!/usr/bin/env bash",
      "if [[ \"$1\" == update-ref && \"$*\" == *\"--stdin\"* && ! -e \"$MANDIBLE_RACE_MARKER\" ]]; then",
      "  : > \"$MANDIBLE_RACE_MARKER\"",
      "  \"$MANDIBLE_REAL_GIT\" update-ref refs/heads/main \"$MANDIBLE_RACE_SHA\" \"$MANDIBLE_RACE_BASE\"",
      "fi",
      "exec \"$MANDIBLE_REAL_GIT\" \"$@\"",
      "",
    ].join("\n"), { mode: 0o755 });

    try {
      const result = runAtomic(base, head, cached, {
        PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        MANDIBLE_REAL_GIT: realGit,
        MANDIBLE_RACE_MARKER: marker,
        MANDIBLE_RACE_SHA: raceSha,
        MANDIBLE_RACE_BASE: base,
      });
      expect(result.status).not.toBe(0);
      expect(git(["rev-parse", "main"])).toBe(raceSha);
      expect(fs.existsSync(path.join(repo, "feature.txt"))).toBe(false);
      expect(result.stderr).toContain("compare-and-swap refused");
      expect(result.stderr).toContain("MANDIBLE_MERGE_PREPARED");
      expect(result.stderr).not.toContain("MANDIBLE_MERGE_APPLIED");
      expect(result.stderr).not.toContain("MANDIBLE_MERGE_RESULT");
    } finally {
      fs.rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  it("refuses direct execution before signing or protected state changes", () => {
    const base = git(["rev-parse", "main"]);
    const head = git(["rev-parse", "feature/atomic"]);
    const index = git(["write-tree"]);
    const result = runAtomic(base, head, candidate(base, head), { MANDIBLE_REQUEST_ATOMIC: "" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("reviewed signed candidate");
    expect(git(["rev-parse", "main"])).toBe(base);
    expect(git(["write-tree"])).toBe(index);
    expect(fs.existsSync(path.join(repo, "feature.txt"))).toBe(false);
    expect(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD"))).toBe(false);
  });

  function runNonAtomic(
    extraEnv: Record<string, string> = {},
    mainArgs = "feature/atomic --into main",
  ): ReturnType<typeof spawnSync> {
    const snippet = [
      "export MANDIBLE_REQUEST_MERGE_SOURCE_ONLY=1",
      `source ${JSON.stringify(REQUEST_MERGE)}`,
      "run_merge_preflight() { :; }",
        "collect_declared_issues() { :; }",
      `main ${mainArgs}`,
    ].join("\n");
    return spawnSync("bash", ["-c", snippet], {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_OPTIONAL_LOCKS: "0",
        MANDIBLE_CLI_DIR: path.dirname(REQUEST_MERGE),
        MANDIBLE_REQUEST_ID: "nonatomic-test",
        ...extraEnv,
      },
    });
  }

  // Issue 060c9c8 — hierarchical merge support was removed from the executor:
  // the historical `--hierarchical` invocation is now an unknown option and
  // must exit before any merge work touches the repo.
  it("refuses the removed --hierarchical flag as an unknown option", () => {
    const base = git(["rev-parse", "main"]);

    const result = runNonAtomic({}, "--hierarchical feature/atomic --into main");

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Unknown option: --hierarchical");
    expect(git(["rev-parse", "main"])).toBe(base);
    expect(result.stderr).not.toContain("MANDIBLE_MERGE_RESULT");
  });

  // Issue 060c9c8 — multiple positional sources are likewise no longer a
  // supported shape; the executor exits with usage before any merge work.
  it("refuses multiple source branches with a usage error", () => {
    const base = git(["rev-parse", "main"]);

    const result = runNonAtomic({}, "feature/atomic feature/other --into main");

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Usage:");
    expect(git(["rev-parse", "main"])).toBe(base);
    expect(result.stderr).not.toContain("MANDIBLE_MERGE_RESULT");
  });
});

describe("SHA-256 atomic merge", () => {
  it("accepts SHA-256 repository object ids", () => {
    fs.rmSync(repo, { recursive: true, force: true });
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-atomic-sha256-"));
    key = path.join(repo, "signing-key");
    git(["init", "--object-format=sha256", "-b", "main"]);
    git(["config", "user.name", "Atomic Test"]);
    git(["config", "user.email", "atomic@example.invalid"]);
    git(["config", "gpg.format", "ssh"]);
    git(["config", "user.signingkey", key]);
    spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
    write("base.txt", "base\n");
    commit("base");
    git(["checkout", "-b", "feature/atomic"]);
    write("feature.txt", "feature\n");
    commit("feature");
    git(["checkout", "main"]);
    const base = git(["rev-parse", "main"]);
    const head = git(["rev-parse", "feature/atomic"]);

    const result = runAtomic(base, head, candidate(base, head));

    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(result.status, String(result.stderr)).toBe(0);
    expect(git(["rev-parse", "main"])).toMatch(/^[0-9a-f]{64}$/);
  });
});
