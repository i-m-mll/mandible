import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { expect, it, vi } from "vitest";
import { RequestHookManager } from "../src/request-hooks.js";
import { RequestQueue } from "../src/request-queue.js";
import { ClientAuthenticator } from "../src/client-auth/authenticator.js";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { registerRequestRoutes } from "../src/routes/request.js";
import { Router } from "../src/server.js";
import { getOperator } from "../src/users/store.js";
import { REQUEST_MERGE_REVIEW, approveFixtureRequest, awaitFixtureResolution, commitOnBranch, createRequestCheckRepo, git, publishFixtureExecution, registerFixtureCheckout, waitForStatus } from "./helpers/request-queue-fixtures.js";
import { createMigratedDb } from "./helpers/ledger-fixtures.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";

it("retries a failed hook through the CLI and real route without replaying the merge or claiming premature completion", async () => {
  const dir = fs.mkdtempSync(path.join(testRuntimeRoot, "retry-cli-"));
  const db = createMigratedDb({ operator: { slug: "retry-cli" } });
  const operator = getOperator(db)!;
  const auth = new ClientAuthenticator(db, { secretsDir: path.join(dir, "credentials") });
  const token = auth.mintApiToken(operator.id).token;
  const hooks = new RequestHookManager(db);
  let queue!: RequestQueue;
  const executor = vi.fn((options: Parameters<typeof publishFixtureExecution>[1]) => publishFixtureExecution(queue, options));
  queue = new RequestQueue({ db, hookManager: hooks, executor, backgroundMaintenance: false });
  const router = new Router({ clientAuth: auth });
  registerRequestRoutes(router, queue, inlineLedgerReader(() => db));
  // A published, approval-signed merge: only convergence remains to be repaired.
  const repo = createRequestCheckRepo();
  commitOnBranch(repo, "feature/retry", { "retry.txt": "retry\n" });
  db.prepare("INSERT INTO work_repos (id, root, name, default_branch, dir_exists, excluded) VALUES ('retry-cli', ?, 'retry-cli', 'main', 1, 0)").run(fs.realpathSync(repo));
  registerFixtureCheckout(db, repo);
  const submitted = await queue.submit({ ...REQUEST_MERGE_REVIEW, type: "merge", title: "Retry fixture",
    command: "mandible auth merge feature/retry --into main", repo: "retry-cli", cwd: repo, base_branch: "main",
    head_branch: "feature/retry", merge_head_sha: git(repo, ["rev-parse", "feature/retry"]), execution_mode: "daemon" });
  const requestId = submitted.id;
  await awaitFixtureResolution(queue, requestId, async () => {
    await approveFixtureRequest(queue, requestId);
    await waitForStatus(queue, requestId, "completed");
  });
  await queue.drainFinalizers();
  const evidenceId = queue.getRequestReference(requestId)!.execution_evidence_id;
  expect(evidenceId).toBeTruthy();
  const marker = path.join(dir, "repaired");
  const hook = hooks.create({ repo_pattern: "retry-cli", request_type: "merge", label: "Repair hook", position: 0,
    required: true, command: `test -f '${marker}'` });
  const request = queue.getRequestReference(requestId)!;
  await hooks.executeHooks(request);
  db.prepare("UPDATE request_hook_executions SET state = 'failed', max_attempts = attempts WHERE request_id = ?").run(requestId);
  expect(queue.convergenceForRequest(requestId).state).toBe("failed");
  const before = hooks.getRun(requestId, hook.id)!.attempts;
  const mergeExecutions = executor.mock.calls.length;
  let posts = 0;
  let disconnect = false;
  const server = http.createServer(async (req, res) => {
    if (req.url === "/api/instance") {
      res.setHeader("Content-Type", "application/json");
      const operations = router.operationCatalog("test");
      res.end(JSON.stringify({ instance: { role: "main", operational_mutations: "allow",
        instance_id: operations.runtime.instance_id, backend_generation: operations.runtime.backend_generation }, operations }));
      return;
    }
    if (req.method === "POST") {
      posts += 1;
      if (disconnect) { req.socket.destroy(); return; }
    }
    if (!await router.handle(req, res)) { res.statusCode = 404; res.end(); }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = (server.address() as { port: number }).port;
    const run = (...args: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn("zsh", ["bin/mandible", "request", "retry-convergence", requestId, ...args], {
        cwd: process.cwd(), timeout: 15_000,
        env: { ...process.env, MANDIBLE_BASE: `http://127.0.0.1:${port}`, MANDIBLE_TOKEN: token,
          MANDIBLE_HTTP_RETRIES: "3", MANDIBLE_NO_KEYCHAIN_TOKEN: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "", stderr = "";
      child.stdout.on("data", data => { stdout += data; });
      child.stderr.on("data", data => { stderr += data; });
      child.once("error", reject);
      child.once("close", code => resolve({ code, stdout, stderr }));
    });
    const failed = await run("--hook", hook.id);
    expect(failed.code, failed.stderr).toBe(1);
    expect(failed.stderr).toContain("Convergence failed");
    expect(failed.stdout).not.toContain("complete");
    expect(hooks.getRun(requestId, hook.id)!.attempts).toBe(before + 1);
    const failedJson = await run("--json");
    expect(failedJson.code, failedJson.stderr).toBe(1);
    expect(JSON.parse(failedJson.stdout).convergence.state).toBe("failed");
    fs.writeFileSync(marker, "repaired");
    const complete = await run("--hook", hook.id, "--json");
    expect(complete.code, complete.stderr).toBe(0);
    expect(JSON.parse(complete.stdout).convergence.state).toBe("complete");
    expect(hooks.getRun(requestId, hook.id)!.attempts).toBe(before + 3);

    const running = hooks.create({ repo_pattern: "retry-cli", request_type: "merge", label: "Already running", position: 1,
      required: true, command: "exit 0" });
    hooks.planRuns(request);
    db.prepare("UPDATE request_hook_executions SET state = 'running' WHERE request_id = ? AND hook_id = ?").run(requestId, running.id);
    const pending = await run();
    expect(pending.code, pending.stderr).toBe(0);
    expect(pending.stdout).toContain("retry admitted, still running");
    expect(pending.stdout).not.toContain("complete");
    const pendingJson = await run("--json");
    expect(pendingJson.code, pendingJson.stderr).toBe(0);
    expect(JSON.parse(pendingJson.stdout).convergence.state).toBe("pending");

    disconnect = true;
    const postsBeforeDisconnect = posts;
    const unconfirmed = await run();
    expect(unconfirmed.code).toBe(1);
    expect(unconfirmed.stderr).toContain("outcome unconfirmed");
    expect(unconfirmed.stderr).toContain(`mandible request show ${requestId}`);
    expect(unconfirmed.stdout).not.toContain("complete");
    expect(posts).toBe(postsBeforeDisconnect + 1);
    expect(executor.mock.calls.length).toBe(mergeExecutions);
    expect(queue.getRequestReference(requestId)).toMatchObject({ status: "completed", exit_code: 0, execution_evidence_id: evidenceId });
  } finally {
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await queue.dispose();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
