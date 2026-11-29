import { useCallback, useMemo, useRef } from 'react';

import { usePersistedViewState } from '../../hooks/usePersistedViewState';
import { currentRoute, replaceRoute, routeWithParams } from '../../routing';
import type { ProjectsActionResult } from './projects-model';

/**
 * The revision every diff of a project starts from while it is pinned: a commit hash, or a branch name, which follows
 * that branch's tip. `branch` is the branch it was pinned from; a branch base was pinned from itself.
 */
export type CompareBase = { rev: string; branch: string };

export function isBranchBase(base: CompareBase): boolean {
  return base.rev === base.branch;
}

export function sameBase(left: CompareBase | null, right: CompareBase | null): boolean {
  return left === right || (left !== null && right !== null && left.rev === right.rev && left.branch === right.branch);
}

/** Within a branch, one commit by hash, or its worktree's uncommitted changes. */
export type BranchFocus = { kind: 'commit'; rev: string } | { kind: 'uncommitted' };

/** A project's overview, or one of its branches; `focus` null is the branch's default selection. */
export type OverviewSelection = { kind: 'overview'; repo: string };
export type BranchSelection = { kind: 'branch'; repo: string; branch: string; focus: BranchFocus | null };
/** `none` only while no project is registered. */
export type ProjectsSelection = { kind: 'none' } | OverviewSelection | BranchSelection;

/** What the view shows: the selection, and the base of the selected project. */
export type ProjectsLocation = { selection: ProjectsSelection; base: CompareBase | null };

/** Browser-local defaults: the last selection, and the last selected branch and the last base of each project. */
export type ProjectsMemory = {
  last: { repo: string; branch: string | null } | null;
  branches: Readonly<Record<string, string>>;
  bases: Readonly<Record<string, CompareBase>>;
};

const EMPTY_MEMORY: ProjectsMemory = { last: null, branches: {}, bases: {} };
const MEMORY_KEY = 'mandible.projects.memory:v1';

/** The parameters this view owns; `compare` and `mode` are the old view's, read once and never written. */
const OWNED_PARAMS = ['repo', 'branch', 'commit', 'changes', 'base', 'base_branch', 'compare', 'mode'] as const;

function nonEmpty(value: string | undefined): string | null {
  return value ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== ''));
}

function baseRecord(value: unknown): Record<string, CompareBase> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).flatMap(([repo, base]) => (
    isRecord(base) && typeof base.rev === 'string' && base.rev && typeof base.branch === 'string' && base.branch
      ? [[repo, { rev: base.rev, branch: base.branch }]]
      : []
  )));
}

export function normalizeProjectsMemory(value: unknown): ProjectsMemory {
  if (!isRecord(value)) return EMPTY_MEMORY;
  const last = isRecord(value.last) && typeof value.last.repo === 'string' && value.last.repo
    ? { repo: value.last.repo, branch: typeof value.last.branch === 'string' && value.last.branch ? value.last.branch : null }
    : null;
  return {
    last,
    branches: stringRecord(value.branches),
    bases: baseRecord(value.bases),
  };
}

/** The URL's base, reading a legacy `compare=a..b` as base `a` pinned from the URL's branch. */
function urlBase(params: Readonly<Record<string, string>>): CompareBase | null {
  const rev = nonEmpty(params.base);
  if (rev) return { rev, branch: nonEmpty(params.base_branch) ?? nonEmpty(params.branch) ?? rev };
  const [from] = (params.compare ?? '').split('..');
  const branch = nonEmpty(params.branch);
  return from && branch ? { rev: from, branch } : null;
}

const UNCOMMITTED = 'uncommitted';

function urlFocus(params: Readonly<Record<string, string>>): BranchFocus | null {
  if (params.changes === UNCOMMITTED) return { kind: 'uncommitted' };
  const commit = nonEmpty(params.commit) ?? (params.base ? null : nonEmpty((params.compare ?? '').split('..')[1]));
  return commit === null ? null : { kind: 'commit', rev: commit };
}

function focusParams(focus: BranchFocus | null): Record<string, string> {
  if (focus === null) return {};
  return focus.kind === 'commit' ? { commit: focus.rev } : { changes: UNCOMMITTED };
}

/**
 * The location the URL names. Without `repo` in the URL, the last selection, when its project is still registered,
 * else the first project's overview.
 */
export function readProjectsLocation(
  params: Readonly<Record<string, string>>,
  memory: ProjectsMemory,
  repos: readonly string[],
): ProjectsLocation {
  const repo = nonEmpty(params.repo);
  if (repo) {
    const branch = nonEmpty(params.branch);
    return {
      selection: branch ? { kind: 'branch', repo, branch, focus: urlFocus(params) } : { kind: 'overview', repo },
      base: urlBase(params),
    };
  }
  const last = memory.last !== null && repos.includes(memory.last.repo) ? memory.last : null;
  const remembered = last?.repo ?? repos[0] ?? null;
  if (remembered === null) return { selection: { kind: 'none' }, base: null };
  const branch = last?.branch ?? null;
  return {
    selection: branch ? { kind: 'branch', repo: remembered, branch, focus: null } : { kind: 'overview', repo: remembered },
    base: memory.bases[remembered] ?? null,
  };
}

/** The URL parameters of a location; parameters it leaves unset are removed. */
export function projectsRouteParams(location: ProjectsLocation): Record<string, string | null> {
  const { selection, base } = location;
  if (selection.kind === 'none') return {};
  return {
    repo: selection.repo,
    ...selection.kind === 'branch' && { branch: selection.branch, ...focusParams(selection.focus) },
    ...base !== null && { base: base.rev, base_branch: base.branch },
  };
}

/** The memory after showing `location`. */
export function rememberLocation(memory: ProjectsMemory, location: ProjectsLocation): ProjectsMemory {
  const { selection, base } = location;
  if (selection.kind === 'none') return memory;
  const { [selection.repo]: _previous, ...otherBases } = memory.bases;
  return {
    last: { repo: selection.repo, branch: selection.kind === 'branch' ? selection.branch : null },
    branches: selection.kind === 'branch' ? { ...memory.branches, [selection.repo]: selection.branch } : memory.branches,
    bases: base === null ? otherBases : { ...otherBases, [selection.repo]: base },
  };
}

function selectionRepo(selection: ProjectsSelection): string | null {
  return selection.kind === 'none' ? null : selection.repo;
}

/** The base a project has: the location's for the selected project, the remembered one for any other. */
export function baseOf(location: ProjectsLocation, memory: ProjectsMemory, repo: string): CompareBase | null {
  return selectionRepo(location.selection) === repo ? location.base : memory.bases[repo] ?? null;
}

/** Moving to `selection`: the base follows within a project and is the remembered one of any other. */
export function moveTo(location: ProjectsLocation, memory: ProjectsMemory, selection: OverviewSelection | BranchSelection): ProjectsLocation {
  return { selection, base: baseOf(location, memory, selection.repo) };
}

export type ProjectsNavigation = {
  location: ProjectsLocation;
  memory: ProjectsMemory;
  /** Show another location: a selection, or the selected project's base. */
  navigate(next: ProjectsLocation): void;
  /** Set or clear the base of a project that is not selected. */
  setRememberedBase(repo: string, base: CompareBase | null): void;
};

/**
 * The view's location: read from the URL, with browser-local memory supplying defaults. Navigating writes the URL,
 * which then rereads, and records the location in memory.
 */
export function useProjectsNavigation(params: Readonly<Record<string, string>>, repos: readonly string[]): ProjectsNavigation {
  const [memory, setMemory] = usePersistedViewState(MEMORY_KEY, normalizeProjectsMemory, EMPTY_MEMORY);
  const location = useMemo(() => readProjectsLocation(params, memory, repos), [params, memory, repos]);
  const shown = useRef(location);
  shown.current = location;
  const navigate = useCallback((next: ProjectsLocation) => {
    // The shown project's base, read from the URL, is remembered when leaving it.
    setMemory((current) => rememberLocation(rememberLocation(current, shown.current), next));
    if (currentRoute().tab !== 'projects') return;
    replaceRoute(routeWithParams({ kind: 'view', tab: 'projects' }, projectsRouteParams(next), OWNED_PARAMS));
  }, [setMemory]);
  const setRememberedBase = useCallback((repo: string, base: CompareBase | null) => {
    setMemory((current) => {
      const { [repo]: _previous, ...others } = current.bases;
      return { ...current, bases: base === null ? others : { ...others, [repo]: base } };
    });
  }, [setMemory]);
  return { location, memory, navigate, setRememberedBase };
}

export type RepoPatch = { name?: string; excluded?: boolean };

/** What the panes and the sidebar can do. Selection and base changes write the URL; the rest call the daemon. */
export type ProjectsActions = {
  selectOverview(repo: string): void;
  /** `focus` omitted or null is the branch's default selection. */
  selectBranch(repo: string, branch: string, focus?: BranchFocus | null): void;
  /** Within the selected branch; null is its default selection. */
  selectFocus(focus: BranchFocus | null): void;
  /** Replaces the project's base. */
  setBase(repo: string, base: CompareBase): void;
  clearBase(repo: string): void;
  pushRepo(repo: string): Promise<ProjectsActionResult>;
  updateRepo(repo: string, patch: RepoPatch): Promise<ProjectsActionResult>;
  removeRepo(repo: string): Promise<ProjectsActionResult>;
  /** Scan every repository and reload the branch lists. */
  rescan(): Promise<void>;
};
