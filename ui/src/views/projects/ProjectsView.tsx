import { NativeSelect } from '../../components/shared/NativeSelect';
import { EntityFilterMenu, entityFilterCount, useEntityQuery } from '../../components/shared/EntityFilterMenu';
import { SidebarArrangedList, useSidebarArrangement } from '../../components/shared/SidebarArrangement';
import { useSidebarFold } from '../../components/shared/sidebar-fold';
import { entityQueryModel, matchesEntityFilter, parseEntityFilter } from '../../query/entity-filter';
import { REPO_DECLARATION, type RepoRow } from '../../types/entity-metadata';

const REPO_MODEL = entityQueryModel(REPO_DECLARATION);
const repoRowId = (project: RepoRow) => project.repoId;
const repoRowTitle = (project: RepoRow) => project.repoTitle;
const repoRowLabel = (projectId: string) => projectId;
import { Icon } from '../../components/icons/Icon';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  createTrashEntry,
  canPerformOperation,
  chooseAndAddRepo,
  getRepoBranchCommits,
  getRepoAudit,
  getRepoCompare,
  getRepoDiffFile,
  pushRepos,
  pushRepo,
  type RepoCommit,
  type RepoCommitPage,
  type RepoCompareResult,
  type TrashCreateOutcome,
  type RepoAuditEntry,
  type RepoAudit,
  type InstanceInfo,
} from '../../api';
import { ChangeList } from '../../components/ChangeList';
import { ViewSidebar } from '../../components/ViewSidebar';
import { VIEW_SIDEBAR_GEOMETRY } from '../../view-sidebar-geometry';
import { SidebarItemBadge, SidebarItemRow } from '../../components/shared/SidebarItemRow';
import { SidebarSearchFilterHeader } from '../../components/shared/SidebarSearchFilterHeader';
import { DetailPaneFooter } from '../../components/shared/DetailPaneFooter';
import { DetailPaneHeader } from '../../components/shared/DetailPaneHeader';
import { DetailPaneShell } from '../../components/shared/DetailPaneShell';
import { DetailPaneNotice } from '../../components/shared/DetailPaneNotice';
import { formatRelativeTime } from '../../lib/format';
import { browserSessionFetch } from '../../client-auth-token';
import { currentRoute, replaceRoute, routeWithParams } from '../../routing';
import { useViewActive } from '../../app-shell';
import { REPOS_SCAN_SKIP_WINDOW_MS } from '../../../../src/contracts';
import { StatusIndicator } from '@window-shell/react/indicators';
import { relabel, STATES } from '../../components/shared/status';

export type Repo = {
  id?: string;
  name?: string;
  path?: string;
  root?: string;
  default_branch?: string;
  excluded?: boolean;
  user_modified?: boolean;
  last_scanned_at?: string | null;
  [key: string]: unknown;
};

export type RepoBranch = {
  name?: string;
  branch?: string;
  worktree?: string;
  worktree_path?: string;
  status?: string;
  dirty?: boolean;
  ahead?: number;
  behind?: number;
  has_upstream?: boolean;
  upstream?: string | null;
  ahead_default?: number;
  behind_default?: number;
  default_branch?: string;
  last_commit?: {
    message?: string;
    date?: string;
    time?: string;
  };
  last_commit_message?: string;
  last_commit_time?: string;
  last_commit_date?: string;
  diff_stat?: string;
  [key: string]: unknown;
};

type ProjectsViewProps = {
  repos: Repo[];
  branchesByRepo: Record<string, RepoBranch[]>;
  onRescan: () => void | Promise<void>;
  onReposChanged?: (repos: Repo[]) => void;
  instance?: InstanceInfo | null;
  params?: Record<string, string>;
  sidebarHidden?: boolean;
};

// Bug: b5abaea — Push/sync state types
type PushRepoResult = {
  repoId: string;
  repoName: string;
  branches_pushed: number | string[];
  refs_pushed: number | string[];
  skipped: boolean;
  error?: string;
};

type PushState = {
  active: boolean;
  authPending: boolean;
  message?: string | null;
  sessionId?: string;
  repoCount?: number;
  completedCount?: number;
  repoProgress: Map<string, "pending" | "pushing" | "done" | "error">;
  lastResult?: { repos: PushRepoResult[]; duration_ms: number } | null;
};

const PROTECTED_BRANCHES = new Set(['main', 'develop']);

function getRepoId(repo: Repo): string {
  return repo.id || repo.name || '';
}

function getRepoTitle(repo: Repo, repoId: string): string {
  const root = repo.root || repo.path || '';
  const base = root ? root.split(/[\\/]/).filter(Boolean).pop() : '';
  return repo.name || base || repoId || 'Unknown repo';
}

function getRepoPath(repo: Repo): string | null {
  return repo.root || repo.path || null;
}

function getBranchName(branch: RepoBranch): string {
  return branch.name || branch.branch || '\u2014';
}

function isDirty(branch: RepoBranch): boolean {
  if (typeof branch.dirty === 'boolean') {
    return branch.dirty;
  }
  return branch.status ? branch.status.toLowerCase() === 'dirty' : false;
}

function getBranchStatus(branch: RepoBranch): 'dirty' | 'clean' {
  return isDirty(branch) ? 'dirty' : 'clean';
}

function countPushed(value: number | string[] | undefined): number {
  if (Array.isArray(value)) return value.length;
  return value ?? 0;
}

function isProtectedBranch(branch: RepoBranch): boolean {
  return PROTECTED_BRANCHES.has(getBranchName(branch));
}

function getLastCommitDate(branch: RepoBranch): string | undefined {
  return (
    branch.last_commit?.date ||
    branch.last_commit?.time ||
    branch.last_commit_date ||
    branch.last_commit_time ||
    undefined
  );
}

function getBranchTimestamp(branch: RepoBranch): number {
  const value = getLastCommitDate(branch);
  if (!value) {
    return 0;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

type BranchSortKey = 'recency' | 'name' | 'ahead';
type BranchCompareMode = 'merge-base' | 'pair';
type CommitLoadState = {
  loading: boolean;
  error: string | null;
};

type AuditLoadState = {
  loading: boolean;
  error: string | null;
};

type AuditNotice = {
  kind: 'success' | 'error';
  text: string;
};

const COMMIT_PAGE_LIMIT = 50;
const REPOS_RESCAN_INTERVAL_MS = 60_000;

/** When a read was issued, and under which scan generation. */
type Freshness = { requestedAt: number; generation: number };

function isFresh(freshness: Freshness | undefined, generation: number, now: number): boolean {
  return freshness !== undefined
    && freshness.generation === generation
    && now - freshness.requestedAt < REPOS_SCAN_SKIP_WINDOW_MS;
}

function sortBranches(branches: RepoBranch[], sortKey: BranchSortKey): RepoBranch[] {
  // Separate pinned (protected) from non-pinned
  const pinned: RepoBranch[] = [];
  const rest: RepoBranch[] = [];
  for (const branch of branches) {
    if (isProtectedBranch(branch)) {
      pinned.push(branch);
    } else {
      rest.push(branch);
    }
  }

  // Sort pinned by name (main before develop)
  pinned.sort((a, b) => getBranchName(a).localeCompare(getBranchName(b)));

  // Sort rest by the chosen key
  rest.sort((a, b) => {
    if (sortKey === 'name') {
      return getBranchName(a).localeCompare(getBranchName(b));
    }
    if (sortKey === 'ahead') {
      const aScore = (a.ahead_default ?? a.ahead ?? 0) + (a.behind_default ?? a.behind ?? 0);
      const bScore = (b.ahead_default ?? b.ahead ?? 0) + (b.behind_default ?? b.behind ?? 0);
      if (aScore !== bScore) {
        return bScore - aScore;
      }
    }
    const recencyDelta = getBranchTimestamp(b) - getBranchTimestamp(a);
    if (recencyDelta !== 0) {
      return recencyDelta;
    }
    return getBranchName(a).localeCompare(getBranchName(b));
  });

  return [...pinned, ...rest];
}

function getRepoActivity(branches: RepoBranch[]): number {
  return branches.reduce(
    (latest, branch) => Math.max(latest, getBranchTimestamp(branch)),
    0,
  );
}

function useDebounce(value: string, delayMs: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const handle = setTimeout(() => setDebounced(value.trim()), delayMs);
    return () => clearTimeout(handle);
  }, [value, delayMs]);
  return debounced;
}

function commitKey(repoId: string, branchName: string): string {
  return `${repoId}\u0000${branchName}`;
}

function parseCompare(value?: string): { from: string | null; to: string | null } {
  if (!value) {
    return { from: null, to: null };
  }
  const [from, to] = value.split('..');
  return {
    from: from || null,
    to: to || null,
  };
}

function classificationLabel(commit: RepoCommit): string {
  if (commit.classification === 'pre-branch-point') return 'inherited';
  if (commit.classification === 'merged-elsewhere') return 'merged elsewhere';
  return 'unique';
}

function updateProjectsRoute(params: Record<string, string | null | undefined>): void {
  if (typeof window === 'undefined') {
    return;
  }
  if (currentRoute().tab !== 'projects') return;
  replaceRoute(routeWithParams({ kind: 'view', tab: 'projects' }, params));
}

const AUDIT_GROUPS: Array<{
  title: string;
  classifications: RepoAuditEntry['classification'][];
}> = [
  { title: 'Safe candidates', classifications: ['safe_candidate'] },
  { title: 'Unique commits', classifications: ['unique_commits'] },
  { title: 'Dirty worktrees', classifications: ['dirty_worktree'] },
  { title: 'Protected, default, or current', classifications: ['protected', 'current'] },
  { title: 'Unknown or ambiguous', classifications: ['unknown'] },
  { title: 'App-managed or detached', classifications: ['app_managed'] },
];

function auditEntryKey(entry: RepoAuditEntry): string {
  return `${entry.kind}:${entry.branch ?? ''}:${entry.worktree_path ?? ''}`;
}

function auditEntryLabel(entry: RepoAuditEntry): string {
  return entry.branch || entry.worktree_path || 'Detached worktree';
}

function auditClassificationLabel(classification: RepoAuditEntry['classification']): string {
  return classification.replaceAll('_', ' ');
}

function trashOutcomeText(
  entry: RepoAuditEntry,
  outcome: TrashCreateOutcome | undefined,
  ok: boolean,
  error: string | undefined,
): AuditNotice {
  const branch = entry.branch || 'the branch';
  const path = outcome?.worktree_path || entry.worktree_path;
  if (!outcome) {
    return {
      kind: 'error',
      text: `Cleanup outcome is unknown${error ? `: ${error}.` : '.'} Refresh the audit before continuing.`,
    };
  }
  if (ok && outcome?.worktree_removed) {
    const branchText = outcome.branch_removed
      ? `Branch ref ${branch} and worktree ${path || 'at the reported path'} were removed`
      : `Worktree ${path || 'at the reported path'} was removed, but branch ref ${branch} remains`;
    return {
      kind: outcome.branch_removed ? 'success' : 'error',
      text: `${branchText} in reversible Mandible custody. Do not continue work in ${path || 'that worktree path'}.`,
    };
  }
  if (ok && outcome?.branch_removed) {
    return {
      kind: 'success',
      text: `Branch ref ${branch} was removed into reversible Mandible custody. No worktree was removed.`,
    };
  }
  const facts: string[] = [];
  if (outcome?.worktree_removed) {
    facts.push(`Worktree ${path || 'at the reported path'} was already removed; do not continue work there.`);
  } else {
    facts.push('No worktree was removed.');
  }
  if (outcome?.branch_removed) facts.push(`Branch ref ${branch} was already removed.`);
  else facts.push(`Branch ref ${branch} was not removed.`);
  return {
    kind: 'error',
    text: `Cleanup did not complete${error ? `: ${error}.` : '.'} ${facts.join(' ')}`,
  };
}

function BranchAuditPanel({
  repoTitle,
  audit,
  loadState,
  unavailableReason,
  capabilityReason,
  instance,
  confirmingKey,
  actingKey,
  notice,
  onRefresh,
  onConfirm,
  onCancel,
  onTrash,
}: {
  repoTitle: string;
  audit: RepoAudit | null;
  loadState: AuditLoadState;
  unavailableReason: string | null;
  capabilityReason: string;
  instance?: InstanceInfo | null;
  confirmingKey: string | null;
  actingKey: string | null;
  notice: AuditNotice | null;
  onRefresh: () => void;
  onConfirm: (key: string) => void;
  onCancel: () => void;
  onTrash: (entry: RepoAuditEntry) => void;
}): JSX.Element {
  const entries = Array.isArray(audit?.entries) ? audit.entries : [];
  const activeNotice = unavailableReason
    ? { kind: 'info' as const, text: unavailableReason }
    : loadState.error
      ? { kind: 'error' as const, text: `Branch audit could not be refreshed: ${loadState.error}` }
      : notice;
  return (
    <div className="projects-audit__content">
      <div className="projects-audit__actions">
        {activeNotice ? (
          <DetailPaneNotice severity={activeNotice.kind === 'error' ? 'error' : 'info'} density="compact">
            {activeNotice.text}
          </DetailPaneNotice>
        ) : null}
        <button
          type="button"
          className="btn btn--xs btn--ghost"
          disabled={loadState.loading || unavailableReason !== null}
          onClick={onRefresh}
          title={unavailableReason ?? 'Run a live Git branch audit'}
        >
          {loadState.loading ? 'Auditing\u2026' : 'Run audit'}
        </button>
      </div>
          <p className="projects-audit__intro">
            Review one local branch at a time. Eligible branches move into reversible Mandible custody;
            remote branches are never deleted here.
          </p>
          {audit?.maintenance_issue_note ? (
            <p className="projects-audit__maintenance-note">
              {audit.maintenance_issue_note}
              {audit.maintenance_issue_ref ? ` (${audit.maintenance_issue_ref})` : ''}
            </p>
          ) : null}
          {audit && !audit.worktree_inventory_known ? (
            <p className="projects-audit-entry__disabled" role="status">
              Worktree inventory is unknown. Preserve all entries until a refresh succeeds.
            </p>
          ) : null}
          {unavailableReason ? null : loadState.loading && !audit ? (
            <div className="empty-state">Auditing {repoTitle}\u2026</div>
          ) : entries.length === 0 ? (
            <div className="empty-state">No local branch or worktree audit entries.</div>
          ) : (
            AUDIT_GROUPS.map((group) => {
              const groupEntries = entries.filter((entry) =>
                group.classifications.includes(entry.classification));
              if (groupEntries.length === 0) return null;
              return (
                <section className="projects-audit-group" key={group.title}>
                  <h5>{group.title} <span>{groupEntries.length}</span></h5>
                  <div className="projects-audit-group__entries">
                    {groupEntries.map((entry) => {
                      const key = auditEntryKey(entry);
                      const domId = `projects-audit-${encodeURIComponent(key)}`;
                      const label = auditEntryLabel(entry);
                      const confirming = confirmingKey === key;
                      const entryEligible = Boolean(
                        entry.kind === 'branch' &&
                        entry.classification === 'safe_candidate' &&
                        entry.trash_request &&
                        entry.trash_command,
                      );
                      const actionEnabled = entryEligible && canPerformOperation(
                        instance,
                        'POST',
                        '/api/v1/trash',
                        entry.trash_request,
                      );
                      const disabledReason = !entryEligible
                        ? entry.reason || 'This entry must be preserved.'
                        : actionEnabled
                          ? null
                          : `Trash actions are ${capabilityReason.toLowerCase()}`;
                      return (
                        <article className="projects-audit-entry" key={key}>
                          <div className="projects-audit-entry__heading">
                            <div>
                              <h6>{label}</h6>
                              <span className="projects-audit-entry__classification">
                                {entry.preserve_by_default ? 'Preserved' : 'Eligible'} ·{' '}
                                {auditClassificationLabel(entry.classification)}
                              </span>
                            </div>
                            <button
                              type="button"
                              className="btn btn--xs btn--danger-outline"
                              disabled={!actionEnabled || actingKey !== null}
                              aria-describedby={!actionEnabled ? `${domId}-disabled-reason` : undefined}
                              onClick={() => onConfirm(key)}
                            >
                              Review trash action
                            </button>
                          </div>
                          <p className="projects-audit-entry__reason">{entry.reason}</p>
                          <dl className="projects-audit-entry__facts">
                            <div><dt>Proof</dt><dd>{entry.proof.kind}</dd></div>
                            <div><dt>Detail</dt><dd>{entry.proof.merged === null ? 'Merge status unknown' : entry.proof.merged ? `Merged into ${entry.proof.default_branch || 'default'}` : `Not merged into ${entry.proof.default_branch || 'default'}`}</dd></div>
                            <div><dt>Default</dt><dd>{entry.default_branch || 'unknown'}</dd></div>
                            <div><dt>Ahead / behind</dt><dd>{entry.ahead_default ?? 'unknown'} / {entry.behind_default ?? 'unknown'}</dd></div>
                            <div><dt>Dirty</dt><dd>{entry.status_known ? (entry.dirty ? 'yes' : 'no') : 'unknown'}</dd></div>
                            <div><dt>Project</dt><dd>{entry.ambiguous_project ? 'ambiguous' : entry.canonical_project ? entry.canonical_project_id || 'canonical' : 'unknown'}</dd></div>
                            <div><dt>Path</dt><dd><code>{entry.worktree_path || 'No worktree'}</code></dd></div>
                          </dl>
                          {entry.blockers.length > 0 ? (
                            <div className="projects-audit-entry__blockers">
                              <strong>Blockers:</strong> {entry.blockers.join(', ')}
                            </div>
                          ) : null}
                          <div className="projects-audit-entry__command">
                            <strong>Command:</strong> <code>{entry.trash_command || 'No cleanup command authorized'}</code>
                          </div>
                          {!actionEnabled ? (
                            <p id={`${domId}-disabled-reason`} className="projects-audit-entry__disabled">
                              Action disabled: {disabledReason}
                            </p>
                          ) : null}
                          {confirming ? (
                            <div
                              className="projects-audit-confirm"
                              role="dialog"
                              aria-modal="true"
                              aria-labelledby={`${domId}-confirm-title`}
                            >
                              <strong id={`${domId}-confirm-title`}>Move {entry.branch} into reversible custody?</strong>
                              <p>
                                Branch <code>{entry.branch}</code>
                                {entry.worktree_path ? <> and worktree <code>{entry.worktree_path}</code></> : ' has no worktree'}.
                                {' '}Mandible will preserve a recoverable snapshot before removing anything.
                              </p>
                              <div className="projects-audit-confirm__actions">
                                <button
                                  type="button"
                                  className="btn btn--xs btn--danger"
                                  autoFocus
                                  disabled={actingKey !== null}
                                  onClick={() => onTrash(entry)}
                                >
                                  {actingKey === key ? 'Moving to trash\u2026' : `Confirm trash ${entry.branch}`}
                                </button>
                                <button
                                  type="button"
                                  className="btn btn--xs btn--ghost"
                                  disabled={actingKey !== null}
                                  onClick={onCancel}
                                >
                                  Cancel
                                </button>
                              </div>
                            </div>
                          ) : null}
                        </article>
                      );
                    })}
                  </div>
                </section>
              );
            })
          )}
    </div>
  );
}

export function ProjectsView({
  repos: initialRepos,
  branchesByRepo,
  onRescan,
  instance,
  params = {},
  sidebarHidden = false,
}: ProjectsViewProps): JSX.Element {
  // The shared operation check stays closed until instance metadata is known.
  const capabilityReason = !instance
    ? 'Waiting for instance capabilities.'
    : instance?.role === 'preview'
      ? 'Unavailable in this copied preview.'
      : 'Unavailable in this instance.';
  const canRunScan = canPerformOperation(instance, 'POST', '/api/repos/scan');
  const canPushAll = canPerformOperation(
    instance,
    'POST',
    '/api/repos/push',
    { scope: 'all_ahead' },
  );
  const [repos, setRepos] = useState<Repo[]>(initialRepos);
  const [repoLoadState, setRepoLoadState] = useState<"pending" | "ready" | "error">(initialRepos.length > 0 ? "ready" : "pending");
  const routeIdentity = JSON.stringify([params.repo, params.branch, params.commit, params.compare, params.mode]);
  const [appliedRoute, setAppliedRoute] = useState(routeIdentity);
  const routeChanged = appliedRoute !== routeIdentity;
  const [localRepoId, setSelectedRepoId] = useState<string | null>(params.repo ?? null);
  const selectedRepoId = routeChanged ? params.repo ?? null : localRepoId;
  const [localBranches, setSelectedBranches] = useState<Record<string, string>>(
    params.repo && params.branch ? { [params.repo]: params.branch } : {},
  );
  const selectedBranches = routeChanged && params.repo && params.branch
    ? { ...localBranches, [params.repo]: params.branch } : localBranches;
  const [localCommits, setSelectedCommits] = useState<Record<string, string>>({});
  const selectedCommits = routeChanged && params.repo && params.branch && params.commit
    ? { ...localCommits, [commitKey(params.repo, params.branch)]: params.commit } : localCommits;
  const [commitPages, setCommitPages] = useState<Record<string, RepoCommitPage>>({});
  const [commitLoadState, setCommitLoadState] = useState<Record<string, CommitLoadState>>({});
  const initialCompare = parseCompare(params.compare);
  const [localCompareFrom, setCompareFrom] = useState<string | null>(initialCompare.from);
  const [localCompareTo, setCompareTo] = useState<string | null>(initialCompare.to);
  const [localCompareMode, setCompareMode] = useState<BranchCompareMode>(
    params.mode === 'pair' ? 'pair' : 'merge-base',
  );
  const compareFrom = routeChanged ? initialCompare.from : localCompareFrom;
  const compareTo = routeChanged ? initialCompare.to : localCompareTo;
  const compareMode = routeChanged ? (params.mode === 'pair' ? 'pair' : 'merge-base') : localCompareMode;
  const [localCompareResult, setCompareResult] = useState<RepoCompareResult | null>(null);
  const [resolvedCompareKey, setResolvedCompareKey] = useState<string | null>(null);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [audits, setAudits] = useState<Record<string, RepoAudit>>({});
  const [auditLoadStates, setAuditLoadStates] = useState<Record<string, AuditLoadState>>({});
  const [auditConfirmingKey, setAuditConfirmingKey] = useState<string | null>(null);
  const [auditActingKey, setAuditActingKey] = useState<string | null>(null);
  const [auditNotices, setAuditNotices] = useState<Record<string, AuditNotice | null>>({});
  const auditRequestSequence = useRef<Record<string, number>>({});
  const auditFreshness = useRef<Record<string, Freshness>>({});
  const commitRequestSequence = useRef<Record<string, number>>({});
  const commitFreshness = useRef<Record<string, Freshness>>({});
  const viewActive = useViewActive();
  // Each repos:scan:completed advances the generation; data read under an older one is stale.
  const [scanGeneration, setScanGeneration] = useState(0);
  const scanGenerationRef = useRef(scanGeneration);
  scanGenerationRef.current = scanGeneration;
  const onRescanRef = useRef(onRescan);
  onRescanRef.current = onRescan;
  const paramsRef = useRef(params);
  paramsRef.current = params;

  // Outer-level filters
  const [queryInput, setQueryInput] = useState('');
  const query = useDebounce(queryInput, 300);
  const queryFilter = useMemo(() => parseEntityFilter(REPO_MODEL, query), [query]);
  const branchNeedles = useMemo(
    () => (queryFilter.values.branch ?? []).map((value) => value.toLowerCase()),
    [queryFilter],
  );
  const showExcluded = (queryFilter.values.excluded?.[0] ?? 'no') !== 'no';
  const [advancedFiltersOpen, setAdvancedFiltersOpen] = useState(false);

  // Per-project filters and sorts
  const [perRepoFilters, setPerRepoFilters] = useState<Record<string, string>>({});
  const [perRepoSorts, setPerRepoSorts] = useState<Record<string, BranchSortKey>>({});

  // Repo management state
  const [settingsOpenFor, setSettingsOpenFor] = useState<string | null>(null);
  const [addingRepo, setAddingRepo] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [editName, setEditName] = useState<Record<string, string>>({});

  // Bug: b5abaea — Push/sync state
  const [pushState, setPushState] = useState<PushState>({ active: false, authPending: false, repoProgress: new Map() });

  const canAddProject = canPerformOperation(instance, 'POST', '/api/repos/add');
  const pushingAll = pushState.active || pushState.authPending;
  const pushProgress = pushState.authPending
    ? 'Authenticating...'
    : pushState.active
      ? `Pushing... (${pushState.completedCount ?? 0}/${pushState.repoCount ?? '?'})`
      : null;
  const showCapabilityNote = instance && (!canAddProject || !canPushAll);

  // Sync repos when initialRepos changes (external updates)
  useEffect(() => {
    if (initialRepos.length === 0 && repos.length > 0) {
      void fetchRepos(showExcluded);
      return;
    }
    setRepos(initialRepos);
    if (initialRepos.length > 0) setRepoLoadState("ready");
  }, [initialRepos]);

  useEffect(() => {
    const nextCompare = parseCompare(params.compare);
    setAppliedRoute(routeIdentity);
    setSelectedRepoId(params.repo ?? null);
    if (params.repo && params.branch) {
      setSelectedBranches((prev) => ({ ...prev, [params.repo as string]: params.branch as string }));
    }
    if (params.repo && params.branch && params.commit) {
      setSelectedCommits((prev) => ({
        ...prev,
        [commitKey(params.repo as string, params.branch as string)]: params.commit as string,
      }));
    }
    setCompareFrom(nextCompare.from);
    setCompareTo(nextCompare.to);
    setCompareMode(params.mode === 'pair' ? 'pair' : 'merge-base');
  }, [routeIdentity]);

  // Fetch repos with/without excluded when showExcluded changes
  const fetchRepos = async (withExcluded: boolean) => {
    try {
      const url = withExcluded ? '/api/repos?include_excluded=true' : '/api/repos';
      const res = await browserSessionFetch(url);
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { code?: string };
        setRepoLoadState(body.code === 'repo_discovery_pending' ? 'pending' : 'error');
        return;
      }
      const data = await res.json() as Repo[];
      if (!Array.isArray(data)) throw new Error('Invalid project response');
      setRepos(data);
      setRepoLoadState('ready');
    } catch {
      setRepoLoadState('error');
    }
  };

  useEffect(() => {
    void fetchRepos(showExcluded);
  }, [showExcluded]);

  useEffect(() => {
    const advance = () => setScanGeneration((generation) => generation + 1);
    window.addEventListener('repos:scan:completed', advance);
    return () => window.removeEventListener('repos:scan:completed', advance);
  }, []);

  const reposGeneration = useRef(0);
  useEffect(() => {
    if (!viewActive || reposGeneration.current === scanGeneration) return;
    reposGeneration.current = scanGeneration;
    void fetchRepos(showExcluded);
  }, [viewActive, scanGeneration, showExcluded]);

  useEffect(() => {
    if (!viewActive || !canRunScan) return undefined;
    const interval = window.setInterval(() => { void onRescanRef.current(); }, REPOS_RESCAN_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, [viewActive, canRunScan]);

  // Bug: b5abaea — Subscribe to push SSE events forwarded via window CustomEvents
  useEffect(() => {
    const handler = (e: Event) => {
      const { type, data } = (e as CustomEvent).detail as { type: string; data: Record<string, unknown> };
      switch (type) {
        case 'push:started':
          setPushState(s => ({
            ...s,
            active: true,
            authPending: false,
            sessionId: data.session_id as string | undefined,
            repoCount: data.repo_count as number | undefined,
            completedCount: 0,
            repoProgress: new Map(),
            lastResult: null,
          }));
          break;
        case 'push:repo:progress':
          setPushState(s => {
            const m = new Map(s.repoProgress);
            m.set(data.repo_id as string, 'pushing');
            return { ...s, repoProgress: m };
          });
          break;
        case 'push:repo:complete':
          setPushState(s => {
            const m = new Map(s.repoProgress);
            m.set(data.repoId as string, data.error ? 'error' : 'done');
            return { ...s, completedCount: (s.completedCount ?? 0) + 1, repoProgress: m };
          });
          break;
        case 'push:complete':
          setPushState(s => ({
            ...s,
            active: false,
            authPending: false,
            lastResult: data as unknown as PushState['lastResult'],
          }));
          break;
        case 'push:error':
          setPushState(s => ({ ...s, active: false, authPending: false }));
          break;
        case 'push:auth:pending':
          setPushState(s => ({ ...s, authPending: true }));
          break;
        case 'push:auth:complete':
          setPushState(s => ({ ...s, authPending: false }));
          break;
      }
    };
    window.addEventListener('repos:push', handler);
    return () => window.removeEventListener('repos:push', handler);
  }, []);

  const allRepoRows = useMemo(() => {
    return repos
      .map((repo) => {
        const repoId = getRepoId(repo);
        const repoTitle = getRepoTitle(repo, repoId);
        return { repo, repoId, repoTitle };
      })
      .map(({ repo, repoId, repoTitle }): RepoRow & {
        repo: typeof repo; branches: typeof branchesByRepo[string]; sortKey: BranchSortKey;
      } => {
        const branches = branchesByRepo[repoId] || [];
        const localFilter = (perRepoFilters[repoId] ?? '').trim().toLowerCase();
        const sortKey = perRepoSorts[repoId] ?? 'recency';

        const filtered = branches.filter((branch) => {
          const name = getBranchName(branch).toLowerCase();
          if (branchNeedles.length > 0 && !branchNeedles.some((needle) => name.includes(needle))) return false;
          if (localFilter && !name.includes(localFilter)) return false;
          return true;
        });
        const sorted = sortBranches(filtered, sortKey);
        return {
          repo,
          repoId,
          repoTitle,
          repoPath: getRepoPath(repo) || null,
          excluded: Boolean(repo.excluded),
          branchNames: branches.map(getBranchName),
          branches: sorted,
          sortKey,
          activity: getRepoActivity(branches),
          totalBranches: branches.length,
        };
      });
  }, [repos, branchesByRepo, branchNeedles, perRepoFilters, perRepoSorts]);
  const repoQuery = useEntityQuery(REPO_DECLARATION, query, allRepoRows);
  const filteredRepoRows = useMemo(
    () => allRepoRows.filter((row) => matchesEntityFilter(repoQuery.model, repoQuery.filter, row)),
    [allRepoRows, repoQuery.filter, repoQuery.model],
  );
  const searchingProjects = Boolean(repoQuery.filter.text.trim());
  const fold = useSidebarFold('projects', searchingProjects);
  const arrangement = useSidebarArrangement<typeof allRepoRows[number]>({
    view: 'projects',
    declaration: REPO_DECLARATION,
    rows: filteredRepoRows,
    getId: repoRowId,
    projectLabel: repoRowLabel,
    rowLabel: repoRowTitle,
    searching: searchingProjects,
    filtered: searchingProjects || repoQuery.constrained > 0,
  });
  const selectProject = ({ repoId, branches }: typeof allRepoRows[number]) => {
    const branchName = selectedBranches[repoId] ?? getBranchName(branches[0] ?? {});
    setSelectedRepoId(repoId);
    updateProjectsRoute({
      repo: repoId,
      branch: branchName && branchName !== '\u2014' ? branchName : null,
      commit: null,
      compare: null,
    });
  };
  const repoRows = filteredRepoRows;
  const explicitRepo = Boolean(params.repo && selectedRepoId === params.repo);

  useEffect(() => {
    if (explicitRepo || routeChanged) return;
    setSelectedRepoId((current) => {
      if (repoRows.length === 0) return repoLoadState === "ready" ? null : current;
      if (current && repoRows.some(row => row.repoId === current)) return current;
      return repoRows[0].repoId;
    });
  }, [repoRows, selectedRepoId, repoLoadState, explicitRepo, routeChanged]);

  const selectedRepo = (explicitRepo ? allRepoRows : repoRows).find((row) => row.repoId === selectedRepoId)
    ?? (explicitRepo ? null : repoRows[0]) ?? null;
  const explicitBranch = Boolean(explicitRepo && params.branch && selectedBranches[selectedRepoId!] === params.branch);
  const selectedBranchName = selectedRepo
    ? selectedBranches[selectedRepo.repoId] ?? getBranchName(selectedRepo.branches[0] ?? {})
    : '';
  const selectedBranch = selectedRepo
    ? (explicitBranch ? branchesByRepo[selectedRepo.repoId] ?? [] : selectedRepo.branches).find((branch) => getBranchName(branch) === selectedBranchName)
      ?? (explicitBranch ? null : selectedRepo.branches[0]) ?? null
    : null;
  const compareKey = JSON.stringify([selectedRepo?.repoId, compareFrom, compareTo, compareMode]);
  const compareResult = resolvedCompareKey === compareKey ? localCompareResult : null;

  const loadAudit = async (repoId: string, options: { refresh?: boolean } = {}) => {
    const sequence = (auditRequestSequence.current[repoId] ?? 0) + 1;
    auditRequestSequence.current[repoId] = sequence;
    if (!canPerformOperation(
      instance,
      'GET',
      `/api/repos/${encodeURIComponent(repoId)}/audit`,
    )) {
      setAuditLoadStates((prev) => ({ ...prev, [repoId]: { loading: false, error: null } }));
      return;
    }
    auditFreshness.current[repoId] = { requestedAt: Date.now(), generation: scanGenerationRef.current };
    setAuditLoadStates((prev) => ({ ...prev, [repoId]: { loading: true, error: null } }));
    try {
      const audit = await getRepoAudit(repoId, options);
      if (auditRequestSequence.current[repoId] !== sequence) return;
      setAudits((prev) => ({ ...prev, [repoId]: audit }));
      setAuditLoadStates((prev) => ({ ...prev, [repoId]: { loading: false, error: null } }));
    } catch (error) {
      if (auditRequestSequence.current[repoId] !== sequence) return;
      delete auditFreshness.current[repoId];
      setAuditLoadStates((prev) => ({
        ...prev,
        [repoId]: {
          loading: false,
          error: error instanceof Error ? error.message : String(error),
        },
      }));
    }
  };

  const canAuditSelectedRepo = selectedRepoId !== null && canPerformOperation(
    instance,
    'GET',
    `/api/repos/${encodeURIComponent(selectedRepoId)}/audit`,
  );
  useEffect(() => {
    if (!viewActive || !selectedRepoId) return;
    if (isFresh(auditFreshness.current[selectedRepoId], scanGeneration, Date.now())) return;
    void loadAudit(selectedRepoId);
  }, [viewActive, selectedRepoId, canAuditSelectedRepo, scanGeneration]);

  const handleTrashAuditEntry = async (repoId: string, entry: RepoAuditEntry) => {
    if (!entry.trash_request || !canPerformOperation(
      instance,
      'POST',
      '/api/v1/trash',
      entry.trash_request,
    )) return;
    const key = auditEntryKey(entry);
    setAuditActingKey(key);
    setAuditNotices((prev) => ({ ...prev, [repoId]: null }));
    try {
      const result = await createTrashEntry(entry.trash_request);
      const outcome = result.ok ? result.body.outcome : result.body.detail?.outcome;
      setAuditNotices((prev) => ({
        ...prev,
        [repoId]: trashOutcomeText(entry, outcome, result.ok, result.body.error),
      }));
      if (outcome) {
        if (result.ok) setAuditConfirmingKey(null);
        if (canRunScan) {
          try {
            await Promise.resolve(onRescan());
          } catch (error) {
            setAuditLoadStates((prev) => ({
              ...prev,
              [repoId]: {
                loading: false,
                error: `Branch data refresh failed: ${error instanceof Error ? error.message : String(error)}`,
              },
            }));
            return;
          }
        }
        await loadAudit(repoId, { refresh: true });
      }
    } catch (error) {
      setAuditNotices((prev) => ({
        ...prev,
        [repoId]: trashOutcomeText(
          entry,
          undefined,
          false,
          error instanceof Error ? error.message : String(error),
        ),
      }));
    } finally {
      setAuditActingKey(null);
    }
  };

  useEffect(() => {
    if (!selectedRepo || explicitBranch || routeChanged) {
      return;
    }
    const current = selectedBranches[selectedRepo.repoId];
    if (current && selectedRepo.branches.some((branch) => getBranchName(branch) === current)) {
      return;
    }
    const fallback = getBranchName(selectedRepo.branches[0] ?? {});
    if (!fallback || fallback === '\u2014') {
      return;
    }
    setSelectedBranches((prev) => ({ ...prev, [selectedRepo.repoId]: fallback }));
    updateProjectsRoute({ repo: selectedRepo.repoId, branch: fallback });
  }, [selectedRepo, selectedBranches, explicitBranch, routeChanged]);

  const commitsRepoId = selectedRepo?.repoId ?? null;
  const commitsBranchName = selectedBranch ? getBranchName(selectedBranch) : null;
  const canReadSelectedCommits = commitsRepoId !== null && commitsBranchName !== null && canPerformOperation(
    instance,
    'GET',
    `/api/repos/${encodeURIComponent(commitsRepoId)}/branches/${encodeURIComponent(commitsBranchName)}/commits`,
  );
  useEffect(() => {
    if (!viewActive || !commitsRepoId || !commitsBranchName) {
      return;
    }
    const repoId = commitsRepoId;
    const branchName = commitsBranchName;
    const key = commitKey(repoId, branchName);
    if (!canReadSelectedCommits) {
      setCommitLoadState((prev) => ({ ...prev, [key]: { loading: false, error: null } }));
      return;
    }
    if (isFresh(commitFreshness.current[key], scanGeneration, Date.now())) return;
    const sequence = (commitRequestSequence.current[key] ?? 0) + 1;
    commitRequestSequence.current[key] = sequence;
    commitFreshness.current[key] = { requestedAt: Date.now(), generation: scanGeneration };
    setCommitLoadState((prev) => ({ ...prev, [key]: { loading: true, error: null } }));
    getRepoBranchCommits(repoId, branchName, { limit: COMMIT_PAGE_LIMIT, offset: 0 })
      .then((page) => {
        if (commitRequestSequence.current[key] !== sequence) return;
        setCommitPages((prev) => ({ ...prev, [key]: page }));
        setCommitLoadState((prev) => ({ ...prev, [key]: { loading: false, error: null } }));
        setSelectedCommits((prev) => {
          const route = paramsRef.current;
          if (route.repo === repoId && route.branch === branchName && route.commit) return prev;
          const current = prev[key];
          if (current && page.commits.some((commit) => commit.hash === current)) {
            return prev;
          }
          const first = page.commits[0]?.hash;
          return first ? { ...prev, [key]: first } : prev;
        });
      })
      .catch((error) => {
        if (commitRequestSequence.current[key] !== sequence) return;
        delete commitFreshness.current[key];
        const message = error instanceof Error ? error.message : String(error);
        setCommitLoadState((prev) => ({ ...prev, [key]: { loading: false, error: message } }));
      });
  }, [viewActive, commitsRepoId, commitsBranchName, canReadSelectedCommits, scanGeneration]);

  const canCompareSelectedRepo = commitsRepoId !== null && canPerformOperation(
    instance,
    'GET',
    `/api/repos/${encodeURIComponent(commitsRepoId)}/compare`,
  );
  useEffect(() => {
    if (!selectedRepo || !compareFrom || !compareTo) {
      setCompareResult(null);
      setCompareError(null);
      setCompareLoading(false);
      return;
    }
    if (!canCompareSelectedRepo) {
      setCompareResult(null);
      setCompareError(null);
      setCompareLoading(false);
      return;
    }
    let cancelled = false;
    setCompareLoading(true);
    setCompareError(null);
    getRepoCompare(selectedRepo.repoId, { from: compareFrom, to: compareTo, mode: compareMode })
      .then((result) => {
        if (cancelled) return;
        setResolvedCompareKey(compareKey);
        setCompareResult(result);
        setCompareLoading(false);
      })
      .catch((error) => {
        if (cancelled) return;
        setCompareResult(null);
        setCompareLoading(false);
        setCompareError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, [selectedRepo?.repoId, compareFrom, compareTo, compareMode, canCompareSelectedRepo]);

  const repoTitleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { repoTitle } of repoRows) {
      counts.set(repoTitle, (counts.get(repoTitle) ?? 0) + 1);
    }
    return counts;
  }, [repoRows]);

  const handleUpdateRepo = async (id: string, patch: { name?: string; excluded?: boolean }) => {
    if (!canPerformOperation(
      instance,
      'PUT',
      `/api/repos/${encodeURIComponent(id)}`,
      patch,
    )) return;
    try {
      const res = await browserSessionFetch(`/api/repos/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (res.ok) {
        const updated = await res.json() as Repo;
        setRepos((prev) => prev.map((r) => getRepoId(r) === id ? updated : r));
      }
    } catch {
      // ignore
    }
  };

  const handleRemoveRepo = async (id: string) => {
    if (!canPerformOperation(
      instance,
      'DELETE',
      `/api/repos/${encodeURIComponent(id)}`,
    )) return;
    try {
      const res = await browserSessionFetch(`/api/repos/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (res.ok) {
        setRepos((prev) => prev.filter((r) => getRepoId(r) !== id));
        setConfirmRemove(null);
      }
    } catch {
      // ignore
    }
  };

  const handleAddRepo = async () => {
    if (!canAddProject || addingRepo) return;
    setAddingRepo(true);
    setAddError(null);
    try {
      const newRepo = await chooseAndAddRepo();
      if (newRepo) {
        setRepos((prev) => {
          if (prev.some((repo) => getRepoId(repo) === newRepo.id)) return prev;
          return [...prev, { ...newRepo }];
        });
        setRepoLoadState('ready');
      }
    } catch (error) {
      setAddError(error instanceof Error ? error.message : String(error));
    } finally {
      setAddingRepo(false);
    }
  };

  const handlePushRepo = async (repoId: string, repoTitle: string) => {
    if (!canPerformOperation(
      instance,
      'POST',
      `/api/repos/${encodeURIComponent(repoId)}/push`,
      { scope: 'current' },
    )) return;
    setPushState((prev) => {
      const nextProgress = new Map(prev.repoProgress);
      nextProgress.set(repoId, 'pushing');
      return { ...prev, message: `Pushing ${repoTitle}...`, repoProgress: nextProgress };
    });
    try {
      const result = await pushRepo(repoId, 'current') as PushRepoResult;
      const branchCount = countPushed(result.branches_pushed);
      const refCount = countPushed(result.refs_pushed);
      const nextStatus = result.error ? 'error' : 'done';
      const message = result.error
        ? `Push failed for ${repoTitle}: ${result.error}`
        : result.skipped
          ? `Nothing to push for ${repoTitle}.`
          : refCount > 0
            ? `Pushed ${repoTitle}: ${branchCount} branch${branchCount === 1 ? '' : 'es'}, ${refCount} ref${refCount === 1 ? '' : 's'}.`
            : `Pushed ${repoTitle}.`;
      setPushState((prev) => {
        const nextProgress = new Map(prev.repoProgress);
        nextProgress.set(repoId, nextStatus);
        return { ...prev, message, repoProgress: nextProgress };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setPushState((prev) => {
        const nextProgress = new Map(prev.repoProgress);
        nextProgress.set(repoId, 'error');
        return { ...prev, message: `Push failed for ${repoTitle}: ${message}`, repoProgress: nextProgress };
      });
    }
  };

  const hasActiveFilters = searchingProjects || repoQuery.constrained > 0;
  return (
    <div className="view projects-view">
      {repoLoadState === 'error' ? (
        <DetailPaneNotice severity="error" source="projects:repos" title="Projects could not be refreshed"
          actions={<button type="button" onClick={() => { void fetchRepos(showExcluded); }}>Retry</button>}
        >Could not load projects.</DetailPaneNotice>
      ) : null}
      {pushState.authPending && (
        <div className="projects-auth-status" role="status" aria-live="polite">
          <span aria-hidden="true">!</span>
          <span>Please authenticate via your security key or check your SSH agent...</span>
        </div>
      )}
      {pushState.message && (
        <div className="projects-push-message" role="status" aria-live="polite">
          {pushState.message}
        </div>
      )}
      {addError && (
        <DetailPaneNotice severity="error" density="compact" title="Could not add project">{addError}</DetailPaneNotice>
      )}
      <div className={`projects-shell${sidebarHidden ? ' projects-shell--sidebar-hidden' : ''}`}>
        <ViewSidebar
          hidden={sidebarHidden}
          {...VIEW_SIDEBAR_GEOMETRY.projects}
          ariaLabel="Projects"
          className="projects-sidebar"
          bodyClassName="projects-repo-list"
          header={<SidebarSearchFilterHeader
            value={queryInput}
            onValueChange={setQueryInput}
            complete={repoQuery.complete}
            placeholder="Search projects..."
            searchAriaLabel="Search projects"
            clearAriaLabel="Clear project search"
            filterTrigger={{
              ariaLabel: 'Advanced filters',
              title: 'Advanced filters',
              open: advancedFiltersOpen,
              count: entityFilterCount(repoQuery, arrangement.sort),
              onToggle: () => setAdvancedFiltersOpen((open) => !open),
            }}
            actions={[
              {
                icon: 'add',
                label: 'Add project',
                tip: canAddProject ? 'Add project' : capabilityReason,
                disabled: !canAddProject || addingRepo,
                busy: addingRepo,
                onClick: () => void handleAddRepo(),
              },
              {
                icon: 'pushAll',
                label: 'Push all',
                tip: canPushAll ? pushProgress ?? 'Push all ahead branches and notes' : capabilityReason,
                disabled: !canPushAll || pushingAll,
                busy: pushingAll,
                onClick: () => void pushRepos('all_ahead').catch(() => {}),
              },
            ]}
            panel={advancedFiltersOpen ? {
              id: 'projects-filter-panel',
              variant: 'popover',
              ariaLabel: 'Project filter and sort controls',
              onDismiss: () => setAdvancedFiltersOpen(false),
              children: (
                <EntityFilterMenu
                  state={repoQuery}
                  query={queryInput}
                  onQueryChange={setQueryInput}
                  groupBy={{ options: arrangement.groupByOptions, value: arrangement.groupBy, onChange: arrangement.setGroupBy }}
                  sort={arrangement.sort}
                />
              ),
            } : undefined}
          />}
          footer={pushProgress || showCapabilityNote ? (
            <div className="projects-sidebar__footer">
              {pushProgress && <span className="projects-sidebar__push-progress" role="status">{pushProgress}</span>}
              {showCapabilityNote && (
                <span className="projects-sidebar__capability-note" role="status">
                  Some project actions are {capabilityReason.toLowerCase()}
                </span>
              )}
            </div>
          ) : undefined}
        >
            {arrangement.sections.length === 0 ? (
              repoLoadState === 'ready' ? <div className="empty-state">
                {hasActiveFilters
                  ? 'No projects match these filters.'
                  : 'No projects found. Register a session or add a project.'}
              </div> : null
            ) : (
              <SidebarArrangedList
                ariaLabel="Projects"
                selectedId={selectedRepo?.repoId ?? null}
                onSelect={selectProject}
                arrangement={arrangement}
                fold={fold}
                renderRow={(row, place) => {
                const { repo, repoId, repoTitle, activity, totalBranches } = row;
                const repoPath = getRepoPath(repo);
                const isExcluded = Boolean(repo.excluded);
                const selected = selectedRepo?.repoId === repoId;
                const activityLabel = activity
                  ? formatRelativeTime(new Date(activity).toISOString(), { empty: '\u2014' })
                  : '\u2014';
                const branchLabel = `${totalBranches} ${totalBranches === 1 ? 'branch' : 'branches'}`;
                const selectionDescription = [repoPath, branchLabel, `Last activity ${activityLabel}`]
                  .filter(Boolean)
                  .join('. ');
                return (
                    <SidebarItemRow
                      key={place.key}
                      label={repoTitle}
                      actions={place.actions()}
                      reorder={place.reorder}
                      drag={place.drag}
                      selectionLabel={`Select project ${repoTitle}`}
                      selectionDescription={selectionDescription}
                      selected={selected}
                      ariaCurrent={selected ? 'true' : undefined}
                      className={isExcluded ? 'projects-project-row--excluded' : undefined}
                      onSelect={() => selectProject(row)}
                      badges={(
                        <>
                          {isExcluded ? (
                            <SidebarItemBadge tip="Excluded from scans">excluded</SidebarItemBadge>
                          ) : null}
                          <SidebarItemBadge tip={branchLabel} ariaLabel={branchLabel}>
                            {totalBranches}
                          </SidebarItemBadge>
                          <SidebarItemBadge tip={`Last activity ${activityLabel}`} ariaLabel={`Last activity ${activityLabel}`}>
                            {activityLabel}
                          </SidebarItemBadge>
                        </>
                      )}
                    />
                );
                }}
              />
            )}
        </ViewSidebar>
        <section className="projects-detail" data-app-surface="main" aria-label="Repository details">
          {selectedRepo === null ? (
            <div className="empty-state">{explicitRepo ? `Project unavailable: ${selectedRepoId}` : repoLoadState === "ready" ? "No projects in this view." : "Select a project when it becomes available."}</div>
          ) : (() => {
            const { repo, repoId, repoTitle, branches, sortKey } = selectedRepo;
            const repoPath = getRepoPath(repo);
            const showPath = repoPath && (repoTitleCounts.get(repoTitle) ?? 0) > 1;
            const defaultBranch =
              repo.default_branch ||
              branches.find((b) => b.default_branch && b.default_branch !== '—')
                ?.default_branch ||
              'main';
            const isExcluded = Boolean(repo.excluded);
            const isSettingsOpen = settingsOpenFor === repoId;
            const currentEditName = editName[repoId] ?? repo.name ?? repoTitle;
            const repoOperationPath = `/api/repos/${encodeURIComponent(repoId)}`;
            const canUpdateMetadata = (patch: { name?: string; excluded?: boolean }) =>
              canPerformOperation(instance, 'PUT', repoOperationPath, patch);
            const canRemoveProject = canPerformOperation(instance, 'DELETE', repoOperationPath);
            const canPushProject = canPerformOperation(
              instance,
              'POST',
              `${repoOperationPath}/push`,
              { scope: 'current' },
            );
            const canRunAudit = canPerformOperation(instance, 'GET', `${repoOperationPath}/audit`);
            const canCompare = canPerformOperation(instance, 'GET', `${repoOperationPath}/compare`);

            return (
              <DetailPaneShell
                key={repoId}
                as="div"
                variant="compact"
                headerPlacement="frame"
                className={`projects-detail-panel${isExcluded ? ' repo-card--excluded' : ''}`}
                footer={{
                  content: (
                    <DetailPaneFooter view="projects" ariaLabel="Repository footer" tabs={[{
                      id: 'audit', label: 'Branch audit', icon: 'history',
                      summary: canRunAudit && Array.isArray(audits[repoId]?.entries) ? { text: String(audits[repoId]!.entries.length) } : undefined,
                      panel: (
                        <BranchAuditPanel
                          repoTitle={repoTitle}
                          audit={canRunAudit ? audits[repoId] ?? null : null}
                          loadState={auditLoadStates[repoId] ?? { loading: false, error: null }}
                          unavailableReason={canRunAudit ? null : `Live branch audit is ${capabilityReason.toLowerCase()}`}
                          capabilityReason={capabilityReason}
                          instance={instance}
                          confirmingKey={auditConfirmingKey}
                          actingKey={auditActingKey}
                          notice={auditNotices[repoId] ?? null}
                          onRefresh={() => void loadAudit(repoId, { refresh: true })}
                          onConfirm={setAuditConfirmingKey}
                          onCancel={() => setAuditConfirmingKey(null)}
                          onTrash={(entry) => void handleTrashAuditEntry(repoId, entry)}
                        />
                      ),
                    }]} />
                  ),
                  ariaLabel: 'Repository footer',
                }}
                bodyClassName="projects-detail__body"
                header={(
                  <DetailPaneHeader
                    variant="compact"
                    title={repoTitle}
                    titleTooltip={repoTitle}
                    menuLabel="Repository settings"
                    menu={(
                      <button
                        type="button"
                        className={`repo-card__gear${isSettingsOpen ? ' repo-card__gear--active' : ''}`}
                        title="Repo settings"
                        aria-label="Repo settings"
                        onClick={() => {
                          setSettingsOpenFor((prev) => prev === repoId ? null : repoId);
                        }}
                      >
                        <Icon name="workSettings" />
                        </button>
                    )}
                    metadata={(
                      <div className="repo-card__header-actions">
                        {showPath ? <span className="text-muted">{repoPath}</span> : null}
                        {isExcluded && (
                          <span className="projects-badge-excluded" title="Excluded from scans">excluded</span>
                        )}
                        {pushState.repoProgress.get(repoId) === 'pushing' && (
                          <StatusIndicator entry={relabel(STATES.step.running, 'Pushing')} display="icon" />
                        )}
                        {pushState.repoProgress.get(repoId) === 'done' && (
                          <StatusIndicator entry={relabel(STATES.step.done, 'Push complete')} display="icon" />
                        )}
                        {pushState.repoProgress.get(repoId) === 'error' && (
                          <StatusIndicator entry={relabel(STATES.step.failed, 'Push failed')} display="icon" />
                        )}
                        <button
                          type="button"
                          className="projects-repo-push-btn"
                    disabled={pushState.active || pushState.repoProgress.get(repoId) === 'pushing' || !canPushProject}
                          onClick={() => void handlePushRepo(repoId, repoTitle)}
                          title={!canPushProject ? capabilityReason : 'Push this repo'}
                        >
                          <span className="projects-repo-push-btn__label">
                            {pushState.repoProgress.get(repoId) === 'pushing' ? 'Pushing...' : <><Icon name="push" /> Push</>}
                          </span>
                        </button>
                        {isExcluded && (
                          <button
                            type="button"
                            className="btn btn--xs"
                            disabled={!canUpdateMetadata({ excluded: false })}
                            onClick={() => {
                              void handleUpdateRepo(repoId, { excluded: false });
                            }}
                            title="Include this repo in scans"
                          >
                            Include
                          </button>
                        )}
                      </div>
                    )}
                  />
                )}
                overlays={isSettingsOpen ? (
                  <div className="projects-settings-overlay" role="dialog" aria-modal="true" aria-labelledby="projects-repo-settings-title">
                    <div className="projects-settings-modal">
                      <div className="projects-settings-modal__header">
                        <h4 id="projects-repo-settings-title">Repo settings</h4>
                        <button
                          type="button"
                          className="projects-settings-modal__close"
                          aria-label="Close repo settings"
                          onClick={() => setSettingsOpenFor(null)}
                        >
                          <Icon name="dismiss" />
                          </button>
                      </div>
                      <div className="repo-settings-strip">
                        <div className="repo-settings-strip__row">
                          <label className="repo-settings-strip__label">Name</label>
                          <input
                            type="text"
                            className="repo-settings-strip__input"
                            aria-label="Name"
                            value={currentEditName}
                            onChange={(e) => {
                              const name = e.currentTarget.value;
                              setEditName((prev) => ({ ...prev, [repoId]: name }));
                            }}
                          />
                          <button
                            type="button"
                            className="btn btn--xs"
                            disabled={!canUpdateMetadata({ name: currentEditName })}
                            onClick={() => void handleUpdateRepo(repoId, { name: currentEditName }).then(() =>
                              setEditName((prev) => { const next = { ...prev }; delete next[repoId]; return next; })
                            )}
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            className="btn btn--xs btn--ghost"
                            disabled={!canUpdateMetadata({ name: '' })}
                            onClick={() => void handleUpdateRepo(repoId, { name: '' }).then(() =>
                              setEditName((prev) => { const next = { ...prev }; delete next[repoId]; return next; })
                            )}
                            title="Reset to derived name"
                          >
                            Reset
                          </button>
                        </div>
                        <div className="repo-settings-strip__row">
                          <label className="repo-settings-strip__label">
                            <input
                              type="checkbox"
                              checked={isExcluded}
                              disabled={!canUpdateMetadata({ excluded: !isExcluded })}
                              onChange={(e) => void handleUpdateRepo(repoId, { excluded: e.currentTarget.checked })}
                              style={{ marginRight: '4px' }}
                            />
                            Exclude from scans
                          </label>
                        </div>
                        <div className="repo-settings-strip__row">
                          {confirmRemove === repoId ? (
                            <>
                              <span className="text-muted" style={{ fontSize: '0.85em' }}>Remove this repo from Mandible?</span>
                              <button
                                type="button"
                                className="btn btn--xs btn--danger"
                                disabled={!canRemoveProject}
                                title={!canRemoveProject ? capabilityReason : undefined}
                                onClick={() => void handleRemoveRepo(repoId)}
                              >
                                Confirm remove
                              </button>
                              <button
                                type="button"
                                className="btn btn--xs btn--ghost"
                                onClick={() => setConfirmRemove(null)}
                              >
                                Cancel
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="btn btn--xs btn--danger-outline"
                              disabled={!canRemoveProject}
                              title={!canRemoveProject ? capabilityReason : undefined}
                              onClick={() => setConfirmRemove(repoId)}
                            >
                              Remove repo
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                ) : undefined}
              >
                  <div className="projects-detail__controls">
                    <input
                      type="search"
                      className="repo-card__filter"
                      placeholder="Filter branches..."
                      value={perRepoFilters[repoId] ?? ''}
                      onChange={(event) => {
                        const filter = event.currentTarget.value;
                        setPerRepoFilters((prev) => ({
                          ...prev,
                          [repoId]: filter,
                        }));
                      }
                      }
                    />
                    <NativeSelect
                      className="repo-card__sort"
                      value={sortKey}
                      onChange={(event) => {
                        const sort = event.currentTarget.value as BranchSortKey;
                        setPerRepoSorts((prev) => ({
                          ...prev,
                          [repoId]: sort,
                        }));
                      }
                      }
                    >
                      <option value="recency">Recent activity</option>
                      <option value="name">Branch name</option>
                      <option value="ahead">Ahead/behind</option>
                    </NativeSelect>
                  </div>
                  {(() => {
                    const activeBranch = selectedBranch;
                    const branchName = activeBranch ? getBranchName(activeBranch) : '';
                    const commitsKey = branchName ? commitKey(repoId, branchName) : '';
                    const commitPage = commitsKey ? commitPages[commitsKey] : undefined;
                    const loadState = commitsKey ? commitLoadState[commitsKey] : undefined;
                    const selectedCommitHash = commitsKey ? selectedCommits[commitsKey] : undefined;
                    const selectedCommit =
                      commitPage?.commits.find((commit) => commit.hash === selectedCommitHash) ??
                      (explicitBranch && params.commit && selectedCommitHash === params.commit ? null : commitPage?.commits[0]) ??
                      null;
                                  const compareValue = compareFrom ? `${compareFrom}..${compareTo ?? ''}` : null;
                                  const canReadCommits = Boolean(branchName) && canPerformOperation(
                                      instance,
                                      'GET',
                                      `${repoOperationPath}/branches/${encodeURIComponent(branchName)}/commits`,
                                    );

                                    const writeCompare = (from: string | null, to: string | null, mode: BranchCompareMode = compareMode) => {
                                      if (!canCompare && (from !== null || to !== null)) return;
                      setCompareFrom(from);
                      setCompareTo(to);
                      setCompareMode(mode);
                      updateProjectsRoute({
                        repo: repoId,
                        branch: branchName || null,
                        compare: from ? `${from}..${to ?? ''}` : null,
                        mode: from ? mode : null,
                      });
                    };

                    const selectBranch = (nextBranchName: string) => {
                      setSelectedBranches((prev) => ({ ...prev, [repoId]: nextBranchName }));
                      updateProjectsRoute({ repo: repoId, branch: nextBranchName, commit: null });
                    };

                    const selectCommit = (commit: RepoCommit) => {
                      setSelectedCommits((prev) => ({
                        ...prev,
                        [commitKey(repoId, branchName)]: commit.hash,
                      }));
                      updateProjectsRoute({ repo: repoId, branch: branchName, commit: commit.hash });
                    };

                    const addCommitToCompare = (commit: RepoCommit) => {
                      if (!compareFrom || (compareFrom && compareTo)) {
                        writeCompare(commit.hash, null);
                        return;
                      }
                      if (compareFrom !== commit.hash) {
                        writeCompare(compareFrom, commit.hash);
                      }
                    };

                    return (
                      <div className="projects-project-browser">
                        <aside className="projects-branch-browser" aria-label="Branches">
                          {branches.length === 0 ? (
                            <div className="empty-state">
                              {hasActiveFilters || perRepoFilters[repoId]
                                ? 'No branches match this filter.'
                                : 'No branches reported yet.'}
                            </div>
                          ) : (
                            branches.map((branch) => {
                              const name = getBranchName(branch);
                              const selected = name === branchName;
                              const status = getBranchStatus(branch);
                              return (
                                <button
                                  key={`${repoId}:branch:${name}`}
                                  type="button"
                                  className={`projects-branch-button${selected ? ' projects-branch-button--active' : ''}`}
                                  onClick={() => selectBranch(name)}
                                >
                                  <StatusIndicator entry={STATES.branch[status]} display="icon" />
                                  <span className="projects-branch-button__main">
                                    <span className="projects-branch-button__name">{name}</span>
                                    <span className="projects-branch-button__meta">
                                      {isProtectedBranch(branch) ? 'protected' : `+${branch.ahead_default ?? 0} / -${branch.behind_default ?? 0}`}
                                      {isDirty(branch) ? ' dirty' : ''}
                                    </span>
                                  </span>
                                </button>
                              );
                            })
                          )}
                        </aside>
                        <section className="projects-commit-browser" aria-label="Commits">
                          {activeBranch ? (
                            <>
                              <div className="projects-commit-toolbar">
                                <div>
                                  <h4>{branchName}</h4>
                                  <span className="text-muted">
                                    {!canReadCommits
                                      ? capabilityReason
                                      : commitPage
                                        ? `${commitPage.total} commits`
                                      : loadState?.loading
                                        ? 'Loading commits'
                                        : 'No commit history loaded'}
                                  </span>
                                </div>
                                <div className="projects-commit-toolbar__actions">
                                  <button
                                    type="button"
                                    className="btn btn--xs"
                                    disabled={!canCompare}
                                    title={!canCompare ? capabilityReason : undefined}
                                    onClick={() => writeCompare(defaultBranch as string, branchName, 'merge-base')}
                                  >
                                    Branch point
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn--xs btn--ghost"
                                    disabled={!canCompare}
                                    title={!canCompare ? capabilityReason : undefined}
                                    onClick={() => writeCompare(defaultBranch as string, branchName, 'pair')}
                                  >
                                    vs {defaultBranch}
                                  </button>
                                </div>
                              </div>
                              <div className="projects-compare-tray" aria-label="Compare tray">
                                <div className="projects-compare-tray__endpoints">
                                  <span>{compareFrom ? compareFrom.slice(0, 12) : 'Select first commit'}</span>
                                  <span aria-hidden="true">..</span>
                                  <span>{compareTo ? compareTo.slice(0, 12) : 'Select second commit'}</span>
                                </div>
                                <div className="projects-compare-tray__actions">
                                  <NativeSelect
                                    className="projects-compare-tray__mode"
                                    value={compareMode}
                                    disabled={!canCompare}
                                    title={!canCompare ? capabilityReason : undefined}
                                    onChange={(event) => writeCompare(compareFrom, compareTo, event.currentTarget.value as BranchCompareMode)}
                                  >
                                    <option value="merge-base">Merge base</option>
                                    <option value="pair">Range</option>
                                  </NativeSelect>
                                  <button
                                    type="button"
                                    className="btn btn--xs btn--ghost"
                                    disabled={!canCompare || !compareFrom || !compareTo}
                                    title={!canCompare ? capabilityReason : undefined}
                                    onClick={() => writeCompare(compareTo, compareFrom)}
                                  >
                                    Swap
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn--xs btn--ghost"
                                    disabled={!compareValue}
                                    onClick={() => writeCompare(null, null)}
                                  >
                                    Clear
                                  </button>
                                </div>
                              </div>
                              {!canReadCommits ? (
                                <div className="empty-state" role="status">
                                  Commit history is {capabilityReason.toLowerCase()}
                                </div>
                              ) : loadState?.error ? (
                                <DetailPaneNotice severity="error" title="Commits could not be loaded">{loadState.error}</DetailPaneNotice>
                              ) : loadState?.loading && !commitPage ? (
                                <div className="empty-state">Loading commits...</div>
                              ) : (
                                <div className="projects-commit-layout">
                                  <div className="projects-commit-list" role="list" aria-label={`${branchName} commits`}>
                                    {(commitPage?.commits ?? []).map((commit) => {
                                      const selected = selectedCommit?.hash === commit.hash;
                                      return (
                                        <button
                                          key={commit.hash}
                                          type="button"
                                          className={`projects-commit-row projects-commit-row--${commit.classification}${selected ? ' projects-commit-row--active' : ''}`}
                                          onClick={() => selectCommit(commit)}
                                        >
                                          <span className="projects-commit-row__marker" aria-hidden="true" />
                                          <span className="projects-commit-row__main">
                                            <span className="projects-commit-row__message">{commit.message || commit.short_hash}</span>
                                            <span className="projects-commit-row__meta">
                                              {commit.short_hash} · {commit.author} · {formatRelativeTime(commit.date, { empty: '\u2014' })}
                                            </span>
                                          </span>
                                          <span className="projects-commit-row__class">{classificationLabel(commit)}</span>
                                        </button>
                                      );
                                    })}
                                  </div>
                                  <div className="projects-commit-detail">
                                    {selectedCommit ? (
                                      <>
                                        <div className="projects-commit-detail__header">
                                          <div>
                                            <h4>{selectedCommit.message || selectedCommit.short_hash}</h4>
                                            <span className="text-muted">
                                              {selectedCommit.hash} · {selectedCommit.author} · {selectedCommit.date}
                                            </span>
                                          </div>
                                          <div className="projects-commit-detail__actions">
                                            <button
                                              type="button"
                                              className="btn btn--xs"
                                              disabled={!canCompare}
                                              title={!canCompare ? capabilityReason : undefined}
                                              onClick={() => addCommitToCompare(selectedCommit)}
                                            >
                                              Add to compare
                                            </button>
                                            <button
                                              type="button"
                                              className="btn btn--xs btn--ghost"
                                              disabled={!canCompare || selectedCommit.parents.length === 0}
                                              title={!canCompare ? capabilityReason : undefined}
                                              onClick={() => {
                                                const parent = selectedCommit.parents[0];
                                                if (parent) writeCompare(parent, selectedCommit.hash, 'pair');
                                              }}
                                            >
                                              Diff parent
                                            </button>
                                          </div>
                                        </div>
                                        <dl className="projects-commit-detail__facts">
                                          <div>
                                            <dt>Class</dt>
                                            <dd>{classificationLabel(selectedCommit)}</dd>
                                          </div>
                                          <div>
                                            <dt>Parents</dt>
                                            <dd>{selectedCommit.parents.length || 0}</dd>
                                          </div>
                                        </dl>
                                      </>
                                    ) : (
                                      <div className="empty-state">Select a commit.</div>
                                    )}
                                  </div>
                                </div>
                              )}
                              <section className="projects-compare-output" aria-label="Compare result">
                                <div className="projects-compare-output__header">
                                  <h4>Compare</h4>
                                  {canCompare && compareResult ? <span className="text-muted">{`${compareResult.from.slice(0, 7)}..${compareResult.to.slice(0, 7)}`}</span> : null}
                                </div>
                                {!canCompare && compareFrom && compareTo ? (
                                  <div className="empty-state" role="status">
                                    Compare results are {capabilityReason.toLowerCase()}
                                  </div>
                                ) : compareLoading ? (
                                  <div className="empty-state">Loading diff...</div>
                                ) : compareError ? (
                                  <DetailPaneNotice severity="error" title="Comparison could not be loaded">{compareError}</DetailPaneNotice>
                                ) : compareResult && selectedRepo ? (
                                  <ChangeList
                                    files={compareResult.files}
                                    scope={`projects:${selectedRepo.repoId}`}
                                    revision={`${compareResult.comparison.merge_base_sha}:${compareResult.comparison.head_sha}`}
                                    ariaLabel="Projects compare diff"
                                    loadFile={(file, _index, signal) => getRepoDiffFile(selectedRepo.repoId, compareResult.comparison, file, signal)}
                                  />
                                ) : (
                                  <div className="empty-state">Select two commits or a branch compare action.</div>
                                )}
                              </section>
                            </>
                          ) : (
                            <div className="empty-state">{explicitBranch ? `Branch unavailable: ${params.branch}` : 'Select a branch to browse commits.'}</div>
                          )}
                        </section>
                      </div>
                    );
                  })()}
              </DetailPaneShell>
            );
          })()}
        </section>
      </div>
    </div>
  );
}
