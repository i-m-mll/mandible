import { routeWithParams } from '../routing';

export const BRIEFING_ROUTE_PARAMS = ['group', 'round', 'request'] as const;

/** The Briefings view at a group; `requestRef` selects that pending request's proposal on the group page. */
export function briefingGroupHref(groupKey: string, requestRef?: string | null): string {
  return routeWithParams({ kind: 'view', tab: 'briefing' }, { group: groupKey, request: requestRef ?? null }, BRIEFING_ROUTE_PARAMS);
}
