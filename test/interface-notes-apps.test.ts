// @vitest-environment node
/**
 * Interface notes of apps other than Mandible: unfiled notes are scoped by app,
 * filing for an app creates its issue in the app's project and states where the
 * notes were made, and the daemon names the app of a loopback dev origin from the
 * checkout its listener runs in, for an origin the operator allowed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { setDb, type Db } from "../src/db.js";
import type { EmbedGrant, EmbedIdentity, FileInterfaceNotesResult, InterfaceNote, InterfaceNoteDestinations } from "../src/interface-notes/contract.js";
import { EmbedGrants, PENDING_GRANT_TTL_MS } from "../src/interface-notes/embed-grants.js";
import type { EmbedProcessProbe } from "../src/interface-notes/embed-identity.js";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { resolveProjectForCheckout } from "../src/ledger/projects.js";
import { LedgerStore } from "../src/ledger/store.js";
import { registerInterfaceNoteRoutes } from "../src/routes/interface-notes.js";
import { registerIssueRoutes } from "../src/routes/issues.js";
import type { Router } from "../src/server.js";
import { setupOperator } from "../src/users/store.js";
import { authenticatedTestRouter } from "./helpers/authenticated-router.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";

const STUDIO_REMOTE = "git@github.com:example/feedbax.git";

let db: Db;
let root: string;
let router: Router;
/** What the machine shows the daemon: listeners by port, and each directory's checkout and remote. */
let machine: {
  listeners: Map<number, Array<{ pid: number; cwd: string | null; executable?: string }>>;
  checkouts: Map<string, { root: string; remote: string }>;
  /** Each process's parent, for listeners that hand their socket to children. */
  parents: Map<number, number>;
};
const listener = (pid: number) => [...machine.listeners.values()].flat().find((entry) => entry.pid === pid);

const probe: EmbedProcessProbe = {
  listeners: async (port) => (machine.listeners.get(port) ?? []).map((listener) => listener.pid),
  cwd: async (pid) => listener(pid)?.cwd ?? null,
  checkoutRoot: async (directory) => [...machine.checkouts].find(([dir]) => dir === directory)?.[1].root ?? null,
  originRemote: async (checkout) => [...machine.checkouts.values()].find((entry) => entry.root === checkout)?.remote ?? "",
  executable: async (pid) => listener(pid)?.executable ?? null,
  parents: async () => machine.parents,
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-notes-apps-"));
  db = migratedMemoryDb();
  setDb(db);
  const mandibleRoot = path.join(root, "mandible");
  const studioRoot = path.join(root, "feedbax");
  resolveProjectForCheckout(db, { root: mandibleRoot, name: "mandible", workRepoId: "mandible", defaultBranch: "main", remoteUrl: "git@github.com:example/mandible.git" });
  resolveProjectForCheckout(db, { root: studioRoot, name: "feedbax", workRepoId: "feedbax", defaultBranch: "main", remoteUrl: STUDIO_REMOTE });
  const repos = [["mandible", mandibleRoot], ["feedbax", studioRoot]].map(([id, repoRoot]) => ({
    id, name: id, root: repoRoot, exists: true, default_branch: "main", excluded: false, user_modified: false, last_scanned_at: null,
  }));
  router = authenticatedTestRouter(setupOperator(db, { display_name: "Operator" }));
  registerIssueRoutes(router, { getRepos: () => repos, getRepoById: (id: string) => repos.find((repo) => repo.id === id), getBranches: () => [] } as never, undefined, inlineLedgerReader());
  registerInterfaceNoteRoutes(router, db, { kind: "local" }, { kind: "release", repository: "github.com/example/mandible" }, probe);
  machine = { listeners: new Map(), checkouts: new Map(), parents: new Map() };
});

afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

async function call<T = unknown>(method: string, url: string, body?: unknown): Promise<{ status: number; body: T }> {
  return await router.invoke({ method, url, body, transport: "http" }) as { status: number; body: T };
}

const EMBED_ORIGIN = "http://localhost:5173";

function input(id: string, app?: string, origin?: string, url = `${origin ?? "http://localhost:3008"}/${id}`) {
  return {
    id, text: `Note ${id}`, pin: { id, comment: `Note ${id}`, x: 1, y: 2 }, ...(app ? { app } : {}), ...(origin ? { origin } : {}),
    target: { url, rect: { x: 0, y: 0, width: 1, height: 1 }, viewport: { width: 800, height: 600 } },
  };
}

async function note(id: string, app?: string): Promise<void> {
  const created = await call("POST", "/api/interface-notes", input(id, app, app ? EMBED_ORIGIN : undefined));
  expect(created.status).toBe(201);
}

const unfiled = async (query = "") =>
  (await call<{ notes: InterfaceNote[] }>("GET", `/api/interface-notes${query}`)).body.notes.map((n) => [n.id, n.app]);

it("lists each app's unfiled notes apart, with Mandible's own the default", async () => {
  await note("own");
  await note("studio", "feedbax:web");
  expect(await unfiled()).toEqual([["own", "mandible"]]);
  expect(await unfiled("?app=mandible")).toEqual([["own", "mandible"]]);
  expect(await unfiled(`?app=${encodeURIComponent("feedbax:web")}`)).toEqual([["studio", "feedbax:web"]]);
  expect((await call("GET", "/api/interface-notes?app=Not%20an%20app")).status).toBe(400);
});

it("records where another app's note was made, and refuses a note whose origin does not match its app or page", async () => {
  const refused = async (body: unknown) => (await call<{ error: string }>("POST", "/api/interface-notes", body)).body.error;
  expect(await refused(input("no-origin", "feedbax:web"))).toBe("invalid_note");
  expect(await refused(input("own-with-origin", undefined, EMBED_ORIGIN))).toBe("invalid_note");
  expect(await refused(input("own-key", "mandible", EMBED_ORIGIN))).toBe("invalid_note");
  expect(await refused(input("elsewhere", "feedbax:web", EMBED_ORIGIN, "https://app.mandible.localhost:19420/issues"))).toBe("invalid_note");
  expect(await refused(input("remote", "feedbax:web", "https://example.com", "https://example.com/x"))).toBe("invalid_note");

  await note("studio", "feedbax:web");
  const filed = await call<FileInterfaceNotesResult>("POST", "/api/interface-notes/file", {
    note_ids: ["studio"], destination: { new_issue: { title: "Studio polish", project: "feedbax" } },
  });
  const body = (db.prepare("SELECT body FROM ledger_comments WHERE id = ?").get(filed.body.comment_id) as { body: string }).body;
  // The provenance line opens the note's block, ahead of any text the page wrote.
  expect(body).toContain(`Made on: ${EMBED_ORIGIN} (feedbax:web), not in Mandible\nAnnotation 1: Note studio`);
});

it("files each app's notes onto a new issue of the project serving the app, which its destinations then offer", async () => {
  const destinations = async (app: string) => (await call<InterfaceNoteDestinations>("GET", `/api/interface-notes/destinations?app=${encodeURIComponent(app)}`)).body;
  const projectKey = (id: string) => (db.prepare("SELECT project_key FROM ledger_projects WHERE id = ?").get(id) as { project_key: string }).project_key;
  const fileNew = (id: string, title: string) => call<FileInterfaceNotesResult & { error?: string }>("POST", "/api/interface-notes/file", {
    note_ids: [id], destination: { new_issue: { title } },
  });
  await note("studio", "feedbax:web");
  await note("own");
  const studio = await fileNew("studio", "Studio polish");
  expect(studio.status).toBe(201);
  expect(projectKey(new LedgerStore(db).getIssue(studio.body.issue_id).project_id)).toBe("feedbax");
  const own = await fileNew("own", "Mandible polish");
  expect(projectKey(new LedgerStore(db).getIssue(own.body.issue_id).project_id)).toBe("mandible");

  expect(await destinations("feedbax:web")).toEqual({ project: "feedbax", issues: [
    { ref: `feedbax/${studio.body.issue_short_id}`, id: studio.body.issue_short_id, title: "Studio polish" },
  ] });
  expect(await destinations("mandible")).toEqual({ project: "mandible", issues: [
    { ref: `mandible/${own.body.issue_short_id}`, id: own.body.issue_short_id, title: "Mandible polish" },
  ] });

  await note("stray", "unregistered:web");
  expect(await destinations("unregistered:web")).toEqual({ project: null, issues: [] });
  expect((await fileNew("stray", "Elsewhere")).body).toMatchObject({ error: "no_receiving_project" });
});

const identity = (origin: string) => call<EmbedIdentity & { error?: string; grant?: EmbedGrant }>("POST", "/api/interface-notes/embed-identity", { origin });
const grantList = async () => (await call<{ grants: EmbedGrant[] }>("GET", "/api/interface-notes/embed-grants")).body.grants;
const projectId = (key: string) => (db.prepare("SELECT id FROM ledger_projects WHERE project_key = ?").get(key) as { id: string }).id;
const allow = (app: string, project = "feedbax") => call("PUT", "/api/interface-notes/embed-grants", { project: projectId(project), app });
const revoke = (app: string, project = "feedbax") =>
  call("DELETE", `/api/interface-notes/embed-grants?project=${encodeURIComponent(projectId(project))}&app=${encodeURIComponent(app)}`);

it("names the app of an allowed loopback origin from its listener's checkout, a worktree included, and nothing else", async () => {
  const worktree = path.join(root, "feedbax-worktrees", "studio-notes");
  const web = path.join(worktree, "web");
  machine.checkouts.set(web, { root: worktree, remote: STUDIO_REMOTE });
  machine.checkouts.set(path.join(root, "unregistered"), { root: path.join(root, "unregistered"), remote: "git@github.com:example/other.git" });
  machine.listeners.set(5173, [{ pid: 11, cwd: web }, { pid: 12, cwd: web }]);
  machine.listeners.set(5174, [{ pid: 21, cwd: path.join(root, "unregistered") }]);
  machine.listeners.set(5175, [{ pid: 31, cwd: web }, { pid: 32, cwd: path.join(root, "unregistered") }]);
  machine.listeners.set(5177, [{ pid: 51, cwd: web }, { pid: 52, cwd: null }]);

  // Unknown until allowed: the app's request is recorded as pending, once however many names the page asks under.
  expect(await identity(EMBED_ORIGIN)).toMatchObject({ status: 403, body: { error: "origin_not_granted", grant: { origin: EMBED_ORIGIN, directory: web, app: "feedbax:web", state: "pending" } } });
  expect((await identity("http://[::1]:5173")).body).toMatchObject({ error: "origin_not_granted" });
  expect((await grantList()).map((grant) => [grant.app, grant.origin, grant.state])).toEqual([["feedbax:web", "http://[::1]:5173", "pending"]]);

  expect((await allow("feedbax:web")).status).toBe(200);
  const resolved = await identity(EMBED_ORIGIN);
  expect(resolved.status).toBe(200);
  expect(resolved.body).toMatchObject({ app: "feedbax:web", project: { key: "feedbax" } });
  expect((await identity("http://[::1]:5173")).status).toBe(200);
  // Another app on the allowed port asks.
  machine.listeners.set(5173, [{ pid: 13, cwd: worktree }]);
  machine.checkouts.set(worktree, { root: worktree, remote: STUDIO_REMOTE });
  expect(await identity(EMBED_ORIGIN)).toMatchObject({ status: 403, body: { grant: { app: "feedbax:.", state: "pending" } } });
  machine.listeners.set(5173, [{ pid: 11, cwd: web }]);
  expect((await identity(EMBED_ORIGIN)).status).toBe(200);
  expect((await revoke("feedbax:web")).status).toBe(204);
  expect((await identity(EMBED_ORIGIN)).status).toBe(403);

  expect(await identity("https://example.com:5173")).toMatchObject({ status: 400, body: { error: "origin_not_loopback" } });
  expect(await identity("http://localhost.example.com:5173")).toMatchObject({ status: 400, body: { error: "origin_not_loopback" } });
  for (const port of [5174, 5175, 5176, 5177]) {
    expect(await identity(`http://localhost:${port}`)).toMatchObject({ status: 404, body: { error: "origin_not_registered" } });
  }
});

it("covers an allowed app's server in every checkout of its project, on any port, and no other project's", async () => {
  const first = path.join(root, "feedbax-worktrees", "one");
  const second = path.join(root, "feedbax-worktrees", "two");
  for (const checkout of [first, second]) machine.checkouts.set(path.join(checkout, "web"), { root: checkout, remote: STUDIO_REMOTE });
  machine.listeners.set(5173, [{ pid: 11, cwd: path.join(first, "web") }]);
  await identity(EMBED_ORIGIN);
  await allow("feedbax:web");
  machine.listeners.set(6006, [{ pid: 12, cwd: path.join(second, "web") }]);
  expect(await identity("http://127.0.0.1:6006")).toMatchObject({ status: 200, body: { app: "feedbax:web" } });
  // No new request; the row shows the latest page served under the grant.
  expect((await grantList()).map((grant) => [grant.app, grant.origin, grant.directory, grant.state]))
    .toEqual([["feedbax:web", "http://127.0.0.1:6006", path.join(second, "web"), "granted"]]);
  // The same path in another project is that project's app.
  const mandibleRoot = path.join(root, "mandible");
  machine.checkouts.set(path.join(mandibleRoot, "web"), { root: mandibleRoot, remote: "git@github.com:example/mandible.git" });
  machine.listeners.set(6006, [{ pid: 13, cwd: path.join(mandibleRoot, "web") }]);
  expect(await identity("http://127.0.0.1:6006")).toMatchObject({ status: 403, body: { grant: { app: "mandible:web", state: "pending" } } });
});

/** A packaged app's bundle in the test's directory, with the source declaration given (raw text, or none), and its Python. */
function bundle(name: string, declaration?: string | Record<string, unknown>): string {
  const app = path.join(root, "Applications", name);
  const python = path.join(app, "Contents", "Resources", "python", "bin", "python3.12");
  fs.mkdirSync(path.dirname(python), { recursive: true });
  fs.writeFileSync(python, "");
  if (declaration !== undefined) {
    fs.writeFileSync(path.join(app, "Contents", "Resources", "mandible-source.json"),
      typeof declaration === "string" ? declaration : JSON.stringify(declaration));
  }
  return python;
}

it("names an installed app served from outside any checkout as the app its bundle declares, under the dev server's grant", async () => {
  const commit = "0123456789abcdef0123456789abcdef01234567";
  const workspace = path.join(root, "home", ".feedbax", "workspace");
  const web = path.join(root, "feedbax", "web");
  machine.checkouts.set(web, { root: path.join(root, "feedbax"), remote: STUDIO_REMOTE });
  machine.listeners.set(5173, [{ pid: 11, cwd: web }]);
  await identity(EMBED_ORIGIN);
  await allow("feedbax:web");

  // The same repository written as an https remote, as the build records it.
  const studio = bundle("Feedbax Studio.app", { remote: "https://github.com/example/feedbax.git", commit, path: "web/" });
  machine.listeners.set(55129, [{ pid: 21, cwd: workspace, executable: studio }, { pid: 22, cwd: workspace, executable: studio }]);
  expect(await identity("http://127.0.0.1:55129")).toMatchObject({ status: 200, body: { app: "feedbax:web", project: { key: "feedbax" } } });
  expect((await grantList()).map((grant) => [grant.app, grant.directory])).toEqual([["feedbax:web", path.join(root, "Applications", "Feedbax Studio.app")]]);

  const refusals: Array<[string, Array<{ pid: number; cwd: string; executable?: string }>]> = [
    ["no declaration", [{ pid: 31, cwd: workspace, executable: bundle("Plain.app") }]],
    ["an unregistered remote", [{ pid: 32, cwd: workspace, executable: bundle("Other.app", { remote: "git@github.com:example/other.git", commit, path: "web" }) }]],
    ["a path outside the checkout", [{ pid: 33, cwd: workspace, executable: bundle("Escape.app", { remote: STUDIO_REMOTE, commit, path: "../web" }) }]],
    ["a malformed declaration", [{ pid: 34, cwd: workspace, executable: bundle("Broken.app", "{\"remote\":") }]],
    ["an executable outside any bundle", [{ pid: 35, cwd: workspace, executable: path.join(root, "bin", "python3") }]],
    ["listeners from two bundles", [{ pid: 36, cwd: workspace, executable: studio }, { pid: 37, cwd: workspace, executable: bundle("Copy.app", { remote: STUDIO_REMOTE, commit, path: "web" }) }]],
    // The service died and its backend kept the socket: the backend is the root, in the project's environment.
    ["an orphaned backend", [{ pid: 38, cwd: workspace, executable: path.join(root, "project", ".venv", "bin", "python") }]],
  ];
  let port = 56000;
  for (const [, listeners] of refusals) {
    port += 1;
    machine.listeners.set(port, listeners);
    expect(await identity(`http://127.0.0.1:${port}`)).toMatchObject({ status: 404, body: { error: "origin_not_registered" } });
  }
});

it("ties a grant to its project, not to the key its app is written with", () => {
  const grants = new EmbedGrants(db, probe);
  db.prepare(`INSERT INTO interface_note_embed_grants (project_id, app, state, origin, directory, requested_at, decided_at)
    VALUES (?, 'feedbax:web', 'granted', 'http://localhost:5173', '/w/web', 1, 2)`).run(projectId("mandible"));
  // A row keyed to another project does not grant feedbax's app.
  expect(grants.isGranted("feedbax:web")).toBe(false);
  db.prepare("UPDATE interface_note_embed_grants SET project_id = ? WHERE project_id = ?").run(projectId("feedbax"), projectId("mandible"));
  expect(grants.isGranted("feedbax:web")).toBe(true);
});

it("never names Mandible's own app for a page, even one served from the root of a Mandible checkout", async () => {
  const mandibleRoot = path.join(root, "mandible");
  machine.checkouts.set(mandibleRoot, { root: mandibleRoot, remote: "git@github.com:example/mandible.git" });
  machine.listeners.set(5180, [{ pid: 61, cwd: mandibleRoot }]);
  const asked = await identity("http://localhost:5180");
  expect(asked.body.grant?.app).toBe("mandible:.");
  await allow("mandible:.", "mandible");
  const granted = await identity("http://localhost:5180");
  expect(granted.body.app).toBe("mandible:.");
  expect(await unfiled(`?app=${encodeURIComponent("mandible:.")}`)).toEqual([]);
});

it("accepts the bridge's writes only while the note's app is granted", async () => {
  const web = path.join(root, "feedbax", "web");
  machine.checkouts.set(web, { root: path.join(root, "feedbax"), remote: STUDIO_REMOTE });
  machine.listeners.set(5173, [{ pid: 11, cwd: web }]);
  await identity(EMBED_ORIGIN);
  await allow("feedbax:web");
  const scoped = (route: string) => `${route}${route.includes("?") ? "&" : "?"}embed_origin=${encodeURIComponent(EMBED_ORIGIN)}`;
  const status = async (method: string, route: string, body?: unknown) => (await call(method, scoped(route), body)).status;

  expect(await status("POST", "/api/interface-notes", input("a", "feedbax:web", EMBED_ORIGIN))).toBe(201);
  expect(await status("POST", "/api/interface-notes", input("b", "feedbax:web", EMBED_ORIGIN))).toBe(201);
  // Another app's notes, or a note claiming another origin than the page's, are refused.
  expect(await status("POST", "/api/interface-notes", input("other", "feedbax:desktop", EMBED_ORIGIN))).toBe(403);
  expect(await status("POST", "/api/interface-notes", input("port", "feedbax:web", "http://localhost:5199"))).toBe(403);
  await note("own");
  expect(await status("PATCH", "/api/interface-notes/own", { text: "Changed" })).toBe(403);
  expect(await status("PATCH", "/api/interface-notes/a", { text: "Changed" })).toBe(200);

  expect((await revoke("feedbax:web")).status).toBe(204);
  // A page still open after the revocation can write nothing more.
  expect(await status("PATCH", "/api/interface-notes/a", { text: "Again" })).toBe(403);
  expect(await status("DELETE", "/api/interface-notes/b")).toBe(403);
  expect(await status("POST", "/api/interface-notes/file", { note_ids: ["a"], destination: { new_issue: { title: "T", project: "feedbax" } } })).toBe(403);
  // Mandible's own interface still manages the notes.
  expect((await call("DELETE", "/api/interface-notes/b")).status).toBe(204);
});

it("keeps an unanswered request for a week, and an allowed app for good", async () => {
  const grants = new EmbedGrants(db, probe);
  const [web, desktop] = ["web", "desktop"].map((name) => path.join(root, "feedbax", name));
  for (const dir of [web, desktop]) machine.checkouts.set(dir, { root: path.join(root, "feedbax"), remote: STUDIO_REMOTE });
  machine.listeners.set(5173, [{ pid: 11, cwd: web }]);
  machine.listeners.set(5174, [{ pid: 12, cwd: desktop }]);
  await grants.access("http://localhost:5173", 0);
  await grants.access("http://localhost:5174", 0);
  grants.allow({ project_id: projectId("feedbax"), app: "feedbax:web" });
  expect(grants.list(PENDING_GRANT_TTL_MS + 1).map((grant) => grant.app)).toEqual(["feedbax:web"]);
});

it("names a page by its root listeners: a listener descended from another on the port does not vote", async () => {
  const commit = "0123456789abcdef0123456789abcdef01234567";
  const web = path.join(root, "feedbax", "web");
  const project = path.join(root, "project");
  machine.checkouts.set(web, { root: path.join(root, "feedbax"), remote: STUDIO_REMOTE });
  machine.checkouts.set(project, { root: project, remote: "git@github.com:example/project.git" });
  machine.listeners.set(5173, [{ pid: 11, cwd: web }]);
  await identity(EMBED_ORIGIN);
  await allow("feedbax:web");

  // An installed app's service binds the socket in its workspace and hands it to the project's backend, which serves the page from the project.
  const studio = bundle("Feedbax Studio.app", { remote: STUDIO_REMOTE, commit, path: "web" });
  const venv = path.join(project, ".venv", "bin", "python");
  machine.parents = new Map([[21, 1], [22, 21], [23, 22], [24, 21]]);
  machine.listeners.set(55129, [
    { pid: 21, cwd: path.join(root, "workspace"), executable: studio },
    { pid: 22, cwd: project, executable: venv },
    { pid: 23, cwd: project, executable: venv },
  ]);
  expect(await identity("http://127.0.0.1:55129")).toMatchObject({ status: 200, body: { app: "feedbax:web" } });

  // A dev server whose workers all listen, and prefork siblings whose parent closed its socket.
  machine.parents.set(31, 1).set(32, 31).set(33, 30).set(34, 30);
  machine.listeners.set(6001, [{ pid: 31, cwd: web }, { pid: 32, cwd: web }]);
  machine.listeners.set(6002, [{ pid: 33, cwd: web }, { pid: 34, cwd: web }]);
  for (const port of [6001, 6002]) expect(await identity(`http://127.0.0.1:${port}`)).toMatchObject({ status: 200, body: { app: "feedbax:web" } });

  // An unrelated process on the same port is a second root that disagrees.
  machine.parents.set(41, 1).set(42, 1);
  machine.listeners.set(6003, [{ pid: 41, cwd: web }, { pid: 42, cwd: project }]);
  expect(await identity("http://127.0.0.1:6003")).toMatchObject({ status: 404, body: { error: "origin_not_registered" } });
});
