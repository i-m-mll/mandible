import type { Db } from "../db.js";
import { resolveProjectRef } from "./project-registry.js";

export type ArtifactProjectResolution =
  | { ok: true; project_id: string }
  | { ok: false; reason: "ambiguous" | "unassociated" };

/** The one project that owns a logical Artifact, through its source or a canonical association. */
export function resolveArtifactProject(db: Db, artifactOrVersionId: string): ArtifactProjectResolution {
  const projects = db.prepare(`WITH logical AS (
    SELECT id, source_project_id FROM artifact WHERE id = @id
    UNION
    SELECT a.id, a.source_project_id FROM artifact_version v
      JOIN artifact a ON a.id = v.artifact_id WHERE v.id = @id
  ) SELECT source_project_id AS project_id FROM logical WHERE source_project_id IS NOT NULL
    UNION
    SELECT association.project_id FROM logical
      JOIN project_artifact_associations association
        ON association.target_type = 'artifact' AND association.target_id = logical.id
      WHERE association.association_kind = 'canonical' AND association.status = 'active'
    ORDER BY project_id`).all({ id: artifactOrVersionId }) as Array<{ project_id: string }>;
  if (projects.length === 0) return { ok: false, reason: "unassociated" };
  if (projects.length > 1) return { ok: false, reason: "ambiguous" };
  return { ok: true, project_id: projects[0].project_id };
}

/**
 * Every project each logical Artifact belongs to: its source project, the
 * project of its repository source, and each project with an active
 * association to it or one of its versions. An Artifact may belong to none or
 * to several.
 */
export function artifactProjectIds(db: Db, artifactIds: readonly string[]): Map<string, string[]> {
  const projects = new Map<string, string[]>();
  if (artifactIds.length === 0) return projects;
  const rows = db.prepare(`WITH ids(id) AS (SELECT DISTINCT value FROM json_each(@ids))
    SELECT a.id AS artifact_id, a.source_project_id AS project_id
      FROM artifact a JOIN ids ON ids.id = a.id WHERE a.source_project_id IS NOT NULL
    UNION
    SELECT s.artifact_id, json_extract(s.source_json, '$.project_id')
      FROM artifact_source s JOIN ids ON ids.id = s.artifact_id
     WHERE json_extract(s.source_json, '$.kind') = 'repo' AND json_extract(s.source_json, '$.project_id') IS NOT NULL
    UNION
    SELECT association.target_id, association.project_id
      FROM project_artifact_associations association JOIN ids ON ids.id = association.target_id
     WHERE association.target_type = 'artifact' AND association.status = 'active'
    UNION
    SELECT v.artifact_id, association.project_id
      FROM artifact_version v JOIN ids ON ids.id = v.artifact_id
      JOIN project_artifact_associations association
        ON association.target_type = 'artifact_version' AND association.target_id = v.id
     WHERE association.status = 'active'
    ORDER BY 1, 2`).all({ ids: JSON.stringify(artifactIds) }) as Array<{ artifact_id: string; project_id: string }>;
  for (const row of rows) projects.set(row.artifact_id, [...projects.get(row.artifact_id) ?? [], row.project_id]);
  return projects;
}

/** Attach each Briefing's projects, which are those of its logical Artifact. */
export function withBriefingProjects<Row extends { logical_artifact_id: string | null }>(
  db: Db,
  rows: readonly Row[],
): Array<Row & { project_ids: string[] }> {
  const artifactIds = rows.flatMap((row) => row.logical_artifact_id ? [row.logical_artifact_id] : []);
  const projects = artifactProjectIds(db, artifactIds);
  return rows.map((row) => ({
    ...row,
    project_ids: row.logical_artifact_id ? projects.get(row.logical_artifact_id) ?? [] : [],
  }));
}

/**
 * Resolve an approval's free-text `repo` to its registered project through the
 * project registry; an unknown or ambiguous repo has no project. The resolver
 * remembers each distinct spelling, since a listing repeats a few of them.
 */
export function createApprovalProjectResolver(db: Db): (repo: string | null | undefined) => string[] {
  const resolved = new Map<string, string[]>();
  return (repo) => {
    const key = repo?.trim() ?? "";
    if (!key) return [];
    let projects = resolved.get(key);
    if (!projects) {
      const resolution = resolveProjectRef(db, key);
      projects = resolution.ok ? [resolution.project.id] : [];
      resolved.set(key, projects);
    }
    return projects;
  };
}
