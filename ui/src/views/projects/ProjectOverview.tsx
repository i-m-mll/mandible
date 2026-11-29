import type { InstanceInfo } from '../../api';
import { DetailPaneFooter } from '../../components/shared/DetailPaneFooter';
import { DetailPaneHeader } from '../../components/shared/DetailPaneHeader';
import { DetailPaneShell } from '../../components/shared/DetailPaneShell';
import { BranchAuditPanel, useBranchAudit } from './BranchAuditPanel';
import type { BranchLinks } from './projects-links';
import { repoTitle, unavailableReason, type Repo, type RepoBranch, type RepoPushState } from './projects-model';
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
};

export function ProjectOverview({ repo, actions, instance, scanGeneration }: ProjectOverviewProps): JSX.Element {
  const title = repoTitle(repo);
  const audit = useBranchAudit({ repoId: repo.id, instance, scanGeneration, rescan: actions.rescan });
  const capability = unavailableReason(instance, false)!;
  return (
    <DetailPaneShell
      as="div"
      variant="compact"
      headerPlacement="frame"
      className="projects-overview"
      header={<DetailPaneHeader variant="compact" title={title} titleTooltip={title} />}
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
      {null}
    </DetailPaneShell>
  );
}
