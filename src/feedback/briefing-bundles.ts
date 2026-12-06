import { canonicalJson } from "../canonical-json.js";
import { requestOriginFromRow } from "../ledger/origin-read.js";
import { mutateBriefing } from "./mutation-history.js";
import { requestOriginJson } from "../request-origin.js";
import { randomUUID } from "node:crypto";

import type {
  BriefingBundle, BriefingBundleLayoutEntry, BriefingBundleMember, BriefingListEntry, BriefingMemberSource,
} from "../contracts.js";
import type { Db } from "../db.js";
import { BRIEFING_HAS_ROUND_SQL, BriefingStoreError, resolveBriefingId } from "./briefings.js";
import { enforceActivePlacement, placementTargetForBundle, type PlacementOverride } from "./briefing-placement.js";
import { resolveId } from "../entity-refs.js";

import { withBriefingProjects } from "../ledger/resource-projects.js";
import { readEntityTags } from "../tags/store.js";

export type BriefingBundleViewer = { userId: string; operator: boolean; humanReviewOperator?: boolean };

function untypedRef(value: string, prefix: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
}

export function resolveBundleId(db: Db, bundleRef: string): string {
  const ref = untypedRef(bundleRef, "briefing-bundle:");
  if (!ref) throw new BriefingStoreError("bundle reference must be nonblank");
  const resolved = resolveId(db, "briefing_bundle", ref);
  if (resolved.ok) return resolved.id;
  if (resolved.error === "ambiguous") throw new BriefingStoreError("Briefing bundle reference is ambiguous", 409, "ambiguous_ref");
  throw new BriefingStoreError("Briefing bundle not found", 404, "not_found");
}

export type BundleMemberRow = {
  briefing_id: string;
  layout_position: number;
  entry_kind: "briefing" | "subgroup";
  subgroup_name: string | null;
  subgroup_position: number;
};

const MEMBER_COLUMNS = "briefing_id, layout_position, entry_kind, subgroup_name, subgroup_position";

export function bundleMemberRows(db: Db, bundleId: string): BundleMemberRow[] {
  return db.prepare(`SELECT ${MEMBER_COLUMNS} FROM briefing_bundle_members
    WHERE bundle_id = ? ORDER BY layout_position, subgroup_position`).all(bundleId) as BundleMemberRow[];
}

export function writeBundleMemberRows(db: Db, bundleId: string, rows: readonly BundleMemberRow[], now: number): void {
  const insert = db.prepare(`INSERT INTO briefing_bundle_members (bundle_id, ${MEMBER_COLUMNS}, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const row of rows) {
    insert.run(bundleId, row.briefing_id, row.layout_position, row.entry_kind, row.subgroup_name, row.subgroup_position, now);
  }
}

/** The registered repository source of a member's artifact; a source awaiting reconciliation is none. */
export const MEMBER_SOURCE_SQL = `LEFT JOIN artifact_source src ON src.artifact_id = b.logical_artifact_id
      AND src.reconciliation_reason IS NULL AND json_extract(src.source_json, '$.kind') = 'repo'
    LEFT JOIN ledger_projects src_project ON src_project.id = json_extract(src.source_json, '$.project_id')`;
export const MEMBER_SOURCE_COLUMNS = `src_project.id AS source_project_id, src_project.project_key AS source_project_key,
      json_extract(src.source_json, '$.path') AS source_path`;

type SourceColumns = { source_project_id: string | null; source_project_key: string | null; source_path: string | null };

function memberSource({ source_project_id, source_project_key, source_path }: SourceColumns): BriefingMemberSource | null {
  return source_project_id && source_project_key && source_path
    ? { project_id: source_project_id, project_key: source_project_key, path: source_path } : null;
}

type LayoutRow = BundleMemberRow & { briefing: BriefingListEntry; source: BriefingMemberSource | null };

function visibleLayoutRows(db: Db, bundleId: string, viewer: BriefingBundleViewer): LayoutRow[] {
  const rows = db.prepare(
    `SELECT bm.briefing_id, bm.layout_position, bm.entry_kind, bm.subgroup_name, bm.subgroup_position,
            b.id, b.briefing_key, b.logical_artifact_id, b.title, b.description, b.latest_round_id, b.round_count,
            b.archived_at, b.created_at, b.updated_at, ${MEMBER_SOURCE_COLUMNS}
       FROM briefing_bundle_members bm JOIN briefings b ON b.id = bm.briefing_id
       ${MEMBER_SOURCE_SQL}
      WHERE bm.bundle_id = ? AND b.archived_at IS NULL AND ${BRIEFING_HAS_ROUND_SQL} AND (? = 1 OR EXISTS (
          SELECT 1 FROM briefing_members m WHERE m.briefing_id = b.id AND m.user_id = ?
        )) ORDER BY bm.layout_position, bm.subgroup_position`,
  ).all(bundleId, viewer.operator ? 1 : 0, viewer.userId) as Array<BundleMemberRow & SourceColumns & Omit<BriefingListEntry, "project_ids" | "tags">>;
  const tags = readEntityTags(db, "briefing", rows.map((row) => row.briefing_id));
  return withBriefingProjects(db, rows).map(({ briefing_id, layout_position, entry_kind, subgroup_name, subgroup_position,
    source_project_id, source_project_key, source_path, ...briefing }) => ({
    briefing_id, layout_position, entry_kind, subgroup_name, subgroup_position,
    briefing: { ...briefing, tags: tags.get(briefing_id)!.tags },
    source: memberSource({ source_project_id, source_project_key, source_path }),
  }));
}

function projectLayout(rows: readonly LayoutRow[]): Pick<BriefingBundle, "layout" | "members"> {
  const layout: BriefingBundleLayoutEntry[] = [];
  const members: BriefingBundleMember[] = [];
  for (const row of rows) {
    const { briefing, source } = row;
    members.push({ position: members.length, briefing, source });
    if (row.entry_kind === "briefing") {
      layout.push({ kind: "briefing", position: row.layout_position, briefing, source });
      continue;
    }
    const prior = layout.at(-1);
    const subgroup = prior?.kind === "subgroup" && prior.position === row.layout_position ? prior
      : { kind: "subgroup" as const, position: row.layout_position, name: row.subgroup_name!, briefings: [] };
    if (subgroup !== prior) layout.push(subgroup);
    subgroup.briefings.push({ position: row.subgroup_position, briefing, source });
  }
  return { layout, members };
}

export function readBriefingBundle(db: Db, bundleRef: string, viewer: BriefingBundleViewer): BriefingBundle {
  const id = resolveBundleId(db, bundleRef);
  const bundle = db.prepare("SELECT id, name, created_at, updated_at, request_origin_json FROM briefing_bundles WHERE id = ?")
    .get(id) as Omit<BriefingBundle, "layout" | "members">;
  return { ...bundle, request_origin: requestOriginFromRow(bundle), ...projectLayout(visibleLayoutRows(db, id, viewer)) };
}

export function listBriefingBundles(db: Db, viewer: BriefingBundleViewer): BriefingBundle[] {
  const bundles = db.prepare("SELECT id, name, created_at, updated_at, request_origin_json FROM briefing_bundles ORDER BY created_at, id")
    .all() as Array<Omit<BriefingBundle, "layout" | "members">>;
  return bundles.map((bundle) => ({
    ...bundle, request_origin: requestOriginFromRow(bundle), ...projectLayout(visibleLayoutRows(db, bundle.id, viewer)),
  }));
}

export type DeletedBriefingBundle = { bundle_id: string; name: string; deleted: true };

/**
 * Remove only a truly empty, standalone bundle. Historical and configured
 * references are deliberately retained by the schema and block deletion.
 */
export function deleteEmptyBriefingBundle(db: Db, bundleRef: string): DeletedBriefingBundle {
  const bundleId = resolveBundleId(db, bundleRef);
  return mutateBriefing(db, "briefing_bundle", bundleId, () => {
  return db.transaction(() => {
    const bundle = db.prepare("SELECT name FROM briefing_bundles WHERE id = ?").get(bundleId) as { name: string };
    if (db.prepare("SELECT 1 FROM briefing_bundle_members WHERE bundle_id = ? LIMIT 1").get(bundleId)) {
      throw new BriefingStoreError("Briefing bundle must be empty before deletion", 409, "briefing_bundle_not_empty");
    }

    const references = [
      ["group configuration", `SELECT 1 FROM briefing_groups
        WHERE current_bundle_id = ? LIMIT 1`, [bundleId]],
      ["group proposal", `SELECT 1 FROM briefing_group_updates
        WHERE bundle_id = ? LIMIT 1`, [bundleId]],
      ["group disposition history", `SELECT 1 FROM briefing_group_dispositions
        WHERE prior_base_bundle_id = ? OR proposal_bundle_id = ? OR resulting_base_bundle_id = ? LIMIT 1`,
        [bundleId, bundleId, bundleId]],
      ["group review history", `SELECT 1 FROM briefing_group_review_dispositions
        WHERE expected_base_bundle_id = ? OR proposal_bundle_id = ? OR resulting_base_bundle_id = ? LIMIT 1`,
        [bundleId, bundleId, bundleId]],
      ["composition contribution history", `SELECT 1 FROM briefing_composition_contributions
        WHERE proposal_bundle_id = ? LIMIT 1`, [bundleId]],
      ["composition target history", `SELECT 1 FROM briefing_composition_targets
        WHERE base_bundle_id = ? OR proposal_bundle_id = ? LIMIT 1`, [bundleId, bundleId]],
    ] as const;
    for (const [label, sql, params] of references) {
      if (db.prepare(sql).get(...params)) {
        throw new BriefingStoreError(
          `Briefing bundle is retained by ${label} and cannot be deleted`,
          409,
          "briefing_bundle_referenced",
          { reference_kind: label },
        );
      }
    }

    const result = db.prepare("DELETE FROM briefing_bundles WHERE id = ?").run(bundleId);
    if (result.changes !== 1) throw new BriefingStoreError("Briefing bundle not found", 404, "not_found");
    return { bundle_id: bundleId, name: bundle.name, deleted: true as const };
  }).immediate();
  });
}

function layoutInputObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new BriefingStoreError("Each layout entry must be an object");
  }
  return raw as Record<string, unknown>;
}

function requireLayoutFields(entry: Record<string, unknown>, keys: string[]): void {
  const unexpected = Object.keys(entry).find(key => !keys.includes(key));
  if (unexpected) throw new BriefingStoreError(`Layout entry contains unsupported field '${unexpected}'`);
}

function resolveBriefingRef(db: Db, ref: unknown, viewer: BriefingBundleViewer): string {
  if (typeof ref !== "string" || !ref.trim()) throw new BriefingStoreError("briefing_ref must be nonblank");
  return resolveBriefingId(db, ref, viewer);
}

function resolveLayout(db: Db, layout: unknown, viewer: BriefingBundleViewer): BundleMemberRow[] {
  if (!Array.isArray(layout)) throw new BriefingStoreError("layout must be an array");
  const subgroupNames = new Set<string>();
  const seen = new Set<string>();
  return layout.flatMap((raw, layout_position) => {
    const entry = layoutInputObject(raw);
    let subgroup_name: string | null = null;
    let refs: unknown[];
    if (entry.kind === "subgroup") {
      requireLayoutFields(entry, ["kind", "name", "briefing_refs"]);
      if (typeof entry.name !== "string" || !entry.name.trim()) {
        throw new BriefingStoreError("Layout subgroup name must be nonblank");
      }
      subgroup_name = entry.name.trim();
      if (subgroupNames.has(subgroup_name)) throw new BriefingStoreError("layout must not contain duplicate subgroup blocks");
      subgroupNames.add(subgroup_name);
      if (!Array.isArray(entry.briefing_refs) || entry.briefing_refs.length === 0) {
        throw new BriefingStoreError("Layout subgroup must contain briefing_refs");
      }
      refs = entry.briefing_refs;
    } else if (entry.kind === "briefing") {
      requireLayoutFields(entry, ["kind", "briefing_ref"]);
      refs = [entry.briefing_ref];
    } else {
      throw new BriefingStoreError("A layout entry must be a Briefing or a subgroup");
    }
    return refs.map((ref, subgroup_position): BundleMemberRow => {
      const briefing_id = resolveBriefingRef(db, ref, viewer);
      if (seen.has(briefing_id)) throw new BriefingStoreError("layout must not contain duplicate members");
      seen.add(briefing_id);
      return { briefing_id, layout_position, entry_kind: subgroup_name === null ? "briefing" : "subgroup",
        subgroup_name, subgroup_position };
    });
  });
}

function flatLayout(db: Db, refs: readonly string[], viewer: BriefingBundleViewer): BundleMemberRow[] {
  if (!Array.isArray(refs) || !refs.every((ref) => typeof ref === "string" && ref.trim())) {
    throw new BriefingStoreError("briefing_refs must be an array of nonblank Briefing refs");
  }
  try {
    return resolveLayout(db, refs.map((briefing_ref) => ({ kind: "briefing", briefing_ref })), viewer);
  } catch (error) {
    if (error instanceof BriefingStoreError && error.message === "layout must not contain duplicate members") {
      throw new BriefingStoreError("briefing_refs must not contain duplicates");
    }
    throw error;
  }
}

export function createBriefingBundle(
  db: Db, input: { name: string; briefingRefs: readonly string[]; viewer: BriefingBundleViewer;
    placementOverride?: PlacementOverride }, now = Date.now(),
): BriefingBundle {
  const name = input.name.trim();
  if (!name) throw new BriefingStoreError("name must be a nonblank string");
  const layout = flatLayout(db, input.briefingRefs, input.viewer);
  const bundleId = randomUUID();
  db.transaction(() => {
    enforceActivePlacement(db, { operation: "bundle_create", target: { kind: "bundle", id: bundleId },
      briefingIds: layout.map(row => row.briefing_id), override: input.placementOverride, now });
    db.prepare("INSERT INTO briefing_bundles (request_origin_json, id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(requestOriginJson(), bundleId, name, now, now);
    writeBundleMemberRows(db, bundleId, layout, now);
  }).immediate();
  return readBriefingBundle(db, bundleId, input.viewer);
}

export function updateBriefingBundleName(
  db: Db, bundleRef: string, name: unknown, viewer: BriefingBundleViewer,
): { bundle: BriefingBundle; changed: boolean } {
  if (typeof name !== "string" || !name.trim()) throw new BriefingStoreError("name must be a nonblank string");
  const normalized = name.trim();
  const bundleId = resolveBundleId(db, bundleRef);
  return mutateBriefing(db, "briefing_bundle", bundleId, () => {
  const current = db.prepare("SELECT name FROM briefing_bundles WHERE id = ?").get(bundleId) as { name: string };
  const changed = current.name !== normalized;
  if (changed) db.prepare("UPDATE briefing_bundles SET name = ? WHERE id = ?").run(normalized, bundleId);
  return { bundle: readBriefingBundle(db, bundleId, viewer), changed };
  });
}

export function replaceBriefingBundleLayout(
  db: Db, bundleRef: string, input: { briefingRefs?: readonly string[]; layout?: unknown },
  viewer: BriefingBundleViewer, now = Date.now(), placementOverride?: PlacementOverride,
): { bundle: BriefingBundle; changed: boolean } {
  if ((input.briefingRefs === undefined) === (input.layout === undefined)) {
    throw new BriefingStoreError("provide exactly one of briefing_refs or layout");
  }
  const bundleId = resolveBundleId(db, bundleRef);
  return mutateBriefing(db, "briefing_bundle", bundleId, () => {
  const layout = input.layout === undefined ? flatLayout(db, input.briefingRefs ?? [], viewer) : resolveLayout(db, input.layout, viewer);
  const changed = db.transaction(() => {
    const previous = bundleMemberRows(db, bundleId);
    if (canonicalJson(previous) === canonicalJson(layout)) return false;
    const target = placementTargetForBundle(db, bundleId);
    if (target) enforceActivePlacement(db, { operation: "bundle_replace", target,
      briefingIds: layout.map(row => row.briefing_id), override: placementOverride, now });
    db.prepare("DELETE FROM briefing_bundle_members WHERE bundle_id = ?").run(bundleId);
    writeBundleMemberRows(db, bundleId, layout, now);
    db.prepare("UPDATE briefing_bundles SET updated_at = ? WHERE id = ?").run(now, bundleId);
    return true;
  }).immediate();
  return { bundle: readBriefingBundle(db, bundleId, viewer), changed };
  });
}

export function replaceBriefingBundleMembers(
  db: Db, bundleRef: string, briefingRefs: readonly string[], viewer: BriefingBundleViewer, now = Date.now(),
): { bundle: BriefingBundle; changed: boolean } {
  return replaceBriefingBundleLayout(db, bundleRef, { briefingRefs }, viewer, now);
}

export function addBriefingBundleMember(
  db: Db, bundleRef: string, briefingRef: string, viewer: BriefingBundleViewer, now = Date.now(),
  placementOverride?: PlacementOverride,
): { bundle: BriefingBundle; added: boolean } {
  const bundleId = resolveBundleId(db, bundleRef);
  return mutateBriefing(db, "briefing_bundle", bundleId, () => {
  const briefingId = resolveBriefingId(db, briefingRef, viewer);
  const added = db.transaction(() => {
    if (db.prepare("SELECT 1 FROM briefing_bundle_members WHERE bundle_id = ? AND briefing_id = ?").get(bundleId, briefingId)) return false;
    const target = placementTargetForBundle(db, bundleId);
    if (target) enforceActivePlacement(db, { operation: "bundle_add", target,
      briefingIds: [briefingId], override: placementOverride, now });
    const row = db.prepare("SELECT COALESCE(MAX(layout_position), -1) + 1 AS position FROM briefing_bundle_members WHERE bundle_id = ?")
      .get(bundleId) as { position: number };
    db.prepare(`INSERT INTO briefing_bundle_members
      (bundle_id, briefing_id, layout_position, entry_kind, subgroup_name, subgroup_position, created_at)
      VALUES (?, ?, ?, 'briefing', NULL, 0, ?)`).run(bundleId, briefingId, row.position, now);
    db.prepare("UPDATE briefing_bundles SET updated_at = ? WHERE id = ?").run(now, bundleId);
    return true;
  }).immediate();
  return { bundle: readBriefingBundle(db, bundleId, viewer), added };
  });
}
