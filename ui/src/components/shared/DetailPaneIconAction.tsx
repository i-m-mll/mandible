import { forwardRef, type ReactNode, type ButtonHTMLAttributes } from 'react';
import { appTip } from './AppHoverTips';

type DetailPaneIconActionProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> & {
  label: string;
  tip?: string;
  children: ReactNode;
};

export const DetailPaneIconAction = forwardRef<HTMLButtonElement, DetailPaneIconActionProps>(
  function DetailPaneIconAction({ label, tip = label, children, className, ...props }, ref) {
    return <button {...props} ref={ref} type="button" aria-label={label} {...appTip(tip)}
      className={`detail-pane-menu-trigger${className ? ` ${className}` : ''}`}>{children}</button>;
  },
);
