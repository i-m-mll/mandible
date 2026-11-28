import { type ReactNode, forwardRef, type ButtonHTMLAttributes } from 'react';

type ContextualActionProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'type'> & {
  children: ReactNode;
  className?: string;
  presentation?: 'bare' | 'compact';
  type?: 'button' | 'submit' | 'reset';
};

/** A bare icon action whose visibility is controlled by a contextual action owner/group. */
export const ContextualAction = forwardRef<HTMLButtonElement, ContextualActionProps>(function ContextualAction({
  children,
  className,
  presentation = 'bare',
  type = 'button',
  ...buttonProps
}, ref): JSX.Element {
  return (
    <button
      {...buttonProps}
      ref={ref}
      type={type}
      className={`contextual-action${presentation === 'compact' ? ' contextual-action--compact' : ''}${className ? ` ${className}` : ''}`}
    >
      {children}
    </button>
  );
});
