import './DiffStat.css';

/** Added and removed line counts as `+N −N`, one span per known count, so callers can place each in its own cell. */
export function DiffStat({ additions, deletions }: { additions: number | null; deletions: number | null }): JSX.Element {
  return (
    <>
      {additions !== null ? <span className="diff-stat diff-stat--added" aria-label={`${additions.toLocaleString()} added`}>+{additions.toLocaleString()}</span> : null}
      {additions !== null && deletions !== null ? ' ' : null}
      {deletions !== null ? <span className="diff-stat diff-stat--removed" aria-label={`${deletions.toLocaleString()} removed`}>−{deletions.toLocaleString()}</span> : null}
    </>
  );
}
