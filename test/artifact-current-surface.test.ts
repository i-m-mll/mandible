import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setSetting } from "../src/client-auth/settings-kv.js";
import { setDb, type Db } from "../src/db.js";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { getCanonicalArtifactVersion, recordArtifactVersion, resolveAndLinkArtifact } from "../src/provider-artifacts.js";
import { registerProviderRoutes } from "../src/routes/providers.js";
import type { RequestLike, ResolvedClientIdentity, ResponseLike, RouteHandler, RouteRegistrar } from "../src/server.js";
import { configureFixtureGit } from "./helpers/fixture-git-config.js";
import { createMigratedDbWithSeeds, insertRawLedgerIssue } from "./helpers/ledger-fixtures.js";
import { preparedGitFixture } from "./helpers/prepared-git-fixture.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";

const runGit = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout: 10_000 }).trim();

function commitFile(repo: string, file: string, text: string, message: string): string {
  fs.writeFileSync(path.join(repo, file), text);
  runGit(repo, "add", file);
  runGit(repo, "commit", "-q", "-m", message);
  return runGit(repo, "rev-parse", "HEAD");
}

/** main: doc.md "One." then "Two."; `side` alone has side.md. */
const history = preparedGitFixture("current-surface", (repo) => {
  runGit(repo, "init", "-q", "-b", "main");
  configureFixtureGit(repo, "Fixture", "fixture@example.invalid");
  const base = commitFile(repo, "doc.md", "One.\n", "base");
  runGit(repo, "switch", "-q", "-c", "side");
  const side = commitFile(repo, "side.md", "Side.\n", "side");
  runGit(repo, "switch", "-q", "main");
  const head = commitFile(repo, "doc.md", "Two.\n", "two");
  return { base, side, head };
});

class TestRoutes implements RouteRegistrar {
  private readonly handlers = new Map<string, RouteHandler>();
  get(pathname: string, handler: RouteHandler): void { this.handlers.set(`GET ${pathname}`, handler); }
  post(pathname: string, handler: RouteHandler): void { this.handlers.set(`POST ${pathname}`, handler); }
  put(pathname: string, handler: RouteHandler): void { this.handlers.set(`PUT ${pathname}`, handler); }
  patch(pathname: string, handler: RouteHandler): void { this.handlers.set(`PATCH ${pathname}`, handler); }
  delete(pathname: string, handler: RouteHandler): void { this.handlers.set(`DELETE ${pathname}`, handler); }
  async handle(method: string, pathname: string, req: Partial<RequestLike> = {}): Promise<{ statusCode: number; payload: any }> {
    const handler = this.handlers.get(`${method} ${pathname}`)!;
    const res = { statusCode: 200, payload: undefined as unknown,
      status(code: number): ResponseLike { this.statusCode = code; return this; },
      json(payload: unknown): void { this.payload = payload; } };
    await handler({ method, url: pathname, params: {}, query: {}, body: {}, ...req } as RequestLike, res);
    return { statusCode: res.statusCode, payload: res.payload };
  }
}

let root: string;
let repo: string;
let db: Db;
let projectId: string;
let actor: ResolvedClientIdentity;
let routes: TestRoutes;
let commits: { base: string; side: string; head: string };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(testRuntimeRoot, "current-surface-"));
  repo = path.join(root, "repo");
  commits = history.copyInto(repo);
  const seeded = createMigratedDbWithSeeds({ operator: { slug: "reviewer", display_name: "Reviewer" }, setGlobal: true });
  db = seeded.db;
  setDb(db);
  actor = { user_id: seeded.seeds.operator!.id, slug: "reviewer", method: "local_os_user", source: "local_os_user",
    credential_id: null, effect_ceiling: ["ledger:read", "ledger:write"] };
  setSetting(db, "artifact_root", path.join(root, "artifacts"));
  projectId = addProject(db, { project_key: "current-surface" }).id;
  addOrUpdateCheckout(db, projectId, { root: repo, name: "current-surface", default_branch: "main" });
  routes = new TestRoutes();
  registerProviderRoutes(routes, inlineLedgerReader());
});

afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const recordAt = (commit: string, file: string) => recordArtifactVersion(db, { source_kind: "tracked_repo", custody_mode: "git",
  project: projectId, commit, path: file }).artifact_version;
const versionCount = () => (db.prepare("SELECT COUNT(*) AS n FROM artifact_version").get() as { n: number }).n;
const get = (route: string, id: string, query: Record<string, string> = {}) =>
  routes.handle("GET", route, { params: { id }, query, client_identity: actor });
const headBlob = () => runGit(repo, "rev-parse", "main:doc.md");

describe("artifact surfaces present the current text", () => {
  it("reads the protected head through the logical reference without recording", async () => {
    const v1 = recordAt(commits.base, "doc.md");
    const before = versionCount();

    const content = await get("/api/artifacts/:id/content", v1.artifact_id);
    expect(content.payload.content.preview.text).toBe("Two.\n");
    const record = await get("/api/artifacts/:id", v1.artifact_id);
    expect(record.payload.artifact).toMatchObject({ id: v1.artifact_id, repo_locator: { commit: commits.head } });
    const versions = await get("/api/artifacts/versions", "", { ref: v1.artifact_id });
    expect(versions.payload.history.current).toEqual({ commit: commits.head, blob: headBlob(), version_id: null });
    expect((await get("/api/artifacts/:id/content", v1.id)).payload.content.preview.text).toBe("One.\n");
    expect(versionCount()).toBe(before);
  });

  it("binds a note on the logical reference to the shown text, recording it once", async () => {
    const v1 = recordAt(commits.base, "doc.md");
    const shown = { commit: commits.head, blob: headBlob() };
    const note = (body: string) => routes.handle("POST", "/api/artifacts/:id/notes", { params: { id: v1.artifact_id },
      client_identity: actor, body: { kind: "add", start_offset: 0, end_offset: 4, quote: "Two.", body, ...shown } });

    expect((await note("first")).statusCode).toBe(200);
    expect(versionCount()).toBe(2);
    expect((await note("second")).statusCode).toBe(200);
    expect(versionCount()).toBe(2);

    const current = (await get("/api/artifacts/versions", "", { ref: v1.artifact_id })).payload.history.current;
    expect(current.version_id).not.toBeNull();
    const notes = await get("/api/artifacts/:id/notes", current.version_id, { anchors: "true" });
    expect(notes.payload.notes.map((entry: { body: string; anchor: { status: string } }) => [entry.body, entry.anchor.status]))
      .toEqual([["first", "preserved"], ["second", "preserved"]]);
  });

  it("pins a citation of the logical reference to the head's text at cite time", () => {
    const v1 = recordAt(commits.base, "doc.md");
    const issueId = insertRawLedgerIssue(db, { id: "issue-current", projectId });

    const { link } = resolveAndLinkArtifact(db, { artifact_ref: v1.artifact_id, entity_type: "issue", entity_id: issueId });

    const row = db.prepare("SELECT target_type, target_id FROM artifact_links WHERE id = ?").get(link!.id) as
      { target_type: string; target_id: string };
    expect(row.target_type).toBe("artifact_version");
    const pinned = getCanonicalArtifactVersion(db, row.target_id)!;
    expect(pinned.id).not.toBe(v1.id);
    expect(pinned.content_hash).toBe(createHash("sha256").update("Two.\n").digest("hex"));
  });

  it("presents the latest recorded version when the path is absent at the head", async () => {
    const side = recordAt(commits.side, "side.md");

    expect((await get("/api/artifacts/:id/content", side.artifact_id)).payload.content.preview.text).toBe("Side.\n");
    expect((await get("/api/artifacts/versions", "", { ref: side.artifact_id })).payload.history.current).toBeNull();
  });
});
