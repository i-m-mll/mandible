import { StatusIndicator } from '@window-shell/react/indicators';
import { useId, useMemo, useRef, useState } from 'react';

import type { InstanceInfo } from '../../api';
import { Icon } from '../../components/icons/Icon';
import { appTip } from '../../components/shared/AppHoverTips';
import { CommandMenuItems } from '../../components/shared/CommandMenuItems';
import { DetailPaneFooter } from '../../components/shared/DetailPaneFooter';
import { DetailPaneHeader } from '../../components/shared/DetailPaneHeader';
import { DetailPaneIconAction } from '../../components/shared/DetailPaneIconAction';
import { DetailPaneMenuTrigger } from '../../components/shared/DetailPaneMenuTrigger';
import { DetailPaneModal } from '../../components/shared/DetailPaneModal';
import { DetailPaneNotice } from '../../components/shared/DetailPaneNotice';
import { DetailPaneShell } from '../../components/shared/DetailPaneShell';
import { GroupedReferenceList, ReferenceRow } from '../../components/shared/GroupedReferenceList';
import { authState, issueState, relabel, STATES } from '../../components/shared/status';
import { useAnchoredMenu } from '../../hooks/useAnchoredMenu';
import { formatRelativeTime } from '../../lib/format';
import { BRANCH_DECLARATION, fieldValueLabel } from '../../types/entity-metadata';
import { BranchAuditPanel, useBranchAudit } from './BranchAuditPanel';
import { projectCommands } from './projects-commands';
import type { BranchLinks } from './projects-links';
import {
  BRANCH_STATUSES, branchActivity, branchStatus, isProtectedBranch, repoTitle, unavailableReason, unpushedCount,
  type Repo, type RepoBranch, type RepoPushState,
} from './projects-model';
import type { ProjectsActions } from './projects-state';

export type ProjectOverviewProps = {
  repo: Repo;
  branches: readonly RepoBranch[];
  /** The repository's links, by branch name; a branch without work units is absent. */
  links: ReadonlyMap<string, BranchLinks>;
  push: RepoPushState;
  actions: ProjectsActions;
  instance: InstanceInfo | null;
  /** Advances after each completed scan: reads made under an older generation are stale. */
  scanGeneration: number;
  /** Another registered project has the same title, so the header shows this one's path. */
  titleShared: boolean;
};

type ProjectDialog = { kind: 'rename'; name: string; error: string | null } | { kind: 'remove'; error: string | null };

const STATUS_FIELD = BRANCH_DECLARATION.fields.find((field) => field.key === 'status')!;

const PUSH_STATES = {
  pushing: relabel(STATES.step.running, 'Pushing'),
  done: relabel(STATES.step.done, 'Push complete'),
  error: relabel(STATES.step.failed, 'Push failed'),
} as const;

export function ProjectOverview(props: ProjectOverviewProps): JSX.Element {
  const { repo, push, actions, instance, scanGeneration } = props;
  const title = repoTitle(repo);
  const audit = useBranchAudit({ repoId: repo.id, instance, scanGeneration, rescan: actions.rescan });
  const capability = unavailableReason(instance, false)!;
  const [dialog, setDialog] = useState<ProjectDialog | null>(null);
  const [busy, setBusy] = useState(false);
  const commands = projectCommands({
    repo, instance, actions,
    rename: () => setDialog({ kind: 'rename', name: title, error: null }),
    remove: () => setDialog({ kind: 'remove', error: null }),
  });
  const progress = push.repoProgress.get(repo.id);
  const pushDisabled = !commands.push.enabled || push.active || progress === 'pushing';

  const settle = async (run: () => Promise<{ ok: true } | { ok: false; error: string }>) => {
    setBusy(true);
    const result = await run();
    setBusy(false);
    if (result.ok) setDialog(null);
    else setDialog((current) => current && { ...current, error: result.error });
  };

  return (
    <DetailPaneShell
      as="div"
      variant="compact"
      headerPlacement="frame"
      className="projects-overview"
      header={(
        <DetailPaneHeader
          variant="compact"
          title={title}
          titleTooltip={title}
          menuLabel="Project actions"
          menu={<ProjectMenu commands={[commands.rename, commands.exclude, commands.rescan, commands.remove]} />}
          metadata={(
            <>
              {props.titleShared ? <span className="projects-overview__path">{repo.root}</span> : null}
              {repo.excluded ? <span className="projects-overview__marker" {...appTip('Excluded from scans')}>Excluded</span> : null}
              {progress ? <StatusIndicator entry={PUSH_STATES[progress]} display="icon" /> : null}
            </>
          )}
          actionsLabel="Project push"
          actions={(
            <DetailPaneIconAction
              label={`Push ${title}`}
              tip={commands.push.enabled ? `Push ${title}` : commands.push.reason}
              disabled={pushDisabled}
              onClick={commands.push.run}
            >
              <Icon name="push" />
            </DetailPaneIconAction>
          )}
        />
      )}
      overlays={dialog ? (
        <ProjectDialogModal
          dialog={dialog}
          title={title}
          busy={busy}
          onChange={setDialog}
          onClose={() => setDialog(null)}
          onRename={(name) => {
            if (name === title) setDialog(null);
            else void settle(() => actions.updateRepo(repo.id, { name }));
          }}
          onRemove={() => { void settle(() => actions.removeRepo(repo.id)); }}
        />
      ) : null}
      footer={{
        ariaLabel: 'Project footer',
        content: (
          <DetailPaneFooter view="projects-project" ariaLabel="Project footer" tabs={[{
            id: 'audit', label: 'Branch audit', icon: 'history',
            summary: audit.audit ? { text: String(audit.audit.entries.length) } : undefined,
            panel: (
              <BranchAuditPanel
                repoTitle={title}
                audit={audit.audit}
                loadState={audit.loadState}
                unavailableReason={audit.canAudit ? null : `Live branch audit is ${capability.toLowerCase()}`}
                capabilityReason={capability}
                instance={instance}
                confirmingKey={audit.confirmingKey}
                actingKey={audit.actingKey}
                notice={audit.notice}
                onRefresh={audit.refresh}
                onConfirm={audit.confirm}
                onCancel={audit.cancel}
                onTrash={audit.trash}
              />
            ),
          }]} />
        ),
      }}
    >
      <ProjectBranches {...props} />
    </DetailPaneShell>
  );
}

function ProjectMenu({ commands }: { commands: Parameters<typeof CommandMenuItems>[0]['commands'] }): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = () => setOpen(false);
  const style = useAnchoredMenu({ open, anchorRef: triggerRef, menuRef, onDismiss: close, placement: 'bottom-end' });
  return (
    <div className="detail-pane-header__menu">
      <DetailPaneMenuTrigger buttonRef={triggerRef} label="Project actions" expanded={open} onClick={() => setOpen((current) => !current)} />
      {open ? (
        <div ref={menuRef} className="detail-pane-menu app-anchored-menu" role="menu" popover="manual" style={style}>
          <CommandMenuItems commands={commands} onClose={close} />
        </div>
      ) : null}
    </div>
  );
}

function ProjectDialogModal({ dialog, title, busy, onChange, onClose, onRename, onRemove }: {
  dialog: ProjectDialog;
  title: string;
  busy: boolean;
  onChange(dialog: ProjectDialog): void;
  onClose(): void;
  onRename(name: string): void;
  onRemove(): void;
}): JSX.Element {
  const titleId = useId();
  const rename = dialog.kind === 'rename';
  const name = rename ? dialog.name.trim() : '';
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
            if (name) onRename(name);
          } else onRemove();
        }}
      >
        {rename ? (
          <input
            className="projects-overview__dialog-input"
            aria-label="Project name"
            autoFocus
            value={dialog.name}
            disabled={busy}
            onChange={(event) => onChange({ ...dialog, name: event.target.value, error: null })}
          />
        ) : null}
        {dialog.error ? <DetailPaneNotice severity="error" density="compact">{dialog.error}</DetailPaneNotice> : null}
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

/** The project's branches, grouped by the sidebar's Status field; protected first, then the most recently active. */
function ProjectBranches({ repo, branches, links, actions }: ProjectOverviewProps): JSX.Element {
  const groups = useMemo(() => {
    const ordered = [...branches].sort((left, right) => (
      Number(isProtectedBranch(right)) - Number(isProtectedBranch(left)) || branchActivity(right) - branchActivity(left)
    ));
    return BRANCH_STATUSES.map((status) => ({
      key: status,
      title: fieldValueLabel(STATUS_FIELD, status),
      rows: ordered.filter((branch) => branchStatus(branch) === status).map((branch) => (
        <BranchReference
          key={branch.branch}
          repo={repo}
          branch={branch}
          links={links.get(branch.branch) ?? null}
          onSelect={() => actions.selectBranch(repo.id, branch.branch)}
        />
      )),
    }));
  }, [actions, branches, links, repo]);
  return <GroupedReferenceList groups={groups} />;
}

function BranchReference({ repo, branch, links, onSelect }: {
  repo: Repo;
  branch: RepoBranch;
  links: BranchLinks | null;
  onSelect(): void;
}): JSX.Element {
  const issue = links?.issues[0];
  const pending = links?.auth_requests.filter((request) => request.status === 'pending') ?? [];
  const unpushed = unpushedCount(branch);
  const defaultName = repo.default_branch || branch.default_branch;
  const divergence = `${branch.ahead_default} ahead of and ${branch.behind_default} behind ${defaultName}`;
  const activity = branchActivity(branch);
  return (
    <ReferenceRow
      className="projects-overview__branch"
      onClick={onSelect}
      reference={(
        <button type="button" className="projects-overview__branch-name" aria-label={`Select branch ${branch.branch}`} {...appTip(branch.branch)}>
          {branch.branch}
        </button>
      )}
      summary={issue ? (
        <span className="projects-overview__issue" {...appTip(`${issue.display_id} ${issue.title} (${issueState(issue).label})`)}>
          {issue.title}
        </span>
      ) : undefined}
      trailing={(
        <>
          {pending.map((request) => (
            <span key={request.id} {...appTip(`${request.title} (${authState(request.status, request.type).label})`)}>
              <StatusIndicator entry={authState(request.status, request.type)} display="icon" />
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
