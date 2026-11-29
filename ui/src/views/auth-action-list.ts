import type { AuthRequestAction } from '../api';

/**
 * A request's actions as the server last reported them. A list is the full set; an action already known in a newer
 * revision (a veto the user just toggled, say) is kept over an older copy, so a late projection cannot revert it.
 */
export function reconcileActionList(
  current: readonly AuthRequestAction[] | undefined,
  incoming: readonly AuthRequestAction[],
): AuthRequestAction[] {
  const known = new Map(current?.map((action) => [action.id, action]));
  return incoming
    .map((action) => {
      const local = known.get(action.id);
      return local && local.updated_at > action.updated_at ? local : action;
    })
    .sort((a, b) => a.ordinal - b.ordinal);
}

/** The list with one action added or replaced, unless the list already holds a newer revision of it. */
export function reconcileAction(current: readonly AuthRequestAction[] | undefined, action: AuthRequestAction): AuthRequestAction[] {
  const rows = current ?? [];
  return reconcileActionList(rows, rows.some((item) => item.id === action.id)
    ? rows.map((item) => (item.id === action.id ? action : item))
    : [...rows, action]);
}

/** What an auth projection event says about one request's actions: the full list when it carries one. */
export function actionEventSubject(data: unknown): { requestId: string; actions?: AuthRequestAction[] } | null {
  if (!data || typeof data !== 'object') return null;
  const event = data as { request?: { id?: unknown; actions?: unknown }; request_id?: unknown; id?: unknown };
  const requestId = event.request?.id ?? event.request_id ?? event.id;
  if (typeof requestId !== 'string' || !requestId) return null;
  const actions = event.request?.actions;
  return Array.isArray(actions) ? { requestId, actions: actions as AuthRequestAction[] } : { requestId };
}
