import { attributionForRequest } from "../client-auth/authz.js";
import { getDb, type Db } from "../db.js";
import { refReader } from "../entity-refs.js";
import type { LedgerActorInput } from "../ledger/types.js";
import type { RequestLike, RouteRegistrar } from "../server.js";
import {
  listTags,
  mergeTag,
  readEntityTags,
  resolveTagTarget,
  setTags,
  tagRefErrorMessage,
  type TagTarget,
} from "../tags/store.js";
import { tagErrorMessage } from "../tags/tag.js";
import { sendJson } from "./http.js";

/** The actor a tag write through a route records. */
export function tagActor(db: Db, req: RequestLike): LedgerActorInput {
  return { actor_type: "mandible_user", author_display: "Mandible", attribution: attributionForRequest(db, req) };
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string") ? value : null;
}

function entityPayload(db: Db, target: TagTarget) {
  return { entity: { kind: target.kind, id: target.id }, ...readEntityTags(db, target.kind, [target.id]).get(target.id)! };
}

/**
 * `/api/tags`: the one route family for tags on every taggable kind.
 *
 * - `GET /api/tags` lists every live tag with its count, and the aliases.
 * - `GET /api/tags?ref=<kind>:<id>` reads one entity's own, inherited and effective tags.
 * - `POST /api/tags` `{ref, tags, present}` adds or removes tags on one entity.
 * - `POST /api/tags/merge` `{from, into}` merges one tag into another and records the alias.
 */
export function registerTagRoutes(server: RouteRegistrar, db: Db = getDb()): void {
  server.get("/api/tags", (req, res) => {
    const ref = req.query.ref;
    if (!ref) {
      const aliases = db.prepare("SELECT alias, tag FROM tag_aliases ORDER BY alias").all();
      sendJson(res, 200, { tags: listTags(db), aliases });
      return;
    }
    const target = resolveTagTarget(db, ref, refReader(db, req.client_identity));
    if (!target.ok) {
      sendJson(res, target.error.code === "not_found" ? 404 : 400, { error: tagRefErrorMessage(target.error), code: target.error.code });
      return;
    }
    sendJson(res, 200, entityPayload(db, target.value));
  }, { operation: { id: "get:/api/tags", effects: ["ledger:read"], requestSchema: null, reportingCategory: null }, fileRpc: "allow" });

  server.post("/api/tags", (req, res) => {
    const body = (req.body ?? {}) as { ref?: unknown; tags?: unknown; present?: unknown };
    const tags = stringList(body.tags);
    if (typeof body.ref !== "string" || !tags || typeof body.present !== "boolean") {
      sendJson(res, 400, { error: "ref (string), tags (non-empty string array) and present (boolean) are required", code: "invalid_body" });
      return;
    }
    const target = resolveTagTarget(db, body.ref, refReader(db, req.client_identity));
    if (!target.ok) {
      sendJson(res, target.error.code === "not_found" ? 404 : 400, { error: tagRefErrorMessage(target.error), code: target.error.code });
      return;
    }
    const written = setTags(db, target.value, tags, body.present, "mandible", tagActor(db, req));
    if (!written.ok) {
      const error = written.error;
      sendJson(res, error.code === "inherited" ? 409 : 400, error.code === "inherited"
        ? {
          error: `${error.tag} is inherited from ${error.from.map((source) => `${source.kind}:${source.id}`).join(", ")}; remove it there`,
          code: error.code,
          tag: error.tag,
          from: error.from,
        }
        : { error: tagErrorMessage(error.input, error.error), code: error.error.code, input: error.input });
      return;
    }
    sendJson(res, 200, { ...entityPayload(db, target.value), writes: written.value });
  }, { operation: { id: "post:/api/tags", effects: ["ledger:write"], requestSchema: null, reportingCategory: "ledger" }, fileRpc: "allow" });

  server.post("/api/tags/merge", (req, res) => {
    const body = (req.body ?? {}) as { from?: unknown; into?: unknown };
    if (typeof body.from !== "string" || typeof body.into !== "string") {
      sendJson(res, 400, { error: "from and into tags are required", code: "invalid_body" });
      return;
    }
    const merged = mergeTag(db, body.from, body.into, "mandible", tagActor(db, req));
    if (!merged.ok) {
      const error = merged.error;
      sendJson(res, 400, error.code === "same_tag"
        ? { error: `${error.tag} cannot be merged into itself`, code: error.code }
        : { error: tagErrorMessage(error.input, error.error), code: error.error.code, input: error.input });
      return;
    }
    sendJson(res, 200, merged.value);
  }, { operation: { id: "post:/api/tags/merge", effects: ["ledger:write"], requestSchema: null, reportingCategory: "ledger" }, fileRpc: "allow" });
}
