import { DetailPaneIconAction } from '../../components/shared/DetailPaneIconAction';
import { DetailPaneNotice } from '../../components/shared/DetailPaneNotice';
import { Icon } from '../../components/icons/Icon';

/**
 * Issue 60e5e03 — a listed branch whose protection is not confirmed in this repository: merges into it wait for
 * approval, and Protect Branch protects it here. Without `onProtect` (a branch no checkout of the project holds) the
 * notice has no action.
 */
export function NotInEffectNotice({ branch, disabled = false, onProtect }: {
  branch: string;
  disabled?: boolean;
  onProtect?(): void;
}): JSX.Element {
  return (
    <DetailPaneNotice
      severity="warning"
      density="compact"
      placement="inline"
      actions={onProtect ? (
        <DetailPaneIconAction label={`Protect ${branch}`} tip="Protect branch" disabled={disabled} onClick={onProtect}>
          <Icon name="identitySeal" />
        </DetailPaneIconAction>
      ) : undefined}
    >
      Not in effect
    </DetailPaneNotice>
  );
}
