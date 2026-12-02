import type { CSSProperties } from 'react';
import { AUTH_REQUEST_TYPES, requestKindName, type AuthRequestType } from '../../../../src/contracts';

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

/** A closed vocabulary. A row that holds its `assumed` value shows no cue for it. */
export type Vocabulary<Value extends string> = {
  entries: Record<Value, VocabularyEntry>;
  assumed?: NoInfer<Value>;
};

const REQUEST_KIND_TONES: Record<AuthRequestType, BadgeTone> = {
  'merge': 'info',
  'commit': 'success',
  'force-push': 'warning',
  'branch-delete': 'danger',
  'config-change': 'purple',
  'data-delete': 'danger',
  'custody-transfer': 'warning',
};

/** Every closed vocabulary the app shows as a badge. Free text and projects are never badges. */
export const VOCABULARY = {
  authType: {
    entries: Object.fromEntries(AUTH_REQUEST_TYPES.map((type) => [type, { label: requestKindName(type), tone: REQUEST_KIND_TONES[type] }])) as Record<AuthRequestType, VocabularyEntry>,
  } satisfies Vocabulary<AuthRequestType>,
} as const;

/** The cue a row shows for `value`, or null when `value` is the vocabulary's assumed one. */
export function vocabularyCue<Value extends string>(vocabulary: Vocabulary<Value>, value: Value): VocabularyEntry | null {
  return value === vocabulary.assumed ? null : vocabulary.entries[value];
}
