import { StatusIndicator } from '@window-shell/react/indicators';
import { type ReactNode, useRef, useState } from 'react';

import type { InstanceInfo } from '../../api';
import { Icon } from '../../components/icons/Icon';
import { CommandMenuItems } from '../../components/shared/CommandMenuItems';
import { DetailPaneHeader } from '../../components/shared/DetailPaneHeader';
import { DetailPaneIconAction } from '../../components/shared/DetailPaneIconAction';
import { DetailPaneMenuTrigger } from '../../components/shared/DetailPaneMenuTrigger';
import { SidebarItemBadge } from '../../components/shared/SidebarItemRow';
import { relabel, STATES } from '../../components/shared/status';
import { useAnchoredMenu } from '../../hooks/useAnchoredMenu';
import { projectCommands, type ProjectDialogKind } from './projects-commands';
import { repoTitle, unpushedCount, type Repo, type RepoBranch, type RepoPushState } from './projects-model';
import type { ProjectsActions } from './projects-state';

const PUSH_STATES = {
  pushing: relabel(STATES.step.running, 'Pushing'),
  done: relabel(STATES.step.done, 'Push complete'),
  error: relabel(STATES.step.failed, 'Push failed'),
} as const;

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** A project's compact header: its title, Push with the count of commits it will send, and the project menu. */
export function ProjectHeader({ repo, branches, push, actions, instance, onDialog, onSelect, metadata }: {
  repo: Repo;
  branches: readonly RepoBranch[];
  push: RepoPushState;
  actions: ProjectsActions;
  instance: InstanceInfo | null;
  onDialog(dialog: ProjectDialogKind): void;
  /** Selects the project overview from the title; absent where the overview is already shown. */
  onSelect?(): void;
  metadata?: ReactNode;
}): JSX.Element {
  const title = repoTitle(repo);
  const commands = projectCommands({
    repo, instance, actions,
    rename: () => onDialog('rename'),
    remove: () => onDialog('remove'),
  });
  const progress = push.repoProgress.get(repo.id);
  const pushDisabled = !commands.push.enabled || push.active || progress === 'pushing';
  const counts = branches.map(unpushedCount).filter((count) => count > 0);
  const commits = counts.reduce((sum, count) => sum + count, 0);
  const pushTip = commits > 0 ? `Push ${title}: ${plural(commits, 'commit')} on ${plural(counts.length, 'branch')}` : `Push ${title}`;
  return (
    <DetailPaneHeader
      variant="compact"
      title={onSelect ? (
        <button type="button" className="projects-header__title" onClick={onSelect}>{title}</button>
      ) : title}
      titleTooltip={title}
      menuLabel="Project actions"
      menu={<ProjectMenu commands={[commands.rename, commands.exclude, commands.rescan, commands.remove]} />}
      metadata={(
        <>
          {metadata}
          {progress ? <StatusIndicator entry={PUSH_STATES[progress]} display="icon" /> : null}
        </>
      )}
      actionsLabel="Project push"
      actions={(
        <>
          <DetailPaneIconAction
            label={`Push ${title}`}
            tip={commands.push.enabled ? pushTip : commands.push.reason}
            disabled={pushDisabled}
            onClick={commands.push.run}
          >
            <Icon name="push" />
          </DetailPaneIconAction>
          {commits > 0 ? <SidebarItemBadge ariaLabel={plural(commits, 'unpushed commit')}>{commits}</SidebarItemBadge> : null}
        </>
      )}
    />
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
