import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setDb, type Db } from "../src/db.js";
import { systemAction } from "../src/identity/resolver.js";
import { buildLedgerIssueDetailProjection } from "../src/ledger/issue-detail.js";
import { getLedgerIssueContentDigest, getLedgerIssueHead } from "../src/ledger/issue-heads.js";
import { resolveProjectForCheckout } from "../src/ledger/projects.js";
import { issueProgressByIssue } from "../src/ledger/issue-work-state.js";
import { LedgerStore } from "../src/ledger/store.js";
import { buildUmbrellaStatus } from "../src/routes/issues.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";

// Issue d9e59e8 — work units are the single source of an issue's branches and
// in-progress state, and a coordinator's issue head notices their lifecycle.

const SYSTEM_ACTOR = { attribution: systemAction() };
let tempDir = "";
let db: Db;
let store: LedgerStore;
let projectId = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-work-state-"));
  db = migratedMemoryDb();
  setDb(db);
  store = new LedgerStore(db);
  const root = path.join(tempDir, "repo");
  fs.mkdirSync(root, { recursive: true });
  projectId = resolveProjectForCheckout(db, {
    root,
    name: "repo",
    defaultBranch: "main",
    remoteUrl: "git@github.com:mll/work-state.git",
  }).project.id;
});

afterEach(() => {
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function makeIssue(title: string, kind: "umbrella" | "feature" = "feature") {
  return store.createIssue({ ...SYSTEM_ACTOR, project_id: projectId, title, kind, priority: "normal" });
}

function claim(id: string, issueId: string, branch: string, state = "open", createdAt = 100): void {
  db.prepare(
    `INSERT INTO work_units (id, issue_id, repo_id, branch, kind, state, created_at, ledger_issue_id)
     VALUES (?, ?, 'repo', ?, 'solo', ?, ?, ?)`,
  ).run(id, issueId.slice(0, 7), branch, state, createdAt, issueId);
}

function childSummary(umbrellaId: string): Record<string, unknown> {
  const status = buildUmbrellaStatus(db, umbrellaId) as { children: Array<Record<string, unknown>> };
  return status.children[0];
}

describe("work-unit derived issue facts", () => {
  it("umbrella child summaries and issue detail derive branch and in-progress state from a work unit", () => {
    const umbrella = makeIssue("Umbrella", "umbrella");
    const child = makeIssue("Child");
    store.linkRelationshipEdges({
      source_entity: { entity_type: "issue", entity_id: umbrella.id },
      target_entities: [{ entity_type: "issue", entity_id: child.id }],
      link_type: "parent_child",
      actor: SYSTEM_ACTOR,
    });
    expect(childSummary(umbrella.id)).toMatchObject({ worker_status: "none", branches: [] });

    claim("wu-live", child.id, "feature/live");
    claim("wu-gone", child.id, "feature/gone", "abandoned", 50);
    store.addIssueBranch(child.id, "feature/manual", "superseded", SYSTEM_ACTOR);
    const expectedBranches = [
      { branch: "feature/live", role: "primary", work_unit_id: "wu-live", work_unit_state: "open" },
      { branch: "feature/manual", role: "superseded", work_unit_id: null, work_unit_state: null },
    ];
    expect(childSummary(umbrella.id)).toMatchObject({ worker_status: "in_progress", branches: expectedBranches });
    const detail = buildLedgerIssueDetailProjection(db, child.id);
    expect(detail.worker_status).toBe("in_progress");
    expect(detail.issue_branches).toMatchObject(expectedBranches);

    // An explicit statement wins over a live lane.
    store.setWorkerStatus(child.id, "blocked", SYSTEM_ACTOR);
    expect(childSummary(umbrella.id)).toMatchObject({ worker_status: "blocked" });

    // A resolved lane keeps naming its branch but no longer means in progress.
    store.setWorkerStatus(child.id, "none", SYSTEM_ACTOR);
    db.prepare("UPDATE work_units SET state = 'resolved', resolved_at = 300 WHERE id = 'wu-live'").run();
    const resolved = buildLedgerIssueDetailProjection(db, child.id);
    expect(resolved.worker_status).toBe("none");
    expect(resolved.issue_branches[0]).toMatchObject({ branch: "feature/live", work_unit_state: "resolved" });
  });

  it("issue heads change when a work unit is claimed, committed, or resolved, without moving the content digest", () => {
    const issue = makeIssue("Lane");
    const contentDigest = getLedgerIssueContentDigest(db, issue.id);
    const seen = [getLedgerIssueHead(db, issue.id).digest];
    expect(seen[0]).toBe(contentDigest);

    const at = Date.now() + 1_000;
    claim("wu-1", issue.id, "feature/lane", "open", at);
    seen.push(getLedgerIssueHead(db, issue.id).digest);
    db.prepare("UPDATE work_units SET state = 'committed', activated_at = ? WHERE id = 'wu-1'").run(at + 1);
    seen.push(getLedgerIssueHead(db, issue.id).digest);
    db.prepare("UPDATE work_units SET state = 'resolved', resolved_at = ? WHERE id = 'wu-1'").run(at + 2);
    const head = getLedgerIssueHead(db, issue.id);
    seen.push(head.digest);

    expect(new Set(seen).size).toBe(4);
    expect(head).toMatchObject({ last_event_kind: "work_unit.resolved", last_event_at: at + 2 });
    expect(getLedgerIssueContentDigest(db, issue.id)).toBe(contentDigest);
  });

  it("issue progress counts live direct children and claims only open or committed work units", () => {
    const parent = makeIssue("Parent");
    const kids = ["open claimed", "open", "delivered", "duplicate", "wontfix", "deleted", "unlinked", "grandparent"].map((title) => makeIssue(title));
    const [openClaimed, , delivered, duplicate, wontfix, deleted, unlinked, grandparent] = kids;
    const link = (source: string, targets: string[]) => store.linkRelationshipEdges({
      source_entity: { entity_type: "issue", entity_id: source },
      target_entities: targets.map((id) => ({ entity_type: "issue" as const, entity_id: id })),
      link_type: "parent_child",
      actor: SYSTEM_ACTOR,
    });
    link(parent.id, kids.map((kid) => kid.id));
    link(grandparent.id, [makeIssue("Grandchild").id]);
    store.unlinkRelationshipEdges({
      source_entity: { entity_type: "issue", entity_id: parent.id },
      target_entities: [{ entity_type: "issue", entity_id: unlinked.id }],
      link_type: "parent_child",
      actor: SYSTEM_ACTOR,
    });
    db.prepare("UPDATE ledger_issues SET deleted_at = 1 WHERE id = ?").run(deleted.id);
    store.setIssueStatus(delivered.id, "closed", "delivered", SYSTEM_ACTOR);
    store.setIssueStatus(duplicate.id, "closed", "duplicate", SYSTEM_ACTOR);
    store.setIssueStatus(wontfix.id, "closed", "wontfix", SYSTEM_ACTOR);
    claim("wu-kid", openClaimed.id, "feature/kid", "committed");
    claim("wu-closed-kid", delivered.id, "feature/closed-kid", "open");

    const leaves = ["open", "committed", "resolved", "abandoned"].map((state) => {
      const leaf = makeIssue(`Leaf ${state}`);
      claim(`wu-${state}`, leaf.id, `feature/${state}`, state);
      return leaf;
    });
    store.setWorkerStatus(leaves[0].id, "done", SYSTEM_ACTOR);

    const progress = issueProgressByIssue(db, [parent.id, ...leaves.map((leaf) => leaf.id)]);
    expect(progress.get(parent.id)).toEqual({ claimed: false, children: { total: 6, closed: 3, claimed: 1 } });
    expect(leaves.map((leaf) => progress.get(leaf.id))).toEqual([
      { claimed: true, children: null },
      { claimed: true, children: null },
      { claimed: false, children: null },
      { claimed: false, children: null },
    ]);
  });
});
