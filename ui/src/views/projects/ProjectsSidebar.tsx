import { useMemo, useState } from 'react';
import { StatusIndicator } from '@window-shell/react/indicators';

import { canPerformOperation, type InstanceInfo } from '../../api';
import type { MandibleCommand } from '../../commands';
import { Icon } from '../../components/icons/Icon';
import { ViewSidebar } from '../../components/ViewSidebar';
import { EntityFilterMenu, entityFilterCount, type EntityQueryState } from '../../components/shared/EntityFilterMenu';
import { SidebarArrangedList, useSidebarArrangement } from '../../components/shared/SidebarArrangement';
import { SidebarItemBadge, SidebarItemRow } from '../../components/shared/SidebarItemRow';
import { SidebarSearchFilterHeader } from '../../components/shared/SidebarSearchFilterHeader';
import type { SidebarItemSection } from '../../components/shared/sidebar-arrangement';
import { useSidebarFold } from '../../components/shared/sidebar-fold';
import { STATES } from '../../components/shared/status';
import { BRANCH_DECLARATION, type BranchRow } from '../../types/entity-metadata';
import { VIEW_SIDEBAR_GEOMETRY } from '../../view-sidebar-geometry';
import type { BranchLinks } from './projects-links';
import { isProtectedBranch, repoTitle, unpushedCount, type Repo, type RepoBranch } from './projects-model';
import { isBranchBase, type CompareBase, type ProjectsActions, type ProjectsSelection } from './projects-state';

/** The id of a branch's sidebar row. Git branch names contain no colon. */
export function branchRowId(repoId: string, branch: string): string {
  return `${repoId}:${branch}`;
}

const rowId = (row: BranchRow) => row.id;
const rowLabel = (row: BranchRow) => row.branch;

function shortRev(rev: string): string {
  return /^[0-9a-f]{12,}$/i.test(rev) ? rev.slice(0, 7) : rev;
}

/** The unavailable reason of an operation the instance does not permit, else null. */
export type CapabilityReason = (allowed: boolean) => string | null;

export type ProjectsSidebarProps = {
  hidden: boolean;
  instance: InstanceInfo | null;
  repos: readonly Repo[];
  branchesByRepo: Readonly<Record<string, readonly RepoBranch[]>>;
  rows: readonly BranchRow[];
  query: EntityQueryState<BranchRow>;
  queryText: string;
  onQueryChange(query: string): void;
  links: ReadonlyMap<string, ReadonlyMap<string, BranchLinks>>;
  selection: ProjectsSelection;
  baseOf(repo: string): CompareBase | null;
  actions: ProjectsActions;
  pushingAll: boolean;
  pushProgress: string | null;
  addingProject: boolean;
  onAddProject(): void;
  onPushAll(): void;
  unavailable: CapabilityReason;
  onCopy(text: string): void;
};

/** Within each node, protected branches first, keeping the arrangement's order otherwise. */
function protectedFirst(
  sections: readonly SidebarItemSection<BranchRow>[],
  branchOf: (row: BranchRow) => RepoBranch | undefined,
): SidebarItemSection<BranchRow>[] {
  return sections.map((section) => {
    if (section.kind !== 'group' && section.kind !== 'rest') return section;
    const protectedRows = section.rows.filter((row) => {
      const branch = branchOf(row);
      return branch !== undefined && isProtectedBranch(branch);
    });
    if (protectedRows.length === 0) return section;
    return { ...section, rows: [...protectedRows, ...section.rows.filter((row) => !protectedRows.includes(row))] };
  });
}

export function ProjectsSidebar(props: ProjectsSidebarProps): JSX.Element {
  const { instance, repos, rows, query, selection, actions, unavailable } = props;
  const [filtersOpen, setFiltersOpen] = useState(false);
  const repoById = useMemo(() => new Map(repos.map((repo) => [repo.id, repo])), [repos]);
  const branchById = useMemo(() => new Map(repos.flatMap((repo) => (props.branchesByRepo[repo.id] ?? [])
    .map((branch) => [branchRowId(repo.id, branch.branch), branch] as const))), [props.branchesByRepo, repos]);
  const projectLabel = useMemo(() => (repoId: string) => {
    const repo = repoById.get(repoId);
    return repo ? repoTitle(repo) : repoId;
  }, [repoById]);

  const searching = query.filter.text.trim() !== '';
  /** A repository without branches still shows, so it can be included again, unless a branch field is constrained. */
  const emptyProjects = useMemo(() => {
    const excludedConstrained = (query.filter.values.excluded?.[0] ?? 'no') !== 'no';
    if (query.constrained > (excludedConstrained ? 1 : 0)) return [];
    const needle = query.filter.text.trim().toLowerCase();
    return repos.filter((repo) => (props.branchesByRepo[repo.id] ?? []).length === 0
      && (!needle || [repoTitle(repo), repo.root].some((value) => value.toLowerCase().includes(needle))))
      .map((repo) => repo.id);
  }, [props.branchesByRepo, query.constrained, query.filter, repos]);

  const fold = useSidebarFold('projects', searching);
  const arrangement = useSidebarArrangement<BranchRow>({
    view: 'projects',
    declaration: BRANCH_DECLARATION,
    rows,
    getId: rowId,
    projectLabel,
    emptyProjects,
    rowLabel,
    searching,
    filtered: searching || query.constrained > 0,
  });
  const arranged = useMemo(
    () => ({ ...arrangement, sections: protectedFirst(arrangement.sections, (row) => branchById.get(row.id)) }),
    [arrangement, branchById],
  );

  const canAddProject = canPerformOperation(instance, 'POST', '/api/repos/add');
  const canPushAll = canPerformOperation(instance, 'POST', '/api/repos/push', { scope: 'all_ahead' });
  const selectedId = selection.kind === 'branch' ? branchRowId(selection.repo, selection.branch) : null;

  const projectCommands = (repo: Repo): MandibleCommand[] => {
    const title = repoTitle(repo);
    const path = `/api/repos/${encodeURIComponent(repo.id)}`;
    const reason = (method: string, route: string, body?: unknown) => unavailable(canPerformOperation(instance, method, route, body));
    const state = (blocked: string | null) => (blocked ? { enabled: false as const, reason: blocked } : { enabled: true as const });
    return [
      {
        id: `projects.push:${repo.id}`, title: 'Push', label: `Push ${title}`,
        ...state(reason('POST', `${path}/push`, { scope: 'current' })),
        run: () => { void actions.pushRepo(repo.id); },
      },
      {
        id: `projects.rename:${repo.id}`, title: 'Rename', label: `Rename ${title}`,
        ...state(reason('PUT', path, { name: title })),
        run: () => {
          const name = window.prompt('Rename project', title)?.trim();
          if (name && name !== title) void actions.updateRepo(repo.id, { name });
        },
      },
      {
        id: `projects.exclude:${repo.id}`, title: repo.excluded ? 'Include' : 'Exclude', label: `${repo.excluded ? 'Include' : 'Exclude'} ${title}`,
        ...state(reason('PUT', path, { excluded: !repo.excluded })),
        run: () => { void actions.updateRepo(repo.id, { excluded: !repo.excluded }); },
      },
      {
        id: `projects.rescan:${repo.id}`, title: 'Rescan', label: 'Rescan projects',
        ...state(reason('POST', '/api/repos/scan')),
        run: () => { void actions.rescan(); },
      },
      {
        id: `projects.remove:${repo.id}`, title: 'Remove', label: `Remove ${title}`,
        ...state(reason('DELETE', path)),
        run: () => {
          if (window.confirm(`Remove ${title} from Mandible?`)) void actions.removeRepo(repo.id);
        },
      },
    ];
  };

  const branchCommands = (row: BranchRow, branch: RepoBranch, base: CompareBase | null): MandibleCommand[] => {
    const pinnedHere = base !== null && isBranchBase(base) && base.rev === row.branch;
    return [
      {
        id: `projects.base:${row.id}`, title: pinnedHere ? 'Clear compare base' : 'Set as compare base',
        label: `${pinnedHere ? 'Clear compare base' : 'Set as compare base'} ${row.branch}`, enabled: true,
        run: () => (pinnedHere
          ? actions.clearBase(row.repoId)
          : actions.setBase(row.repoId, { rev: row.branch, branch: row.branch })),
      },
      {
        id: `projects.copyBranch:${row.id}`, title: 'Copy branch name', label: `Copy branch name ${row.branch}`, enabled: true,
        run: () => props.onCopy(row.branch),
      },
      ...branch.worktree_path ? [{
        id: `projects.copyWorktree:${row.id}`, title: 'Copy worktree path', label: `Copy worktree path of ${row.branch}`, enabled: true as const,
        run: () => props.onCopy(branch.worktree_path!),
      }] : [],
    ];
  };

  return (
    <ViewSidebar
      hidden={props.hidden}
      {...VIEW_SIDEBAR_GEOMETRY.projects}
      ariaLabel="Projects"
      className="projects-sidebar"
      header={(
        <SidebarSearchFilterHeader
          value={props.queryText}
          onValueChange={props.onQueryChange}
          complete={query.complete}
          placeholder="Search branches..."
          searchAriaLabel="Search branches"
          clearAriaLabel="Clear branch search"
          filterTrigger={{
            ariaLabel: 'Branch filter and sort options',
            title: 'Branch filter and sort options',
            open: filtersOpen,
            count: entityFilterCount(query, arrangement.sort),
            onToggle: () => setFiltersOpen((open) => !open),
          }}
          actions={[
            {
              icon: 'add',
              label: 'Add project',
              tip: unavailable(canAddProject) ?? 'Add project',
              disabled: !canAddProject || props.addingProject,
              busy: props.addingProject,
              onClick: props.onAddProject,
            },
            {
              icon: 'pushAll',
              label: 'Push all',
              tip: unavailable(canPushAll) ?? props.pushProgress ?? 'Push all ahead branches and notes',
              disabled: !canPushAll || props.pushingAll,
              busy: props.pushingAll,
              onClick: props.onPushAll,
            },
          ]}
          panel={filtersOpen ? {
            id: 'projects-filter-panel',
            variant: 'popover',
            ariaLabel: 'Branch filter and sort options',
            onDismiss: () => setFiltersOpen(false),
            children: (
              <EntityFilterMenu
                state={query}
                query={props.queryText}
                onQueryChange={props.onQueryChange}
                groupBy={{ options: arrangement.groupByOptions, value: arrangement.groupBy, onChange: arrangement.setGroupBy }}
                sort={arrangement.sort}
              />
            ),
          } : undefined}
        />
      )}
    >
      <SidebarArrangedList
        ariaLabel="Branches"
        selectedId={selectedId}
        onSelect={(row) => actions.selectBranch(row.repoId, row.branch)}
        arrangement={arranged}
        fold={fold}
        projectHeading={(repoId, label) => {
          const repo = repoById.get(repoId);
          return {
            selection: {
              selected: selection.kind === 'overview' && selection.repo === repoId,
              label: `Open ${label}`,
              icon: <Icon name="info" size={14} />,
              onSelect: () => actions.selectOverview(repoId),
            },
            overflow: repo ? { label: `Project actions for ${label}`, commands: projectCommands(repo) } : undefined,
          };
        }}
        renderRow={(row, place) => {
          const branch = branchById.get(row.id);
          if (!branch) return null;
          const base = props.baseOf(row.repoId);
          const selected = row.id === selectedId;
          const issue = row.issues[0];
          const issueLinks = props.links.get(row.repoId)?.get(row.branch)?.issues ?? [];
          const unpushed = unpushedCount(branch);
          const defaultName = repoById.get(row.repoId)?.default_branch || branch.default_branch;
          const divergence = `${branch.ahead_default} ahead of and ${branch.behind_default} behind ${defaultName}`;
          return (
            <SidebarItemRow
              key={place.key}
              itemId={row.id}
              label={row.branch}
              selectionLabel={`Select branch ${row.branch} of ${row.repoTitle}`}
              selected={selected}
              ariaCurrent={selected ? 'true' : undefined}
              className={row.excluded ? 'projects-branch-row--excluded' : undefined}
              onSelect={() => actions.selectBranch(row.repoId, row.branch)}
              leading={<StatusIndicator entry={STATES.branch[branch.is_dirty ? 'dirty' : 'clean']} display="icon" />}
              actions={place.actions(branchCommands(row, branch, base), `Branch actions for ${row.branch}`)}
              reorder={place.reorder}
              drag={place.drag}
              badges={(
                <>
                  {issue ? (
                    <SidebarItemBadge tip={issueLinks.map((linked) => `${linked.id} ${linked.title} (${linked.status})`).join('\n')}>
                      {issue.id}
                    </SidebarItemBadge>
                  ) : null}
                  {branch.ahead_default > 0 || branch.behind_default > 0 ? (
                    <SidebarItemBadge tip={divergence} ariaLabel={divergence}>
                      +{branch.ahead_default} −{branch.behind_default}
                    </SidebarItemBadge>
                  ) : null}
                  {unpushed > 0 ? (
                    <SidebarItemBadge tip={`${unpushed} unpushed`} ariaLabel={`${unpushed} unpushed`}>
                      ↑{unpushed}
                    </SidebarItemBadge>
                  ) : null}
                  {base !== null && base.branch === row.branch ? (
                    <SidebarItemBadge tip={`Compare base ${shortRev(base.rev)}`} ariaLabel={`Compare base ${shortRev(base.rev)}`}>
                      <Icon name="pin" size={12} />
                    </SidebarItemBadge>
                  ) : null}
                </>
              )}
            />
          );
        }}
      />
    </ViewSidebar>
  );
}
