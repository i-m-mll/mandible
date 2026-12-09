import path from "node:path";
import { getDb, type Db } from "../db.js";
import {
  addOrUpdateCheckout,
  addProject,
  auditRegistry,
  listProjects,
  ProjectRegistryError,
  repairRegistry,
  RepairOptionsSchema,
  resolveProjectRef,
  suggestProjectRefs,
  updateProject,
  type AddOrUpdateCheckoutInput,
  type AddOrUpdateProjectInput,
} from "../ledger/project-registry.js";
import type { OperatorSigningAuthority } from "../operator-signing/authority.js";
import { SignedActionRefused, sendSigningRefusal, signedOrThrow } from "../operator-signing/http.js";
import type { LedgerNamespacePolicy } from "../ledger/types.js";
import type { ResponseLike, RouteRegistrar } from "../server.js";
import { bodyRecord, sendJson } from "./http.js";
import { ClientAuthzError, requireOperator } from "../client-auth/authz.js";
import { isProtectableBranchName, ProtectionChanged, protectedBranchNames, protectionState, replaceProtectedBranches } from "../protected-branches.js";
import { describeAnchorRefusal, repositoryCoverageAsync, readBranchAnchorsAsync, readBranchValuesAsync, repositoryIdentityAsync, type BranchAnchor } from "../protection-anchors.js";
import * as z from "zod";
import { backfillHistoricalProjectRoot, HistoricalRootRequestSchema } from '../ledger/historical-roots.js';

const ProtectedBranchesSchema = z.object({
  branches: z.array(z.string().refine(isProtectableBranchName)),
  repository: z.string().refine((value) => path.isAbsolute(value)).optional(),
}).strict();

/**
 * Issue 60e5e03 — characters that would hide or reorder what a path shown on the signing sheet says: controls, line
 * and paragraph separators, and the bidirectional controls.
 */
const MISLEADING_PATH_CHARACTER = /[\p{Cc}\p{Zl}\p{Zp}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

function shownPath(value: string): string {
  return value.replace(MISLEADING_PATH_CHARACTER, (character) => `\\u{${character.codePointAt(0)!.toString(16).toUpperCase()}}`);
}

/** Refuses `value` when it holds a misleading character; true when it did. */
function refusedPath(res: ResponseLike, value: string): boolean {
  if (!new RegExp(MISLEADING_PATH_CHARACTER.source, "u").test(value)) return false;
  sendJson(res, 400, { code: "repository_path_refused",
    error: `The repository path ${shownPath(value)} contains a control, line separator or bidirectional control character.` });
  return true;
}

/** Issue 60e5e03 — the listed branches that no registered checkout of the project holds a commit at. */
async function unheldBranches(db: Db, projectId: string, branches: readonly string[]): Promise<string[]> {
  const roots = (db.prepare("SELECT root FROM ledger_project_checkouts WHERE project_id = ?").all(projectId) as Array<{ root: string }>).map((row) => row.root);
  const values = await Promise.all(roots.map((root) => readBranchValuesAsync(root, branches)));
  const held = new Set(values.flatMap((read) => [...(read ?? new Map()).entries()]
    .flatMap(([branch, value]) => value.type === "commit" ? [branch] : [])));
  return branches.filter((branch) => !held.has(branch));
}

/** Issue 60e5e03 — the listed branches that have commits in `repository` and are not protected there. */
async function notInEffect(db: Db, repository: string, branches: readonly string[]): Promise<string[]> {
  const held = await readBranchValuesAsync(repository, branches);
  const candidates = branches.filter((branch) => held?.get(branch)?.type === "commit");
  const coverage = candidates.length ? await repositoryCoverageAsync(db, repository, candidates) : new Map();
  return candidates.filter((branch) => coverage.get(branch)?.kind !== "protected");
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return undefined;
  return value;
}

function parseNamespacePolicy(value: unknown): LedgerNamespacePolicy | undefined {
  if (value === "remote" || value === "upstream" || value === "local") return value;
  return undefined;
}

function handleError(res: ResponseLike, error: unknown): void {
  if (error instanceof ProtectionChanged) {
    sendJson(res, 409, { code: "protection_changed", error: error.message });
    return;
  }
  if (error instanceof SignedActionRefused) {
    sendSigningRefusal(res, error.refusal);
    return;
  }
  if (error instanceof ClientAuthzError) {
    sendJson(res, error.status, { error: error.message, code: error.code });
    return;
  }
  if (error instanceof ProjectRegistryError) {
    const status = error.code === "not_found" ? 404 : error.code === "ambiguous" ? 409 : 400;
    sendJson(res, status, { error: error.message, code: error.code, ...(error.detail ?? {}) });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  sendJson(res, 400, { error: message });
}

function projectUpdateInput(body: Record<string, unknown>): AddOrUpdateProjectInput {
  if ("restricted" in body) throw new ProjectRegistryError("Project restrictions have been retired.", "retired_project_restriction");
  const input: AddOrUpdateProjectInput = {};
  if ("project_key" in body || "key" in body) {
    input.project_key = optionalString(body, "project_key") ?? optionalString(body, "key");
  }
  if ("display_name" in body || "display" in body) {
    input.display_name = optionalString(body, "display_name") ?? optionalString(body, "display");
  }
  if ("remote_identity" in body || "remote" in body) {
    input.remote_identity = optionalString(body, "remote_identity") ?? optionalString(body, "remote") ?? null;
  }
  if ("upstream_identity" in body || "upstream" in body) {
    input.upstream_identity =
      optionalString(body, "upstream_identity") ?? optionalString(body, "upstream") ?? null;
  }
  if ("namespace_policy" in body || "namespace" in body) {
    input.namespace_policy =
      parseNamespacePolicy(body.namespace_policy) ?? parseNamespacePolicy(body.namespace);
  }
  return input;
}

function checkoutInput(body: Record<string, unknown>, root: string): AddOrUpdateCheckoutInput {
  return {
    root,
    work_repo_id: optionalString(body, "work_repo_id") ?? null,
    name: optionalString(body, "name"),
    default_branch: optionalString(body, "default_branch"),
    remote_url: optionalString(body, "remote_url") ?? null,
  };
}

export function registerProjectRoutes(router: RouteRegistrar, operatorSigning: OperatorSigningAuthority | null): void {
  const writeCheckout = async (_req: unknown, projectRef: string, input: AddOrUpdateCheckoutInput) =>
    addOrUpdateCheckout(getDb(), projectRef, input);
  const resolveProject = (ref: string) => {
    const resolved = resolveProjectRef(getDb(), ref);
    if (resolved.ok) return resolved.project;
    if (resolved.reason === "ambiguous") {
      throw new ProjectRegistryError(`ambiguous project ref: ${ref}`, "ambiguous", { candidates: resolved.candidates ?? [] });
    }
    throw new ProjectRegistryError(`project not found: ${ref}`, "not_found", { suggestions: suggestProjectRefs(getDb(), ref) });
  };
  router.post('/api/projects/:ref/historical-roots',(req,res)=>{
    const parsed=HistoricalRootRequestSchema.safeParse(bodyRecord(req));
    if(!parsed.success) return sendJson(res,400,{code:'invalid_request',error:parsed.error.message});
    const result=backfillHistoricalProjectRoot(getDb(),req.params.ref,parsed.data);
    return result.ok ? sendJson(res,200,{report:result.value}) : sendJson(res,result.error.code==='not_found' ? 404 : 400,{...result.error,error:result.error.message});
  },{operation:{id:'post:/api/projects/:ref/historical-roots',effects:({body})=>(body as {apply?:boolean}).apply===true ? ['ledger:write'] : ['ledger:read'],requestSchema:HistoricalRootRequestSchema,reportingCategory:'projects'},fileRpc:'allow'});
  // Literal subpaths must register before /api/projects/:ref so they are not
  // shadowed by the param route.
  router.get("/api/projects/audit", (_req, res) => {
    try {
      sendJson(res, 200, { audit: auditRegistry(getDb()) });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "get:/api/projects/audit", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  router.post("/api/projects/repair", async (req, res) => {
    try {
      const db = getDb();
      requireOperator(db, req);
      const parsed = RepairOptionsSchema.safeParse(bodyRecord(req));
      if (!parsed.success) {
        sendJson(res, 400, { code: "invalid_request", error: parsed.error.message });
        return;
      }
      const result = await repairRegistry(db, parsed.data);
      if (!result.ok) {
        const status = result.error.code === "not_found" ? 404
          : ["merge_conflict", "ambiguous", "same_project", "constraint", "observation_changed"].includes(result.error.code) ? 409 : 400;
        sendJson(res, status, { ...result.error, error: result.error.message });
        return;
      }
      sendJson(res, 200, { report: result.value });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "post:/api/projects/repair", effects: ({ body }) => (body as { apply?: boolean }).apply === true ? ["ledger:write"] : ["ledger:read"], requestSchema: RepairOptionsSchema, reportingCategory: "projects" }, fileRpc: "deny" });

  // PATCH a checkout by root (registered under /checkouts to avoid the :ref
  // param route shadowing it).
  router.post("/api/projects/checkouts", async (req, res) => {
    try {
      const body = bodyRecord(req);
      const projectRef = optionalString(body, "project") ?? optionalString(body, "project_ref");
      const root = optionalString(body, "root");
      if (!projectRef) throw new ProjectRegistryError("project is required", "missing_project");
      if (!root) throw new ProjectRegistryError("root is required", "missing_root");
      sendJson(res, 200, await writeCheckout(req, projectRef, checkoutInput(body, root)));
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "post:/api/projects/checkouts", effects: ["ledger:write"], requestSchema: null, reportingCategory: "projects" }, fileRpc: "allow" });

  router.get("/api/projects", (_req, res) => {
    try {
      sendJson(res, 200, { projects: listProjects(getDb()) });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "get:/api/projects", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  router.post("/api/projects", (req, res) => {
    try {
      const body = bodyRecord(req);
      const project = addProject(getDb(), projectUpdateInput(body));
      sendJson(res, 201, { project });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "post:/api/projects", effects: ["ledger:write"], requestSchema: null, reportingCategory: "projects" }, fileRpc: "allow" });

  router.get("/api/projects/:ref", (req, res) => {
    try {
      const resolved = resolveProjectRef(getDb(), req.params.ref);
      if ((!resolved.ok && resolved.reason === "ambiguous")) {
        sendJson(res, 409, {
          error: `ambiguous project ref: ${req.params.ref}`,
          candidates: resolved.candidates ?? [],
        });
        return;
      }
      if (!resolved.ok) {
        sendJson(res, 404, {
          error: `project not found: ${req.params.ref}`,
          suggestions: suggestProjectRefs(getDb(), req.params.ref),
        });
        return;
      }
      sendJson(res, 200, { project: resolved.project, matched_by: resolved.matched_by });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "get:/api/projects/:ref", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  router.patch("/api/projects/:ref", (req, res) => {
    try {
      const project = updateProject(getDb(), req.params.ref, projectUpdateInput(bodyRecord(req)));
      sendJson(res, 200, { project });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "patch:/api/projects/:ref", effects: ["ledger:write"], requestSchema: null, reportingCategory: "projects" }, fileRpc: "allow" });

  router.post("/api/projects/:ref/checkouts", async (req, res) => {
    try {
      const body = bodyRecord(req);
      const root = optionalString(body, "root");
      if (!root) throw new ProjectRegistryError("root is required", "missing_root");
      sendJson(res, 200, await writeCheckout(req, req.params.ref, checkoutInput(body, root)));
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "post:/api/projects/:ref/checkouts", effects: ["ledger:write"], requestSchema: null, reportingCategory: "projects" }, fileRpc: "allow" });

  // Issue 60e5e03 — the project's listed branches, those none of its checkouts holds, and, for a named repository,
  // those listed but not in effect there.
  router.get("/api/projects/:ref/protected-branches", async (req, res) => {
    try {
      const project = resolveProject(req.params.ref);
      const db = getDb();
      const branches = [...protectedBranchNames(db, project.id)];
      const repository = typeof req.query?.repository === "string" && path.isAbsolute(req.query.repository) ? req.query.repository : null;
      const [unheld, notInEffectThere] = await Promise.all([unheldBranches(db, project.id, branches), repository ? notInEffect(db, repository, branches) : null]);
      sendJson(res, 200, { branches, unheld, ...notInEffectThere ? { not_in_effect: notInEffectThere } : {} });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "get:/api/projects/:ref/protected-branches", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  /**
   * Replace the project's protected set. Adding and removing protection are both operator-signed trust changes;
   * the signature also covers each added branch's anchor and tip, read from the repository the request names. The sheet
   * names the repository and the tips.
   */
  router.put("/api/projects/:ref/protected-branches", async (req, res) => {
    try {
      const db = getDb();
      requireOperator(db, req);
      const parsed = ProtectedBranchesSchema.safeParse(bodyRecord(req));
      if (!parsed.success) {
        sendJson(res, 400, { code: "invalid_request", error: "Expected {branches: string[], repository?: string} with valid branch names and an absolute repository path." });
        return;
      }
      const project = resolveProject(req.params.ref);
      const seen = protectionState(db, project.id);
      const from = [...protectedBranchNames(db, project.id)];
      const to = [...new Set(parsed.data.branches)].sort();
      const repository = parsed.data.repository ?? null;
      if (repository !== null && refusedPath(res, repository)) return;
      const listed = to.filter((branch) => !from.includes(branch));
      const removed = from.filter((branch) => !to.includes(branch));
      if (listed.length && !repository) {
        sendJson(res, 422, { code: "repository_required", error: "Name the repository to read the newly protected branches from." });
        return;
      }
      // A signed change either adds or removes, so its sheet names one of the two (issue 60e5e03).
      if (listed.length && removed.length) {
        sendJson(res, 422, { code: "mixed_change", error: "Protect and unprotect branches in separate changes." });
        return;
      }
      // A protect also protects, in the named repository, each listed branch not protected there (issue 60e5e03).
      const added = removed.length ? [] : [...listed, ...repository ? await notInEffect(db, repository, to.filter((branch) => from.includes(branch))) : []].sort();
      if (!added.length && !removed.length) {
        sendJson(res, 200, { branches: to, changed: false });
        return;
      }
      if (!operatorSigning) throw new SignedActionRefused({ code: "signing_failed", detail: "This instance has no approval signer." });
      let anchors: Record<string, BranchAnchor> = {};
      // The repository is signed, shown and stored as its identity, the value every later read compares with.
      let identity: string | null = null;
      if (added.length) {
        identity = await repositoryIdentityAsync(repository!);
        if (identity === null) {
          const refusal = { code: "not_a_repository" as const, repository: repository! };
          sendJson(res, 422, { ...refusal, error: describeAnchorRefusal(refusal) });
          return;
        }
        // The resolved path is what the sheet shows, whatever spelling led to it.
        if (refusedPath(res, identity)) return;
        const read = await readBranchAnchorsAsync(identity, added);
        if (!read.ok) {
          sendJson(res, 422, { ...read.error, error: describeAnchorRefusal(read.error) });
          return;
        }
        anchors = read.value;
      }
      const tipOf = (branch: string) => anchors[branch]!.tip.slice(0, 10);
      const where = ` in ${project.project_key || project.display_name}`;
      const reason = added.length
        ? `protect ${added.map((branch) => `${branch} at ${tipOf(branch)}`).join(", ")}${where}, read from ${identity}`
        : `stop protecting ${removed.join(", ")}${where}`;
      const { value } = signedOrThrow(await operatorSigning.authorizeTrustChange("protected_branches",
        { project_id: project.id, project_key: project.project_key, from, to, repository: identity, added: anchors }, reason, req.signal,
        () => replaceProtectedBranches(db, project.id, seen, to, anchors, identity)));
      sendJson(res, 200, { branches: value, changed: true });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "put:/api/projects/:ref/protected-branches", effects: ["ledger:write", "auth:credentials"], requestSchema: null, reportingCategory: "projects" }, fileRpc: "deny" });
}
