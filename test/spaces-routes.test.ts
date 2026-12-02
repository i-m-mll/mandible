// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import fs from "node:fs";
import path from "node:path";
import { ClientAuthenticator } from "../src/client-auth/authenticator.js";
import { setSetting } from "../src/client-auth/settings-kv.js";
import { createUser } from "../src/users/store.js";
import { setDb, type Db } from "../src/db.js";
import { systemAction } from "../src/identity/resolver.js";
import { addOrUpdateCheckout } from "../src/ledger/project-registry.js";
import { parseAuthoredReferences } from "../src/ledger/authored-references.js";
import { RESOLVER_MATCH_LIMIT, type ResolveRefResponse } from "../src/contracts.js";
import { LedgerStore } from "../src/ledger/store.js";
import { registerSpacesRoutes } from "../src/routes/spaces.js";
import { Router } from "../src/server.js";
import { cardRefString, projectBoard, issueFactsFromEntity, EMPTY_BOARD_METADATA, defaultColumnKey } from "../ui/src/views/spaces/boardModel";
import { itemRefString, buildSpaceViewModel } from "../ui/src/views/spaces/collectionModel";
import type { SpaceItem } from "../ui/src/api";
import { createLedgerIssue, migratedMemoryDb } from "./helpers/ledger-fixtures.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";

// Issue f108bba (umbrella de56ffa): Spaces REST API — CRUD, batch occurrences,
// backend-evaluated seed, and the unified ref resolver.

let db: Db;
let router: Router;
let approvalRouter: Router | null = null;
let approvalToken = "";
let approvalSecrets = "";
const SYSTEM_ACTOR = { attribution: systemAction() };

const PROJECT_ID = "prj_00spaces_test_unique";
const OTHER_PROJECT_ID = "prj_00spaces_other_unique";

function seedProject(id: string, name: string, projectKey = ""): void {
  db.prepare(
    `INSERT INTO ledger_projects (id, project_key, display_name, remote_identity, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, projectKey, name, `github.com/test/${id}`, Date.now(), Date.now());
}

function createIssue(projectId: string, title: string, opts: { labels?: string[] } = {}): string {
  const store = new LedgerStore(db);
  const issue = store.createIssue({
    ...SYSTEM_ACTOR,
    project_id: projectId,
    title,
    body: "",
    kind: "feature",
    priority: "normal",
    actor_type: "agent",
    author_display: "Codex",
  });
  for (const label of opts.labels ?? []) {
    store.setLabel(issue.id, label, true, "mandible", SYSTEM_ACTOR);
  }
  return issue.id;
}

function insertArtifact(_id: string, hash: string): string {
  db.prepare(
    `INSERT INTO artifact_blob (id, algorithm, content_hash, storage_uri, created_at)
     VALUES (?, 'sha256', ?, ?, ?)`,
  ).run(`artifact-blob:${hash}`, hash, `artifact:sha256:${hash}`, Date.now());
  return `artifact:sha256:${hash}`;
}

function linkArtifactToIssue(artifactId: string, issueId: string): void {
  const blobId = artifactId.replace(/^artifact:sha256:/, "artifact-blob:");
  db.prepare(
    `INSERT INTO artifact_links (
       id, blob_id, entity_type, entity_id, link_type, source,
       target_type, target_id, created_at, updated_at
     ) VALUES (
       ?, ?, 'issue', ?, 'references', 'test', 'artifact_blob', ?, ?, ?
     )`,
  ).run(
    `link-${artifactId}-${issueId}`,
    blobId,
    issueId,
    blobId,
    Date.now(),
    Date.now(),
  );
}

async function call(method: string, url: string, body?: unknown) {
  return router.invoke({ method, url, body });
}

async function checkedResolve(url: string): Promise<ResolveRefResponse> {
  if (!approvalRouter) {
    approvalSecrets = fs.mkdtempSync(path.join(testRuntimeRoot, "mandible-auth-ref-test-"));
    const authenticator = new ClientAuthenticator(db, { secretsDir: approvalSecrets });
    const reader = createUser(db, { slug: "approval-reader", kind: "agent", display_name: "Approval Reader" });
    approvalToken = authenticator.mintApiToken(reader.id).token;
    approvalRouter = new Router({ clientAuth: authenticator });
    registerSpacesRoutes(approvalRouter);
  }
  const response = await approvalRouter.invoke({ method: "GET", url, credential: approvalToken, transport: "http" });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body as ResolveRefResponse;
}

function allowsFileRpcRoute(method: string, url: string): boolean {
  return router.resolveFileRpcPolicy(method, url);
}

beforeEach(() => {
  db = migratedMemoryDb();
  setDb(db);
  router = new Router();
  registerSpacesRoutes(router);
  seedProject(PROJECT_ID, "Spaces Test", "spaces-test");
  seedProject(OTHER_PROJECT_ID, "Other Project");
});

afterEach(() => {
  approvalRouter = null;
  if (approvalSecrets) fs.rmSync(approvalSecrets, { recursive: true, force: true });
  approvalSecrets = "";
  db.close();
});

async function makeSpace(title = "My Space"): Promise<string> {
  const res = await call("POST", "/api/spaces", { project_id: PROJECT_ID, title });
  expect(res.status).toBe(201);
  return (res.body as { space: { id: string } }).space.id;
}

describe("spaces CRUD", () => {
  it("resolves full and unique-short Space refs and rejects zero or many matches honestly", async () => {
    const first = "7038d21f-b494-47fb-b9b8-d5fb93b3309a";
    const second = "7038d21f-aaaa-47fb-b9b8-d5fb93b3309a";
    const now = Date.now();
    const insert = db.prepare(
      `INSERT INTO spaces (id, project_id, title, default_renderer, metadata_json, created_at, updated_at)
       VALUES (?, ?, ?, 'canvas', '{}', ?, ?)`,
    );
    insert.run(first, PROJECT_ID, "First", now, now);

    expect((await call("GET", `/api/spaces/${first}`)).status).toBe(200);
    expect((await call("GET", "/api/spaces/7038d21f")).status).toBe(200);
    expect((await call("PATCH", "/api/spaces/7038d21f", { title: "Short patched" })).body)
      .toMatchObject({ space: { id: first, title: "Short patched" } });
    expect((await call("GET", "/api/spaces/ffffffff")).status).toBe(404);

    insert.run(second, PROJECT_ID, "Second", now, now);
    const ambiguous = await call("GET", "/api/spaces/7038d21f");
    expect(ambiguous.status).toBe(409);
    expect((ambiguous.body as { error: string }).error).toMatch(/ambiguous/i);
  });

  it("filters by canonical project key or full id and rejects unknown or ambiguous keyless prefixes", async () => {
    await makeSpace("Key parity");
    expect((await call("GET", `/api/spaces?project_id=${PROJECT_ID}`)).body).toMatchObject({ spaces: [{ title: "Key parity" }] });
    expect((await call("GET", "/api/spaces?project_id=spaces-test")).body).toMatchObject({ spaces: [{ title: "Key parity" }] });

    seedProject("prj_00keyless_alpha", "Keyless Alpha");
    expect((await call("GET", "/api/spaces?project_id=prj_00keyless_a")).status).toBe(200);
    expect((await call("GET", "/api/spaces?project_id=prj_00missing")).status).toBe(404);

    seedProject("prj_00keyless_alpine", "Keyless Alpine");
    const ambiguous = await call("GET", "/api/spaces?project_id=prj_00keyless_al");
    expect(ambiguous.status).toBe(409);
    expect((ambiguous.body as { error: string }).error).toMatch(/ambiguous/i);
  });
});

describe("space items + project scoping + idempotency", () => {
  it("is idempotent on repeated adds (already present, no hard failure)", async () => {
    const spaceId = await makeSpace();
    const issueId = createIssue(PROJECT_ID, "Repeat");
    const first = await call("POST", `/api/spaces/${spaceId}/items`, { ref_type: "issue", ref_id: issueId });
    expect(first.status).toBe(201);
    const second = await call("POST", `/api/spaces/${spaceId}/items`, { ref_type: "issue", ref_id: issueId });
    expect(second.status).toBe(200);
    expect((second.body as { created: boolean; already_present: boolean })).toMatchObject({
      created: false,
      already_present: true,
    });
    const items = db.prepare("SELECT COUNT(*) AS n FROM space_items WHERE space_id = ?").get(spaceId) as { n: number };
    expect(items.n).toBe(1);
  });

  it("accepts a cross-project issue ref into a project-scoped space (universal membership, 812df41)", async () => {
    // makeSpace() is owned by PROJECT_ID; the issue belongs to OTHER_PROJECT_ID.
    // Cross-project membership is item-level and universal, so the add succeeds
    // and the item persists. project_id only governs sidebar placement.
    const spaceId = await makeSpace();
    const foreignIssue = createIssue(OTHER_PROJECT_ID, "Foreign");
    const added = await call("POST", `/api/spaces/${spaceId}/items`, {
      ref_type: "issue",
      ref_id: foreignIssue,
    });
    expect(added.status).toBe(201);
    expect((added.body as { created: boolean }).created).toBe(true);
    const persisted = db
      .prepare("SELECT COUNT(*) AS n FROM space_items WHERE space_id = ? AND ref_type = 'issue' AND ref_id = ?")
      .get(spaceId, foreignIssue) as { n: number };
    expect(persisted.n).toBe(1);

    // A missing issue ref still 400s (existence check is preserved).
    const missing = await call("POST", `/api/spaces/${spaceId}/items`, {
      ref_type: "issue",
      ref_id: "issue-does-not-exist",
    });
    expect(missing.status).toBe(400);
    expect((missing.body as { error: string }).error).toMatch(/not found/);

    // artifact refs may also cross project boundaries (stated policy)
    const ok = await call("POST", `/api/spaces/${spaceId}/items`, {
      ref_type: "artifact",
      ref_id: "artifact:sha256:deadbeef",
    });
    expect(ok.status).toBe(201);
  });

  it("links real typed Spaces as items, including explicit cross-project targets", async () => {
    const canvasId = await makeSpace("Canvas");
    const sameProjectDoc = await makeSpace("Doc");
    const otherSpace = await call("POST", "/api/spaces", {
      project_id: OTHER_PROJECT_ID,
      title: "Other Board",
      default_renderer: "board",
    });
    expect(otherSpace.status).toBe(201);
    const otherSpaceId = (otherSpace.body as { space: { id: string } }).space.id;

    const sameProject = await call("POST", `/api/spaces/${canvasId}/items`, {
      ref_type: "space",
      ref_id: sameProjectDoc,
      title: "Doc node",
    });
    expect(sameProject.status).toBe(201);
    expect((sameProject.body as { item: { ref_type: string; ref_id: string } }).item).toMatchObject({
      ref_type: "space",
      ref_id: sameProjectDoc,
    });

    const crossProject = await call("POST", `/api/spaces/${canvasId}/items`, {
      ref_type: "space",
      ref_id: otherSpaceId,
    });
    expect(crossProject.status).toBe(201);
    expect((crossProject.body as { item: { ref_type: string; ref_id: string } }).item).toMatchObject({
      ref_type: "space",
      ref_id: otherSpaceId,
    });

    const dup = await call("POST", `/api/spaces/${canvasId}/items`, {
      ref_type: "space",
      ref_id: otherSpaceId,
    });
    expect(dup.status).toBe(200);
    expect((dup.body as { created: boolean; already_present: boolean })).toMatchObject({
      created: false,
      already_present: true,
    });
  });

  it("rejects missing Space refs and self-links", async () => {
    const canvasId = await makeSpace("Canvas");
    const missing = await call("POST", `/api/spaces/${canvasId}/items`, {
      ref_type: "space",
      ref_id: "space-does-not-exist",
    });
    expect(missing.status).toBe(400);
    expect((missing.body as { error: string }).error).toMatch(/space ref not found/);

    const self = await call("POST", `/api/spaces/${canvasId}/items`, {
      ref_type: "space",
      ref_id: canvasId,
    });
    expect(self.status).toBe(400);
    expect((self.body as { error: string }).error).toMatch(/cannot link to its containing space/);
  });
});

describe("occurrences + batch", () => {
  it("writes N positions in one batch (create + update)", async () => {
    const spaceId = await makeSpace();
    const seedOcc = await call("POST", `/api/spaces/${spaceId}/occurrences`, { x: 0, y: 0 });
    const existingId = (seedOcc.body as { occurrence: { id: string } }).occurrence.id;

    const batch = await call("POST", `/api/spaces/${spaceId}/occurrences/batch`, {
      occurrences: [
        { id: existingId, x: 100, y: 100 },
        { x: 5, y: 5 },
        { x: 6, y: 6 },
      ],
    });
    expect(batch.status).toBe(200);
    expect(batch.body).toMatchObject({ created: 2, updated: 1 });
    const total = db.prepare("SELECT COUNT(*) AS n FROM space_occurrences WHERE space_id = ?").get(spaceId) as {
      n: number;
    };
    expect(total.n).toBe(3);
    const moved = db.prepare("SELECT x, y FROM space_occurrences WHERE id = ?").get(existingId) as {
      x: number;
      y: number;
    };
    expect(moved).toMatchObject({ x: 100, y: 100 });
  });
});

describe("edges", () => {
  it("creates an edge between two occurrences and rejects dangling endpoints", async () => {
    const spaceId = await makeSpace();
    const a = (await call("POST", `/api/spaces/${spaceId}/occurrences`, { x: 0, y: 0 })).body as {
      occurrence: { id: string };
    };
    const b = (await call("POST", `/api/spaces/${spaceId}/occurrences`, { x: 1, y: 1 })).body as {
      occurrence: { id: string };
    };

    const edge = await call("POST", `/api/spaces/${spaceId}/edges`, {
      source: a.occurrence.id,
      target: b.occurrence.id,
      label: "supports",
    });
    expect(edge.status).toBe(201);
    const edgeId = (edge.body as { edge: { id: string } }).edge.id;

    const patched = await call("PATCH", `/api/spaces/${spaceId}/edges/${edgeId}`, { label: "refutes" });
    expect(patched.status).toBe(200);
    expect((patched.body as { edge: { label: string } }).edge.label).toBe("refutes");

    const dangling = await call("POST", `/api/spaces/${spaceId}/edges`, {
      source: a.occurrence.id,
      target: "ghost",
    });
    expect(dangling.status).toBe(400);

    expect((await call("DELETE", `/api/spaces/${spaceId}/edges/${edgeId}`)).status).toBe(200);
    expect((await call("DELETE", `/api/spaces/${spaceId}/edges/${edgeId}`)).status).toBe(404);
  });
});

describe("seed-from-filter", () => {
  it("seeds matching issues + their artifacts deterministically and idempotently", async () => {
    const spaceId = await makeSpace();
    const matchA = createIssue(PROJECT_ID, "Alpha", { labels: ["seed-me"] });
    const matchB = createIssue(PROJECT_ID, "Bravo", { labels: ["seed-me"] });
    createIssue(PROJECT_ID, "Charlie"); // no label → excluded
    createIssue(OTHER_PROJECT_ID, "Delta", { labels: ["seed-me"] }); // other project → excluded

    const artId = insertArtifact("art-1", "aaaa1111".repeat(8));
    linkArtifactToIssue(artId, matchA);

    const seed = await call("POST", `/api/spaces/${spaceId}/seed`, {
      predicate: { type: "label", name: "seed-me" },
      with_shelf_occurrences: true,
    });
    expect(seed.status).toBe(200);
    const body = seed.body as {
      matched_issue_ids: string[];
      items_created: number;
      items_existing: number;
      occurrences: unknown[];
    };
    expect(body.matched_issue_ids.sort()).toEqual([matchA, matchB].sort());
    // 2 issue items + 1 artifact item
    expect(body.items_created).toBe(3);
    expect(body.occurrences).toHaveLength(3);

    // Re-running the same seed is idempotent: nothing new is created.
    const reseed = await call("POST", `/api/spaces/${spaceId}/seed`, {
      predicate: { type: "label", name: "seed-me" },
    });
    expect(reseed.status).toBe(200);
    expect((reseed.body as { items_created: number; items_existing: number })).toMatchObject({
      items_created: 0,
      items_existing: 3,
    });
    const totalItems = db.prepare("SELECT COUNT(*) AS n FROM space_items WHERE space_id = ?").get(spaceId) as {
      n: number;
    };
    expect(totalItems.n).toBe(3);
  });
});

describe("unified ref resolver", () => {
  it("resolves each app-path entity kind to one of resolved, not_found, or ambiguous with resolvable candidates", async () => {
    const human = createUser(db, { slug: "path-operator", kind: "human", display_name: "Path Operator" });
    setSetting(db, "user.operator_id", human.id);
    const unique = createLedgerIssue(db, { project_id: PROJECT_ID, alias: 'fedcba9', title: 'Unique' });
    createLedgerIssue(db, { project_id: PROJECT_ID, alias: 'abc1234', title: 'First' });
    createLedgerIssue(db, { project_id: OTHER_PROJECT_ID, alias: 'abc1234', title: 'Second' });
    const twins = ["prj_00spaces_twin_a_unique", "prj_00spaces_twin_b_unique"];
    twins.forEach((id) => seedProject(id, "Twin"));
    createLedgerIssue(db, { project_id: twins[0], alias: 'aaa1111', title: 'Only in one twin' });
    twins.forEach((id, index) => createLedgerIssue(db, { project_id: id, alias: 'bbb2222', title: `Twin ${index}` }));
    const insertAuth = db.prepare(`INSERT INTO auth_requests (id, command, title, repo, created_at, updated_at, expires_at)
      VALUES (?, 'true', 'Merge', 'spaces-test', 1, ?, 9999999999999)`);
    const authIds = Array.from({ length: RESOLVER_MATCH_LIMIT + 2 }, (_, index) =>
      `2257522a-${String(index).padStart(4, "0")}-467b-b3f8-491aea66754c`);
    authIds.forEach((id, index) => insertAuth.run(id, (index * 7919) % 1000));
    const insertBriefing = db.prepare("INSERT INTO briefings (id, briefing_key, title, created_at, updated_at) VALUES (?, ?, ?, 1, 1)");
    const briefingIds = ["75e6ecb5-9927-4687-a8d5-34f8c030ad0c", "75e6ecb5-1111-4687-a8d5-34f8c030ad0c"];
    briefingIds.forEach((id, index) => insertBriefing.run(id, `b${index}`, `Briefing ${index}`));
    const hashes = ["abcdef1" + "1".repeat(57), "abcdef1" + "2".repeat(57)];
    hashes.forEach((hash) => insertArtifact(hash, hash));
    const resolve = async (kind: string, ref: string) =>
      (await checkedResolve(`/api/refs/resolve?kind=${kind}&ref=${encodeURIComponent(ref)}`)).resolution;

    const cases: Array<[kind: string, resolved: string, missing: string, colliding: string, total: number]> = [
      ["issue", unique.short_id, "0000000", "abc1234", 2],
      ["issue", "Twin/aaa1111", "Twin/ccc3333", "Twin/bbb2222", 2],
      ["request", authIds[0], "ffffffff", "2257522a", authIds.length],
      ["briefing", briefingIds[0], "ffffffff", "75e6ecb5", 2],
      ["artifact", `artifact-blob:${hashes[0]}`, `artifact-blob:${"9".repeat(64)}`, "artifact-blob:abcdef1", 2],
    ];
    for (const [kind, resolved, missing, colliding, total] of cases) {
      expect(await resolve(kind, resolved), kind).toMatchObject({ status: "resolved" });
      expect(await resolve(kind, missing), kind).toMatchObject({ status: "not_found", entity: null });
      const collision = await resolve(kind, colliding);
      expect(collision, kind).toMatchObject({ status: "ambiguous", entity: null, total });
      const matches = collision.status === "ambiguous" ? collision.matches : [];
      expect(matches.length, kind).toBe(Math.min(total, RESOLVER_MATCH_LIMIT));
      expect(matches.every((match) => match.kind === kind), kind).toBe(true);
      const times = matches.map((match) => match.updated_at);
      expect(times, kind).toEqual([...times].sort((a, b) => b - a));
      const opened = await Promise.all(matches.map(async (match) => (await resolve(kind, match.ref)).entity?.id));
      expect(new Set(opened).size, kind).toBe(matches.length);
    }
  });

  it("resolves Board and Collection refs with active facts in the containing Space context", async () => {
    const first = createLedgerIssue(db, { project_id: PROJECT_ID, alias: 'abc1234', title: 'First' });
    const second = createLedgerIssue(db, { project_id: OTHER_PROJECT_ID, alias: 'abc1234', title: 'Second' });
    const store = new LedgerStore(db);
    store.setWorkerStatus(first.id, 'blocked', SYSTEM_ACTOR);
    store.setLabel(first.id, 'active', true, 'mandible', SYSTEM_ACTOR);
    store.setLabel(first.id, 'removed', true, 'mandible', SYSTEM_ACTOR);
    store.setLabel(first.id, 'removed', false, 'mandible', SYSTEM_ACTOR);
    const spaceId = await makeSpace();
    const added = await call('POST', `/api/spaces/${spaceId}/items`, { ref_type: 'issue', ref_id: first.id, title: 'Authored title' });
    expect(added.status).toBe(201);
    const item = (added.body as { item: SpaceItem }).item;
    expect(cardRefString(item)).toBe(itemRefString(item));
    const resolve = async (project?: string, ref = cardRefString(item)) => {
      const params = new URLSearchParams({ ref });
      if (project) params.set('project', project);
      return ((await call('GET', `/api/spaces/resolve?${params}`)).body as ResolveRefResponse).resolution;
    };
    const result = await resolve(PROJECT_ID);
    const aliasRef = cardRefString({ ...item, ref_uri: 'issue:abc1234' });
    expect(result).toMatchObject({ status: "resolved", entity: { id: first.id, worker_status: 'blocked', labels: ['active'] } });
    expect(await resolve(PROJECT_ID, itemRefString({ ...item, ref_uri: aliasRef }))).toMatchObject({ status: "resolved", entity: { id: first.id } });
    expect(await resolve(OTHER_PROJECT_ID, aliasRef)).toMatchObject({ status: "resolved", entity: { id: second.id } });
    expect(await resolve(undefined, aliasRef)).toMatchObject({ status: 'ambiguous', entity: null });
    expect(await resolve(undefined, 'issue:missing')).toMatchObject({ status: 'not_found', entity: null });
    await call('POST', `/api/spaces/${spaceId}/occurrences`, { item_id: item.id, renderer: 'board' });
    const packet = (await call('GET', `/api/spaces/${spaceId}`)).body as Parameters<typeof buildSpaceViewModel>[0];
    const projected = projectBoard(buildSpaceViewModel(packet), EMPTY_BOARD_METADATA, { [item.id]: issueFactsFromEntity(item.id, result.entity) });
    expect(projected.columns.find((column) => column.key === defaultColumnKey('blocked'))?.cards.map((card) => card.occurrence.item?.title)).toEqual(['Authored title']);
  });

  it("resolves a project-qualified issue ref and says whether it is in the context project", async () => {
    const issueId = createIssue(PROJECT_ID, "Qualified");
    const shortId = new LedgerStore(db).getIssue(issueId).short_id;
    type Resolution = {
      resolution: { status: string; entity: { id?: string; project_key?: string } | null; detail?: { same_project?: boolean } };
    };
    const resolve = async (ref: string, project: string) =>
      ((await call("GET", `/api/refs/resolve?ref=${encodeURIComponent(ref)}&project=${project}`)).body as Resolution).resolution;

    expect(await resolve(`issue:spaces-test/${shortId}`, OTHER_PROJECT_ID)).toMatchObject({
      status: "resolved",
      entity: { id: issueId, project_key: "spaces-test" },
      detail: { same_project: false },
    });
    expect(await resolve(`issue:${shortId}`, "spaces-test")).toMatchObject({
      status: "resolved",
      detail: { same_project: true },
    });
    expect((await resolve(`issue:spaces-test/${shortId}`, PROJECT_ID)).status).toBe("resolved");
    expect((await resolve(`issue:other-project/${shortId}`, PROJECT_ID)).status).toBe("not_found");
  });

  it("resolves issue, comment, artifact, mandible, and repo refs to typed results", async () => {
    const issueId = createIssue(PROJECT_ID, "Resolvable");
    const comment = new LedgerStore(db).addComment(
      issueId,
      { body: "c", source: "mandible", ...SYSTEM_ACTOR },
    );
    const artifactHash = "be22e0e199e2253c034e9eff70a5c37ba19a483f3e3f3d3270c596d1c1b60cf4";
    insertArtifact("art-3", artifactHash);

    const issueRes = await call("GET", `/api/spaces/resolve?ref=issue:${issueId}`);
    expect(issueRes.status).toBe(200);
    expect((issueRes.body as { resolution: { kind: string; status: string } }).resolution).toMatchObject({
      kind: "issue",
      status: "resolved",
    });

    const commentRes = await call("GET", `/api/spaces/resolve?ref=comment:${comment.id}`);
    expect((commentRes.body as { resolution: { kind: string; status: string } }).resolution).toMatchObject({
      kind: "comment",
      status: "resolved",
    });

    type Resolution = { resolution: { kind: string; status: string; entity: { id?: string } | null } };
    const resolve = async (ref: string) =>
      ((await call("GET", `/api/spaces/resolve?ref=${encodeURIComponent(ref)}`)).body as Resolution).resolution;
    expect(await resolve(`issue:${issueId}#${comment.ordinal}`)).toMatchObject({
      kind: "comment",
      status: "resolved",
      entity: { id: comment.id },
    });
    expect(await resolve(`comment:${issueId}#${comment.ordinal}`)).toMatchObject({
      kind: "comment",
      status: "resolved",
      entity: { id: comment.id },
    });
    expect(await resolve(`issue:${issueId}#0`)).toMatchObject({ kind: "issue", status: "resolved", entity: { id: issueId } });
    expect(await resolve(`issue:${issueId}#99`)).toMatchObject({ kind: "comment", status: "not_found" });

    const artifactRes = await call("GET", `/api/spaces/resolve?ref=artifact-blob:${artifactHash}`);
    expect((artifactRes.body as { resolution: { kind: string; status: string } }).resolution).toMatchObject({
      kind: "artifact",
      status: "resolved",
    });

    const legacyArtifactRes = await call("GET", `/api/spaces/resolve?ref=artifact:sha256:${artifactHash}`);
    expect((legacyArtifactRes.body as { resolution: { kind: string; status: string; detail?: { resolution?: { status?: string } } } }).resolution).toMatchObject({
      kind: "artifact",
      status: "not_found",
    });

    const mandibleRes = await call(
      "GET",
      `/api/refs/resolve?ref=${encodeURIComponent(`mandible:///issue/${issueId}`)}`,
    );
    expect((mandibleRes.body as { resolution: { kind: string; status: string } }).resolution).toMatchObject({
      kind: "issue",
      status: "resolved",
    });

    const repoRes = await call("GET", `/api/spaces/resolve?ref=${encodeURIComponent("repo://mandible/missing.txt")}`);
    const repoResolution = (repoRes.body as { resolution: { kind: string; detail?: unknown } }).resolution;
    expect(repoResolution.kind).toBe("repo");
    expect(repoResolution.detail).toBeTruthy();
  });

  it("resolves exact and unique request prefixes, under both reference kinds, without writing issue links or closure actions", async () => {
    const ids = ["2257522a-39a2-467b-b3f8-491aea66754c", "2257522a-49a2-467b-b3f8-491aea66754c"];
    const insert = db.prepare(`INSERT INTO auth_requests (id, command, title, repo, created_at, updated_at, expires_at)
      VALUES (?, 'true', 'Merge feature/x', 'spaces-test', 1, 1, 9999999999999)`);
    ids.forEach(id => insert.run(id));
    const resolve = async (ref: string) => (await checkedResolve(`/api/refs/resolve?ref=${encodeURIComponent(ref)}`)).resolution;
    for (const prefix of ["request", "auth"]) {
      expect(await resolve(`${prefix}:${ids[0]}`), prefix).toMatchObject({ kind: "request", status: "resolved", entity: { id: ids[0], short_id: "2257522a-3", title: "Merge feature/x" } });
      expect(await resolve(`${prefix}:2257522a-4`), prefix).toMatchObject({ status: "resolved", entity: { id: ids[1], short_id: "2257522a-4" } });
      expect(await resolve(`${prefix}:2257522a`), prefix).toMatchObject({ kind: "request", status: "ambiguous", entity: null });
      expect(await resolve(`${prefix}:ffffffff`), prefix).toMatchObject({ kind: "request", status: "not_found", entity: null });
    }
    expect(await resolve(`mandible:///request/${ids[0]}`)).toMatchObject({ kind: "request", status: "resolved", entity: { short_id: "2257522a-3" } });
    expect(await resolve(`mandible:///request/${ids[0]}?issue=missing`)).toMatchObject({ kind: "request", status: "resolved" });
    const refs = parseAuthoredReferences("See [request:2257522a-3] and [auth:2257522a-4], not [request:spaces-test/2257522a-4], `[auth:2257522a-4]`, or \n```\n[request:2257522a-4]\n```\n[link](https://example.test/[auth:2257522a-4]).");
    expect(refs.map(ref => [ref.kind, ref.target])).toEqual([["request", "2257522a-3"], ["request", "2257522a-4"]]);
    const store = new LedgerStore(db);
    const issue = store.createIssue({ ...SYSTEM_ACTOR, project_id: PROJECT_ID, title: "Approval mention", body: `[auth:${ids[0]}]`, kind: "feature" });
    store.addComment(issue.id, { ...SYSTEM_ACTOR, body: `[auth:${ids[1]}]` });
    for (const table of ["ledger_issue_relationships", "ledger_relationship_edges", "ledger_auth_issue_links", "auth_request_actions"]) {
      expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
    }
    expect(db.prepare("SELECT status FROM auth_requests ORDER BY id").all()).toEqual([{ status: "pending" }, { status: "pending" }]);
  });

  it("resolves Briefing refs for both stored id spellings without writing issue links", async () => {
    const legacy = `briefing:8d34a5d3${"0".repeat(56)}`;
    const insert = db.prepare(`INSERT INTO briefings (id, briefing_key, title, created_at, updated_at)
      VALUES (?, ?, ?, 1, 1)`);
    insert.run("75e6ecb5-9927-4687-a8d5-34f8c030ad0c", "current", "Current Briefing");
    insert.run("75e6ecb5-1111-4687-a8d5-34f8c030ad0c", "sibling", "Sibling Briefing");
    insert.run(legacy, "legacy", "Legacy Briefing");
    approvalSecrets = fs.mkdtempSync(path.join(testRuntimeRoot, "mandible-briefing-ref-test-"));
    const authenticator = new ClientAuthenticator(db, { secretsDir: approvalSecrets });
    const human = createUser(db, { slug: "briefing-reader", kind: "human", display_name: "Briefing Reader" });
    setSetting(db, "user.operator_id", human.id);
    const token = authenticator.mintApiToken(human.id).token;
    const humanRouter = new Router({ clientAuth: authenticator });
    registerSpacesRoutes(humanRouter);
    const resolve = async (ref: string) => {
      const response = await humanRouter.invoke({ method: "GET", url: `/api/refs/resolve?ref=${encodeURIComponent(ref)}`, credential: token, transport: "http" });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return (response.body as ResolveRefResponse).resolution;
    };
    expect(await resolve("briefing:75e6ecb5-9")).toMatchObject({ kind: "briefing", status: "resolved",
      entity: { id: "75e6ecb5-9", ref: "briefing:75e6ecb5-9", title: "Current Briefing" } });
    expect(await resolve("briefing:75e6ecb5")).toMatchObject({ kind: "briefing", status: "ambiguous", entity: null });
    expect(await resolve("briefing:8d34a5d3")).toMatchObject({ status: "resolved", entity: { id: "8d34a5d3", title: "Legacy Briefing" } });
    expect(await resolve(`briefing:${legacy}`)).toMatchObject({ status: "resolved", entity: { ref: "briefing:8d34a5d3" } });
    expect(await resolve("briefing:ffffffff")).toMatchObject({ kind: "briefing", status: "not_found", entity: null });
    const refs = parseAuthoredReferences("See [briefing:8d34a5d3], not [briefing:spaces-test/8d34a5d3] or `[briefing:75e6ecb5-9]`.");
    expect(refs.map(ref => [ref.kind, ref.target])).toEqual([["briefing", "8d34a5d3"]]);
    const store = new LedgerStore(db);
    const issue = store.createIssue({ ...SYSTEM_ACTOR, project_id: PROJECT_ID, title: "Briefing mention", body: "[briefing:8d34a5d3]", kind: "feature" });
    store.addComment(issue.id, { ...SYSTEM_ACTOR, body: "[briefing:75e6ecb5-9]" });
    for (const table of ["ledger_issue_relationships", "ledger_relationship_edges"]) {
      expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
    }
  });

  it("resolves approval metadata independently of project association", async () => {
    const id = "2257522a-39a2-467b-b3f8-491aea66754c";
    db.prepare(`INSERT INTO auth_requests (id, command, title, created_at, updated_at, expires_at)
      VALUES (?, 'true', 'Hidden metadata', 1, 1, 9999999999999)`).run(id);
    const resolve = async () => (await checkedResolve(`/api/spaces/resolve?ref=auth:${id}`)).resolution;
    expect(await resolve()).toMatchObject({ status: "resolved", entity: { short_id: "2257522a", title: "Hidden metadata" } });
    db.prepare("UPDATE auth_requests SET repo = 'unknown-project'").run();
    expect(await resolve()).toMatchObject({ status: "resolved", entity: { short_id: "2257522a", title: "Hidden metadata" } });
    db.prepare("UPDATE ledger_projects SET display_name = 'Shared'").run();
    db.prepare("UPDATE auth_requests SET repo = 'Shared'").run();
    expect(await resolve()).toMatchObject({ status: "resolved", entity: { short_id: "2257522a", title: "Hidden metadata" } });
    db.prepare("UPDATE auth_requests SET repo = ?, target_repo_root = ?").run(PROJECT_ID, OTHER_PROJECT_ID);
    expect(await resolve()).toMatchObject({ status: "resolved", entity: { short_id: "2257522a", title: "Hidden metadata" } });
    addOrUpdateCheckout(db, PROJECT_ID, { root: "/fixture/approval-checkout", name: "Approval checkout", default_branch: "main" });
    db.prepare("UPDATE auth_requests SET repo = NULL, target_repo_root = ?").run("/fixture/approval-checkout");
    expect(await resolve()).toMatchObject({ status: "resolved", entity: { short_id: "2257522a" } });
  });
});

describe("file-rpc allowlist (self-allowlisted routes)", () => {
  it("allows the spaces read/write routes, including batch and resolver, and nothing else", () => {
    expect(allowsFileRpcRoute("GET", "/api/spaces")).toBe(true);
    expect(allowsFileRpcRoute("POST", "/api/spaces")).toBe(true);
    expect(allowsFileRpcRoute("GET", "/api/spaces/abc")).toBe(true);
    expect(allowsFileRpcRoute("PATCH", "/api/spaces/abc")).toBe(true);
    expect(allowsFileRpcRoute("DELETE", "/api/spaces/abc")).toBe(true);
    expect(allowsFileRpcRoute("POST", "/api/spaces/abc/items")).toBe(true);
    expect(allowsFileRpcRoute("POST", "/api/spaces/abc/occurrences/batch")).toBe(true);
    expect(allowsFileRpcRoute("DELETE", "/api/spaces/abc/edges/e1")).toBe(true);
    expect(allowsFileRpcRoute("POST", "/api/spaces/abc/seed")).toBe(true);
    expect(allowsFileRpcRoute("GET", "/api/spaces/resolve")).toBe(true);
    expect(allowsFileRpcRoute("GET", "/api/refs/resolve")).toBe(true);
    expect(allowsFileRpcRoute("PUT", "/api/spaces/abc")).toBe(false);
    expect(allowsFileRpcRoute("GET", "/api/spaces/abc/items")).toBe(false);
  });
});
