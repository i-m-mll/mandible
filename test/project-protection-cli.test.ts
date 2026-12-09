import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runCli, startStubDaemon, type StubDaemon } from "./helpers/cli-process.js";

const route = "/api/projects/demo/protected-branches";
let daemon: StubDaemon | undefined;
afterEach(async () => { await daemon?.close(); daemon = undefined; });

async function protectionDaemon(initial: string[], refusal?: string) {
  let branches = initial;
  daemon = await startStubDaemon(({ method, url, body }) => {
    if (url !== route) return undefined;
    if (method === "GET") return { body: { branches } };
    if (method !== "PUT") return undefined;
    if (refusal) return { status: 403, body: { error: refusal } };
    const next = (body as { branches: string[] }).branches;
    // The stub's repository holds every listed branch protected already.
    const changed = next.join() !== branches.join();
    branches = next;
    return { body: { branches, changed } };
  });
  return { daemon, branches: () => branches, puts: () => daemon!.requests.filter(request => request.method === "PUT").length };
}

it("changes only the named branches and leaves the rest of the protected set in place", async () => {
  const stub = await protectionDaemon(["develop", "main"]);
  const repository = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mandible-protect-cli-")));
  try {
    execFileSync("git", ["init", "-q", repository]);
    fs.mkdirSync(path.join(repository, "sub"));
    const protect = await runCli(["project", "protect", "demo", "release", "main"], { env: stub.daemon.env, cwd: path.join(repository, "sub") });
    expect(protect.status, protect.stderr).toBe(0);
    expect(stub.branches().toSorted()).toEqual(["develop", "main", "release"]);
    // A newly protected branch is read from the repository the command runs in.
    expect(stub.daemon.requests.find((request) => request.method === "PUT")?.body).toMatchObject({ repository });
  } finally {
    fs.rmSync(repository, { recursive: true, force: true });
  }
  const unprotect = await runCli(["project", "unprotect", "demo", "develop", "absent"], { env: stub.daemon.env });
  expect(unprotect.status, unprotect.stderr).toBe(0);
  expect(stub.branches().toSorted()).toEqual(["main", "release"]);
  expect(stub.puts()).toBe(2);
});

it("asks the daemon to protect a listed branch in this repository and reports one already protected", async () => {
  const stub = await protectionDaemon(["main"]);
  const protect = await runCli(["project", "protect", "demo", "main"], { env: stub.daemon.env });
  expect(protect.status, protect.stderr).toBe(0);
  expect(protect.stdout).toMatch(/^already protected in .+: main$/m);
  const unprotect = await runCli(["project", "unprotect", "demo", "develop"], { env: stub.daemon.env });
  expect(unprotect.status, unprotect.stderr).toBe(0);
  expect(stub.puts()).toBe(1);
});

it("fails with the daemon's reason when the operator does not sign", async () => {
  const stub = await protectionDaemon(["main"], "operator signature declined");
  const result = await runCli(["project", "unprotect", "demo", "main"], { env: stub.daemon.env });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("operator signature declined");
  expect(stub.branches()).toEqual(["main"]);
});
