import type { Db } from "../db.js";
import { resolveSessionRef } from "../entity-refs.js";
import { sessionOverview } from "../session-overview/overview.js";
import { summarizeResolutions } from "../session-summary.js";
import { reply, type ReadReply } from "./reply.js";

/** The overview of the session `ref` names, or the sessions a prefix names. */
export function overview(db: Db, { ref, publicOrigin }: { ref: string; publicOrigin: string }): ReadReply {
  const resolved = resolveSessionRef(db, ref);
  if (resolved.status === "not_found") {
    return reply(404, { code: "session_not_found", error: "Mandible has not recorded this session yet." });
  }
  if (resolved.status === "ambiguous") {
    return reply(200, {
      as_of: Date.now(),
      status: "ambiguous",
      truncated: resolved.truncated,
      candidates: summarizeResolutions(db, resolved.candidates),
    });
  }
  return reply(200, sessionOverview(db, resolved.resolution, publicOrigin));
}
