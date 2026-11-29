import { StatusIndicator } from '@window-shell/react/indicators';
import { useState } from 'react';

import { canPerformOperation, getRepoCommit, type InstanceInfo } from '../../api';
import { Icon } from '../../components/icons/Icon';
import { copyText } from '../../components/shared/DetailHeaderIdentity';
import { DetailPaneEllipsisMenu, DetailPaneHeader } from '../../components/shared/DetailPaneHeader';
import { DetailPaneIconAction } from '../../components/shared/DetailPaneIconAction';
import { DetailPaneNotice } from '../../components/shared/DetailPaneNotice';
import { DetailPaneShell } from '../../components/shared/DetailPaneShell';
import { SidebarItemBadge } from '../../components/shared/SidebarItemRow';
import { STATES } from '../../components/shared/status';
import { branchFooter } from './BranchFooter';
import { ChangesColumn, ChangesPane } from './ChangesPane';
import { useKeyedRead } from './use-keyed-read';
import { CommitList } from './CommitList';
import { changesTarget, compareRequest, hasUncommittedChanges, shownFocus } from './branch-diff';
import { branchCommands } from './projects-commands';
import type { BranchLinks } from './projects-links';
import { ProjectHeader } from './ProjectHeader';
import type { ProjectDialogKind } from './projects-commands';
import { isDefaultBranch, unavailableReason, type Repo, type RepoBranch, type RepoPushState } from './projects-model';
import type { BranchSelection, CompareBase, ProjectsActions } from './projects-state';

export type BranchPaneProps = {
  repo: Repo;
  branch: RepoBranch;
  /** The repository's branches, which its Push sends. */
  branches: readonly RepoBranch[];
  push: RepoPushState;
  /** Opens a project dialog, which the project overview shows. */
  onProjectDialog(dialog: ProjectDialogKind): void;
  /** Null while the branch has no work unit, or links are not loaded. */
  links: BranchLinks | null;
  selection: BranchSelection;
  /** The project's base, wherever it was pinned from. */
  base: CompareBase | null;
  actions: ProjectsActions;
  instance: InstanceInfo | null;
  /** Advances after each completed scan: reads made under an older generation are stale. */
  scanGeneration: number;
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A branch: its commits beside the changes of the selected commit or of the whole branch, and its references. */
export function BranchPane({ repo, branch, branches, push, onProjectDialog, links, selection, base, actions, instance, scanGeneration }: BranchPaneProps): JSX.Element {
  const title = branch.branch;
  const [commitColumn, setCommitColumn] = useState<HTMLElement | null>(null);
  const isDefault = isDefaultBranch(repo, branch);
  const defaultBranch = repo.default_branch || branch.default_branch;
  const [queries, setQueries] = useState<Readonly<Record<string, string>>>({});
  const [copyFailure, setCopyFailure] = useState<string | null>(null);
  const copy = (text: string) => {
    copyText(text).then(() => setCopyFailure(null), (error: unknown) => setCopyFailure(`Copy failed: ${errorText(error)}`));
  };

  const repoPath = `/api/repos/${encodeURIComponent(repo.id)}`;
  const commitsReason = unavailableReason(instance, canPerformOperation(
    instance, 'GET', `${repoPath}/branches/${encodeURIComponent(branch.branch)}/commits`,
  ));
  const compareReason = unavailableReason(instance, canPerformOperation(instance, 'GET', `${repoPath}/compare`));
  const unavailable = commitsReason ?? compareReason;
  const canReadCommit = canPerformOperation(instance, 'GET', `${repoPath}/commits/${encodeURIComponent(base?.rev ?? branch.branch)}`);

  const baseCommit = useKeyedRead(
    base !== null && canReadCommit ? JSON.stringify([repo.id, base.rev]) : null,
    scanGeneration,
    (signal) => getRepoCommit(repo.id, base!.rev, signal),
  );
  const selectBase = () => {
    if (base === null) return;
    const commit = baseCommit && 'value' in baseCommit ? baseCommit.value.hash : base.rev;
    actions.selectBranch(repo.id, base.branch, { kind: 'commit', rev: commit });
  };
  const uncommitted = hasUncommittedChanges(branch);
  const focus = shownFocus(selection.focus, uncommitted);
  const target = changesTarget(focus, branch.branch, isDefault);
  const request = compareRequest(target, { branch: branch.branch, defaultBranch, base });

  const divergence = `${branch.ahead_default} ahead of and ${branch.behind_default} behind ${defaultBranch}`;
  const metadata = (
    <span className="projects-branch__metadata">
      {branch.is_dirty ? <StatusIndicator entry={STATES.branch.dirty} display="icon" /> : null}
      {!isDefault ? (
        <SidebarItemBadge tip={divergence} ariaLabel={divergence}>+{branch.ahead_default} −{branch.behind_default}</SidebarItemBadge>
      ) : null}
    </span>
  );
  const menu = (
    <DetailPaneEllipsisMenu
      groups={[branchCommands({ repoId: repo.id, branch, base, actions, copy })]}
      metadata={[
        ...branch.upstream ? [{ label: 'Upstream', value: branch.upstream }] : [],
        ...branch.worktree_path ? [{ label: 'Worktree', value: branch.worktree_path }] : [],
        ...branch.last_commit ? [{ label: 'Last commit', value: branch.last_commit.hash }] : [],
      ]}
    />
  );

  return (
    <DetailPaneShell
      as="div"
      variant="compact"
      headerPlacement="frame"
      className="projects-branch"
      bodyClassName="projects-branch__body"
      leading={{
        content: (
          <ProjectHeader repo={repo} branches={branches} push={push} actions={actions} instance={instance}
            onDialog={onProjectDialog} onSelect={() => actions.selectOverview(repo.id)} />
        ),
        edge: commitColumn,
      }}
      header={<DetailPaneHeader variant="compact" title={title} titleTooltip={title} metadata={metadata} menu={menu} />}
      notice={copyFailure ? (
        <DetailPaneNotice severity="error" density="compact" source="projects:copy"
          actions={<DetailPaneIconAction label="Dismiss" onClick={() => setCopyFailure(null)}><Icon name="dismiss" /></DetailPaneIconAction>}>
          {copyFailure}
        </DetailPaneNotice>
      ) : unavailable !== null ? (
        <DetailPaneNotice severity="info" density="compact" source="projects:history" title="History unavailable">{unavailable}</DetailPaneNotice>
      ) : undefined}
      footer={branchFooter(links)}
    >
      <div className="projects-branch__layout">
        <CommitList
          key={branch.branch}
          repoId={repo.id}
          branch={branch.branch}
          isDefault={isDefault}
          uniqueCount={branch.ahead_default}
          base={base}
          baseCommit={baseCommit && 'value' in baseCommit ? baseCommit.value : null}
          uncommitted={uncommitted}
          focus={focus}
          query={queries[branch.branch] ?? ''}
          onQueryChange={(query) => setQueries((current) => ({ ...current, [branch.branch]: query }))}
          onSelect={actions.selectFocus}
          onSetBase={(next) => (next === null ? actions.clearBase(repo.id) : actions.setBase(repo.id, next))}
          onSelectBase={selectBase}
          onCopy={copy}
          generation={scanGeneration}
          readable={commitsReason === null}
          columnRef={setCommitColumn}
        />
        <ChangesColumn>
          {compareReason === null ? (
            <ChangesPane
              repoId={repo.id}
              request={request}
              commitRev={target.kind === 'commit' && canReadCommit ? target.rev : null}
              generation={scanGeneration}
              branch={branch.branch}
              defaultBranch={defaultBranch}
              base={base}
              baseCommit={baseCommit && 'value' in baseCommit ? baseCommit.value : null}
              onSelectBase={selectBase}
              onSelectCommit={(rev) => actions.selectFocus({ kind: 'commit', rev })}
            />
          ) : null}
        </ChangesColumn>
      </div>
    </DetailPaneShell>
  );
}
