import type { Db } from "../db.js";
import { listBriefings } from "../feedback/briefings.js";
import { withBriefingProjects } from "../ledger/resource-projects.js";
import { filterByTag, withTags } from "../tags/entity-payload.js";
import type { Tag } from "../tags/tag.js";

export function briefingsList(db: Db, { viewer, tag = null }: {
  viewer: { userId: string; operator: boolean };
  tag?: Tag | null;
}) {
  const rows = listBriefings(db, viewer) as Array<{ id: string; logical_artifact_id: string | null }>;
  const briefings = filterByTag(withTags(db, "briefing", withBriefingProjects(db, rows)), tag);
  return { briefings };
}
