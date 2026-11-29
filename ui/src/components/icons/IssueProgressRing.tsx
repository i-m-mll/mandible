const ARC_RADIUS = 9;
const CIRCUMFERENCE = 2 * Math.PI * ARC_RADIUS;
const MIN_PARTIAL = 0.08;
const MAX_PARTIAL = 0.92;

/** The shown share of the ring: exact at none and all, otherwise kept visibly between them. */
export function progressFraction(closed: number, total: number): number {
  if (closed <= 0) return 0;
  if (closed >= total) return 1;
  return Math.min(MAX_PARTIAL, Math.max(MIN_PARTIAL, closed / total));
}

/** A parent issue's mark: a ring filled clockwise by its closed children, with a centre dot while work is in progress. */
export function IssueProgressRing({ closed, total, dot, size = 14 }: {
  closed: number;
  total: number;
  dot: boolean;
  size?: number;
}): JSX.Element {
  const fraction = progressFraction(closed, total);
  return (
    <svg
      className="app-icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      aria-hidden
      focusable="false"
    >
      <circle cx={12} cy={12} r={10} />
      {fraction > 0 && (
        <circle
          data-arc=""
          cx={12}
          cy={12}
          r={ARC_RADIUS}
          stroke="var(--status-success-fg)"
          strokeWidth={4}
          strokeLinecap="butt"
          strokeDasharray={`${fraction * CIRCUMFERENCE} ${CIRCUMFERENCE}`}
          transform="rotate(-90 12 12)"
        />
      )}
      {dot && <circle cx={12} cy={12} r={1} />}
    </svg>
  );
}
