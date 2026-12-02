import path from "node:path";

import type { Db } from "./db.js";

/**
 * Issue c98cd80 — migration v274 keeps protection for each (project, branch)
 * that has at least one completed merge approval request into that branch.
 *
 * `auth_requests` names no project, and many requests predate checkout moves
 * (their roots are gone) or record only a worktree as cwd. A request belongs
 * to the one project its evidence identifies, tried in order: its target root
 * or cwd (less any `/worktrees/...` suffix) is a checkout or historical root;
 * then the basename of either, or its `repo`, names checkouts of a single
 * project by basename, project key or display name. Evidence that names no
 * project, or several, keeps nothing.
 */
export interface SeededProtection {
  project_id: string;
  project_key: string;
  branch: string;
  requests: number;
}

export function seedProtectionFromCompletedMerges(db: Db, now = Date.now()): SeededProtection[] {
  const projects = db.prepare("SELECT id, project_key, display_name FROM ledger_projects").all() as Array<{ id: string; project_key: string; display_name: string }>;
  const roots = db.prepare(
    `SELECT project_id, root FROM ledger_project_checkouts
     UNION SELECT project_id, root FROM ledger_project_historical_roots`,
  ).all() as Array<{ project_id: string; root: string }>;
  const byRoot = new Map<string, Set<string>>();
  const byName = new Map<string, Set<string>>();
  const index = (map: Map<string, Set<string>>, key: string, projectId: string) => {
    if (!key) return;
    const set = map.get(key) ?? new Set<string>();
    set.add(projectId);
    map.set(key, set);
  };
  for (const { project_id, root } of roots) {
    index(byRoot, path.resolve(root), project_id);
    index(byName, path.basename(root).toLowerCase(), project_id);
  }
  for (const project of projects) {
    index(byName, project.project_key.toLowerCase(), project.id);
    index(byName, project.display_name.toLowerCase(), project.id);
  }
  const single = (set: Set<string> | undefined): string | null => (set?.size === 1 ? [...set][0]! : null);
  const repositoryRoot = (value: string | null): string | null => {
    const trimmed = value?.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) return null;
    return path.resolve(trimmed).replace(/\/worktrees\/.*$/, "");
  };

  const requests = db.prepare(
    `SELECT target_repo_root, cwd, repo, base_branch FROM auth_requests
      WHERE type = 'merge' AND status = 'completed' AND trim(coalesce(base_branch, '')) <> ''`,
  ).all() as Array<{ target_repo_root: string | null; cwd: string | null; repo: string | null; base_branch: string }>;
  const counts = new Map<string, number>();
  for (const request of requests) {
    const paths = [repositoryRoot(request.target_repo_root), repositoryRoot(request.cwd)].filter((value): value is string => value !== null);
    const names = [...paths.map((value) => path.basename(value)), request.repo?.trim() ?? ""].filter(Boolean).map((name) => name.toLowerCase());
    const projectId = paths.map((value) => single(byRoot.get(value))).find(Boolean)
      ?? names.map((name) => single(byName.get(name))).find(Boolean)
      ?? null;
    if (!projectId) continue;
    const key = `${projectId}\t${request.base_branch.trim()}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const keyOf = new Map(projects.map((project) => [project.id, project.project_key]));
  const insert = db.prepare("INSERT OR IGNORE INTO project_protected_branches (project_id, branch, created_at) VALUES (?, ?, ?)");
  const seeded: SeededProtection[] = [];
  for (const [key, count] of [...counts].sort(([a], [b]) => a.localeCompare(b))) {
    const [projectId, branch] = key.split("\t") as [string, string];
    insert.run(projectId, branch, now);
    seeded.push({ project_id: projectId, project_key: keyOf.get(projectId) ?? projectId, branch, requests: count });
  }
  return seeded;
}
