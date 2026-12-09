// @vitest-environment node
import { migratedFileDb } from './helpers/ledger-fixtures.js';
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { setDb, type Db } from "../src/db.js";
import { ClientAuthenticator } from "../src/client-auth/authenticator.js";
import { attributionForRequest } from "../src/client-auth/authz.js";
import { Router } from "../src/server.js";
import { registerUserRoutes } from "../src/routes/users.js";
import { registerProjectRoutes } from "../src/routes/projects.js";
import { execFileSync } from "node:child_process";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import { protectedBranchNames } from "../src/protected-branches.js";
import { branchCoverage } from "../src/protection-anchors.js";
import { OPERATOR_STATEMENT_NAMESPACE, OperatorSigningAuthority, listTrustChanges, verifySshSignature } from "../src/operator-signing/authority.js";
import { addBinding, createUser, listCredentials, setupOperator } from "../src/users/store.js";
import { SoftwareOperatorSigner } from "./helpers/operator-signing-fixtures.js";

let db: Db; let root: string; let auth: ClientAuthenticator; let router: Router;
let agentId: string; let operatorId: string; let operatorToken: string; let agentToken: string;
let signer: SoftwareOperatorSigner; let signing: OperatorSigningAuthority; let projectId: string; let repo: string;
const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const commit = (cwd: string, message: string) =>
  run(cwd, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", message);
function repository(name: string, commits: number): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(root, `${name}-`)));
  run(dir, "init", "-q", "-b", "main");
  for (let i = 0; i < commits; i += 1) commit(dir, `c${i}`);
  return dir;
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-signed-actions-"));
  db = migratedFileDb(path.join(root, "db")); setDb(db);
  operatorId = setupOperator(db, { display_name: "Operator" }).id;
  const agent = createUser(db, { slug: "agent", kind: "agent", display_name: "Agent" }); agentId = agent.id;
  addBinding(db, agent.id, { binding_type: "provider_session_env", value: "CODEX_THREAD_ID" });
  auth = new ClientAuthenticator(db, { secretsDir: path.join(root, "auth") });
  operatorToken = auth.mintApiToken(operatorId).token;
  agentToken = auth.mintApiToken(agentId).token;
  signer = new SoftwareOperatorSigner();
  signing = new OperatorSigningAuthority(db, signer, path.join(root, "approval-keys"));
  router = new Router({ clientAuth: auth });
  registerUserRoutes(router, signing); registerProjectRoutes(router, signing);
  projectId = addProject(db, { project_key: "demo" }).id;
  repo = repository("repo", 1);
  run(repo, "branch", "develop");
  addOrUpdateCheckout(db, "demo", { root: repo });
  router.post("/api/write", (req, res) => res.json({ user: req.client_identity?.user_id, session: req.client_identity?.session_id,
    attribution: attributionForRequest(db, req) }), { operation: { id: "ordinary-write", effects: ["ledger:write"], requestSchema: null, reportingCategory: "ledger" }, fileRpc: "allow" });
});
afterEach(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

const asOperator = (method: string, url: string, body: unknown = {}) => router.invoke({ method, url, body, credential: operatorToken, transport: "http" });
const setBranches = (branches: string[]) => asOperator("PUT", "/api/projects/demo/protected-branches", { branches, repository: repo });
const branches = () => [...protectedBranchNames(db, projectId)];
const rules = () => db.prepare("SELECT branch, anchor_sha, protected_tip_sha FROM project_protected_branches WHERE project_id = ? ORDER BY branch, anchor_sha").all(projectId);
const enroll = (confirm_bootstrap?: boolean) => asOperator("POST", "/api/users/operator/approval-key", confirm_bootstrap ? { confirm_bootstrap } : {});
const enclaveKey = () => listCredentials(db, operatorId).find((credential) => credential.custody === "enclave")!;

it("attributes tokenless writes to their agent session and rejects unknown managed identities instead of human-authoring them", async () => {
  const ambientIdentity = { provider: "codex", provider_session_id: "worker-session" };
  const response = await router.invoke({ method: "POST", url: "/api/write", body: {}, ambient_identity: ambientIdentity, transport: "local-socket" });
  expect(response).toMatchObject({ status: 200, body: { user: agentId, session: "worker-session", attribution: { user_id: agentId, evidence_method: "session_claim" } } });
  expect((await router.invoke({ method: "POST", url: "/api/write", body: {}, ambient_identity: { provider: "antigravity", provider_session_id: "unknown" }, transport: "local-socket" })).status).toBe(401);
});

it("performs courtesy actions on the route's identity check alone, without a touch", async () => {
  const body = { slug: "new-agent", kind: "agent", display_name: "New agent" };
  expect((await router.invoke({ method: "POST", url: "/api/users", body, credential: agentToken, transport: "http" })).status).toBe(403);
  expect((await asOperator("POST", "/api/users", body)).status).toBe(201);
  expect(signer.touches).toEqual([]);
});

it("refuses a signed action without an enrolled key, then bootstraps enrollment and signs with one touch", async () => {
  const before = branches();
  expect(await setBranches(["main"])).toMatchObject({ status: 409, body: { code: "operator_signature_approval_key_required" } });
  expect(branches()).toEqual(before);

  const enrolled = await enroll();
  expect(enrolled.status, JSON.stringify(enrolled.body)).toBe(201);
  expect(enrolled.body).toMatchObject({ trust_change: { kind: "approval_key_enrollment", authorization: "bootstrap" } });
  expect(signer.touches).toHaveLength(1);

  expect((await setBranches(["main"])).status).toBe(200);
  expect(branches()).toEqual(["main"]);
  expect(signer.touches).toHaveLength(2);
  expect(signer.touches[1]).toMatchObject({ namespace: OPERATOR_STATEMENT_NAMESPACE, key: signing.keyPath(enclaveKey().fingerprint) });
  const [change] = listTrustChanges(db).filter((entry) => entry.kind === "protected_branches");
  expect(change).toMatchObject({ authorization: "signed", signatures: [{ credential_id: enclaveKey().id, role: "approval_key" }] });
  expect(await verifySshSignature(enclaveKey().public_material!, OPERATOR_STATEMENT_NAMESPACE, change!.statement, change!.signatures[0]!.signature)).toBe(true);
});

it("signs the anchor and tip of each newly protected branch from the one repository named, and shows them on the sheet", async () => {
  // Another registered checkout of the project, ahead of the one named, contributes nothing.
  const other = path.join(root, "other");
  run(root, "clone", "-q", repo, other);
  commit(other, "ahead");
  addOrUpdateCheckout(db, "demo", { root: other });
  const put = (body: Record<string, unknown>) => asOperator("PUT", "/api/projects/demo/protected-branches", body);
  expect((await enroll()).status).toBe(201);

  expect(await put({ branches: ["main"] })).toMatchObject({ status: 422, body: { code: "repository_required" } });
  expect(await put({ branches: ["main", "absent"], repository: repo })).toMatchObject({ status: 422, body: { code: "branch_has_no_commits", branch: "absent" } });
  const touches = signer.touches.length;

  expect((await put({ branches: ["main"], repository: repo })).status).toBe(200);
  expect(signer.touches).toHaveLength(touches + 1);
  const anchor = { anchor: run(repo, "rev-list", "--max-parents=0", "main"), tip: run(repo, "rev-parse", "main") };
  expect(rules()).toEqual([{ branch: "main", anchor_sha: anchor.anchor, protected_tip_sha: anchor.tip }]);
  const change = listTrustChanges(db).find((entry) => entry.kind === "protected_branches")!;
  const identity = fs.realpathSync.native(path.join(repo, ".git"));
  expect(JSON.parse(change.statement).content).toMatchObject({ change: "protected_branches", repository: identity, added: { main: anchor } });
  expect(signer.touches.at(-1)!.reason).toContain(anchor.tip.slice(0, 10));
  expect(signer.touches.at(-1)!.reason).toContain(identity);

  // A branch that stays protected in the repository named keeps its rule; one added later is read from the repository named then.
  expect((await put({ branches: ["develop", "main"], repository: other })).status).toBe(422);
  run(other, "branch", "develop");
  expect((await put({ branches: ["develop", "main"], repository: other })).status).toBe(200);
  expect(rules()).toEqual([
    { branch: "develop", anchor_sha: run(other, "rev-list", "--max-parents=0", "main"), protected_tip_sha: run(other, "rev-parse", "main") },
    { branch: "main", anchor_sha: anchor.anchor, protected_tip_sha: anchor.tip },
  ]);
});

// Issue 60e5e03 — Protect Branch makes a branch protected in the repository named, whether or not the project lists it.
it("makes a listed rule with no anchor effective with one signed change, dropping its empty rows for this repository or none", async () => {
  expect((await enroll()).status).toBe(201);
  const unanchored = db.prepare("INSERT INTO project_protected_branches (project_id, branch, anchor_sha, repository, created_at) VALUES (?, 'main', NULL, ?, 0)");
  for (const repository of [null, fs.realpathSync.native(path.join(repo, ".git")), "/elsewhere/.git"]) unanchored.run(projectId, repository);
  const read = () => asOperator("GET", `/api/projects/demo/protected-branches?repository=${encodeURIComponent(repo)}`);
  expect(await read()).toMatchObject({ body: { branches: ["main"], not_in_effect: ["main"] } });
  const touches = signer.touches.length;
  expect(await setBranches(["main"])).toMatchObject({ status: 200, body: { changed: true } });
  expect(signer.touches).toHaveLength(touches + 1);
  expect(rules()).toEqual([
    { branch: "main", anchor_sha: null, protected_tip_sha: null },
    { branch: "main", anchor_sha: run(repo, "rev-list", "--max-parents=0", "main"), protected_tip_sha: run(repo, "rev-parse", "main") },
  ]);
  expect(db.prepare("SELECT repository FROM project_protected_branches WHERE project_id = ? AND anchor_sha IS NULL").all(projectId))
    .toEqual([{ repository: "/elsewhere/.git" }]);
  expect(await read()).toMatchObject({ body: { not_in_effect: [] } });
});

it("protects a branch rewritten from a new root with a second anchor, keeping the old history protected", async () => {
  expect((await enroll()).status).toBe(201);
  expect((await setBranches(["main"])).status).toBe(200);
  const old = path.join(root, "old-copy");
  run(root, "clone", "-q", repo, old);
  run(repo, "checkout", "-q", "--orphan", "rewritten");
  commit(repo, "new root");
  run(repo, "branch", "-f", "main", "rewritten");
  run(repo, "checkout", "-q", "main");
  const touches = signer.touches.length;
  expect(await setBranches(["main"])).toMatchObject({ status: 200, body: { changed: true } });
  expect(signer.touches).toHaveLength(touches + 1);
  expect(rules()).toHaveLength(2);
  const covered = (root: string) => branchCoverage(db, root, "main").kind;
  expect([covered(repo), covered(old)]).toEqual(["protected", "protected"]);
});

it("signs nothing and keeps the tip when the branch is already protected in the repository named", async () => {
  expect((await enroll()).status).toBe(201);
  expect((await setBranches(["main"])).status).toBe(200);
  const before = rules();
  commit(repo, "later");
  const touches = signer.touches.length;
  expect(await setBranches(["main"])).toMatchObject({ status: 200, body: { branches: ["main"], changed: false } });
  expect(signer.touches).toHaveLength(touches);
  expect(rules()).toEqual(before);
});

// Issue 60e5e03 (review L3) — a signed change either adds or removes, so the sheet names one of the two.
it("refuses a change that both protects and unprotects, and a repository path with a control character, signing nothing", async () => {
  expect((await enroll()).status).toBe(201);
  expect((await setBranches(["main"])).status).toBe(200);
  const before = rules();
  const touches = signer.touches.length;
  expect(await setBranches(["develop"])).toMatchObject({ status: 422, body: { code: "mixed_change" } });
  expect(await asOperator("PUT", "/api/projects/demo/protected-branches", { branches: ["develop", "main"], repository: `${repo}\nstop protecting main` }))
    .toMatchObject({ status: 400 });
  expect(rules()).toEqual(before);
  expect(signer.touches).toHaveLength(touches);
});

// Issue 60e5e03 (reviews d7ea0d10 F9, 41f0e626 T8) — the sheet shows the path, so no character can reorder or break its line.
it("refuses a repository path with a bidi override or a line separator, signing nothing, and accepts a zero-width joiner", async () => {
  expect((await enroll()).status).toBe(201);
  expect((await setBranches(["main"])).status).toBe(200);
  const before = rules();
  const touches = signer.touches.length;
  for (const mark of ["\u202E", "\u2028"]) {
    const response = await asOperator("PUT", "/api/projects/demo/protected-branches", { branches: ["develop", "main"], repository: `${repo}${mark}` });
    expect(response).toMatchObject({ status: 400, body: { code: "repository_path_refused" } });
    expect((response.body as { error: string }).error).toContain(`${repo}\\u{${mark.codePointAt(0)!.toString(16).toUpperCase()}}`);
  }
  expect(rules()).toEqual(before);
  expect(signer.touches).toHaveLength(touches);
  const joined = repository("family-\u{1F468}\u200D\u{1F469}", 1);
  addOrUpdateCheckout(db, "demo", { root: joined });
  expect((await asOperator("PUT", "/api/projects/demo/protected-branches", { branches: ["main"], repository: joined })).status).toBe(200);
});

// Issue 60e5e03 (review d58db8cd U1) — the refusal applies to the path the sheet would show, not only the one sent.
it("refuses a clean path whose resolved repository holds a bidi override or a line break, signing nothing", async () => {
  expect((await enroll()).status).toBe(201);
  const overridden = path.join(root, "over\u202Eride");
  fs.renameSync(repository("target", 1), overridden);
  const link = path.join(root, "clean-link");
  fs.symlinkSync(overridden, link);
  const main = repository("main", 1);
  const worktree = path.join(root, "clean-worktree");
  const gitDir = path.join(root, "git\u202Edir\nnext");
  run(main, "worktree", "add", "-q", "-b", "side", worktree);
  fs.renameSync(path.join(main, ".git"), gitDir);
  fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${path.join(gitDir, "worktrees", path.basename(worktree))}\n`);
  fs.writeFileSync(path.join(gitDir, "worktrees", path.basename(worktree), "commondir"), "../..\n");
  const touches = signer.touches.length;
  for (const named of [link, worktree]) {
    const response = await asOperator("PUT", "/api/projects/demo/protected-branches", { branches: ["main"], repository: named });
    expect([named, response]).toMatchObject([named, { status: 400, body: { code: "repository_path_refused" } }]);
  }
  expect(signer.touches).toHaveLength(touches);
  expect(rules()).toEqual([]);
});

// Issue 60e5e03 (review 41f0e626 T4) — what is signed and shown is what is stored.
it("signs, shows and stores the repository's resolved path when the request names it through a symlink", async () => {
  expect((await enroll()).status).toBe(201);
  const link = path.join(root, "link");
  fs.symlinkSync(repo, link);
  expect((await asOperator("PUT", "/api/projects/demo/protected-branches", { branches: ["main"], repository: link })).status).toBe(200);
  const canonical = fs.realpathSync.native(path.join(repo, ".git"));
  const signed = JSON.parse(listTrustChanges(db).find((entry) => entry.kind === "protected_branches")!.statement);
  expect(signed.content.repository).toBe(canonical);
  expect(signer.touches.at(-1)!.reason).toContain(`read from ${canonical}`);
  expect(db.prepare("SELECT repository FROM project_protected_branches WHERE project_id = ?").all(projectId)).toEqual([{ repository: canonical }]);
});

// Issue 60e5e03 (review 41f0e626 T5) — a signature covers the rules it saw.
it("refuses a change whose project's protected branches changed while it was signed, keeping the new name", async () => {
  expect((await enroll()).status).toBe(201);
  expect((await setBranches(["main"])).status).toBe(200);
  const sign = signer.sign.bind(signer);
  signer.sign = async (request, signal) => {
    db.prepare("INSERT INTO project_protected_branches (project_id, branch, created_at) VALUES (?, 'release', 0)").run(projectId);
    return sign(request, signal);
  };
  expect(await setBranches(["develop", "main"])).toMatchObject({ status: 409, body: { code: "protection_changed" } });
  expect(branches()).toEqual(["main", "release"]);
});

// Issue 60e5e03 (review d58db8cd U2, U3, U5) — a signature covers the project and the rows its sheet was opened on.
it("keeps a row merged in under a listed name while a stop-protecting sheet is open, and refuses the change", async () => {
  expect((await enroll()).status).toBe(201);
  expect((await setBranches(["main"])).status).toBe(200);
  const other = repository("other", 1);
  const source = addProject(db, { project_key: "source" }).id;
  db.prepare(`INSERT INTO project_protected_branches (project_id, branch, anchor_sha, repository, created_at) VALUES (?, 'main', ?, ?, 0)`)
    .run(source, run(other, "rev-list", "--max-parents=0", "main"), fs.realpathSync.native(path.join(other, ".git")));
  const sign = signer.sign.bind(signer);
  signer.sign = async (request, signal) => {
    // What the merge's protection handler writes.
    db.prepare(`INSERT OR IGNORE INTO project_protected_branches (project_id, branch, anchor_sha, protected_tip_sha, repository, created_at)
      SELECT ?, branch, anchor_sha, protected_tip_sha, repository, created_at FROM project_protected_branches WHERE project_id = ?`).run(projectId, source);
    db.prepare("DELETE FROM project_protected_branches WHERE project_id = ?").run(source);
    return sign(request, signal);
  };
  expect(await setBranches([])).toMatchObject({ status: 409, body: { code: "protection_changed" } });
  expect(db.prepare("SELECT repository FROM project_protected_branches WHERE project_id = ? ORDER BY repository").all(projectId))
    .toEqual([fs.realpathSync.native(path.join(other, ".git")), fs.realpathSync.native(path.join(repo, ".git"))].sort().map((repository) => ({ repository })));
});

it("files no row for a project merged away while its protect sheet is open", async () => {
  expect((await enroll()).status).toBe(201);
  const other = repository("other", 1);
  const source = addProject(db, { project_key: "source" }).id;
  addOrUpdateCheckout(db, "source", { root: other });
  const sign = signer.sign.bind(signer);
  signer.sign = async (request, signal) => {
    db.prepare("UPDATE ledger_project_checkouts SET project_id = ? WHERE project_id = ?").run(projectId, source);
    // The merge moves the source's feed to the target before it deletes the source.
    for (const table of ["ledger_change_log", "ledger_change_feed_state"]) db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(source);
    db.prepare("DELETE FROM ledger_projects WHERE id = ?").run(source);
    return sign(request, signal);
  };
  expect(await asOperator("PUT", "/api/projects/source/protected-branches", { branches: ["main"], repository: other }))
    .toMatchObject({ status: 409, body: { code: "protection_changed" } });
  expect(db.prepare("SELECT count(*) AS rows FROM project_protected_branches").get()).toEqual({ rows: 0 });
});

it("answers protection_changed to a second identical Protect that lands while the first is being signed", async () => {
  expect((await enroll()).status).toBe(201);
  // Listed but not in effect here, so the names are the same before and after.
  db.prepare("INSERT INTO project_protected_branches (project_id, branch, created_at) VALUES (?, 'main', 0)").run(projectId);
  const sign = signer.sign.bind(signer);
  signer.sign = async (request, signal) => {
    // The row the second Protect files: one signing waits for another, so it lands from a second instance.
    const { added: { main }, repository } = JSON.parse(request.message.toString()).content;
    db.prepare(`INSERT INTO project_protected_branches (project_id, branch, anchor_sha, protected_tip_sha, repository, created_at)
      VALUES (?, 'main', ?, ?, ?, 0)`).run(projectId, main.anchor, main.tip, repository);
    return sign(request, signal);
  };
  expect(await setBranches(["main"])).toMatchObject({ status: 409, body: { code: "protection_changed" } });
  expect(rules()).toHaveLength(2);
});

// Issue 60e5e03 (review H2) — the owner signs the root the commits record, whatever the repository's grafts or shallow file say.
it("signs the true root of a repository with grafts or a shallow file", async () => {
  expect((await enroll()).status).toBe(201);
  for (const file of ["info/grafts", "shallow"]) {
    const copy = repository(file.replace("/", "-"), 3);
    const trueRoot = run(copy, "rev-list", "--max-parents=0", "main");
    fs.writeFileSync(path.join(copy, ".git", file), `${run(copy, "rev-parse", "main~1")}\n`);
    db.prepare("DELETE FROM project_protected_branches WHERE project_id = ?").run(projectId);
    expect((await asOperator("PUT", "/api/projects/demo/protected-branches", { branches: ["main"], repository: copy })).status).toBe(200);
    const signed = listTrustChanges(db).map((entry) => JSON.parse(entry.statement).content)
      .find((content) => content.repository === fs.realpathSync.native(path.join(copy, ".git")));
    expect(signed.added.main.anchor).toBe(trueRoot);
    expect(rules()).toMatchObject([{ branch: "main", anchor_sha: trueRoot }]);
    expect(db.prepare("SELECT repository FROM project_protected_branches WHERE project_id = ?").all(projectId))
      .toEqual([{ repository: fs.realpathSync.native(path.join(copy, ".git")) }]);
  }
});

it("refuses forged, foreign, cancelled and failed helper output without changing state", async () => {
  expect((await enroll()).status).toBe(201);
  const before = branches();
  const foreign = new SoftwareOperatorSigner();
  const foreignKey = path.join(root, "foreign.key");
  await foreign.create(foreignKey);
  const foreignSignature = await foreign.sign({ key: foreignKey, namespace: OPERATOR_STATEMENT_NAMESPACE, message: Buffer.from("anything"), reason: "x" });
  if (foreignSignature.result !== "signed") throw new Error("fixture signing failed");

  signer.next.push({ result: "signed", signature: foreignSignature.signature });
  expect(await setBranches(["develop"])).toMatchObject({ status: 403, body: { code: "operator_signature_untrusted_signature" } });
  signer.next.push({ result: "signed", signature: "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n" });
  expect(await setBranches(["develop"])).toMatchObject({ status: 403, body: { code: "operator_signature_untrusted_signature" } });
  signer.next.push({ result: "cancelled" });
  expect(await setBranches(["develop"])).toMatchObject({ status: 409, body: { code: "operator_signature_cancelled" } });
  signer.next.push({ result: "failed", detail: "helper crashed" });
  expect(await setBranches(["develop"])).toMatchObject({ status: 502, body: { code: "operator_signature_signing_failed" } });
  expect(branches()).toEqual(before);
  expect(listTrustChanges(db).map((entry) => entry.kind)).toEqual(["approval_key_enrollment"]);
});

it("replaces a usable key with both signatures and revokes the old key", async () => {
  expect((await enroll()).status).toBe(201);
  expect((await setBranches(["main"])).status).toBe(200);
  const first = enclaveKey();
  const signedChange = listTrustChanges(db).find((entry) => entry.kind === "protected_branches")!;

  const replaced = await enroll();
  expect(replaced.status, JSON.stringify(replaced.body)).toBe(201);
  expect(replaced.body).toMatchObject({ trust_change: { authorization: "signed", signatures: [{ role: "new_key" }, { role: "approval_key", credential_id: first.id }] } });
  expect(signer.touches.slice(-2).map((touch) => touch.key)).toEqual([signing.keyPath(enclaveKey().fingerprint), signing.keyPath(first.fingerprint)]);
  const old = listCredentials(db, operatorId, { includeRevoked: true }).find((credential) => credential.id === first.id)!;
  expect(old).toMatchObject({ status: "revoked", custody: "enclave" });
  expect(enclaveKey().id).not.toBe(first.id);
  expect(await verifySshSignature(old.public_material!, OPERATOR_STATEMENT_NAMESPACE, signedChange.statement, signedChange.signatures[0]!.signature)).toBe(true);
  expect((await setBranches(["develop", "main"])).status).toBe(200);
  expect(signer.touches.at(-1)!.key).toBe(signing.keyPath(enclaveKey().fingerprint));
});

it("bootstraps automatically for a missing key, asks first for an unclassified failure, and never for a transient one", async () => {
  expect((await enroll()).status).toBe(201);
  const key = signing.keyPath(enclaveKey().fingerprint);

  signer.states.set(key, { state: "biometry_locked_out" });
  expect(await enroll()).toMatchObject({ status: 409, body: { code: "operator_signature_biometry_locked_out" } });
  signer.states.set(key, { state: "failed", detail: "unreadable wrapped key" });
  expect(await enroll()).toMatchObject({ status: 409, body: { code: "operator_signature_bootstrap_confirmation_required" } });
  expect(listTrustChanges(db)).toHaveLength(1);
  expect(await enroll(true)).toMatchObject({ status: 201, body: { trust_change: { authorization: "bootstrap" } } });

  fs.rmSync(signing.keyPath(enclaveKey().fingerprint));
  expect(await enroll()).toMatchObject({ status: 201, body: { trust_change: { authorization: "bootstrap" } } });
  expect(listCredentials(db, operatorId).filter((credential) => credential.custody === "enclave")).toHaveLength(1);
});

