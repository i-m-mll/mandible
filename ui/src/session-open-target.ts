import { createContext } from 'react';

export const SESSION_OPEN_TARGET_SETTING = 'sessions.open_target';
/** Where a click on a session row opens it; the row's hover action opens it in the other. */
export const SESSION_OPEN_TARGETS = ['Mandible chat', 'Provider app'] as const;
export type SessionOpenTarget = (typeof SESSION_OPEN_TARGETS)[number];

export function sessionOpenTarget(value: string | undefined): SessionOpenTarget {
  return SESSION_OPEN_TARGETS.find((target) => target === value) ?? SESSION_OPEN_TARGETS[0];
}

export const SessionOpenTargetContext = createContext<SessionOpenTarget>(SESSION_OPEN_TARGETS[0]);
