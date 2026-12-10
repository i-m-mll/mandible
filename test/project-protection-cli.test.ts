// @vitest-environment node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ClientAuthenticator } from "../src/client-auth/authenticator.js";
import { setDb, type Db } from "../src/db.js";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import { OperatorSigningAuthority } from "../src/operator-signing/authority.js";
import { protectedBranchNames } from "../src/protected-branches.js";
import { registerProjectRoutes } from "../src/routes/projects.js";
import { registerUserRoutes } from "../src/routes/users.js";
import { Router } from "../src/server.js";
import { setupOperator } from "../src/users/store.js";
import { runCli, startStubDaemon, type StubDaemon } from "./helpers/cli-process.js";
import { migratedFileDb } from "./helpers/ledger-fixtures.js";
import { SoftwareOperatorSigner } from "./helpers/operator-signing-fixtures.js";

// `mandible project protect|unprotect` against the daemon's own protected-branches route, as the operator.
let root = "";
let repository = "";
let db: Db;
let signer: SoftwareOperatorSigner;
let projectId = "";
let daemon: StubDaemon;

const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const branches = () => [...protectedBranchNames(db, projectId)];

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mandible-protect-cli-")));
  db = migratedFileDb(path.join(root, "db"));
  setDb(db);
  const operatorId = setupOperator(db, { display_name: "Operator" }).id;
  const clientAuth = new ClientAuthenticator(db, { secretsDir: path.join(root, "auth") });
  const token = clientAuth.mintApiToken(operatorId).token;
  signer = new SoftwareOperatorSigner();
  const router = new Router({ clientAuth });
  const signing = new OperatorSigningAuthority(db, signer, path.join(root, "approval-keys"));
  registerUserRoutes(router, signing);
  registerProjectRoutes(router, signing);
  projectId = addProject(db, { project_key: "demo" }).id;
  repository = path.join(root, "repo");
  run(root, "init", "-q", "-b", "main", repository);
  run(repository, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "first");
  run(repository, "branch", "release");
  run(repository, "branch", "develop");
  addOrUpdateCheckout(db, "demo", { root: repository });
  const invoke = (method: string, url: string, body: unknown = {}) => router.invoke({ method, url, body, credential: token, transport: "http" });
  expect((await invoke("POST", "/api/users/operator/approval-key")).status).toBe(201);
  daemon = await startStubDaemon(async ({ method, url, body }) =>
    url.startsWith("/api/projects/demo/protected-branches") ? await invoke(method, url, body ?? {}) : undefined);
});

afterEach(async () => {
  await daemon.close();
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

it("protects and unprotects only the named branches, reading new ones from the repository it runs in", async () => {
  const protect = await runCli(["project", "protect", "demo", "develop", "main"], { env: daemon.env, cwd: repository });
  expect(protect.status, protect.stderr).toBe(0);
  expect(branches()).toEqual(["develop", "main"]);
  fs.mkdirSync(path.join(repository, "sub"));
  expect((await runCli(["project", "protect", "demo", "release"], { env: daemon.env, cwd: path.join(repository, "sub") })).status).toBe(0);
  expect(branches()).toEqual(["develop", "main", "release"]);

  const unprotect = await runCli(["project", "unprotect", "demo", "develop", "absent"], { env: daemon.env });
  expect(unprotect.status, unprotect.stderr).toBe(0);
  expect(branches()).toEqual(["main", "release"]);
});

it("signs nothing for a branch already protected in this repository, and protects a listed one that is not", async () => {
  expect((await runCli(["project", "protect", "demo", "main"], { env: daemon.env, cwd: repository })).status).toBe(0);
  const touches = signer.touches.length;
  const again = await runCli(["project", "protect", "demo", "main"], { env: daemon.env, cwd: repository });
  expect(again.status, again.stderr).toBe(0);
  expect(again.stdout).toMatch(/^already protected in .+: main$/m);
  expect(signer.touches).toHaveLength(touches);

  const other = path.join(root, "other");
  run(root, "init", "-q", "-b", "main", other);
  run(other, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "elsewhere");
  expect((await runCli(["project", "protect", "demo", "main"], { env: daemon.env, cwd: other })).status).toBe(0);
  expect(signer.touches).toHaveLength(touches + 1);
  expect(db.prepare("SELECT COUNT(*) AS n FROM project_protected_branches WHERE branch = 'main'").get()).toEqual({ n: 2 });
});

it("fails with the daemon's reason and changes nothing when the operator does not sign", async () => {
  expect((await runCli(["project", "protect", "demo", "main"], { env: daemon.env, cwd: repository })).status).toBe(0);
  signer.next.push({ result: "cancelled" });
  const result = await runCli(["project", "unprotect", "demo", "main"], { env: daemon.env });
  expect(result.status).toBe(1);
  expect(branches()).toEqual(["main"]);
});
