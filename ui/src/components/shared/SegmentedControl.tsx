import './SegmentedControl.css';

export type SegmentedControlOption<T extends string> = { value: T; label: string };

/** A choice of one among a few views of the same content, as pressed buttons in one pill. */
export function SegmentedControl<T extends string>({ label, options, value, onChange }: {
  label: string;
  options: readonly SegmentedControlOption<T>[];
  value: T;
  onChange(value: T): void;
}) {
  return <div className="segmented-control" role="group" aria-label={label}>
    {options.map(option => <button key={option.value} type="button" className="segmented-control__option"
      aria-pressed={option.value === value} onClick={() => onChange(option.value)}>{option.label}</button>)}
  </div>;
}
