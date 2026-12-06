/**
 * Briefing group members against merge requests: a member whose artifact is a
 * repository file is proposed by every pending merge request that changes that
 * file, and a request's review shows the groups it touches at one protected
 * commit per project.
 */
import { retainReviewCommit } from "../artifact-commit-source.js";
import { protectedHead, readPinnedRepositoryFiles, type ProtectedHead } from "../artifact-current-text.js";
import type { BriefingGroupMemberMatch, BriefingGroupRequestProposal, GroupContext, GroupContextReference } from "../contracts.js";
import type { Db } from "../db.js";
import { shortRef } from "../entity-refs.js";
import { resolveProjectRef } from "../ledger/project-registry.js";
import { requestDependencies } from "../request-dependency.js";
import { decodeRequestDependencies, parseChangeReport } from "../request-row.js";
import type { MandibleRequest } from "../types.js";
import { MEMBER_SOURCE_COLUMNS, MEMBER_SOURCE_SQL } from "./briefing-bundles.js";

type RequestInventory = Pick<MandibleRequest, "repo" | "target_repo_root" | "type" | "change_report">;
type MemberPath = { project_id: string; project_key: string; path: string };

function requestProjectId(db: Db, request: RequestInventory): string | null {
  if (request.target_repo_root) {
    const checkout = db.prepare("SELECT project_id FROM ledger_project_checkouts WHERE root = ?")
      .get(request.target_repo_root) as { project_id: string } | undefined;
    if (checkout) return checkout.project_id;
  }
  const resolved = resolveProjectRef(db, request.repo);
  return resolved.ok ? resolved.project.id : null;
}

function inventory(db: Db, request: RequestInventory) {
  if (request.type !== "merge" || !request.change_report) return null;
  const projectId = requestProjectId(db, request);
  if (!projectId) return null;
  const indexes = new Map<string, number[]>();
  request.change_report.files.forEach((file, index) => {
    const paths = new Set([file.new_path, file.change_kind === "copied" ? null : file.old_path]);
    for (const path of paths) {
      if (path === null) continue;
      const prior = indexes.get(path);
      if (prior) prior.push(index);
      else indexes.set(path, [index]);
    }
  });
  return { projectId, indexes, files: request.change_report.files };
}

function matchMembers(members: readonly MemberPath[], changed: NonNullable<ReturnType<typeof inventory>>): BriefingGroupMemberMatch[] {
  return members.flatMap(({ project_id, path }) => {
    const fileIndexes = project_id === changed.projectId ? changed.indexes.get(path) : undefined;
    return fileIndexes ? [{ project_id, path, file_indexes: fileIndexes }] : [];
  });
}

/** The repository sources of a bundle's members, in layout order. */
function bundleMemberPaths(db: Db, bundleId: string): MemberPath[] {
  return (db.prepare(`SELECT ${MEMBER_SOURCE_COLUMNS}
    FROM briefing_bundle_members bm JOIN briefings b ON b.id = bm.briefing_id
    ${MEMBER_SOURCE_SQL}
    WHERE bm.bundle_id = ? AND src_project.id IS NOT NULL
    ORDER BY bm.layout_position, bm.subgroup_position`).all(bundleId) as Array<{
      source_project_id: string; source_project_key: string; source_path: string;
    }>).map(row => ({ project_id: row.source_project_id, project_key: row.source_project_key, path: row.source_path }));
}

/** Pending merge requests that change a repository file of the bundle's members. */
export function briefingGroupRequestProposals(db: Db, bundleId: string): BriefingGroupRequestProposal[] {
  const members = bundleMemberPaths(db, bundleId);
  if (!members.length) return [];
  const rows = db.prepare(`SELECT id, title, repo, target_repo_root, type, depends_on_id, depends_on_ids,
      change_report_json, frozen_change_report_json FROM requests
    WHERE type = 'merge' AND status = 'pending' AND expires_at > ?
      AND COALESCE(frozen_change_report_json, change_report_json) IS NOT NULL
    ORDER BY created_at, id`).all(Date.now()) as Array<Record<string, unknown> & Pick<MandibleRequest, "id" | "title" | "type" | "repo" | "target_repo_root">>;
  const requests = rows.map(row => ({ ...row,
    depends_on_ids: decodeRequestDependencies(row),
    change_report: parseChangeReport(row.frozen_change_report_json) ?? parseChangeReport(row.change_report_json),
  }));
  const dependencies = requestDependencies(db, [...new Set(requests.flatMap(request => request.depends_on_ids))]);
  const projectKey = db.prepare("SELECT project_key FROM ledger_projects WHERE id = ?");
  return requests.flatMap(request => {
    const changed = inventory(db, request);
    if (!changed) return [];
    const matched = matchMembers(members, changed);
    const fileIndexes = new Set(matched.flatMap(member => member.file_indexes));
    return matched.length ? [{
      request_id: request.id, request_ref: shortRef(db, "request", request.id), title: request.title,
      project_id: changed.projectId, members: matched,
      project_key: (projectKey.get(changed.projectId) as { project_key: string }).project_key,
      files: [...fileIndexes].map(index => {
        const { old_path, new_path, additions, deletions } = changed.files[index]!;
        return { index, old_path, new_path, additions, deletions };
      }),
      depends_on: request.depends_on_ids.map(id => dependencies.get(id)!),
    }] : [];
  });
}

/**
 * The active groups whose Base has a member the request changes, each with all
 * of its repository members pinned at the current protected head of their
 * project. `retain` keeps those heads reachable once the round stores them.
 */
export function requestGroupContext(db: Db, request: RequestInventory) {
  const changed = inventory(db, request);
  if (!changed) return null;
  const rows = db.prepare(`SELECT g.id AS group_id, g.key AS group_key, g.name, ${MEMBER_SOURCE_COLUMNS}
    FROM briefing_groups g
    JOIN briefing_bundle_members bm ON bm.bundle_id = g.current_bundle_id
    JOIN briefings b ON b.id = bm.briefing_id
    ${MEMBER_SOURCE_SQL}
    WHERE g.archived_at IS NULL AND src_project.id IS NOT NULL
    ORDER BY g.created_at, g.id, bm.layout_position, bm.subgroup_position`).all() as Array<{
      group_id: string; group_key: string; name: string;
      source_project_id: string; source_project_key: string; source_path: string;
    }>;
  const groups = new Map<string, { group_id: string; group_key: string; name: string; paths: MemberPath[] }>();
  for (const { group_id, group_key, name, source_project_id, source_project_key, source_path } of rows) {
    const group = groups.get(group_id) ?? { group_id, group_key, name, paths: [] };
    group.paths.push({ project_id: source_project_id, project_key: source_project_key, path: source_path });
    groups.set(group_id, group);
  }
  const heads = new Map<string, ProtectedHead | null>();
  const head = (projectId: string) => {
    if (!heads.has(projectId)) heads.set(projectId, protectedHead(db, projectId));
    return heads.get(projectId)!;
  };
  const references: GroupContext<GroupContextReference>[] = [...groups.values()].flatMap(({ paths, ...group }) => {
    const members = matchMembers(paths, changed);
    return members.length ? [{ ...group, members, documents: paths.map(({ project_id, project_key, path }) =>
      ({ project_id, project_key, commit_sha: head(project_id)?.commit ?? null, path })) }] : [];
  });
  const retain = () => {
    for (const pinned of heads.values()) if (pinned) retainReviewCommit(pinned.root, pinned.commit);
  };
  return { references, retain };
}

export function readGroupContext(db: Db, references: readonly GroupContext<GroupContextReference>[]): GroupContext[] {
  const documents = readPinnedRepositoryFiles(db, references.flatMap(group => group.documents));
  let offset = 0;
  return references.map(group => {
    const read = documents.slice(offset, offset + group.documents.length);
    offset += read.length;
    return { ...group, documents: read };
  });
}

export function storedGroupContext(db: Db, roundId: string): GroupContext[] | null {
  const stored = db.prepare("SELECT snapshot_json FROM briefing_request_group_snapshots WHERE round_id = ?")
    .get(roundId) as { snapshot_json: string } | undefined;
  return stored ? readGroupContext(db, JSON.parse(stored.snapshot_json) as GroupContext<GroupContextReference>[]) : null;
}
