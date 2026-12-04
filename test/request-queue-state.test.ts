import { REQUEST_COMMAND_REVIEW, REQUEST_MERGE_REVIEW } from "./helpers/request-queue-fixtures.js";
/**
 * @vitest-environment node
 *
 * Queue state: submission, execution, rejection, expiry, revision and retry.
 */
import { describe, expect, it, vi } from "vitest";
import { RequestQueue, RequestQueueError } from "../src/request-queue.js";
import type { SseEvent } from "../src/types.js";
import { seedHistoricalRequestExecution, seedHistoricalRequestCompletion, approveFixtureRequest, commitOnBranch, createMigratedDb, createQueue, createRequestCheckRepo, git, registerWorkRepo, waitForStatus } from "./helpers/request-queue-fixtures.js";
import { waitUntil } from "./helpers/wait-until.js";

describe("request queue", () => {
  it("submits pending, then approves, executes and stores the result with new, output and resolved events", async () => {
    const events: SseEvent[] = [];
    const queue = createQueue({ broadcast: (event) => events.push(event) });

    const request = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change",
      command: "node -e \"console.log('ok')\"",
      title: "Run command"
    }));
    expect((await queue.getRequest(request.id))?.status).toBe("pending");
    expect(events.some((event) => event.event === "request:new")).toBe(true);

    const approved = await approveFixtureRequest(queue, request.id);
    expect(approved.status).toBe("executing");

    const resolved = await waitForStatus(queue, request.id, "completed");
    expect(resolved?.exit_code).toBe(0);
    expect(String(resolved?.output)).toContain("ok");
    expect(events.some((event) => event.event === "request:output")).toBe(true);
    expect(events.some((event) => event.event === "request:resolved")).toBe(true);
  });

  it("appends output chunks only while the request is executing", async () => {
    const db = createMigratedDb();
    const queue = new RequestQueue({ db });

    const request = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change", command: "echo output", title: "Output" }));
    // Issue 08a5f04 (review F1) — output is execution evidence: appends to a
    // request that is not executing are refused so a marker can never be
    // laundered into a pending or resolved row.
    await expect((async () => (await queue.appendOutput(request.id, "early"))())).rejects.toThrow(RequestQueueError);

    db.prepare("UPDATE requests SET status = 'executing' WHERE id = ?").run(request.id);
    (await queue.appendOutput(request.id, "hello"));
    (await queue.appendOutput(request.id, " world"));

    const fetched = (await queue.getRequest(request.id));
    expect(fetched?.output).toBe("hello world");

    db.prepare("UPDATE requests SET status = 'completed' WHERE id = ?").run(request.id);
    await expect((async () => (await queue.appendOutput(request.id, "late"))())).rejects.toThrow(RequestQueueError);
    expect((await queue.getRequest(request.id))?.output).toBe("hello world");
  });

  it("does not execute in remote mode", async () => {
    const executed: string[] = [];
    const queue = createQueue({
      executor: async (options) => {
        executed.push(options.request_id);
        return { exit_code: 0, signal: null, stdout: "", stderr: "", output: "", started_at: Date.now(), finished_at: Date.now() };
      },
    });

    const remote = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change", command: "echo remote", title: "Remote", execution_mode: "remote" }));
    expect((await approveFixtureRequest(queue, remote.id)).status).toBe("executing");
    // A later daemon request executing proves the dispatcher ran past the remote one.
    const local = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change", command: "echo local", title: "Local" }));
    await approveFixtureRequest(queue, local.id);
    await waitForStatus(queue, local.id, "completed");

    expect(executed).toEqual([local.id]);
    expect((await queue.getRequest(remote.id))?.status).toBe("executing");
  });

  it("recovers stale executing requests with partial output on restart", async () => {
    let now = 0;
    const db = createMigratedDb();
    const queue = new RequestQueue({ db, now: () => now });
    const request = (await queue.submit({ ...REQUEST_MERGE_REVIEW,
      command: "mandible auth merge feature/partial --into main",
      title: "Partial execution",
      base_branch: "main",
      head_branch: "feature/partial",
      execution_mode: "remote"
    }));
    (await seedHistoricalRequestExecution(queue, request.id));
    (await queue.appendOutput(request.id, "Executing merge command...\n"));
    (await queue.dispose());

    now = 6 * 60 * 1000;
    const events: SseEvent[] = [];
    const restarted = new RequestQueue({ db, now: () => now, broadcast: (event) => events.push(event) });
    try {
      await waitUntil(async () => (await restarted.getRequest(request.id))?.status === "failed", "stale execution recovery");
      const recovered = (await restarted.getRequest(request.id));
      expect(recovered?.exit_code).toBe(1);
      expect(recovered?.error).toContain("missing repository, base branch, or head branch metadata");
      expect(events.some((event) => event.event === "request:resolved")).toBe(true);
    } finally {
      (await restarted.dispose());
      db.close();
    }
  });

  it("leaves copied request state unchanged when background maintenance is disabled", async () => {
    const db = createMigratedDb();
    const initial = new RequestQueue({ db, now: () => 0 });
    const request = (await initial.submit({ ...REQUEST_MERGE_REVIEW,
      command: "mandible auth merge feature/preview",
      title: "Copied preview request",
      execution_mode: "remote",
    }));
    db.prepare(
      "UPDATE requests SET status = 'executing', updated_at = 0 WHERE id = ?",
    ).run(request.id);
    (await initial.dispose());

    const preview = new RequestQueue({
      db,
      now: () => 6 * 60 * 1_000,
      backgroundMaintenance: false,
    });
    try {
      expect((await preview.getRequest(request.id))?.status).toBe("executing");
    } finally {
      (await preview.dispose());
      db.close();
    }
  });

  it("rejects a request and resolves it as rejected", async () => {
    const events: SseEvent[] = [];
    const queue = createQueue({ broadcast: (event) => events.push(event) });

    const request = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change", command: "echo nope", title: "Reject" }));
    expect((await queue.reject(request.id, "No")).status).toBe("rejected");
    expect((await queue.getRequest(request.id))?.status).toBe("rejected");
    expect(events.find((event) => event.event === "request:resolved")?.data)
      .toMatchObject({ status: "rejected", outcome: "rejected" });
  });

  it("queues multiple requests FIFO and supports out-of-order approval", async () => {
    let time = 1;
    const queue = createQueue({ now: () => time++ });

    const first = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change", command: "echo one", title: "One" }));
    const second = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change",
      command: "node -e \"console.log('two')\"",
      title: "Two"
    }));

    const pending = (await queue.listPending());
    const ids = pending.map((r) => r.id);
    expect(ids).toEqual([first.id, second.id]);

    await approveFixtureRequest(queue, second.id);
    const resolved = await waitForStatus(queue, second.id, "completed");
    expect(resolved?.exit_code).toBe(0);

    const stillPending = (await queue.getRequest(first.id));
    expect(stillPending?.status).toBe("pending");
  });

  it("expires stale requests and refuses to revise them", async () => {
    let now = 0;
    const queue = createQueue({ ttlMs: 10, now: () => now });
    const request = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change", command: "echo stale", title: "Stale", cwd: "/old/path" }));

    now = 20;
    expect((await queue.getRequest(request.id))?.status).toBe("expired");
    await expect((async () => (await queue.update(request.id, { cwd: "/new/path", status: "pending" }))())).rejects.toThrow("Only pending requests");
    expect((await queue.getRequest(request.id))?.cwd).toBe("/old/path");
  });

  it("expires requests and returns a moved head on the 5-minute check, including on its first run after a sleep", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let now = Date.now();
    const db = createMigratedDb();
    const repo = createRequestCheckRepo();
    registerWorkRepo(db, repo);
    commitOnBranch(repo, "feature/x", { "x.txt": "reviewed\n" });
    const queue = new RequestQueue({ db, now: () => now, ttlMs: 60 * 60_000 });
    const status = (id: string) => (db.prepare("SELECT status FROM requests WHERE id = ?").get(id) as { status: string }).status;
    const command = (title: string) => queue.submit({ ...REQUEST_COMMAND_REVIEW, type: "config-change", command: "echo stale", title });
    try {
      await (queue as unknown as { startupRecovery: Promise<void> }).startupRecovery;
      const merge = await queue.submit({ ...REQUEST_MERGE_REVIEW, type: "merge", command: "mandible auth merge feature/x --into main", title: "Moved head",
        repo: "state-repo", cwd: repo, base_branch: "main", head_branch: "feature/x", merge_head_sha: git(repo, ["rev-parse", "feature/x"]), execution_mode: "daemon" });
      const expiring = await command("Expiring");
      git(repo, ["update-ref", "refs/heads/feature/x", git(repo, ["commit-tree", "-p", "feature/x", "-m", "Moved after review", "feature/x^{tree}"])]);
      now += 57 * 60_000;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await waitUntil(() => status(merge.id) === "returned", "the moved head to be returned");
      expect(status(expiring.id)).toBe("pending");
      now += 5 * 60_000;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await waitUntil(() => status(expiring.id) === "expired", "the expiry");

      const slept = await command("Slept");
      now += 3 * 60 * 60_000;
      expect(status(slept.id)).toBe("pending");
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await waitUntil(() => status(slept.id) === "expired", "the expiry after the sleep");
    } finally {
      vi.useRealTimers();
      await queue.dispose();
      db.close();
    }
  });

  it("refuses to revise approved, succeeded and failed requests", async () => {
    const queue = createQueue();

    const approved = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change", command: "echo approved", title: "Approved", execution_mode: "remote" }));
    await approveFixtureRequest(queue, approved.id);
    await expect((async () => (await queue.update(approved.id, { title: "Changed" }))())).rejects.toThrow("Only pending requests");
    expect((await queue.getRequest(approved.id))?.title).toBe("Approved");

    const succeeded = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change", command: "echo ok", title: "OK" }));
    await approveFixtureRequest(queue, succeeded.id);
    (await queue.setResult(succeeded.id, 0, "success"));
    await expect((async () => (await queue.update(succeeded.id, { title: "New title" }))())).rejects.toThrow("Only pending requests");

    const failed = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change", command: "echo fail", title: "Fail", cwd: "/wrong/path" }));
    (await seedHistoricalRequestCompletion(queue, failed.id, "error output", 1, "command failed"));
    await expect((async () => (await queue.update(failed.id, { cwd: "/correct/path", status: "pending" }))())).rejects.toThrow("Only pending requests");
    expect((await queue.getRequest(failed.id))?.cwd).toBe("/wrong/path");
  });

  it("returns a failed request to pending only through explicit retry, keeping its issues", async () => {
    const events: SseEvent[] = [];
    const queue = createQueue({ broadcast: (event) => events.push(event) });
    const request = (await queue.submit({ ...REQUEST_MERGE_REVIEW,
      command: "mandible auth merge feature/foo --into main",
      title: "Merge foo",
      base_branch: "main",
      head_branch: "feature/foo",
      execution_mode: "remote",
      issue_closures: ["umbrella789"],
    }));
    (await seedHistoricalRequestCompletion(queue, request.id, "Not a git repository", 1, "cwd was wrong"));

    const retried = (await queue.retry(request.id));
    const updated = (await queue.update(retried.id, { cwd: "/correct/repo" }));
    expect(updated).toMatchObject({
      status: "pending",
      cwd: "/correct/repo",
      exit_code: null,
      error: null,
      output: "",
      resolved_at: null,
      issue_closures: ["umbrella789"],
    });
    expect(events.some((event) => (
      event.event === "request:new" && (event.data as { request: { id: string } }).request.id === updated.id
    ))).toBe(true);
  });

  it("stores issue references and closures separately", async () => {
    const queue = createQueue();

    const request = (await queue.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change",
      command: "echo merge",
      title: "Merge with typed issue links",
      issue_references: ["umbrella123"],
      issue_closures: ["done456"]
    }));

    const fetched = (await queue.getRequest(request.id));
    expect(fetched?.issue_references).toEqual(["umbrella123"]);
    expect(fetched?.issue_closures).toEqual(["done456"]);
    expect(fetched?.issues).toBeNull();
  });

  it("records the output tail of a failed execution as its error, or the executor's own exception", async () => {
    const failing = createQueue({
      executor: async () => ({
        exit_code: 1,
        signal: null,
        stdout: "",
        stderr: "fatal: not a git repo\nfatal: merge failed\n",
        output: "fatal: not a git repo\nfatal: merge failed\n",
        started_at: Date.now(),
        finished_at: Date.now(),
      }),
    });
    const failed = (await failing.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change", command: "git merge --gpg-sign feature/x", title: "Merge feature/x" }));
    await approveFixtureRequest(failing, failed.id);
    expect(await waitForStatus(failing, failed.id, "failed"))
      .toMatchObject({ exit_code: 1, error: expect.stringContaining("fatal: merge failed") });

    const throwing = createQueue({ executor: async () => { throw new Error("Spawn failed: ENOENT"); } });
    const thrown = (await throwing.submit({ ...REQUEST_COMMAND_REVIEW,  type: "config-change", command: "nonexistent-command", title: "Bad command" }));
    await approveFixtureRequest(throwing, thrown.id);
    expect(await waitForStatus(throwing, thrown.id, "failed"))
      .toMatchObject({ exit_code: 1, error: "Spawn failed: ENOENT" });
  });
});
