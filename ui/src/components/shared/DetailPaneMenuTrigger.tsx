import type { Ref, HTMLAttributes } from 'react';
import { Icon } from '../icons/Icon';
import { DetailPaneIconAction } from './DetailPaneIconAction';

type DetailPaneMenuTriggerProps = {
  buttonRef?: Ref<HTMLButtonElement>;
  label: string;
  title?: string;
  expanded: boolean;
  onClick: NonNullable<HTMLAttributes<HTMLButtonElement>['onClick']>;
};

export function DetailPaneMenuTrigger({
  buttonRef,
  label,
  title = label,
  expanded,
  onClick,
}: DetailPaneMenuTriggerProps): JSX.Element {
  return <DetailPaneIconAction ref={buttonRef} label={label} tip={title}
    aria-haspopup="menu" aria-expanded={expanded} onClick={onClick}><Icon name="more" /></DetailPaneIconAction>;
}
