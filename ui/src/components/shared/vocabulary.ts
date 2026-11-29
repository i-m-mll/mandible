import type { CSSProperties } from 'react';
import type { AuthRequestType } from '../../../../src/contracts';

const TONE = {
  info: { fg: '--status-info-fg', bg: '--status-info-bg' },
  success: { fg: '--status-success-fg', bg: '--status-success-bg' },
  warning: { fg: '--status-warning-fg', bg: '--status-warning-bg' },
  danger: { fg: '--status-danger-fg', bg: '--status-danger-bg' },
  purple: { fg: '--status-purple-fg', bg: '--status-purple-bg' },
} as const;

export type BadgeTone = keyof typeof TONE;

/** One value of a closed vocabulary, as a badge shows it. */
export type VocabularyEntry = { label: string; tone: BadgeTone };

/** The custom properties a badge reads its colours from. */
export function badgeToneStyle(tone: BadgeTone): CSSProperties {
  const { fg, bg } = TONE[tone];
  return { '--badge-fg': `var(${fg})`, '--badge-bg': `var(${bg})` } as CSSProperties;
}

/** Every closed vocabulary the app shows as a badge. Free text and projects are never badges. */
export const VOCABULARY = {
  authType: {
    'merge': { label: 'Merge', tone: 'info' },
    'commit': { label: 'Commit', tone: 'success' },
    'force-push': { label: 'Force Push', tone: 'warning' },
    'branch-delete': { label: 'Delete', tone: 'danger' },
    'config-change': { label: 'Config', tone: 'purple' },
    'data-delete': { label: 'Delete Data', tone: 'danger' },
    'custody-transfer': { label: 'Custody', tone: 'warning' },
  } satisfies Record<AuthRequestType, VocabularyEntry>,
} as const;
