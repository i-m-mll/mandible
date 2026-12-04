import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setDb, type Db } from "../src/db.js";
import { addProject } from "../src/ledger/project-registry.js";
import { MAINTENANCE_ISSUE_TITLE } from "../src/ledger/store.js";
import { registerIssueRoutes } from "../src/routes/issues.js";
import { Router } from "../src/server.js";
import { setupOperator } from "../src/users/store.js";
import { authenticatedTestRouter } from "./helpers/authenticated-router.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";

// Issue 2115ad5: each project has one maintenance issue for its lifetime.
// Mandible creates it on first use; no other issue takes the kind, and it never
// closes nor changes kind.

let db: Db;
let router: Router;

const fakeScanner = {
  getRepos: () => [],
  getRepoById: () => undefined,
  getBranches: () => [],
} as never;

beforeEach(() => {
  db = migratedMemoryDb();
  const operator = setupOperator(db, { display_name: "Maintenance issue test operator" });
  setDb(db);
  router = authenticatedTestRouter(operator);
  registerIssueRoutes(router as never, fakeScanner, undefined, inlineLedgerReader());
  addProject(db, { project_key: "alpha", remote_identity: "git@github.com:mll/alpha.git" });
  addProject(db, { project_key: "beta", remote_identity: "git@github.com:mll/beta.git" });
});

afterEach(() => {
  db.close();
});

async function create(title: string, kind: string, project = "alpha") {
  return router.invoke({
    method: "POST",
    url: `/api/issues/${project}`,
    body: { title, body: "Body", kind, project },
  });
}

function issueRow(title: string) {
  return db.prepare("SELECT id, short_id, kind, status FROM ledger_issues WHERE title = ?")
    .get(title) as { id: string; short_id: string; kind: string; status: string };
}

function patch(title: string, body: Record<string, unknown>) {
  return router.invoke({ method: "PATCH", url: `/api/ledger/issues/${issueRow(title).id}`, body });
}

function errorOf(res: { body: unknown }) {
  return res.body as { error: string; code: string; refusal: string; maintenance_issue_id: string | null };
}

async function maintenance(project = "alpha") {
  const res = await router.invoke({ method: "POST", url: `/api/issues/${project}/maintenance`, body: { project } });
  expect(res.status).toBe(200);
  return res.body as { id: string; display_id: string; kind: string; status: string };
}

describe("the maintenance issue", () => {
  it("is created on first use and resolved to the same issue after, one per project", async () => {
    const first = await maintenance();
    expect(first).toMatchObject({ kind: "maintenance", status: "open" });
    expect((await maintenance()).id).toBe(first.id);
    expect((await maintenance("beta")).id).not.toBe(first.id);
    expect(db.prepare("SELECT count(*) AS n FROM ledger_issues WHERE kind = 'maintenance'").get()).toEqual({ n: 2 });
  });

  it("is the only issue of its kind, never closes and keeps its kind", async () => {
    const refusedBeforeLog = await create("Chore", "maintenance");
    expect(refusedBeforeLog.status).toBe(409);
    expect(errorOf(refusedBeforeLog)).toMatchObject({ code: "maintenance_issue", refusal: "create", maintenance_issue_id: null });

    const log = await maintenance();
    const refused = await create("Chore", "maintenance");
    expect(errorOf(refused)).toMatchObject({ refusal: "create", maintenance_issue_id: log.display_id });
    expect(issueRow("Chore")).toBeUndefined();

    await create("Cleanup", "feature");
    const toMaintenance = await patch("Cleanup", { kind: "maintenance", title: "Renamed cleanup" });
    expect(toMaintenance.status).toBe(409);
    expect(errorOf(toMaintenance).refusal).toBe("kind_change");
    expect(issueRow("Cleanup")).toMatchObject({ kind: "feature" });

    for (const change of [{ kind: "feature" }, { status: "closed", resolution: "duplicate" }]) {
      const res = await patch(MAINTENANCE_ISSUE_TITLE, change);
      expect(res.status).toBe(409);
      expect(errorOf(res).refusal).toBe("kind" in change ? "kind_change" : "close");
    }
    expect(issueRow(MAINTENANCE_ISSUE_TITLE)).toMatchObject({ kind: "maintenance", status: "open" });

    const comment = await router.invoke({
      method: "POST", url: `/api/ledger/issues/${log.id}/comments`, body: { message: "Removed stale worktrees" },
    });
    expect(comment.status).toBe(200);
  });
});
