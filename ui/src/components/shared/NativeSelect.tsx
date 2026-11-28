import { forwardRef, type SelectHTMLAttributes } from 'react';
import { Icon } from '../icons/Icon';
import './NativeSelect.css';

type NativeSelectProps = SelectHTMLAttributes<HTMLSelectElement>;

export const NativeSelect = forwardRef<HTMLSelectElement, NativeSelectProps>(function NativeSelect(
  { className, children, ...props },
  ref,
): JSX.Element {
  const showIndicator = !props.multiple && (!props.size || Number(props.size) <= 1);
  return (
    <span className={['native-select', className].filter(Boolean).join(' ')} data-disabled={props.disabled || undefined}>
      <select {...props} ref={ref} className={className}>{children}</select>
      {showIndicator ? <Icon name="selectIndicator" className="native-select__indicator" /> : null}
    </span>
  );
});
