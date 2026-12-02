import { REQUEST_TYPES } from "../contracts.js";
/**
 * Request hooks CRUD routes.
 * Bug: 4afab83
 *
 * Issue 27241e6 — registering a hook is registering a command that Mandible
 * will execute unsupervised on the operator's machine after a protected merge.
 * Reading the registry is ordinary state; mutating it is an authority grant, so
 * create/update/delete require an authenticated client that holds the
 * `change_settings` global capability. Authentication alone is not
 * authorization: strict mode proves *who* is calling, and this gate decides
 * whether that caller may widen what the daemon executes.
 */

import { RequestHookManager } from "../request-hooks.js";
import { globalCapabilityRoute } from "../permissions/routes.js";
import type { RouteRegistrar } from "../server.js";
import type { RequestHookInput, RequestType } from "../types.js";
import { readBody } from "./http.js";

// Issue 72b00f8 — custody-transfer requests complete in process and run no hooks.
// A direct commit (issue a7cc881) runs no hooks, as git commit runs no post-merge work.
const HOOKABLE_REQUEST_TYPES: readonly RequestType[] = REQUEST_TYPES.filter((type) => type !== "custody-transfer" && type !== "commit");

export function registerRequestHookRoutes(app: RouteRegistrar, manager?: RequestHookManager): RequestHookManager {
  const hookManager = manager ?? new RequestHookManager();

  // List all hooks
  app.get("/api/requests/hooks", (_req, res) => {
    const hooks = hookManager.list();
    res.json({ hooks });
  }, { operation: { id: "get:/api/requests/hooks", effects: ["request:protected"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  // Get a single hook
  app.get("/api/requests/hooks/:id", (req, res) => {
    const hook = hookManager.get(req.params.id);
    if (!hook) {
      res.status(404).json({ error: "Hook not found." });
      return;
    }
    res.json(hook);
  }, { operation: { id: "get:/api/requests/hooks/:id", effects: ["request:protected"], requestSchema: null, reportingCategory: null }, fileRpc: "deny" });

  // Create a new hook — capability-fenced (issue 27241e6).
  app.post("/api/requests/hooks", globalCapabilityRoute("change_settings", (req, res) => {
    const body = readBody<Record<string, unknown>>(req);
    const parsed = parseHookInput(body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const hook = hookManager.create(parsed.input);
    res.status(201).json(hook);
  }), { operation: { id: "post:/api/requests/hooks", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  // Update an existing hook — capability-fenced (issue 27241e6). Update is as
  // powerful as create: it can rewrite the command bytes of an already-trusted
  // hook, so it carries the same requirement.
  app.put("/api/requests/hooks/:id", globalCapabilityRoute("change_settings", (req, res) => {
    const body = readBody<Record<string, unknown>>(req);
    const fields = parseHookUpdateFields(body);

    const updated = hookManager.update(req.params.id, fields);
    if (!updated) {
      res.status(404).json({ error: "Hook not found." });
      return;
    }
    res.json(updated);
  }), { operation: { id: "put:/api/requests/hooks/:id", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  // Delete a hook (built-in hooks cannot be deleted) — capability-fenced.
  // Deleting a required hook removes a convergence guarantee, so it is a
  // settings-authority change too, not a cleanup convenience.
  app.delete("/api/requests/hooks/:id", globalCapabilityRoute("change_settings", (req, res) => {
    try {
      const deleted = hookManager.delete(req.params.id);
      if (!deleted) {
        res.status(404).json({ error: "Hook not found." });
        return;
      }
      res.json({ deleted: true });
    } catch (error) {
      if (error instanceof Error && error.message.includes("built-in")) {
        res.status(403).json({ error: error.message });
        return;
      }
      res.status(500).json({ error: "Unexpected error." });
    }
  }), { operation: { id: "delete:/api/requests/hooks/:id", effects: ["request:protected"], requestSchema: null, reportingCategory: "request" }, fileRpc: "deny" });

  return hookManager;
}

function parseHookInput(body: Record<string, unknown>): { ok: true; input: RequestHookInput } | { ok: false; error: string } {
  if (typeof body.repo_pattern !== "string" || !body.repo_pattern.trim()) {
    return { ok: false, error: "repo_pattern is required (string)" };
  }
  if (typeof body.command !== "string" || !body.command.trim()) {
    return { ok: false, error: "command is required (string)" };
  }
  if (typeof body.label !== "string") {
    return { ok: false, error: "label is required (string)" };
  }

  const requestType = typeof body.request_type === "string" && HOOKABLE_REQUEST_TYPES.includes(body.request_type as RequestType)
    ? (body.request_type as RequestType)
    : null;
  if (!requestType) {
    return { ok: false, error: `request_type is required — must be one of: ${HOOKABLE_REQUEST_TYPES.join(", ")}` };
  }

  return {
    ok: true,
    input: {
      repo_pattern: body.repo_pattern as string,
      request_type: requestType,
      command: body.command as string,
      label: body.label as string,
      enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
      position: typeof body.position === "number" && Number.isFinite(body.position) ? body.position : undefined,
      required: typeof body.required === "boolean" ? body.required : undefined,
    },
  };
}

function parseHookUpdateFields(body: Record<string, unknown>): Partial<RequestHookInput> & { enabled?: boolean } {
  const fields: Partial<RequestHookInput> & { enabled?: boolean } = {};

  if (typeof body.repo_pattern === "string") fields.repo_pattern = body.repo_pattern;
  if (typeof body.request_type === "string" && HOOKABLE_REQUEST_TYPES.includes(body.request_type as RequestType)) {
    fields.request_type = body.request_type as RequestType;
  }
  if (typeof body.command === "string") fields.command = body.command;
  if (typeof body.label === "string") fields.label = body.label;
  if (typeof body.enabled === "boolean") fields.enabled = body.enabled;
  if (typeof body.position === "number" && Number.isFinite(body.position)) fields.position = body.position;
  if (typeof body.required === "boolean") fields.required = body.required;

  return fields;
}
