import { afterEach, beforeEach, expect, it } from "vitest";
import { setDb, type Db } from "../src/db.js";
import { Router } from "../src/server.js";
import { registerWorkUnitRoutes } from "../src/routes/work-units.js";
import { RequestQueue } from "../src/request-queue.js";
import { getOperator } from "../src/users/store.js";
import { PRODUCTION_EFFECTS } from "../src/security/effect-policy.js";
import { createMigratedDb, createLedgerProject, createLedgerIssue, REQUEST_COMMAND_REVIEW } from "./helpers/request-queue-fixtures.js";

let db: Db;
let router: Router;
let user: ReturnType<typeof getOperator> & {};
let repo: string;
let issue: string;
beforeEach(() => {
  db = createMigratedDb(); setDb(db); user = getOperator(db)!;
  const project = createLedgerProject(db, process.cwd()); repo = project.project.id;
  issue = createLedgerIssue(db, repo, "transfer").id;
  db.prepare("INSERT INTO sessions (id, app, status, conversation_id, owner_user_id) VALUES ('old','codex','active','old',?),('new','codex','active','new',?),('next','codex','active','next',?)").run(user.id, user.id, user.id);
  router = new Router({ clientAuth: { authenticate: () => ({ user_id: user.id, slug: user.slug,
    method: "local_socket", source: "local_socket", credential_id: null, effect_ceiling: PRODUCTION_EFFECTS }),
    mode: () => "strict", recordUnattributedWrite: () => undefined } });
  registerWorkUnitRoutes(router, {} as never);
});
afterEach(() => db.close());
const call = (session: string, method: string, url: string, body: unknown) => router.invoke({ method, url, body,
  ambient_identity: { provider: "codex", provider_session_id: session } });

it("explicitly transfers live responsibility, fences stale actors, and hands off without abandoning or stopping execution", async () => {
  const claimed = await call("old", "POST", "/api/work-units/claim", { issue_id: issue, repo_id: repo, branch: "feature/transfer", assigned_session_id: "old" });
  expect(claimed.status).toBe(201);
  const id = (claimed.body as { id: string }).id;
  const execution = db.prepare("SELECT provider, provider_session_id, assigned_session_id, assignment_target_json FROM work_units WHERE id = ?").get(id);
  expect((await call("new", "POST", "/api/work-units/activate", { issue_id: issue, repo_id: repo, branch: "feature/transfer" })).status).toBe(409);
  const assume = (session: string, generation: number, target?: string) => call(session, "POST", `/api/work-units/${id}/custody/assume`, {
    expected_generation: generation, reason: "Continue implementation", ...(target ? { target_session_id: target } : {}) });
  expect((await assume("new", 1)).status).toBe(200);
  expect(db.prepare("SELECT provider, provider_session_id, assigned_session_id, assignment_target_json FROM work_units WHERE id = ?").get(id)).toEqual(execution);
  expect((await call("old", "PATCH", `/api/work-units/${id}`, { expected_generation: 1, state: "committed" })).status).toBe(409);
  expect((await call("old", "PATCH", `/api/work-units/${id}`, { expected_generation: 2, state: "committed" })).status).toBe(403);
  expect((await assume("old", 1)).status).toBe(409);
  expect((await assume("new", 2, "next")).status).toBe(200);
  expect((await call("next", "POST", "/api/work-units/release", { id, expected_generation: 3, reason: "Ready for successor" })).status).toBe(200);
  expect(db.prepare("SELECT owner_user_id, responsibility_session_id, custody_generation, state FROM work_units WHERE id = ?").get(id))
    .toEqual({ owner_user_id: null, responsibility_session_id: null, custody_generation: 4, state: "open" });
  expect((await call("new", "POST", "/api/work-units/claim", { issue_id: issue, repo_id: repo, branch: "feature/transfer" })).status).toBe(409);
  expect((await assume("new", 4)).status).toBe(200);
  expect(db.prepare("SELECT count(*) AS count FROM responsibility_events WHERE entity_kind = 'work_unit' AND entity_id = ?").get(id)).toEqual({ count: 4 });
});

it("lets the successor withdraw an unbound approval request while preserving authorship, review revisions and approval state", async () => {
  const queue = new RequestQueue({ db });
  const request = await queue.submit({ ...REQUEST_COMMAND_REVIEW, type: "config-change", command: "printf reviewed", title: "Reviewed command", repo,
    session_id: "old", requester_evidence_method: "session_claim" }, user.id);
  const actor = (session: string) => ({ kind: "agent" as const, user_id: user.id, session_id: session, evidence_method: "session_claim" });
  queue.assumeRequestResponsibility(request.id, actor("new"), "Continue review", 1, 0);
  expect(() => queue.assumeRequestResponsibility(request.id, actor("old"), "Stale takeover", 1, 0)).toThrow();
  await expect(queue.withdraw(request.id, "Stale author", actor("old"), 1, 1)).rejects.toMatchObject({ code: "custody_required" });
  await expect(queue.withdraw(request.id, "Stale review", actor("new"), 0, 1)).rejects.toMatchObject({ code: "lifecycle_conflict" });
  expect(await queue.getRequest(request.id)).toMatchObject({ status: "pending", session_id: "old", requested_by_user_id: user.id, approved_by_user_id: null, execution_evidence_id: null });
  await queue.withdraw(request.id, "Replacement planned", actor("new"), 1, 1);
  expect(await queue.getRequest(request.id)).toMatchObject({ status: "withdrawn", session_id: "old", requested_by_user_id: user.id, approved_by_user_id: null });
  expect(queue.listLifecycleEvents(request.id).map(event => event.event_type)).toEqual(["submitted", "withdrawn"]);
});

const claude = (session: string, agent: string) => (method: string, url: string, body: unknown) => router.invoke({ method, url, body,
  ambient_identity: { provider: "claude", session_id: session, agent_id: agent } });
const custody = (id: string) => db.prepare("SELECT responsibility_session_id, custody_generation FROM work_units WHERE id = ?").get(id);

it("gives a session's main thread its subagent's authority without moving custody, and refuses siblings and strangers", async () => {
  const claimed = await claude("S", "worker")("POST", "/api/work-units/claim", { issue_id: issue, repo_id: repo, branch: "feature/subagent" });
  const id = (claimed.body as { id: string }).id;
  const held = custody(id);
  const resolve = (actor: ReturnType<typeof claude>) => actor("PATCH", `/api/work-units/${id}`, { expected_generation: 1, state: "resolved" });
  expect((await resolve(claude("S", "sibling"))).status).toBe(403);
  expect((await resolve(claude("U", "U"))).status).toBe(403);
  const parent = await resolve(claude("S", "S"));
  expect(parent).toMatchObject({ status: 200, body: { state: "resolved", authority_path: "ancestor" } });
  expect(custody(id)).toEqual(held);
});

it("gives a session the authority of a session its conversation lineage reaches", async () => {
  const insert = db.prepare(`INSERT INTO conversations (id, source, source_hash, source_mtime, started_at, session_id, parent_conversation_id)
    VALUES (?, 'claude_code', '', 0, '', ?, ?)`);
  insert.run("top", "T", null); insert.run("mid", "M", "top"); insert.run("leaf", "L", "mid");
  const claimed = await claude("L", "L")("POST", "/api/work-units/claim", { issue_id: issue, repo_id: repo, branch: "feature/lineage" });
  const id = (claimed.body as { id: string }).id;
  const resolve = (actor: ReturnType<typeof claude>) => actor("PATCH", `/api/work-units/${id}`, { expected_generation: 1, state: "resolved" });
  expect((await resolve(claude("U", "U"))).status).toBe(403);
  expect(await resolve(claude("T", "T"))).toMatchObject({ status: 200, body: { authority_path: "ancestor" } });
});

it("records an ancestor's revision and withdrawal of its descendant's request as ancestor authority", async () => {
  const queue = new RequestQueue({ db });
  const worker = "agent:claude:S:worker";
  const request = await queue.submit({ ...REQUEST_COMMAND_REVIEW, type: "config-change", command: "printf reviewed", title: "Reviewed command", repo,
    session_id: worker, requester_evidence_method: "session_claim" }, user.id);
  const actor = (session: string) => ({ user_id: user.id, session_id: session, evidence_method: "session_claim", authority_path: "custodian" as const });
  await queue.update(request.id, { title: "Revised by parent" }, actor("agent:claude:S:S"), 1, 0);
  await expect(queue.withdraw(request.id, "Sibling", actor("agent:claude:S:sibling"), 2, 0)).rejects.toMatchObject({ code: "custody_required" });
  await queue.withdraw(request.id, "Parent withdraws", actor("agent:claude:S:S"), 2, 0);
  expect(queue.listLifecycleEvents(request.id).map(({ event_type, authority_path }) => ({ event_type, authority_path }))).toEqual([
    { event_type: "submitted", authority_path: "custodian" },
    { event_type: "revised", authority_path: "ancestor" },
    { event_type: "withdrawn", authority_path: "ancestor" },
  ]);
});

it("refuses a descendant taking its ancestor's unit with the handoff the ancestor runs, and lets an unrelated session take it", async () => {
  const claimed = await claude("S", "S")("POST", "/api/work-units/claim", { issue_id: issue, repo_id: repo, branch: "feature/ancestor" });
  const id = (claimed.body as { id: string }).id;
  const worker = claude("S", "worker");
  const check = async (actor: ReturnType<typeof claude>) =>
    (await actor("GET", `/api/work-units/custody-check?repo_id=${repo}&branch=feature/ancestor&issue_id=${issue}`, undefined)).body as
      { outcome: string; adopt_command: string | null; handoff_command: string | null };
  const fromWorker = await check(worker);
  expect(fromWorker).toMatchObject({ outcome: "held", adopt_command: null });
  const taken = await worker("POST", `/api/work-units/${id}/custody/assume`, { expected_generation: 1, reason: "Take the parent's unit" });
  expect(taken).toMatchObject({ status: 403, body: { code: "ancestor_holds", ancestor_session_id: "agent:claude:S:S", handoff_command: fromWorker.handoff_command } });
  const activated = await worker("POST", "/api/work-units/activate", { issue_id: issue, repo_id: repo, branch: "feature/ancestor" });
  expect(activated.body).toMatchObject({ code: "ancestor_holds", takeover_command: null, handoff_command: fromWorker.handoff_command });
  expect(custody(id)).toEqual({ responsibility_session_id: "agent:claude:S:S", custody_generation: 1 });

  expect(fromWorker.handoff_command).toMatch(/^mandible work-unit custody-assume --id \S+ --expected-generation 1 --reason '.+' --session 'agent:claude:S:worker'$/);
  expect(await check(claude("U", "U"))).toMatchObject({ outcome: "held", handoff_command: null });
  expect((await claude("U", "U")("POST", `/api/work-units/${id}/custody/assume`, { expected_generation: 1, reason: "Unrelated takeover" })).status).toBe(200);
});

it("refuses a descendant taking its ancestor's unbound approval request", async () => {
  const queue = new RequestQueue({ db });
  const request = await queue.submit({ ...REQUEST_COMMAND_REVIEW, type: "config-change", command: "printf reviewed", title: "Reviewed command", repo,
    session_id: "old", requester_evidence_method: "session_claim" }, user.id);
  const actor = (session: string) => ({ kind: "agent" as const, user_id: user.id, session_id: session, evidence_method: "session_claim" });
  queue.assumeRequestResponsibility(request.id, actor("agent:claude:S:S"), "Coordinate review", 1, 0);
  let refusal: unknown;
  try { queue.assumeRequestResponsibility(request.id, actor("agent:claude:S:worker"), "Take the parent's request", 1, 1); } catch (error) { refusal = error; }
  expect(refusal).toMatchObject({ code: "custody_required", details: { code: "ancestor_holds", ancestor_session_id: "agent:claude:S:S" } });
  expect((refusal as { details: { handoff_command: string } }).details.handoff_command)
    .toMatch(/^mandible request responsibility assume \S+ --reason '.+' --expected-revision 1 --expected-custody-generation 1 --session 'agent:claude:S:worker'$/);
  queue.assumeRequestResponsibility(request.id, actor("unrelated"), "Unrelated takeover", 1, 1);
});
