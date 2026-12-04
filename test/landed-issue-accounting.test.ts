/**
 * Issue 9395f25 — a merge request accounts for every issue it lands. Each test
 * names the wrong behaviour it catches.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { RequestQueue } from "../src/request-queue.js";
import { setDb, type Db } from "../src/db.js";
import { triageLandedOpen } from "../src/landed-issues.js";
import { createOutcomeReporter } from "../src/notices/report.js";
import { LedgerOpenChildrenError, LedgerStore } from "../src/ledger/store.js";
import { registerWorkUnitRoutes } from "../src/routes/work-units.js";
import { requestSnapshot } from "../src/request-snapshot.js";
import type { RequestLifecycleActor, RequestActionInput, RequestInput } from "../src/types.js";
import { getOperator, setupOperator } from "../src/users/store.js";
import { authenticatedTestRouter } from "./helpers/authenticated-router.js";
import { REQUEST_MERGE_REVIEW, approveFixtureRequest, awaitFixtureResolution, commitOnBranch, createRequestCheckRepo, createLedgerProject, createMigratedDb, git, publishFixtureExecution, recordPassingCandidateAcceptance, registerWorkRepo, waitForStatus } from "./helpers/request-queue-fixtures.js";
import { createNoopHookManager } from "./helpers/noop-hook-manager.js";
import { fixtureOperatorSigning, operatorCaller } from "./helpers/operator-signing-fixtures.js";
import { createLedgerIssue, SYSTEM_ACTOR } from "./helpers/ledger-fixtures.js";
import { linkRequestToLedgerIssue } from "../src/ledger/operational-links.js";

let db: Db;
let repo: string;
let projectId: string;
let store: LedgerStore;
let queue: RequestQueue;

beforeEach(() => {
  db = createMigratedDb();
  repo = fs.realpathSync(createRequestCheckRepo());
  projectId = createLedgerProject(db, repo).project.id;
  registerWorkRepo(db, repo);
  store = new LedgerStore(db);
  queue = new RequestQueue({ db, executor: async (options) => publishFixtureExecution(queue, options) });
});

afterEach(async () => {
  await queue.dispose();
  db.close();
});

function issue(title: string, workerStatus: "none" | "blocked" | "done" = "none") {
  const created = createLedgerIssue(db, { project_id: projectId, title, kind: "feature" });
  return workerStatus === "none" ? created : store.setWorkerStatus(created.id, workerStatus, SYSTEM_ACTOR);
}

function parent(of: { id: string }, child: { id: string }) {
  store.linkRelationshipEdges({
    actor: SYSTEM_ACTOR, provenance: "manual", link_type: "parent_child",
    source_entity: { entity_type: "issue", entity_id: of.id },
    target_entities: [{ entity_type: "issue", entity_id: child.id }],
  });
}

function unit(id: string, of: { id: string }, branch: string, state = "committed", repoId = path.basename(repo)) {
  db.prepare(`INSERT INTO work_units (id, issue_id, ledger_issue_id, repo_id, branch, kind, state, created_at)
    VALUES (?, ?, ?, ?, ?, 'solo', ?, 1)`).run(id, of.id, of.id, repoId, branch, state);
}

async function land(requestId: string) {
  await awaitFixtureResolution(queue, requestId, async () => {
    await approveFixtureRequest(queue, requestId);
    await waitForStatus(queue, requestId, "completed");
  });
  await queue.drainFinalizers();
}

function submit(head: string, patch: Partial<RequestInput> = {}) {
  return queue.submit({ ...REQUEST_MERGE_REVIEW, type: "merge", title: `Merge ${head}`,
    command: `mandible auth merge ${head} --into main`, repo: path.basename(repo), cwd: repo, target_repo_root: repo,
    base_branch: "main", head_branch: head, merge_head_sha: git(repo, ["rev-parse", head]), execution_mode: "daemon",
    ...patch });
}

async function editDecisions<T>(requestId: string, edit: (actor: RequestLifecycleActor, revision: number, generation: number) => Promise<T>): Promise<T> {
  const request = (await queue.getRequest(requestId))!;
  const actor = { user_id: request.requested_by_user_id!, evidence_method: "api_token" };
  return edit(actor, queue.lifecycleRevision(requestId)!, queue.requestResponsibility(request).custody_generation);
}

function approveAsFixtureOperatorAt(requestId: string, revision: number) {
  const internals = queue as unknown as { operatorSigning: unknown };
  internals.operatorSigning ??= fixtureOperatorSigning(db);
  return queue.approveAsOperator(requestId, operatorCaller(getOperator(db)!.id), revision);
}

const keepOpen = (target: { short_id: string }, remainder: string) =>
  ({ kind: "issue_keep_open" as const, target_issue_ref: target.short_id, payload: { remainder } });

/** The request's issue closures as [issue ref, conditional, state]. */
const closures = (requestId: string) => queue.listActions(requestId).filter((action) => action.kind === "issue_close")
  .map((action) => [action.target_issue_ref, action.payload.when_released === true, action.state]);

const resolvesLinks = (requestId: string) => db.prepare(
  "SELECT issue_id FROM ledger_request_issue_links WHERE request_id = ? AND link_type = 'resolves'").all(requestId);

const leftOpen = (requestId: string) => createOutcomeReporter(db)(requestId)!.left_open.map((entry) => entry.issue);

/** The release the convergence settle path runs once hooks complete; the noop hook manager has no runs to settle. */
const releaseWithheldClosures = async (requestId: string) =>
  (queue as unknown as { releaseWithheldClosures(request: unknown): Promise<void> })
    .releaseWithheldClosures((await queue.getRequest(requestId))!);

const unitState = (id: string) => db.prepare("SELECT state, landed_commit FROM work_units WHERE id = ?").get(id);

describe("landed issue accounting", () => {
  it("refuses a request that lands an undecided issue, printing the flags that decide it", async () => {
    const undecided = issue("Partly delivered", "blocked");
    commitOnBranch(repo, "feature/partial", { "partial.txt": "partial\n" });
    unit("wu-partial", undecided, "feature/partial");

    await expect(submit("feature/partial")).rejects.toThrow(
      `--closes-issue ${undecided.short_id}   or   --keeps-open ${undecided.short_id}=<what remains>`);
    const kept = await submit("feature/partial", { actions: [keepOpen(undecided, "Needs a production measurement")] });
    expect(kept.issue_accounting).toMatchObject({
      closing: [], held: [], kept_open: [{ issue_id: undecided.id, remainder: "Needs a production measurement" }],
    });
  });

  // Issue 08a9b4d — a merge once closed the project's maintenance log as delivered.
  it("merges a branch whose unit is on the maintenance issue and leaves the issue open", async () => {
    const log = store.maintenanceIssue(projectId, SYSTEM_ACTOR);
    commitOnBranch(repo, "feature/chore", { "chore.txt": "chore\n" });
    unit("wu-chore", log, "feature/chore");

    const request = await submit("feature/chore");
    expect(request.issue_accounting).toEqual({ closing: [], kept_open: [], held: [] });
    await land(request.id);

    expect((await queue.getRequest(request.id))!.status).toBe("completed");
    expect(closures(request.id)).toEqual([]);
    expect(store.getIssue(log.id).status).toBe("open");
  });

  // Issue 2115ad5 — a log is never closed by a merge, so naming one under --closes-issue is refused.
  it.each(["maintenance", "tracker"] as const)("refuses --closes-issue naming a %s issue", async (kind) => {
    const logged = kind === "maintenance"
      ? store.maintenanceIssue(projectId, SYSTEM_ACTOR)
      : createLedgerIssue(db, { project_id: projectId, title: "API changes", kind });
    commitOnBranch(repo, "feature/chore", { "chore.txt": "chore\n" });

    await expect(submit("feature/chore", {
      issue_closures: [logged.short_id], actions: [{ kind: "issue_close", target_issue_ref: logged.short_id, payload: {} }],
    })).rejects.toThrow(`--closes-issue ${logged.short_id} refused`);
    expect(store.getIssue(logged.id).status).toBe("open");
  });

  it.each(["maintenance", "tracker"] as const)("refuses claiming work on a %s issue", async (kind) => {
    setDb(db);
    if (!getOperator(db)) setupOperator(db, { slug: "landed-operator" });
    const router = authenticatedTestRouter(getOperator(db)!);
    registerWorkUnitRoutes(router, {} as never);
    const logged = kind === "maintenance"
      ? store.maintenanceIssue(projectId, SYSTEM_ACTOR)
      : createLedgerIssue(db, { project_id: projectId, title: "API changes", kind });

    const claim = await router.invoke({ method: "POST", url: "/api/work-units/claim",
      body: { issue_id: logged.id, repo_id: path.basename(repo), branch: "feature/chore" } });
    expect(claim).toMatchObject({ status: 409, body: { error: "issue_not_claimable" } });
    expect(db.prepare("SELECT count(*) AS n FROM work_units").get()).toEqual({ n: 0 });
  });

  it("binds the delivery unit by a --keeps-open decision alone, leaving its issue open with the remainder (issue 68bd554)", async () => {
    if (!getOperator(db)) setupOperator(db, { slug: "landed-operator" });
    const operator = getOperator(db)!;
    const partial = issue("Partly delivered", "blocked");
    commitOnBranch(repo, "feature/kept", { "kept.txt": "kept\n" });
    unit("wu-kept", partial, "feature/kept");
    db.prepare("UPDATE work_units SET owner_user_id = ?, custody_generation = 1 WHERE id = 'wu-kept'").run(operator.id);

    const request = await queue.submit({ ...REQUEST_MERGE_REVIEW, type: "merge", title: "Merge feature/kept",
      command: "mandible auth merge feature/kept --into main", repo: path.basename(repo), cwd: repo, target_repo_root: repo,
      base_branch: "main", head_branch: "feature/kept", merge_head_sha: git(repo, ["rev-parse", "feature/kept"]), execution_mode: "daemon",
      require_delivery_custody: true, actions: [keepOpen(partial, "Needs a production measurement")] }, operator.id);
    expect(request.custody_work_unit_id).toBe("wu-kept");
    expect(request.issue_accounting).toMatchObject({ closing: [], kept_open: [{ issue_id: partial.id }] });

    await land(request.id);
    expect(store.getIssue(partial.id)).toMatchObject({ status: "open", remainder: "Needs a production measurement" });
  });

  describe("a held issue decided closed closes once the merge finds it released (issue 2927dd8)", () => {
    function twoRepositoryIssue() {
      const multi = issue("Two-repository issue", "done");
      commitOnBranch(repo, "feature/multi", { "multi.txt": "multi\n" });
      unit("wu-here", multi, "feature/multi");
      unit("wu-there", multi, "feature/multi", "committed", "other-repository");
      return multi;
    }

    it("stages a conditional closure outside the request's closures and links, and skips it while the other unit is unmerged", async () => {
      const multi = twoRepositoryIssue();
      const request = await submit("feature/multi");
      expect(request.issue_accounting!.held).toEqual([expect.objectContaining({ issue_id: multi.id, closes_by: "done" })]);
      expect(closures(request.id)).toEqual([[multi.short_id, true, "staged"]]);
      expect(request.issue_closures).toEqual([]);
      expect(resolvesLinks(request.id)).toEqual([]);
      const conditional = queue.listActions(request.id).find((action) => action.kind === "issue_close")!;
      await expect(editDecisions(request.id, (actor, revision, generation) => queue.deleteAction(request.id, conditional.id, actor, revision, generation)))
        .rejects.toThrow(`${multi.short_id} closes once released without a named closure`);

      await land(request.id);
      expect(closures(request.id)).toEqual([[multi.short_id, true, "skipped_held"]]);
      expect(store.getIssue(multi.id).status).toBe("open");
      expect(unitState("wu-there")).toEqual({ state: "committed", landed_commit: null });
      expect(leftOpen(request.id)).toEqual([multi.short_id]);
    });

    it("closes the issue when its other unit resolved before the merge, and does not list it as left open", async () => {
      const multi = twoRepositoryIssue();
      const request = await submit("feature/multi");
      db.prepare("UPDATE work_units SET state = 'resolved', resolved_at = 2 WHERE id = 'wu-there'").run();

      await land(request.id);
      expect(store.getIssue(multi.id)).toMatchObject({ status: "closed", resolution: "delivered" });
      expect(leftOpen(request.id)).toEqual([]);
    });

    it.each([["one", "two"], ["two", "one"]])("closes an issue split over two requests with the last to merge (%s first)", async (first, second) => {
      const split = issue("Split over two branches", "done");
      for (const name of ["one", "two"]) {
        commitOnBranch(repo, `feature/${name}`, { [`${name}.txt`]: `${name}\n` });
        git(repo, ["checkout", "main"]);
        unit(`wu-${name}`, split, `feature/${name}`);
      }
      const requests: Record<string, { id: string }> = {};
      for (const name of ["one", "two"]) requests[name] = await submit(`feature/${name}`);
      for (const name of ["one", "two"]) expect(closures(requests[name]!.id)).toEqual([[split.short_id, true, "staged"]]);

      await land(requests[first]!.id);
      expect(store.getIssue(split.id).status).toBe("open");
      await land(requests[second]!.id);
      expect(store.getIssue(split.id).status).toBe("closed");
    });

    it("leaves the unit of another live lane of the issue committed when the first lane merges (issue 618ae40)", async () => {
      const split = issue("Split over two branches", "done");
      for (const name of ["one", "two"]) {
        commitOnBranch(repo, `feature/${name}`, { [`${name}.txt`]: `${name}\n` });
        unit(`wu-${name}`, split, `feature/${name}`);
      }
      const request = await submit("feature/one", { issue_closures: [split.short_id], actions: [{ kind: "issue_close", target_issue_ref: split.short_id, payload: {} }] });
      // The CLI once also sent --closes-issue refs as legacy `issues`, which linked the request as resolving the issue.
      linkRequestToLedgerIssue(db, { request_id: request.id, issue_ref: split.id, link_type: "resolves" });

      await land(request.id);
      expect(closures(request.id)).toEqual([[split.short_id, true, "skipped_held"]]);
      expect(unitState("wu-two")).toEqual({ state: "committed", landed_commit: null });
      expect(store.getIssue(split.id).status).toBe("open");
    });

    describe("an unconditional closure resolves only the units its merge landed (issue 618ae40)", () => {
      async function closingFirstLane() {
        const done = issue("Done when the first lane merges", "done");
        commitOnBranch(repo, "feature/one", { "one.txt": "one\n" });
        unit("wu-one", done, "feature/one");
        const request = await submit("feature/one", { issue_closures: [done.short_id], actions: [{ kind: "issue_close", target_issue_ref: done.short_id, payload: {} }] });
        expect(closures(request.id)).toEqual([[done.short_id, false, "staged"]]);
        return { done, request };
      }

      it("leaves a unit another request holds in its custody", async () => {
        const { done, request } = await closingFirstLane();
        commitOnBranch(repo, "feature/two", { "two.txt": "two\n" });
        unit("wu-two", done, "feature/two");
        const holder = await submit("feature/two", { issue_closures: [done.short_id] });
        db.prepare("UPDATE work_units SET request_id = ? WHERE id = 'wu-two'").run(holder.id);
        // With its branch gone only custody marks the unit as the holder's work.
        git(repo, ["branch", "-D", "feature/two"]);

        await land(request.id);
        expect(db.prepare("SELECT state, landed_commit, request_id FROM work_units WHERE id = 'wu-two'").get())
          .toEqual({ state: "committed", landed_commit: null, request_id: holder.id });
      });

      it("leaves a unit in another repository committed", async () => {
        const { done, request } = await closingFirstLane();
        unit("wu-there", done, "feature/one", "committed", "other-repository");

        await land(request.id);
        expect(unitState("wu-there")).toEqual({ state: "committed", landed_commit: null });
      });

      it("leaves an unheld lane whose live branch the merge does not contain committed", async () => {
        const { done, request } = await closingFirstLane();
        commitOnBranch(repo, "feature/two", { "two.txt": "two\n" });
        unit("wu-two", done, "feature/two");

        await land(request.id);
        expect(unitState("wu-two")).toEqual({ state: "committed", landed_commit: null });
      });
    });

    it("leaves a held issue with no decision open without asking, and --closes-issue makes its closure conditional", async () => {
      const unfinished = issue("Held, not done");
      commitOnBranch(repo, "feature/multi", { "multi.txt": "multi\n" });
      unit("wu-here", unfinished, "feature/multi");
      unit("wu-there", unfinished, "feature/multi", "committed", "other-repository");

      const undecided = await submit("feature/multi");
      expect(undecided.issue_accounting!.held).toEqual([expect.not.objectContaining({ closes_by: expect.anything() })]);
      expect(closures(undecided.id)).toEqual([]);
      const named = await submit("feature/multi", { issue_closures: [unfinished.short_id] });
      expect(named.issue_accounting!.held).toEqual([expect.objectContaining({ issue_id: unfinished.id, closes_by: "closes_issue" })]);
      expect(closures(named.id)).toEqual([[unfinished.short_id, true, "staged"]]);
      expect(named.issue_closures).toEqual([]);

      await land(undecided.id);
      expect(store.getIssue(unfinished.id).status).toBe("open");
    });

    it("keeps a held done issue open with its remainder when --keeps-open names it", async () => {
      const multi = twoRepositoryIssue();
      const request = await submit("feature/multi", { actions: [keepOpen(multi, "The other repository's half")] });
      expect(request.issue_accounting).toMatchObject({ held: [], kept_open: [{ issue_id: multi.id }] });
      expect(closures(request.id)).toEqual([]);

      await land(request.id);
      expect(store.getIssue(multi.id)).toMatchObject({ status: "open", remainder: "The other repository's half" });
    });

    it.each([true, false])("closes a parent held by an open child only once that child is closed (child closed before the merge: %s)", async (childClosed) => {
      const umbrella = issue("Umbrella", "done");
      const remaining = issue("Remaining lane");
      parent(umbrella, remaining);
      commitOnBranch(repo, "integration/umbrella", { "umbrella.txt": "umbrella\n" });
      unit("wu-umbrella", umbrella, "integration/umbrella");
      const request = await submit("integration/umbrella");
      expect(request.issue_accounting!.held).toEqual([expect.objectContaining({
        issue_id: umbrella.id, open_children: [remaining.short_id], unmerged_units: [], closes_by: "done",
      })]);
      if (childClosed) store.setIssueStatus(remaining.id, "closed", "delivered", SYSTEM_ACTOR);

      await land(request.id);
      expect(store.getIssue(umbrella.id).status).toBe(childClosed ? "closed" : "open");
      expect(closures(request.id)).toEqual([[umbrella.short_id, true, childClosed ? "applied" : "skipped_held"]]);
    });

    it("closes a conditionally closing child and the parent it holds in one merge, child first", async () => {
      const umbrella = issue("Umbrella", "done");
      const lane = issue("Lane", "done");
      parent(umbrella, lane);
      commitOnBranch(repo, "integration/both", { "both.txt": "both\n" });
      unit("wu-umbrella", umbrella, "integration/both");
      unit("wu-lane", lane, "integration/both");
      unit("wu-lane-there", lane, "integration/both", "committed", "other-repository");
      const request = await submit("integration/both", { issue_closures: [umbrella.short_id] });
      expect(closures(request.id)).toEqual([[lane.short_id, true, "staged"], [umbrella.short_id, true, "staged"]]);
      db.prepare("UPDATE work_units SET state = 'resolved', resolved_at = 2 WHERE id = 'wu-lane-there'").run();

      await land(request.id);
      expect([store.getIssue(lane.id).status, store.getIssue(umbrella.id).status]).toEqual(["closed", "closed"]);
    });

    it("keeps a conditional closure staged while convergence is pending and skips it as still held on release, leaving the other unit alone", async () => {
      await queue.dispose();
      const hooks = createNoopHookManager();
      let withheld = true;
      hooks.convergence = () => ({ state: withheld ? "pending" : "complete", hooks: [] });
      hooks.listRuns = () => [];
      queue = new RequestQueue({ db, hookManager: hooks, executor: async (options) => publishFixtureExecution(queue, options) });
      const multi = twoRepositoryIssue();
      const request = await submit("feature/multi");

      await land(request.id);
      expect(closures(request.id)).toEqual([[multi.short_id, true, "staged"]]);
      withheld = false;
      await releaseWithheldClosures(request.id);
      expect(closures(request.id)).toEqual([[multi.short_id, true, "skipped_held"]]);
      expect(unitState("wu-there")).toEqual({ state: "committed", landed_commit: null });
      expect(store.getIssue(multi.id).status).toBe("open");
    });

    it("judges a parent held by children the same request closes only after convergence releases them (issue afba373)", async () => {
      await queue.dispose();
      let withheld = true;
      const hooks = createNoopHookManager();
      hooks.convergence = () => ({ state: withheld ? "pending" : "complete", hooks: [] });
      hooks.listRuns = () => [];
      queue = new RequestQueue({ db, hookManager: hooks, executor: async (options) => publishFixtureExecution(queue, options) });
      const umbrella = issue("Umbrella", "done");
      const lanes = [issue("Lane one", "done"), issue("Lane two", "done")];
      commitOnBranch(repo, "integration/lanes", { "lanes.txt": "lanes\n" });
      unit("wu-umbrella", umbrella, "integration/lanes");
      lanes.forEach((lane, index) => { parent(umbrella, lane); unit(`wu-lane-${index}`, lane, "integration/lanes"); });
      unit("wu-umbrella-there", umbrella, "integration/lanes", "committed", "other-repository");
      const request = await submit("integration/lanes", { issue_closures: [umbrella.short_id] });
      db.prepare("UPDATE work_units SET state = 'resolved', resolved_at = 2 WHERE id = 'wu-umbrella-there'").run();
      const byIssue = () => Object.fromEntries(closures(request.id).map(([ref, ...rest]) => [ref, rest]));

      await land(request.id);
      expect(byIssue()).toEqual({
        [lanes[0].short_id]: [false, "staged"], [lanes[1].short_id]: [false, "staged"], [umbrella.short_id]: [true, "staged"],
      });
      withheld = false;
      await releaseWithheldClosures(request.id);
      expect(byIssue()).toEqual({
        [lanes[0].short_id]: [false, "applied"], [lanes[1].short_id]: [false, "applied"], [umbrella.short_id]: [true, "applied"],
      });
      expect(store.getIssue(umbrella.id).status).toBe("closed");
    });
  });

  it("closes a named child before its parent, derives the parent above and the issue it fixes, and the merge applies exactly that", async () => {
    const program = issue("Program", "done");
    const umbrella = issue("Umbrella", "done");
    const child = issue("Finished lane");
    const fixedLater = issue("Symptom");
    const kept = issue("Follow-up", "blocked");
    parent(program, umbrella);
    parent(umbrella, child);
    store.linkRelationshipEdges({
      actor: SYSTEM_ACTOR, provenance: "manual", link_type: "fixed_by",
      source_entity: { entity_type: "issue", entity_id: fixedLater.id },
      target_entities: [{ entity_type: "issue", entity_id: umbrella.id }],
    });
    db.prepare(`INSERT INTO work_units (id, issue_id, ledger_issue_id, repo_id, branch, kind, state, created_at)
      VALUES ('wu-program', ?, ?, ?, NULL, 'solo', 'resolved', 1)`).run(program.id, program.id, path.basename(repo));
    commitOnBranch(repo, "integration/delivery", { "delivery.txt": "delivery\n" });
    unit("wu-delivery", umbrella, "integration/delivery");
    unit("wu-follow-up", kept, "integration/delivery");

    const request = await submit("integration/delivery", {
      issue_closures: [child.short_id],
      actions: [keepOpen(kept, "Second half after [issue:" + child.short_id + "]")],
    });
    const closing = request.issue_accounting!.closing.map((entry) => entry.issue_id);
    expect(new Set(closing)).toEqual(new Set([program.id, umbrella.id, child.id, fixedLater.id]));
    expect(closing.indexOf(child.id)).toBeLessThan(closing.indexOf(umbrella.id));
    expect(closing.indexOf(umbrella.id)).toBeLessThan(closing.indexOf(program.id));

    await land(request.id);
    for (const closed of [program, umbrella, child, fixedLater]) expect(store.getIssue(closed.id).status).toBe("closed");
    expect(store.getIssue(kept.id)).toMatchObject({ status: "open", remainder: `Second half after [issue:${child.short_id}]` });
    expect(db.prepare(`SELECT source_issue_id FROM ledger_issue_relationship_sources
      WHERE source_entity_type = 'issue_remainder' AND target_issue_id = ? AND deleted_at IS NULL`).all(child.id))
      .toEqual([{ source_issue_id: kept.id }]);
    const mergeSha = git(repo, ["rev-parse", "main"]);
    expect(db.prepare("SELECT landed_commit FROM work_units WHERE id = 'wu-delivery'").get()).toEqual({ landed_commit: mergeSha });
  });

  it("does not derive children: an open child nothing lands holds its parent and stays out of the set", async () => {
    const umbrella = issue("Umbrella", "done");
    const untouched = issue("Untouched lane");
    const doneElsewhere = issue("Done lane, not landed here", "done");
    parent(umbrella, untouched);
    parent(umbrella, doneElsewhere);
    commitOnBranch(repo, "integration/partial", { "partial.txt": "partial\n" });
    unit("wu-umbrella", umbrella, "integration/partial");

    const { closing, kept_open, held } = (await submit("integration/partial")).issue_accounting!;
    expect({ closing, kept_open, held: held.map((entry) => entry.issue_id) }).toEqual({ closing: [], kept_open: [], held: [umbrella.id] });
    expect(new Set(held[0]!.open_children)).toEqual(new Set([untouched.short_id, doneElsewhere.short_id]));
  });

  it("holds an issue whose other unit is in another repository, even on a branch of the same name", async () => {
    const multi = issue("Two-repository issue", "done");
    commitOnBranch(repo, "feature/multi", { "multi.txt": "multi\n" });
    unit("wu-here", multi, "feature/multi");
    unit("wu-there", multi, "feature/multi", "committed", "other-repository");

    const request = await submit("feature/multi");
    expect(request.issue_accounting).toMatchObject({
      closing: [], held: [{ issue_id: multi.id, unmerged_units: [{ id: "wu-there", branch: "feature/multi" }] }],
    });
  });

  it("holds an issue whose unit's last known commit this repository does not have, instead of failing submission", async () => {
    const issueWithGoneWork = issue("Work recorded elsewhere", "done");
    commitOnBranch(repo, "feature/here", { "here.txt": "here\n" });
    unit("wu-here", issueWithGoneWork, "feature/here");
    unit("wu-gone", issueWithGoneWork, "feature/gone");
    db.prepare("INSERT INTO branches (repo_root, branch, last_commit_hash) VALUES (?, 'feature/gone', ?)").run(repo, "ab".repeat(20));

    const request = await submit("feature/here");
    expect(request.issue_accounting).toMatchObject({
      closing: [], held: [{ issue_id: issueWithGoneWork.id, unmerged_units: [{ id: "wu-gone", branch: "feature/gone" }] }],
    });
  });

  it("accounts for an abandoned unit whose branch the head lands, as the finalizer resolves it", async () => {
    const abandoned = issue("Abandoned, then merged", "blocked");
    commitOnBranch(repo, "feature/abandoned", { "abandoned.txt": "abandoned\n" });
    unit("wu-abandoned", abandoned, "feature/abandoned", "abandoned");

    await expect(submit("feature/abandoned")).rejects.toThrow(`--closes-issue ${abandoned.short_id}`);
  });

  it("accounts for a request submitted while a queued request's branch is gone", async () => {
    commitOnBranch(repo, "feature/stale", { "stale.txt": "stale\n" });
    await submit("feature/stale");
    git(repo, ["branch", "-D", "feature/stale"]);
    const undecided = issue("Partly delivered", "blocked");
    commitOnBranch(repo, "feature/live", { "live.txt": "live\n" });
    unit("wu-live", undecided, "feature/live");

    await expect(submit("feature/live")).rejects.toThrow(`--closes-issue ${undecided.short_id}`);
  });

  it("refuses revising what an accounted request closes, so a held issue stays open through the merge", async () => {
    const held = issue("Held by other work", "done");
    commitOnBranch(repo, "feature/one", { "one.txt": "one\n" });
    commitOnBranch(repo, "feature/two", { "two.txt": "two\n" });
    unit("wu-one", held, "feature/one");
    unit("wu-two", held, "feature/two");
    const request = await submit("feature/one");
    expect(request.issue_accounting!.held).toEqual([expect.objectContaining({ issue_id: held.id })]);

    await expect(queue.update(request.id, { issue_closures: [held.short_id] })).rejects.toMatchObject({ status: 409 });
    await land(request.id);
    expect(store.getIssue(held.id).status).toBe("open");
  });

  it("refuses vetoing a closure of an accounted request, since its parent's closure depends on it", async () => {
    const umbrella = issue("Umbrella", "done");
    const child = issue("Lane", "done");
    parent(umbrella, child);
    commitOnBranch(repo, "feature/veto", { "veto.txt": "veto\n" });
    unit("wu-umbrella", umbrella, "feature/veto");
    unit("wu-child", child, "feature/veto");
    const request = await submit("feature/veto");
    const childClosure = queue.listActions(request.id).find((action) => action.target_issue_ref === child.short_id)!;

    expect(() => queue.setActionVeto(request.id, childClosure.id, true)).toThrow("mandible request action add|edit|rm");
  });

  it("finds an issue whose unit wt merge resolved into the integration branch after that branch is gone", async () => {
    setDb(db);
    if (!getOperator(db)) setupOperator(db, { slug: "landed-operator" });
    const router = authenticatedTestRouter(getOperator(db)!);
    registerWorkUnitRoutes(router, {} as never);
    const lane = issue("Lane merged by wt merge", "done");
    commitOnBranch(repo, "feature/lane", { "lane.txt": "lane\n" });
    const claim = await router.invoke({ method: "POST", url: "/api/work-units/claim",
      body: { issue_id: lane.id, repo_id: path.basename(repo), branch: "feature/lane" } });
    expect(claim.status).toBe(201);
    const unitId = (claim.body as { id: string }).id;
    git(repo, ["checkout", "-b", "integration/lanes", "main"]);
    git(repo, ["merge", "--no-ff", "--no-edit", "feature/lane"]);
    git(repo, ["checkout", "main"]);
    const tip = git(repo, ["rev-parse", "feature/lane"]);
    const generation = (db.prepare("SELECT custody_generation FROM work_units WHERE id = ?").get(unitId) as { custody_generation: number }).custody_generation;
    const resolved = await router.invoke({ method: "PATCH", url: `/api/work-units/${unitId}`,
      body: { expected_generation: generation, state: "resolved" } });
    expect(resolved.status).toBe(200);
    git(repo, ["branch", "-D", "feature/lane"]);

    expect(db.prepare("SELECT landed_commit FROM work_units WHERE id = ?").get(unitId)).toEqual({ landed_commit: tip });
    const request = await submit("integration/lanes");
    expect(request.issue_accounting!.closing).toEqual([expect.objectContaining({ issue_id: lane.id, by: "done" })]);
  });

  it("refuses to close an issue while it has an open child", () => {
    const umbrella = issue("Umbrella", "done");
    const child = issue("Open lane");
    parent(umbrella, child);
    expect(() => store.setIssueStatus(umbrella.id, "closed", "delivered", SYSTEM_ACTOR)).toThrow(LedgerOpenChildrenError);
    expect(store.getIssue(umbrella.id).status).toBe("open");
    store.setIssueStatus(child.id, "closed", "delivered", SYSTEM_ACTOR);
    expect(store.setIssueStatus(umbrella.id, "closed", "delivered", SYSTEM_ACTOR).status).toBe("closed");
  });

  it("replaces a closure with a keep-open in place, keeping the candidate and refusing an approval of the earlier revision", async () => {
    const partial = issue("Partly delivered", "blocked");
    const finished = issue("Finished", "done");
    commitOnBranch(repo, "feature/edit", { "edit.txt": "edit\n" });
    unit("wu-edit", partial, "feature/edit");
    unit("wu-finished", finished, "feature/edit");
    const request = await submit("feature/edit", { issue_closures: [partial.short_id] });
    recordPassingCandidateAcceptance(db, request.id);
    const candidate = () => db.prepare(`SELECT merge_head_sha, merge_preflight_base_sha, merge_candidate_tree_sha, merge_candidate_pin_sha
      FROM requests WHERE id = ?`).get(request.id);
    const acceptances = () => db.prepare("SELECT * FROM request_candidate_acceptances WHERE request_id = ?").all(request.id);
    const [before, acceptedBefore, reviewed] = [candidate(), acceptances(), queue.lifecycleRevision(request.id)!];

    await editDecisions(request.id, (actor, revision, generation) =>
      queue.addAction(request.id, keepOpen(partial, "Needs a production measurement"), actor, revision, generation));

    const edited = (await queue.getRequest(request.id))!;
    expect(edited.issue_accounting).toMatchObject({
      closing: [{ issue_id: finished.id, by: "done" }], held: [],
      kept_open: [{ issue_id: partial.id, remainder: "Needs a production measurement" }],
    });
    expect(edited.issue_closures).toEqual([finished.short_id]);
    expect(queue.listActions(request.id).map((action) => [action.kind, action.target_issue_ref]).sort())
      .toEqual([["issue_close", finished.short_id], ["issue_keep_open", partial.short_id]]);
    expect(candidate()).toEqual(before);
    expect(acceptedBefore).toHaveLength(1);
    expect(acceptances()).toEqual(acceptedBefore);
    expect(queue.lifecycleRevision(request.id)).toBeGreaterThan(reviewed);
    await expect(approveAsFixtureOperatorAt(request.id, reviewed)).rejects.toThrow("changed since it was shown");
    await land(request.id);
    expect(store.getIssue(partial.id)).toMatchObject({ status: "open", remainder: "Needs a production measurement" });
    expect(store.getIssue(finished.id).status).toBe("closed");
  });

  it("refuses an edit that leaves a landed issue undecided, naming the command that decides it, and writes nothing", async () => {
    const partial = issue("Partly delivered", "blocked");
    commitOnBranch(repo, "feature/undecided", { "undecided.txt": "undecided\n" });
    unit("wu-undecided", partial, "feature/undecided");
    const request = await submit("feature/undecided", { actions: [keepOpen(partial, "Needs a measurement")] });
    const keep = queue.listActions(request.id).find((action) => action.kind === "issue_keep_open")!;
    const snapshot = () => requestSnapshot(db, request.id);
    const [before, revision] = [snapshot(), queue.lifecycleRevision(request.id)];

    await expect(editDecisions(request.id, (actor, expected, generation) => queue.deleteAction(request.id, keep.id, actor, expected, generation)))
      .rejects.toThrow(`--kind issue_close --issue ${partial.short_id}`);
    expect(snapshot()).toBe(before);
    expect(queue.lifecycleRevision(request.id)).toBe(revision);
  });

  it("request check reports an undecided landed issue as refused, and with its deciding flag the accounting submission stores", async () => {
    const partial = issue("Partly delivered", "blocked");
    const finished = issue("Finished", "done");
    commitOnBranch(repo, "feature/check", { "check.txt": "check\n" });
    unit("wu-partial", partial, "feature/check");
    unit("wu-finished", finished, "feature/check");
    const preview = async (actions: RequestActionInput[]) => {
      const input = { repo: path.basename(repo), base_branch: "main", head_branch: "feature/check", cwd: repo };
      return queue.previewIssueAccounting(input, await queue.checkMergeIndependence(input), actions);
    };

    const undecided = await preview([]);
    expect(undecided).toMatchObject({ ok: false, refusals: [{ kind: "undecided", issues: [expect.objectContaining({ issue_id: partial.id })] }] });
    expect(undecided!.ok ? "" : undecided!.message).toContain(`--closes-issue ${partial.short_id}`);
    const keep = keepOpen(partial, "Needs a measurement");
    const decided = await preview([keep]);
    expect(decided).toMatchObject({ ok: true });
    expect((await submit("feature/check", { actions: [keep] })).issue_accounting).toEqual(decided!.issue_accounting);
  });

  it("clears a remainder when its issue closes", () => {
    const kept = issue("Kept open", "done");
    store.setIssueRemainder(kept.id, "Waits on the release", SYSTEM_ACTOR);
    store.setIssueStatus(kept.id, "closed", "delivered", SYSTEM_ACTOR);
    expect(store.getIssue(kept.id)).toMatchObject({ remainder: null, remainder_set_at: null });
  });

  it("triages landed open issues by reach and groups them by remainder and parent", async () => {
    commitOnBranch(repo, "integration/lanes", { "lanes.txt": "lanes\n" });
    const onIntegration = git(repo, ["rev-parse", "integration/lanes"]);
    const onMain = git(repo, ["rev-parse", "main"]);
    const requestId = "11111111-0000-4000-8000-000000000000";
    const unprotectedRequestId = "22222222-0000-4000-8000-000000000000";
    const completedInto = (id: string, base: string) => db.prepare(`INSERT INTO requests (id, type, command, title, status, output, base_branch, created_at, updated_at, expires_at)
      VALUES (?, 'merge', 'true', 'Fixture', 'completed', '', ?, 1, 1, 1)`).run(id, base);
    completedInto(requestId, "main");
    completedInto(unprotectedRequestId, "release");
    const resolved = (id: string, of: { id: string }, landed: string | null, requestId: string | null = null) =>
      db.prepare(`INSERT INTO work_units (id, issue_id, ledger_issue_id, repo_id, branch, kind, state, landed_commit, request_id, created_at)
        VALUES (?, ?, ?, ?, NULL, 'solo', 'resolved', ?, ?, 1)`).run(id, of.id, of.id, path.basename(repo), landed, requestId);

    const byRequest = issue("Merged by request", "done");
    resolved("wu-request", byRequest, null, requestId);
    const byUngatedRequest = issue("Merged into an unprotected branch by request", "done");
    resolved("wu-ungated-request", byUngatedRequest, null, unprotectedRequestId);
    const onProtected = issue("Landed on main", "done");
    resolved("wu-main", onProtected, onMain);
    const inIntegration = issue("Sitting in integration");
    resolved("wu-integration", inIntegration, onIntegration);
    const legacy = issue("Resolved before landed commits", "done");
    resolved("wu-legacy", legacy, null);
    const kept = issue("Kept open", "done");
    resolved("wu-kept", kept, onMain);
    store.setIssueRemainder(kept.id, "Waits on the release", SYSTEM_ACTOR);
    const live = issue("Still worked on", "done");
    resolved("wu-live-old", live, onMain);
    unit("wu-live", live, "feature/live");
    const holder = issue("Has an open child", "done");
    resolved("wu-holder", holder, onMain);
    const closedParent = issue("Closed parent", "done");
    store.setIssueStatus(closedParent.id, "closed", "delivered", SYSTEM_ACTOR);
    const orphan = issue("Open under a closed parent");
    parent(closedParent, orphan);
    parent(holder, issue("Open child"));

    const triage = await triageLandedOpen(db, projectId);
    const reach = Object.fromEntries(triage.without_remainder.map((row) => [row.issue_id, row.reach]));
    expect(reach).toEqual({
      [byRequest.id]: "protected", [byUngatedRequest.id]: "unprotected", [onProtected.id]: "protected", [inIntegration.id]: "unprotected", [legacy.id]: "unknown",
    });
    expect(triage.with_remainder).toEqual([expect.objectContaining({ issue_id: kept.id, remainder: "Waits on the release", reach: "protected" })]);
    expect(triage.under_closed_parent).toEqual([expect.objectContaining({
      issue_id: orphan.id, parent: { issue: closedParent.short_id, status: "closed" }, reach: null,
    })]);
  });
});
