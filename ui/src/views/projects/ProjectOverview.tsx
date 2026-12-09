import { StatusIndicator } from '@window-shell/react/indicators';
import { type ReactNode, useId, useMemo, useState } from 'react';

import { getProtectedBranches, setProtectedBranches, type BranchProtection, type InstanceInfo, type RepoAuditEntry } from '../../api';
import { Icon } from '../../components/icons/Icon';
import { appTip } from '../../components/shared/AppHoverTips';
import { ContextualAction } from '../../components/shared/ContextualAction';
import { DetailPaneIconAction } from '../../components/shared/DetailPaneIconAction';
import { DetailPaneModal } from '../../components/shared/DetailPaneModal';
import { DetailPaneNotice } from '../../components/shared/DetailPaneNotice';
import { DetailPaneShell } from '../../components/shared/DetailPaneShell';
import { GroupedReferenceList, ReferenceRow } from '../../components/shared/GroupedReferenceList';
import { requestState, issueState } from '../../components/shared/status';
import { formatRelativeTime } from '../../lib/format';
import { BRANCH_DECLARATION, fieldValueLabel } from '../../types/entity-metadata';
import { auditEntryLabel, type BranchAuditState, useBranchAudit } from './useBranchAudit';
import { ProjectHeader } from './ProjectHeader';
import { ProtectedBranchesDialog } from './ProtectedBranchesDialog';
import type { ProjectDialogKind } from './projects-commands';
import type { BranchLinks } from './projects-links';
import {
  BRANCH_STATUSES, branchActivity, branchStatus, repoTitle, unpushedCount,
  type ProjectsActionResult, type Repo, type RepoBranch, type RepoPushState,
} from './projects-model';
import type { ProjectsActions } from './projects-state';
import { NotInEffectNotice } from './NotInEffectNotice';
import type { RepoProtection } from './useRepoProtection';

export type ProjectOverviewProps = {
  repo: Repo;
  branches: readonly RepoBranch[];
  /** The repository's links, by branch name; a branch without work units is absent. */
  links: ReadonlyMap<string, BranchLinks>;
  /** Each shown repository's branch protection. */
  protection: RepoProtection;
  push: RepoPushState;
  actions: ProjectsActions;
  instance: InstanceInfo | null;
  /** Advances after each completed scan: reads made under an older generation are stale. */
  scanGeneration: number;
  /** Another registered project has the same title, so the header shows this one's path. */
  titleShared: boolean;
  /** The open project dialog, which the sidebar's heading menu can also open. */
  dialog: ProjectDialogKind | null;
  onDialog(dialog: ProjectDialogKind | null): void;
};

const STATUS_FIELD = BRANCH_DECLARATION.fields.find((field) => field.key === 'status')!;

export function ProjectOverview(props: ProjectOverviewProps): JSX.Element {
  const { repo, push, actions, instance, scanGeneration } = props;
  const title = repoTitle(repo);
  const audit = useBranchAudit({ repoId: repo.id, instance, scanGeneration, rescan: actions.rescan });
  const [bulk, setBulk] = useState<readonly RepoAuditEntry[] | null>(null);
  const { dialog, onDialog } = props;

  return (
    <DetailPaneShell
      as="div"
      variant="compact"
      headerPlacement="frame"
      className="projects-overview"
      header={(
        <ProjectHeader
          repo={repo}
          branches={props.branches}
          push={push}
          actions={actions}
          instance={instance}
          onDialog={onDialog}
          metadata={(
            <>
              {props.titleShared ? <span className="projects-overview__path">{repo.root}</span> : null}
              {repo.excluded ? <span className="projects-overview__marker" {...appTip('Excluded from scans')}>Excluded</span> : null}
            </>
          )}
        />
      )}
      notice={<AuditNotice audit={audit} />}
      overlays={(
        <>
          {dialog === 'protect' ? (
            <ProtectedBranchesDialog repo={repo} branches={props.branches} onClose={() => onDialog(null)} onSaved={() => props.protection.refresh(repo.id)} />
          ) : dialog ? (
            <ProjectDialogModal
              key={dialog}
              kind={dialog}
              title={title}
              onClose={() => onDialog(null)}
              onRename={(name) => (name === title ? Promise.resolve({ ok: true as const }) : actions.updateRepo(repo.id, { name }))}
              onRemove={() => actions.removeRepo(repo.id)}
            />
          ) : null}
          {bulk ? (
            <TrashAllModal
              entries={bulk}
              onClose={() => setBulk(null)}
              onConfirm={() => {
                audit.trashAll(bulk);
                setBulk(null);
              }}
            />
          ) : null}
        </>
      )}
    >
      <ProjectBranches {...props} audit={audit} onTrashAll={setBulk} />
    </DetailPaneShell>
  );
}

function AuditNotice({ audit }: { audit: BranchAuditState }): JSX.Element | null {
  const { notice } = audit;
  const dismiss = (
    <DetailPaneIconAction label="Dismiss" onClick={audit.dismiss}><Icon name="dismiss" /></DetailPaneIconAction>
  );
  if (notice?.kind === 'trashed') {
    return (
      <DetailPaneNotice
        severity="success"
        density="compact"
        source="projects:trash"
        actions={(
          <>
            <DetailPaneIconAction label={`Restore ${notice.label}`} tip="Restore" disabled={audit.acting}
              onClick={() => audit.restore(notice.entryId, notice.label)}>
              <Icon name="restore" />
            </DetailPaneIconAction>
            {dismiss}
          </>
        )}
      >
        {notice.worktreeRemoved ? `Moved ${notice.label} and its worktree to the trash` : `Moved ${notice.label} to the trash`}
      </DetailPaneNotice>
    );
  }
  if (notice?.kind === 'trashed-all') {
    return (
      <DetailPaneNotice severity="success" density="compact" source="projects:trash" actions={dismiss}>
        {`Moved ${notice.count} branches to the trash`}
      </DetailPaneNotice>
    );
  }
  if (notice?.kind === 'error') {
    return <DetailPaneNotice severity="error" density="compact" source="projects:trash" actions={dismiss}>{notice.text}</DetailPaneNotice>;
  }
  if (audit.loadError) {
    return <DetailPaneNotice severity="error" density="compact" source="projects:audit">{`Branch audit could not be read: ${audit.loadError}`}</DetailPaneNotice>;
  }
  if (audit.audit && !audit.audit.worktree_inventory_known) {
    return <DetailPaneNotice severity="warning" density="compact" source="projects:audit">Worktree inventory unknown</DetailPaneNotice>;
  }
  return null;
}

function TrashAllModal({ entries, onClose, onConfirm }: {
  entries: readonly RepoAuditEntry[];
  onClose(): void;
  onConfirm(): void;
}): JSX.Element {
  const titleId = useId();
  return (
    <DetailPaneModal
      open
      onClose={onClose}
      titleId={titleId}
      title={`Move ${entries.length} branches to the trash`}
      closeLabel="Close trash"
      panelClassName="projects-overview__dialog"
    >
      <div className="projects-overview__dialog-form">
        <div className="projects-overview__dialog-list">
          {entries.map((entry) => (
            <ReferenceRow
              key={auditEntryLabel(entry)}
              reference={<span className="projects-overview__branch-name">{auditEntryLabel(entry)}</span>}
            />
          ))}
        </div>
        <div className="projects-overview__dialog-actions">
          <button type="button" className="btn btn--xs btn--ghost" onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn--xs btn--danger" autoFocus onClick={onConfirm}>Move to trash</button>
        </div>
      </div>
    </DetailPaneModal>
  );
}

function ProjectDialogModal({ kind, title, onClose, onRename, onRemove }: {
  kind: Exclude<ProjectDialogKind, 'protect'>;
  title: string;
  onClose(): void;
  onRename(name: string): Promise<ProjectsActionResult>;
  onRemove(): Promise<ProjectsActionResult>;
}): JSX.Element {
  const titleId = useId();
  const rename = kind === 'rename';
  const [value, setValue] = useState(title);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const name = value.trim();
  const settle = async (run: () => Promise<ProjectsActionResult>) => {
    setBusy(true);
    const result = await run();
    setBusy(false);
    if (result.ok) onClose();
    else setError(result.error);
  };
  return (
    <DetailPaneModal
      open
      onClose={onClose}
      titleId={titleId}
      title={rename ? 'Rename project' : `Remove ${title}`}
      closeLabel={rename ? 'Close rename' : 'Close remove'}
      panelClassName="projects-overview__dialog"
    >
      <form
        className="projects-overview__dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (rename) {
            if (name) void settle(() => onRename(name));
          } else void settle(onRemove);
        }}
      >
        {rename ? (
          <input
            className="projects-overview__dialog-input"
            aria-label="Project name"
            autoFocus
            value={value}
            disabled={busy}
            onChange={(event) => { setValue(event.target.value); setError(null); }}
          />
        ) : null}
        {error ? <DetailPaneNotice severity="error" density="compact" placement="inline">{error}</DetailPaneNotice> : null}
        <div className="projects-overview__dialog-actions">
          <button type="button" className="btn btn--xs btn--ghost" disabled={busy} onClick={onClose}>Cancel</button>
          <button
            type="submit"
            className={rename ? 'btn btn--xs' : 'btn btn--xs btn--danger'}
            autoFocus={!rename}
            disabled={busy || (rename && !name)}
          >
            {rename ? 'Rename' : 'Remove'}
          </button>
        </div>
      </form>
    </DetailPaneModal>
  );
}

/**
 * The project's branches, grouped by the sidebar's Status field, protected first, then the most recently active;
 * branches the audit marks safe to remove leave their status group for a last one, followed by detached worktrees.
 */
function ProjectBranches({ repo, branches, links, protection, actions, audit, onTrashAll }: ProjectOverviewProps & {
  audit: BranchAuditState;
  onTrashAll(entries: readonly RepoAuditEntry[]): void;
}): JSX.Element {
  const groups = useMemo(() => {
    const entries = audit.audit?.entries ?? [];
    const byBranch = new Map(entries.filter((entry) => entry.kind === 'branch' && entry.branch).map((entry) => [entry.branch!, entry]));
    const gated = (branch: RepoBranch) => Number(protection.of(repo.id, branch.branch) !== undefined);
    const ordered = [...branches].sort((left, right) => gated(right) - gated(left) || branchActivity(right) - branchActivity(left));
    const removable = (branch: RepoBranch) => byBranch.get(branch.branch)?.classification === 'safe_candidate';
    const row = (branch: RepoBranch) => {
      const entry = byBranch.get(branch.branch);
      return (
        <BranchReference
          key={branch.branch}
          repo={repo}
          branch={branch}
          links={links.get(branch.branch) ?? null}
          protection={protection.of(repo.id, branch.branch)}
          onProtected={() => protection.refresh(repo.id)}
          action={entry ? <TrashAction entry={entry} audit={audit} /> : undefined}
          onSelect={() => actions.selectBranch(repo.id, branch.branch)}
        />
      );
    };
    const safe = ordered.filter(removable);
    const safeEntries = safe.map((branch) => byBranch.get(branch.branch)!).filter((entry) => audit.availability(entry).enabled);
    const detached = entries.filter((entry) => entry.kind === 'detached_worktree');
    return [
      ...BRANCH_STATUSES.map((status) => ({
        key: status,
        title: fieldValueLabel(STATUS_FIELD, status),
        rows: ordered.filter((branch) => !removable(branch) && branchStatus(branch) === status).map(row),
      })),
      {
        key: 'safe',
        title: 'Safe to remove',
        actions: safeEntries.length >= 2 ? (
          <span className="contextual-action-group contextual-action-group--persistent">
            <ContextualAction aria-label="Move all safe branches to the trash" {...appTip('Move all to the trash')}
              disabled={audit.acting} onClick={() => onTrashAll(safeEntries)}>
              <Icon name="trash" size={14} />
            </ContextualAction>
          </span>
        ) : undefined,
        rows: safe.map(row),
      },
      {
        key: 'detached',
        title: 'Detached worktrees',
        rows: detached.map((entry) => (
          <ReferenceRow
            key={auditEntryLabel(entry)}
            className="projects-overview__branch projects-overview__branch--static"
            reference={<span className="projects-overview__branch-name" {...appTip(auditEntryLabel(entry))}>{auditEntryLabel(entry)}</span>}
            actions={<TrashAction entry={entry} audit={audit} />}
          />
        )),
      },
    ];
  }, [actions, audit, branches, links, repo]);
  return <GroupedReferenceList groups={groups} />;
}

function TrashAction({ entry, audit }: { entry: RepoAuditEntry; audit: BranchAuditState }): JSX.Element | null {
  const availability = audit.availability(entry);
  const label = `Move ${auditEntryLabel(entry)} to the trash`;
  return (
    <ContextualAction
      aria-label={label}
      aria-disabled={!availability.enabled || audit.acting || undefined}
      {...appTip(availability.enabled ? 'Move to the trash' : availability.reason)}
      onClick={(event) => {
        event.stopPropagation();
        if (availability.enabled && !audit.acting) audit.trash(entry);
      }}
    >
      <Icon name="trash" size={14} />
    </ContextualAction>
  );
}

function BranchReference({ repo, branch, links, protection, onProtected, action, onSelect }: {
  repo: Repo;
  branch: RepoBranch;
  links: BranchLinks | null;
  protection: BranchProtection | undefined;
  onProtected(): void;
  action?: ReactNode;
  onSelect(): void;
}): JSX.Element {
  const [protecting, setProtecting] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  // Protect Branch: one signed change of the project's listed set with this branch, read from this repository.
  const protect = async () => {
    setProtecting({ busy: true, error: null });
    try {
      const { branches: listed } = await getProtectedBranches(repo.id, repo.root);
      await setProtectedBranches(repo.id, [...new Set([...listed, branch.branch])].sort(), repo.root);
      setProtecting({ busy: false, error: null });
      onProtected();
    } catch (cause) {
      setProtecting({ busy: false, error: cause instanceof Error ? cause.message : String(cause) });
    }
  };
  const issue = links?.issues[0];
  const pending = links?.requests.filter((request) => request.status === 'pending') ?? [];
  const unpushed = unpushedCount(branch);
  const defaultName = repo.default_branch || branch.default_branch;
  const divergence = `${branch.ahead_default} ahead of and ${branch.behind_default} behind ${defaultName}`;
  const activity = branchActivity(branch);
  return (
    <ReferenceRow
      className="projects-overview__branch"
      onClick={onSelect}
      actions={action}
      reference={(
        <button type="button" className="projects-overview__branch-name" aria-label={`Select branch ${branch.branch}`} {...appTip(branch.branch)}>
          {branch.branch}
        </button>
      )}
      detail={protection === 'not_confirmed' || protecting.error ? (
        <div onClick={(event) => event.stopPropagation()}>
          {protection === 'not_confirmed' ? (
            <NotInEffectNotice branch={branch.branch} disabled={protecting.busy} onProtect={() => void protect()} />
          ) : null}
          {protecting.error ? <DetailPaneNotice severity="error" density="compact" placement="inline">{protecting.error}</DetailPaneNotice> : null}
        </div>
      ) : undefined}
      summary={issue ? (
        <span className="projects-overview__issue" {...appTip(`${issue.display_id} ${issue.title} (${issueState(issue).label})`)}>
          {issue.title}
        </span>
      ) : undefined}
      trailing={(
        <>
          {protection === 'protected' ? (
            <span className="projects-overview__badge" aria-label="Protected" {...appTip('Protected')}>
              <Icon name="identitySeal" size={12} />
            </span>
          ) : null}
          {pending.map((request) => (
            <span key={request.id} {...appTip(`${request.title} (${requestState(request.status, request.type).label})`)}>
              <StatusIndicator entry={requestState(request.status, request.type)} display="icon" />
            </span>
          ))}
          {branch.ahead_default > 0 || branch.behind_default > 0 ? (
            <span className="projects-overview__badge" aria-label={divergence} {...appTip(divergence)}>
              +{branch.ahead_default} −{branch.behind_default}
            </span>
          ) : null}
          {unpushed > 0 ? (
            <span className="projects-overview__badge" aria-label={`${unpushed} unpushed`} {...appTip(`${unpushed} unpushed`)}>
              ↑{unpushed}
            </span>
          ) : null}
          {activity ? (
            <time className="projects-overview__badge" dateTime={new Date(activity).toISOString()} {...appTip(new Date(activity).toLocaleString())}>
              {formatRelativeTime(activity)}
            </time>
          ) : null}
        </>
      )}
    />
  );
}
