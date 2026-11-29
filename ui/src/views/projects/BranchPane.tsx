import type { InstanceInfo } from '../../api';
import { DetailPaneHeader } from '../../components/shared/DetailPaneHeader';
import { DetailPaneShell } from '../../components/shared/DetailPaneShell';
import type { BranchLinks } from './projects-links';
import { repoTitle, type Repo, type RepoBranch } from './projects-model';
import type { BranchSelection, CompareBase, ProjectsActions } from './projects-state';

export type BranchPaneProps = {
  repo: Repo;
  branch: RepoBranch;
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

export function BranchPane({ repo, branch }: BranchPaneProps): JSX.Element {
  const title = `${repoTitle(repo)} / ${branch.branch}`;
  return (
    <DetailPaneShell
      as="div"
      variant="compact"
      headerPlacement="frame"
      className="projects-branch"
      header={<DetailPaneHeader variant="compact" title={title} titleTooltip={title} />}
    >
      {null}
    </DetailPaneShell>
  );
}
