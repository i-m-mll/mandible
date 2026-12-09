import { RepoScanner, type BranchData, type RepoCompareRequest } from "../repo-scanner.js";
import { buildRepoAudit } from "../repo-audit.js";
import { startPushSession, pushSingleRepo, getPushStatus, type PushScope } from "../push-manager.js";
import type { RouteRegistrar } from "../server.js";
import { queryString, sendJson } from "./http.js";
import { parseCheckoutRelocation } from "../checkout-relocation.js";
import { ClientAuthzError, requireIdentity, requireOperator } from "../client-auth/authz.js";
import { getDb } from "../db.js";
import { rootsWithRules } from "../protected-branches.js";
import { branchCoverageAsync } from "../protection-anchors.js";
import { chooseProjectFolder } from "../project-folder-dialog.js";
import * as z from "zod";
import { isGitObjectId, readGitFilePair } from "../git-change-review.js";
import { listRepoBranchLinks } from "../repo-links.js";

type BranchSort = "recency" | "name" | "activity";

function parseBranchSort(value: string | undefined): BranchSort {
  if (value === "name" || value === "activity") {
    return value;
  }
  return "recency";
}

function getBranchName(branch: BranchData): string {
  return branch.branch || "";
}

function getBranchTimestamp(branch: BranchData): number {
  const raw = branch.last_commit?.date || branch.last_commit_date || "";
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function parsePositiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return parsed;
}

function parseCompareRequest(mode: string | undefined, from: string | undefined, to: string | undefined): RepoCompareRequest | string {
  if (!to) return "missing compare endpoint to";
  if (mode === "commit") return { mode, to };
  if (mode === "worktree") return { mode, to };
  if (mode !== "merge-base" && mode !== "pair") return "compare mode must be merge-base, pair, commit or worktree";
  if (!from) return "missing compare endpoint from";
  return { mode, from, to };
}

export function filterAndSortBranches(
  branches: BranchData[],
  options: { sort?: string; filter?: string },
): BranchData[] {
  const filterValue = (options.filter ?? "").trim().toLowerCase();
  const sort = parseBranchSort(options.sort);
  const filtered = filterValue
    ? branches.filter((branch) => getBranchName(branch).toLowerCase().includes(filterValue))
    : branches;

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    if (sort === "name") {
      return getBranchName(a).localeCompare(getBranchName(b));
    }
    const aDirty = a.is_dirty ? 1 : 0;
    const bDirty = b.is_dirty ? 1 : 0;
    if (sort === "activity" && aDirty !== bDirty) {
      return bDirty - aDirty;
    }
    return getBranchTimestamp(b) - getBranchTimestamp(a);
  });
  return sorted;
}

export function registerRepoRoutes(
  server: RouteRegistrar,
  scanner?: RepoScanner,
  pickProjectFolder = chooseProjectFolder,
): RepoScanner {
  const repoScanner = scanner ?? new RepoScanner();
  const resolveRepo = (repoId: string) => {
    const repo = repoScanner.getRepoById(repoId);
    if (repo) {
      return repo;
    }
    const index = Number(repoId);
    if (!Number.isInteger(index)) {
      return undefined;
    }
    const repos = repoScanner.getCachedRepos();
    return repos[index];
  };

  server.get("/api/repos", (req, res) => {
    const includeExcluded = queryString(req, "include_excluded") === "true";
    const repos = repoScanner.getCachedRepos();
    if (repos.length === 0 && repoScanner.getRepoDiscoveryStatus() !== "ready") {
      const failed = repoScanner.getRepoDiscoveryStatus() === "failed";
      sendJson(res, 503, {
        code: failed ? "repo_discovery_failed" : "repo_discovery_pending",
        error: failed ? "Project discovery failed; previous results are retained." : "Project discovery is still pending.",
      });
      return;
    }
    const visible = repos;
    const filtered = includeExcluded ? visible : visible.filter((r) => !r.excluded);
    const ruled = rootsWithRules(getDb());
    sendJson(res, 200, filtered.map((repo) => ({ ...repo, lists_protected_branches: ruled.has(repo.root) })));
  }, { operation: { id: "get:/api/repos", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  server.get("/api/repos/links", (_req, res) => {
    sendJson(res, 200, listRepoBranchLinks(getDb()));
  }, { operation: { id: "get:/api/repos/links", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  server.put("/api/repos/:id", (req, res) => {
    const id = req.params.id;
    if (!id) { sendJson(res, 400, { error: "missing repo id" }); return; }
    const repo = resolveRepo(id);
    if (!repo) { sendJson(res, 404, { error: "repo not found" }); return; }

    const body = req.body as { name?: string; excluded?: boolean } | undefined;
    const updated = repoScanner.updateRepo(id, body ?? {});
    if (!updated) { sendJson(res, 404, { error: "repo not found" }); return; }
    sendJson(res, 200, updated);
  }, { operation: { id: "put:/api/repos/:id", effects: ["ledger:write"], requestSchema: null, reportingCategory: "repos" }, fileRpc: "deny" });

  let addingProject = false;
  server.post("/api/repos/add", async (req, res) => {
    const operator = requireOperator(getDb(), req);
    if (operator.source !== "local_os_user" && operator.source !== "installation_context") {
      throw new ClientAuthzError(403, "local_dashboard_required", "The project folder panel is available from the local dashboard.");
    }
    if (addingProject) {
      sendJson(res, 409, { error: "The project folder panel is already open." });
      return;
    }
    addingProject = true;
    try {
      const selection = await pickProjectFolder(req.signal);
      if (!selection.ok) {
        sendJson(res, 503, { error: selection.error });
        return;
      }
      if (selection.path === null || req.signal?.aborted) {
        res.status(204).empty?.();
        return;
      }
      const repo = await repoScanner.addRepo(selection.path);
      if (!repo) { sendJson(res, 409, { error: "This project is already tracked." }); return; }
      sendJson(res, 201, repo);
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    } finally {
      addingProject = false;
    }
  }, { operation: {
    id: "post:/api/repos/add",
    effects: ({ instanceRole }) => ["ledger:write", instanceRole === "preview" ? "files:preview" : "files:production", "dialog:project-folder"],
    requestSchema: z.strictObject({}),
    reportingCategory: "repos",
  }, fileRpc: "deny" });

  server.delete("/api/repos/:id", (req, res) => {
    const id = req.params.id;
    const repo = resolveRepo(id ?? "");
    if (!repo) { sendJson(res, 404, { error: "repo not found" }); return; }

    const ok = repoScanner.removeRepo(id ?? "");
    if (!ok) { sendJson(res, 404, { error: "repo not found" }); return; }
    sendJson(res, 200, { ok: true });
  }, { operation: { id: "delete:/api/repos/:id", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write","files:preview"] : ["ledger:write","files:production"], requestSchema: null, reportingCategory: "repos" }, fileRpc: "deny" });

  server.get("/api/repos/:id/branches", (req, res) => {
    const repoId = req.params.id;
    if (!repoId) {
      sendJson(res, 400, { error: "missing repo id" });
      return;
    }
    const repo = resolveRepo(repoId);
    if (!repo) {
      sendJson(res, 404, { error: "repo not found" });
      return;
    }

    const sort = queryString(req, "sort");
    const filter = queryString(req, "filter");
    const branches = repoScanner.getBranches(repo.root);
    sendJson(res, 200, filterAndSortBranches(branches, { sort, filter }));
  }, { operation: { id: "get:/api/repos/:id/branches", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  // Issue 60e5e03 — each branch's protection in this repository, for the branches whose name some rule uses.
  // A repository whose project lists no protected branch answers from the database.
  server.get("/api/repos/:id/protection", async (req, res) => {
    const repo = resolveRepo(req.params.id ?? "");
    if (!repo) {
      sendJson(res, 404, { error: "repo not found" });
      return;
    }
    const db = getDb();
    if (!rootsWithRules(db).has(repo.root)) {
      sendJson(res, 200, { branches: {} });
      return;
    }
    const ruled = new Set((db.prepare("SELECT DISTINCT branch FROM project_protected_branches").all() as Array<{ branch: string }>).map((row) => row.branch));
    const named = repoScanner.getBranches(repo.root).map(({ branch }) => branch).filter((branch) => ruled.has(branch));
    const coverage = await Promise.all(named.map((branch) => branchCoverageAsync(db, repo.root, branch)));
    const branches: Record<string, "protected" | "not_confirmed"> = {};
    named.forEach((branch, index) => {
      const kind = coverage[index]!.kind;
      if (kind !== "unprotected") branches[branch] = kind;
    });
    sendJson(res, 200, { branches });
  }, { operation: { id: "get:/api/repos/:id/protection", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  server.get("/api/repos/:id/audit", async (req, res) => {
    const repoId = req.params.id;
    if (!repoId) {
      sendJson(res, 400, { error: "missing repo id" });
      return;
    }
    const repo = resolveRepo(repoId);
    if (!repo) {
      sendJson(res, 404, { error: "repo not found" });
      return;
    }

    const refresh = ["1", "true"].includes(queryString(req, "refresh") ?? "");
    let scan;
    try {
      scan = await repoScanner.getRepoScan(repo.root, { refresh });
    } catch (error) {
      sendJson(res, 503, {
        error: "repository audit refresh failed",
        code: "audit_refresh_failed",
        detail: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const branches = repoScanner.getBranches(scan.repo.root);
    sendJson(res, 200, buildRepoAudit(scan.repo, branches, scan.inventory));
  }, { operation: { id: "get:/api/repos/:id/audit", effects: ["ledger:write","process:external"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  server.get("/api/repos/:id/branches/:branch/commits", async (req, res) => {
    const repoId = req.params.id;
    const branchName = req.params.branch;
    if (!repoId || !branchName) {
      sendJson(res, 400, { error: "missing repo id or branch" });
      return;
    }
    const repo = resolveRepo(repoId);
    if (!repo) {
      sendJson(res, 404, { error: "repo not found" });
      return;
    }

    const branch = branchName;
    if (!repoScanner.getBranch(repo.root, branch)) {
      sendJson(res, 404, { error: "branch not found" });
      return;
    }
    const limit = parsePositiveInteger(queryString(req, "limit"), 50);
    const offset = parsePositiveInteger(queryString(req, "offset"), 0);
    const q = queryString(req, "q");
    const merge = queryString(req, "merge");
    if (merge !== undefined && !/^[0-9a-f]{4,64}$/i.test(merge)) {
      sendJson(res, 400, { error: "merge must be a commit hash" });
      return;
    }
    sendJson(res, 200, await repoScanner.getCommits(repo.root, branch, { limit, offset, q, merge }));
  }, { operation: { id: "get:/api/repos/:id/branches/:branch/commits", effects: ["process:external"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  server.get("/api/repos/:id/branches/:branch/commits/:rev/merges", async (req, res) => {
    const repo = resolveRepo(req.params.id ?? "");
    if (!repo) {
      sendJson(res, 404, { error: "repo not found" });
      return;
    }
    const branch = req.params.branch ?? "";
    const rev = req.params.rev ?? "";
    if (!repoScanner.getBranch(repo.root, branch)) {
      sendJson(res, 404, { error: "branch not found" });
      return;
    }
    if (!/^[0-9a-f]{4,64}$/i.test(rev)) {
      sendJson(res, 400, { error: "rev must be a commit hash" });
      return;
    }
    sendJson(res, 200, { merges: await repoScanner.getCommitMerges(repo.root, branch, rev) });
  }, { operation: { id: "get:/api/repos/:id/branches/:branch/commits/:rev/merges", effects: ["process:external"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  server.get("/api/repos/:id/compare", async (req, res) => {
    const repoId = req.params.id;
    if (!repoId) {
      sendJson(res, 400, { error: "missing repo id" });
      return;
    }
    const repo = resolveRepo(repoId);
    if (!repo) {
      sendJson(res, 404, { error: "repo not found" });
      return;
    }

    const request = parseCompareRequest(queryString(req, "mode"), queryString(req, "from"), queryString(req, "to"));
    if (typeof request === "string") {
      sendJson(res, 400, { error: request });
      return;
    }
    try { sendJson(res, 200, await repoScanner.compareRefs(repo.root, request)); }
    catch (error) { sendJson(res, 400, { error: error instanceof Error ? error.message : "Unable to compare commits." }); }
  }, { operation: { id: "get:/api/repos/:id/compare", effects: ["process:external"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  server.get("/api/repos/:id/commits/:rev", async (req, res) => {
    const repo = resolveRepo(req.params.id ?? "");
    if (!repo) {
      sendJson(res, 404, { error: "repo not found" });
      return;
    }
    const commit = await repoScanner.getCommit(repo.root, req.params.rev ?? "");
    if (!commit) {
      sendJson(res, 404, { error: "commit not found" });
      return;
    }
    sendJson(res, 200, commit);
  }, { operation: { id: "get:/api/repos/:id/commits/:rev", effects: ["process:external"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  server.get("/api/repos/:id/compare/file", async (req, res) => {
    const repo = resolveRepo(req.params.id);
    if (!repo) {
      sendJson(res, 404, { error: "repo not found" });
      return;
    }
    const before = queryString(req, "before") ?? "";
    const after = queryString(req, "after") ?? "";
    const old_path = queryString(req, "oldPath") ?? null;
    const new_path = queryString(req, "newPath") ?? null;
    if (!isGitObjectId(before) || !isGitObjectId(after) || (!old_path && !new_path)
      || old_path?.includes("\0") || new_path?.includes("\0")) {
      sendJson(res, 400, { error: "Invalid pinned file comparison." });
      return;
    }
    const result = await readGitFilePair(repo.root, { merge_base_sha: before, head_sha: after }, { old_path, new_path });
    if (result.ok) sendJson(res, 200, result.file);
    else sendJson(res, result.status, { error: result.error });
  }, { operation: { id: "get:/api/repos/:id/compare/file", effects: ["process:external"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  server.get("/api/repos/:id/worktrees", (req, res) => {
    const repoId = req.params.id;
    if (!repoId) {
      sendJson(res, 400, { error: "missing repo id" });
      return;
    }
    const repo = resolveRepo(repoId);
    if (!repo) {
      sendJson(res, 404, { error: "repo not found" });
      return;
    }

    sendJson(res, 200, repoScanner.getWorktrees(repo.root));
  }, { operation: { id: "get:/api/repos/:id/worktrees", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  server.get("/api/repos/:id/branch/:name", (req, res) => {
    const repoId = req.params.id;
    const branchName = req.params.name;
    if (!repoId || !branchName) {
      sendJson(res, 400, { error: "missing repo id or branch" });
      return;
    }
    const repo = resolveRepo(repoId);
    if (!repo) {
      sendJson(res, 404, { error: "repo not found" });
      return;
    }

    const branch = repoScanner.getBranch(repo.root, decodeURIComponent(branchName));
    if (!branch) {
      sendJson(res, 404, { error: "branch not found" });
      return;
    }
    sendJson(res, 200, branch);
  }, { operation: { id: "get:/api/repos/:id/branch/:name", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  // The scanner owns repos.json, work_repos and branches, so checkout
  // relocation registers here rather than with the other project routes.
  server.post("/api/projects/checkouts/relocate", async (req, res) => {
    const body = (req.body ?? {}) as { old_root?: unknown; new_root?: unknown };
    const relocation = parseCheckoutRelocation(body.old_root, body.new_root);
    if (!relocation.ok) { sendJson(res, 400, { ...relocation.error, error: relocation.error.message }); return; }
    try {
      const actor = requireIdentity(req).user_id;
      const result = await repoScanner.relocateCheckout(relocation.value, {
        actor,
      });
      if (!result.ok) {
        const status = result.error.code === "invalid_root" || result.error.code === "nested_roots" ? 400 : 409;
        sendJson(res, status, { ...result.error, error: result.error.message });
        return;
      }
      sendJson(res, 200, result.value);
    } catch (error) {
      if (error instanceof ClientAuthzError) { sendJson(res, error.status, { error: error.message, code: error.code }); return; }
      throw error;
    }
  }, { operation: { id: "post:/api/projects/checkouts/relocate", effects: ({ instanceRole }) => instanceRole === "preview" ? ["ledger:write","files:preview"] : ["ledger:write","files:production"], requestSchema: null, reportingCategory: "projects" }, fileRpc: "deny" });

  server.post("/api/repos/scan", async (_req, res) => {
    const summary = await repoScanner.scanAllAsync();
    sendJson(res, 200, summary);
  }, { operation: { id: "post:/api/repos/scan", effects: ["ledger:write","process:external"], requestSchema: null, reportingCategory: "repos" }, fileRpc: "deny" });

  // --- Push routes (Bug: ea3102a) ---

  server.post("/api/repos/push", (req, res) => {
    const body = req.body as { scope?: PushScope; repo_ids?: string[] } | undefined;
    const scope: PushScope = body?.scope === "all_ahead" ? "all_ahead" : "current";

    try {
      let repos = repoScanner.getRepos().filter((r) => !r.excluded && r.exists);
      if (body?.repo_ids && body.repo_ids.length > 0) {
        const idSet = new Set(body.repo_ids);
        repos = repos.filter((r) => idSet.has(r.id));
      }
      if (repos.length === 0) {
        sendJson(res, 400, { error: "no repos to push" });
        return;
      }
      const session = startPushSession(repos, scope, repoScanner);
      sendJson(res, 202, session);
    } catch (err) {
      sendJson(res, 409, { error: (err as Error).message });
    }
  }, { operation: { id: "post:/api/repos/push", effects: ["ledger:write","files:production","network:publish","process:external"], requestSchema: null, reportingCategory: "repos" }, fileRpc: "deny" });

  server.post("/api/repos/:id/push", async (req, res) => {
    const repoId = req.params.id;
    if (!repoId) {
      sendJson(res, 400, { error: "missing repo id" });
      return;
    }
    const repo = resolveRepo(repoId);
    if (!repo) {
      sendJson(res, 404, { error: "repo not found" });
      return;
    }

    const body = req.body as { scope?: PushScope } | undefined;
    const scope: PushScope = body?.scope === "all_ahead" ? "all_ahead" : "current";

    try {
      const result = await pushSingleRepo(repo, scope, repoScanner);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message });
    }
  }, { operation: { id: "post:/api/repos/:id/push", effects: ["ledger:write","files:production","network:publish","process:external"], requestSchema: null, reportingCategory: "repos" }, fileRpc: "deny" });

  server.get("/api/repos/push/status", (_req, res) => {
    sendJson(res, 200, getPushStatus());
  }, { operation: { id: "get:/api/repos/push/status", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  return repoScanner;
}
