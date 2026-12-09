import { MAIN_CLI_INSTANCE_RESPONSE } from "./helpers/cli-instance-response.js";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import SqliteDatabase from "../src/sqlite.ts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  canonicalizeChangeMessage,
  changeMessageDigest,
  isCanonicalChangeMessage,
  COMMIT_SUBJECT_MAX_LENGTH,
  composeMergeMessage,
  mergeChangeMessageRequirement,
} from "../src/request-change-message.js";
import { RequestQueue } from "../src/request-queue.js";
import { setupOperator } from "../src/users/store.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";
import { answerProjectRef } from "./helpers/fake-project-registry.js";

const CLI = path.join(process.cwd(), "bin", "mandible");

let repo = "";
let homeDir = "";
let keyDir = "";
let key = "";
let repoTemplate = "";
let repoTemplateRefs = "";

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

function runAsync(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<ProcResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: env as NodeJS.ProcessEnv });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

afterAll(() => {
  if (repoTemplate) {
    expect(git(["show-ref", "--head"], repoTemplate)).toBe(repoTemplateRefs);
    expect(git(["status", "--porcelain"], repoTemplate)).toBe("");
  }
  if (keyDir) fs.rmSync(keyDir, { recursive: true, force: true });
});

function useGitRepo(): void {
  beforeAll(() => {
    if (repoTemplate) return;
    keyDir = fs.mkdtempSync(path.join(testRuntimeRoot, "mandible-canonical-key-"));
    key = path.join(keyDir, "signing-key");
    const keygen = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], {
      encoding: "utf8",
    });
    if (keygen.status !== 0) throw new Error(keygen.stderr);

    repo = path.join(keyDir, "repo-template");
    fs.mkdirSync(repo);
    git(["init", "-b", "main"]);
    git(["config", "user.name", "Canonical Test"]);
    git(["config", "user.email", "canonical@example.invalid"]);
    git(["config", "gpg.format", "ssh"]);
    git(["config", "commit.gpgsign", "true"]);
    git(["config", "user.signingkey", key]);
    write("base.txt", "base\n");
    commit("base");
    git(["checkout", "-b", "feature/canonical"]);
    write("feature.txt", "feature\n");
    commit("feature\n\nMandible-Issue: 7d64d8f");
    git(["checkout", "main"]);
    repoTemplate = repo;
    repoTemplateRefs = git(["show-ref", "--head"], repoTemplate);
  });

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(testRuntimeRoot, "mandible-canonical-msg-"));
    fs.cpSync(repoTemplate, repo, { recursive: true });
    homeDir = fs.mkdtempSync(path.join(testRuntimeRoot, "mandible-canonical-home-"));
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
}

describe("canonical change message bytes", () => {
  it("normalizes exactly the way git's own message cleanup does", () => {
    expect(canonicalizeChangeMessage("Merge x: y\r\n\r\n\r\nWhy:\r\nBecause.   \r\n\r\n\r\n")).toBe(
      "Merge x: y\n\nWhy:\nBecause.\n",
    );
    expect(canonicalizeChangeMessage("\n\n  \nsubject\n")).toBe("subject\n");
    expect(canonicalizeChangeMessage("")).toBe("");
    expect(canonicalizeChangeMessage("   \n\n")).toBe("");
    expect(canonicalizeChangeMessage(null)).toBe("");
  });

  it("is idempotent", () => {
    const once = canonicalizeChangeMessage("a  \n\n\nb\n\n");
    expect(canonicalizeChangeMessage(once)).toBe(once);
    expect(isCanonicalChangeMessage(once)).toBe(true);
  });

  it("digests the exact bytes given, without normalizing them first", () => {
    const canonical = "subject\n";
    const sloppy = "subject   \n\n";
    // Two different byte strings must produce two different digests even
    // though they share a canonical form: the digest binds what is stored.
    expect(changeMessageDigest(sloppy)).not.toBe(changeMessageDigest(canonical));
    expect(changeMessageDigest(canonical)).toBe(
      changeMessageDigest(canonicalizeChangeMessage(sloppy)),
    );
  });

  it("recognizes non-canonical bytes so callers can fail closed", () => {
    expect(isCanonicalChangeMessage("subject\n")).toBe(true);
    expect(isCanonicalChangeMessage("subject")).toBe(false);
    expect(isCanonicalChangeMessage("subject\n\n")).toBe(false);
    expect(isCanonicalChangeMessage("subject  \n")).toBe(false);
    expect(isCanonicalChangeMessage("")).toBe(false);
  });
});

describe("merge Git message composition", () => {
  const FIELDS = {
    title: "Canonical change message",
    head_branch: "feature/x",
    commit_message: "Merge messages are generated.\n\nWhy:\nReview text is fields.\n",
    verification: "Focused suites pass.\n",
  };

  it("generates subject, Description, Verification and Caveats from the fields", () => {
    expect(composeMergeMessage({ ...FIELDS, caveats: "Legacy rows keep their bytes.\n" })).toBe([
      "Merge feature/x: Canonical change message",
      "",
      "Merge messages are generated.",
      "",
      "Why:",
      "Review text is fields.",
      "",
      "Verification:",
      "Focused suites pass.",
      "",
      "Caveats:",
      "Legacy rows keep their bytes.",
      "",
    ].join("\n"));
    expect(composeMergeMessage({ ...FIELDS, caveats: null })).not.toContain("Caveats:");
  });

  it("returns a legacy row's stored message byte-for-byte", () => {
    const stored = "Merge feature/old: whatever the CLI composed\n\nVerification:\nold\n";
    expect(composeMergeMessage({ ...FIELDS, commit_message: stored, verification: null })).toBe(stored);
  });

  it("refuses review text git's message cleanup would change, or no Verification", () => {
    expect(mergeChangeMessageRequirement(FIELDS)).toBeNull();
    expect(mergeChangeMessageRequirement({ ...FIELDS, caveats: "fine\n#stripped" })).toContain("Caveats");
    expect(mergeChangeMessageRequirement({ ...FIELDS, commit_message: "#heading" })).toContain("Description");
    expect(mergeChangeMessageRequirement({ ...FIELDS, verification: "  " })).toContain("--verification");
  });
});

describe("request CLI change message composition", () => {
  useGitRepo();

  function submitAndCapture(args: string[], port: number, releaseRoot?: string): Promise<ProcResult> {
    const executable = releaseRoot ? "/bin/zsh" : CLI;
    const cliArgs = releaseRoot ? [path.join(process.cwd(), "cli", "main.zsh"), ...args] : args;
    return runAsync(executable, cliArgs, repo, {
      ...process.env,
      HOME: homeDir,
      MANDIBLE_PORT: String(port),
      MANDIBLE_BASE: `http://127.0.0.1:${port}`,
      ZELLIJ: "",
      TMUX: "",
      ...(releaseRoot ? { MANDIBLE_RELEASE_ROOT: releaseRoot } : {}),
    });
  }

  async function submitServer(): Promise<{
    port: number;
    bodies: Record<string, unknown>[];
    close: () => Promise<void>;
  }> {
    const bodies: Record<string, unknown>[] = [];
    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/instance") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(MAIN_CLI_INSTANCE_RESPONSE));
        return;
      }
      if (answerProjectRef(req, res, path.basename(repo))) return;
      if (req.method === "POST" && req.url === "/api/requests/check") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            check: {
              status: "clean",
              repo: path.basename(repo),
              base_branch: "main",
              head_branch: "feature/canonical",
              checked_requests: 0,
              conflicts: [],
            },
          }),
        );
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
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ request_id: "req_canonical" }));
        });
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("submit server did not bind");
    return {
      port: address.port,
      bodies,
      close: () =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    };
  }

  it("sends the Description, Verification and Caveats as separate fields", async () => {
    const server = await submitServer();
    try {
      const releaseRoot = path.join(homeDir, "release", "Resources");
      fs.mkdirSync(releaseRoot, { recursive: true });
      const runtime = spawnSync(path.join(process.cwd(), "scripts", "bun-runtime.sh"), ["--bun-only"], {
        encoding: "utf8",
      });
      expect(runtime.status, runtime.stderr).toBe(0);
      // Supply the installed runtime lookup while exercising source CLI generation.
      fs.mkdirSync(path.join(releaseRoot, "scripts"));
      fs.writeFileSync(path.join(releaseRoot, "scripts", "installed-environment.sh"),
        `MANDIBLE_RUNTIME=${JSON.stringify(runtime.stdout.trim())}\n`);
      const messageFile = path.join(homeDir, "message.txt");
      fs.writeFileSync(
        messageFile,
        [
          "merge messages are now agent-authored",
          "",
          "Why:",
          "Merge commits carried no information about a delivery.",
        ].join("\n"),
        "utf8",
      );

      const result = await submitAndCapture(
        [
          "request",
          "merge",
          "feature/canonical",
          "--title",
          "Canonical change message",
          "--issue",
          "7d64d8f",
          "--closes-issue",
          "abc1234",
          "--message-file",
          messageFile,
          "--verification",
          "Focused vitest suites pass.",
          "--caveats",
          "Legacy requests keep git's default message.",
        ],
        server.port,
        releaseRoot,
      );

      expect(result.status, result.stderr).toBe(0);
      expect(server.bodies).toHaveLength(1);
      const body = server.bodies[0]!;
      expect(body.command).toBe("mandible request land feature/canonical --into main");
      expect(body).not.toHaveProperty("canonical_message");
      expect(body.title).toBe("Canonical change message");
      expect(body.head_branch).toBe("feature/canonical");
      expect(body.verification).toBe("Focused vitest suites pass.");
      expect(body.caveats).toBe("Legacy requests keep git's default message.");
      expect(body.commit_message).toBe(
        "merge messages are now agent-authored\n\nWhy:\nMerge commits carried no information about a delivery.",
      );
      expect(body.issue_closures).toEqual(["abc1234"]);
    } finally {
      await server.close();
    }
  });

  it("takes a flag value that begins with a dash, separate or after '='", async () => {
    const server = await submitServer();
    const list = "- focused suites pass\n- typecheck passes";
    try {
      const base = ["request", "merge", "feature/canonical", "--title", "x", "--issue", "7d64d8f",
        "--message", "outcome\n\nWhy:\nBecause."];
      for (const flags of [["--verification", list, "--caveats", list], [`--verification=${list}`, `--caveats=${list}`]]) {
        const result = await submitAndCapture([...base, ...flags], server.port);
        expect(result.status, result.stderr).toBe(0);
      }
      expect(server.bodies.map((body) => [body.verification, body.caveats])).toEqual([[list, list], [list, list]]);
    } finally {
      await server.close();
    }
  });

  it("refuses a merge request without a change message or verification, naming the flag", async () => {
    const server = await submitServer();
    try {
      const base = ["request", "merge", "feature/canonical", "--title", "x", "--issue", "7d64d8f"];
      const noMessage = await submitAndCapture([...base, "--verification", "ok"], server.port);
      expect(noMessage.status).toBe(2);
      expect(noMessage.stderr).toContain("(--message <text> | --message-file <file>):");
      expect(noMessage.stderr).not.toContain("--verification <text>:");

      const noVerification = await submitAndCapture(
        [...base, "--message", "outcome\n\nWhy:\nBecause."], server.port);
      expect(noVerification.status).toBe(2);
      expect(noVerification.stderr).toContain("--verification <text>:");
      expect(server.bodies).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it("refuses a merge title longer than the subject limit instead of truncating it", async () => {
    const server = await submitServer();
    try {
      const args = (title: string) => ["request", "merge", "feature/canonical", "--title", title, "--issue", "7d64d8f",
        "--message", "outcome\n\nWhy:\nBecause.", "--verification", "ok"];
      const long = await submitAndCapture(args("é".repeat(COMMIT_SUBJECT_MAX_LENGTH + 1)), server.port);
      expect(long.status).toBe(2);
      expect(long.stderr).toContain(`at most ${COMMIT_SUBJECT_MAX_LENGTH} characters`);
      const multiline = await submitAndCapture(args("one\ntwo"), server.port);
      expect(multiline.status).toBe(2);
      expect(server.bodies).toHaveLength(0);
      const fits = await submitAndCapture(args("é".repeat(COMMIT_SUBJECT_MAX_LENGTH)), server.port);
      expect(fits.status, fits.stderr).toBe(0);
      expect(server.bodies[0]!.title).toBe("é".repeat(COMMIT_SUBJECT_MAX_LENGTH));
    } finally {
      await server.close();
    }
  });

  it("refuses malformed review text and issue references before submission", async () => {
    const server = await submitServer();
    const message = "outcome\n\nWhy:\nBecause.";
    try {
      for (const args of [
        ["--message", "outcome\n\n# a comment line", "--verification", "ok"],
        ["--message", "a", "--message-file", "/dev/null", "--verification", "ok"],
        ["--message", message, "--verification", "   "],
        ["--message", message, "--verification", "ok", "--caveats", "#not a comment to git"],
        ["--message", message, "--verification", "ok", "--issue", "7d64d8f\nMandible-Issue: deadbee"],
      ]) {
        const result = await submitAndCapture(
          ["request", "merge", "feature/canonical", "--title", "x", "--issue", "7d64d8f", ...args],
          server.port,
        );
        expect(result.status, args.join(" ")).toBe(2);
      }
      expect(server.bodies).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

});

describe("request queue merge field storage", () => {
  function newQueue(): { db: InstanceType<typeof SqliteDatabase>; queue: RequestQueue } {
    const db = migratedMemoryDb();
    setupOperator(db, { slug: "canonical-test", display_name: "Canonical Test" });
    return { db, queue: new RequestQueue({ db, backgroundMaintenance: false }) };
  }

  function submission(description: string): Parameters<RequestQueue["submit"]>[0] {
    return {
      command: "echo canonical",
      title: "Canonical",
      head_branch: "feature/x",
      commit_message: description,
      verification: "Focused suites pass.",
      issue_references: ["7d64d8f"],
    };
  }

  it("stores the fields canonically and digests the exact generated Git message", async () => {
    const { db, queue } = newQueue();
    try {
      const request = await queue.submit({
        ...submission("Outcome.\r\n\r\n\r\nWhy:\r\nBecause.   \r\n"), caveats: "  \n",
      });
      expect(request.commit_message).toBe("Outcome.\n\nWhy:\nBecause.\n");
      expect(request.verification).toBe("Focused suites pass.\n");
      expect(request.caveats).toBeNull();
      const expected = "Merge feature/x: Canonical\n\nOutcome.\n\nWhy:\nBecause.\n\nVerification:\nFocused suites pass.\n";
      expect(request.commit_message_digest).toBe(changeMessageDigest(expected));
      expect((await queue.getRequest(request.id))?.commit_message_digest).toBe(request.commit_message_digest);
    } finally {
      db.close();
    }
  });

  it("refuses a merge title over the subject limit on submission and revision", async () => {
    const { db, queue } = newQueue();
    try {
      const long = "t".repeat(COMMIT_SUBJECT_MAX_LENGTH + 1);
      await expect(queue.submit({ ...submission("Outcome."), title: long }))
        .rejects.toThrow(expect.objectContaining({ status: 400 }));
      const request = await queue.submit(submission("Outcome."));
      await expect(queue.update(request.id, { title: long })).rejects.toThrow(expect.objectContaining({ status: 400 }));
      expect((await queue.getRequest(request.id))?.title).toBe("Canonical");
    } finally {
      db.close();
    }
  });

  it("refuses a merge without Verification, or with text git would strip", async () => {
    const { db, queue } = newQueue();
    try {
      for (const fields of [{ verification: undefined }, { verification: "  " }, { caveats: "#stripped by git" },
        { commit_message: "Outcome.\n#stripped by git" }]) {
        await expect(queue.submit({ ...submission("Outcome."), ...fields }))
          .rejects.toThrow(expect.objectContaining({ status: 400 }));
      }
    } finally {
      db.close();
    }
  });

  it("recomputes the digest when the title or any field is revised", async () => {
    const { db, queue } = newQueue();
    try {
      const request = await queue.submit(submission("First."));
      const digests = new Set([request.commit_message_digest]);
      for (const fields of [{ commit_message: "Second." }, { verification: "Other checks pass." },
        { caveats: "One limitation." }, { title: "Renamed" }]) {
        const updated = await queue.update(request.id, fields);
        expect(updated.commit_message_digest).toBe(changeMessageDigest(composeMergeMessage(updated)));
        digests.add(updated.commit_message_digest);
      }
      expect(digests.size).toBe(5);
    } finally {
      db.close();
    }
  });

  it("keeps a legacy merge's stored message until its Description and Verification are revised together", async () => {
    const { db, queue } = newQueue();
    try {
      const request = await queue.submit(submission("First."));
      const legacy = "Merge feature/x: Canonical\n\nFirst.\n\nVerification:\nold\n";
      db.prepare("UPDATE requests SET commit_message = ?, verification = NULL, caveats = NULL, commit_message_digest = ? WHERE id = ?")
        .run(legacy, changeMessageDigest(legacy), request.id);
      await expect(queue.update(request.id, { title: "Renamed" })).rejects.toThrow(expect.objectContaining({ status: 400 }));
      await expect(queue.update(request.id, { verification: "New." })).rejects.toThrow(expect.objectContaining({ status: 400 }));
      expect((await queue.getRequest(request.id))?.commit_message).toBe(legacy);
      const revised = await queue.update(request.id, { commit_message: "Second.", verification: "New." });
      expect(revised.commit_message).toBe("Second.\n");
      expect(revised.commit_message_digest).toBe(changeMessageDigest(composeMergeMessage(revised)));
    } finally {
      db.close();
    }
  });

  it("refuses to change the reviewed text once the request leaves pending", async () => {
    const { db, queue } = newQueue();
    try {
      const request = await queue.submit(submission("First."));
      db.prepare("UPDATE requests SET status = 'approved' WHERE id = ?").run(request.id);
      for (const fields of [{ commit_message: "Tampered." }, { verification: "Tampered." }, { title: "Tampered" }]) {
        await expect(queue.update(request.id, fields)).rejects.toThrow();
      }
      const stored = await queue.getRequest(request.id);
      expect(stored?.commit_message).toBe(request.commit_message);
      expect(stored?.commit_message_digest).toBe(request.commit_message_digest);
    } finally {
      db.close();
    }
  });
});
