import './SegmentedControl.css';

export type SegmentedControlOption<T extends string> = { value: T; label: string };

/**
 * A choice of one among a few views of the same content, as pressed buttons in one pill. The compact size fits a
 * header row beside icon controls without making it taller.
 */
export function SegmentedControl<T extends string>({ label, options, value, onChange, size = 'regular' }: {
  label: string;
  options: readonly SegmentedControlOption<T>[];
  value: T;
  onChange(value: T): void;
  size?: 'regular' | 'compact';
}) {
  return <div className={`segmented-control${size === 'compact' ? ' segmented-control--compact' : ''}`} role="group" aria-label={label}>
    {options.map(option => <button key={option.value} type="button" className="segmented-control__option"
      aria-pressed={option.value === value} onClick={() => onChange(option.value)}>{option.label}</button>)}
  </div>;
}
