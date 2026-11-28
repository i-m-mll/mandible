import type { AuthChangeKind } from '../../../src/contracts';
import './ChangeStatusLetter.css';
import { appTip } from './shared/AppHoverTips';

const STATUS: Record<AuthChangeKind, { letter: string; label: string }> = {
  added: { letter: 'A', label: 'Added' },
  deleted: { letter: 'D', label: 'Deleted' },
  modified: { letter: 'M', label: 'Modified' },
  renamed: { letter: 'R', label: 'Renamed' },
  copied: { letter: 'C', label: 'Copied' },
  type_changed: { letter: 'T', label: 'Type changed' },
};

export function ChangeStatusLetter({ kind }: { kind: AuthChangeKind }) {
  const { letter, label } = STATUS[kind];
  return <span className={`change-status-letter change-status-letter--${kind}`} aria-label={label} {...appTip(label)}>{letter}</span>;
}
