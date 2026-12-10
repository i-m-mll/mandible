import type { Db } from "../db.js";
import { resolveSessionRef } from "../entity-refs.js";
import { overviewSessionRef, type OverviewSession } from "../session-overview/items.js";
import { sessionOverview } from "../session-overview/overview.js";
import { reply, type ReadReply } from "./reply.js";

/** The overview of the session an agent writes to. */
export function overview(db: Db, { session, publicOrigin }: { session: OverviewSession; publicOrigin: string }): ReadReply {
  const resolved = resolveSessionRef(db, overviewSessionRef(session));
  if (resolved.status !== "resolved") {
    return reply(404, { code: "session_not_found", error: "Mandible has not recorded this session yet." });
  }
  return reply(200, sessionOverview(db, resolved.resolution, publicOrigin));
}
