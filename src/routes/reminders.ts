import { attributionForRequest, requireIdentity, ClientAuthzError } from "../client-auth/authz.js";
import { MANAGED_REMINDER_EVENTS, type ManagedReminderLifecycle } from "../contracts.js";
import { getDb, type Db } from "../db.js";
import {
  cancelManagedReminder,
  createManagedReminder,
  getManagedReminder,
  listManagedReminders,
  ManagedReminderError,
  resolveManagedReminderProject,
} from "../managed-reminders.js";
import {
  ManagedReminderValidationError,
  parseManagedReminderCreateRequest,
} from "../managed-reminder-parser.js";
import type { RequestLike, ResponseLike, RouteRegistrar, ResolvedClientIdentity } from "../server.js";
import { broadcast } from "../sse.js";
import { getUserById } from "../users/store.js";
import { creationTags, detailTags, filterByTag, tagCreated, tagFilter, withTags } from "../tags/entity-payload.js";
import { sendJson } from "./http.js";
import { tagActor } from "./tags.js";

function handleError(res: ResponseLike, error: unknown): void {
  if (error instanceof ClientAuthzError) {
    sendJson(res, error.status, { error: error.message, code: error.code });
    return;
  }
  if (error instanceof ManagedReminderError || error instanceof ManagedReminderValidationError) {
    sendJson(res, error.status, { error: error.message, code: error.code });
    return;
  }
  sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
}

function requireReminderPrincipal(db: Db, req: RequestLike): ResolvedClientIdentity {
  const identity = requireIdentity(req);
  const user = getUserById(db, identity.user_id);
  if (!user || user.status !== "active" || (user.kind !== "human" && user.kind !== "agent")) {
    throw new ClientAuthzError(
      403,
      "active_principal_required",
      "Managed reminder mutations require an active human or agent identity.",
    );
  }
  return identity;
}

function reminderEvidence(db: Db, req: RequestLike, identity: ResolvedClientIdentity):
  "api_token" | "ephemeral" | "local_default" | "session_claim" {
  if (identity.method === "api_token") return "api_token";
  if (identity.method !== "local_socket") return "ephemeral";
  const attribution = attributionForRequest(db, req);
  if (attribution?.user_id !== identity.user_id
      || (attribution.evidence_method !== "local_default" && attribution.evidence_method !== "session_claim")) {
    throw new ClientAuthzError(403, "managed_identity_required", "Local reminder attribution requires one active caller identity.");
  }
  return attribution.evidence_method;
}

function lifecycleFilter(value: string | undefined): ManagedReminderLifecycle | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === "armed" || value === "completed" || value === "cancelled") return value;
  throw new ManagedReminderValidationError("lifecycle must be armed, completed, or cancelled");
}

export function registerManagedReminderRoutes(server: RouteRegistrar, db: Db = getDb()): void {
  server.post("/api/reminders", (req, res) => {
    try {
      // Attribution is mandatory even in compat mode. Resolve it before payload
      // parsing so anonymous callers cannot probe this delayed-authority surface.
      const identity = requireReminderPrincipal(db, req);
      const { tags: tagInput, ...body } = (req.body ?? {}) as Record<string, unknown>;
      const request = parseManagedReminderCreateRequest(body);
      const tags = creationTags(db, tagInput);
      if (!tags.ok) {
        sendJson(res, 400, tags.error);
        return;
      }
      const project = resolveManagedReminderProject(db, request.project);
      const evidenceMethod = reminderEvidence(db, req, identity);
      const { result, tag_writes } = db.transaction(() => {
        const result = createManagedReminder(db, request, { userId: identity.user_id, evidenceMethod }, { projectId: project.id });
        const target = { kind: "reminder" as const, id: result.reminder.id, project_id: project.id };
        return { result, tag_writes: tagCreated(db, target, tags.value, "mandible", tagActor(db, req)) };
      })();
      if (result.stored) {
        broadcast(MANAGED_REMINDER_EVENTS.changed, {
          task_id: result.reminder.id,
          lifecycle: result.reminder.lifecycle,
        });
        if (result.fired_immediately) {
          broadcast(MANAGED_REMINDER_EVENTS.occurred, {
            task_id: result.reminder.id,
            occurrence_id: result.reminder.occurrence?.id ?? null,
          });
        }
      }
      sendJson(res, result.stored ? 201 : 200, {
        ...result,
        reminder: { ...result.reminder, ...detailTags(db, "reminder", result.reminder.id) },
        tag_writes,
      });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "post:/api/reminders", effects: ["delivery:background"], requestSchema: null, reportingCategory: "api" }, fileRpc: "allow" });

  server.get("/api/reminders", (req, res) => {
    try {
      const project = req.query.project
        ? resolveManagedReminderProject(db, req.query.project)
        : undefined;
      const tag = tagFilter(db, req.query.tag);
      if (!tag.ok) {
        sendJson(res, 400, tag.error);
        return;
      }
      const reminders = withTags(db, "reminder", listManagedReminders(db, {
        projectId: project?.id,
        lifecycle: lifecycleFilter(req.query.lifecycle),
      }));
      sendJson(res, 200, { reminders: filterByTag(reminders, tag.value) });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "get:/api/reminders", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  server.get("/api/reminders/:id", (req, res) => {
    try {
      const reminder = getManagedReminder(db, req.params.id);
      sendJson(res, 200, { reminder: { ...reminder, ...detailTags(db, "reminder", reminder.id) } });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "get:/api/reminders/:id", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  server.post("/api/reminders/:id/cancel", (req, res) => {
    try {
      const current = getManagedReminder(db, req.params.id);
      const identity = requireReminderPrincipal(db, req);
      const reminder = cancelManagedReminder(db, current.id, {
        userId: identity.user_id,
        evidenceMethod: reminderEvidence(db, req, identity),
      });
      broadcast(MANAGED_REMINDER_EVENTS.changed, {
        task_id: reminder.id,
        lifecycle: reminder.lifecycle,
      });
      sendJson(res, 200, { reminder: { ...reminder, ...detailTags(db, "reminder", reminder.id) } });
    } catch (error) {
      handleError(res, error);
    }
  }, { operation: { id: "post:/api/reminders/:id/cancel", effects: ["delivery:background"], requestSchema: null, reportingCategory: "api" }, fileRpc: "allow" });
}
