import { useEffect, useMemo, useRef, useState } from 'react';
import { useLiveLoad } from '../app-shell';
import { refreshAbandoned } from '../lib/coalesced-refresh';
import { acquireSharedSse } from '../sse-shared';
import {
  ApiError,
  getSessionOverview,
  invalidateApiGetCache,
  retainedSessionOverview,
  type SessionOverview,
  type SessionOverviewAmbiguous,
} from '../api';

export type SessionOverviewState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'resolved'; overview: SessionOverview }
  | { kind: 'ambiguous'; result: SessionOverviewAmbiguous }
  | { kind: 'not-found' }
  | { kind: 'error'; message: string };

export type SessionOverviewLoad = {
  state: SessionOverviewState;
  /** A refresh failure while the last good snapshot stays shown. */
  refreshError: string | null;
};

function overviewState(payload: SessionOverview | SessionOverviewAmbiguous): SessionOverviewState {
  return payload.status === 'ambiguous' ? { kind: 'ambiguous', result: payload } : { kind: 'resolved', overview: payload };
}

/** What a newly named session shows before its first answer: the overview read earlier in this page load, if any. */
function initialState(ref: string): SessionOverviewState {
  const retained = retainedSessionOverview(ref);
  return retained ? overviewState(retained) : { kind: 'loading' };
}

/**
 * The live overview of the session `ref` names: loaded on change, every 15 s, on execution, overview and request events
 * and on window focus.
 * The last good snapshot stays visible while a refresh runs. A null ref loads nothing.
 */
export function useSessionOverview(ref: string | null): SessionOverviewLoad {
  const [result, setResult] = useState<{ ref: string | null; state: SessionOverviewState; error?: string }>(
    { ref: null, state: { kind: 'idle' } },
  );
  const loadedRef = useRef<string | null>(null);
  const refresh = useLiveLoad((signal) => {
    if (!ref) return undefined;
    const refreshing = loadedRef.current === ref;
    if (refreshing) invalidateApiGetCache(`/api/sessions/${encodeURIComponent(ref)}/overview`);
    loadedRef.current = ref;
    const setState = (state: SessionOverviewState) => setResult({ ref, state });
    setResult((current) => current.ref === ref && current.state.kind === 'resolved'
      ? current : { ref, state: initialState(ref) });
    const show = (payload: SessionOverview | SessionOverviewAmbiguous) => setState(overviewState(payload));
    return getSessionOverview(ref, { signal, onCached: refreshing ? undefined : show })
      .then((payload) => {
        if (!signal.aborted) show(payload);
      })
      .catch((err: unknown) => {
        if (refreshAbandoned(signal)) return;
        if (err instanceof ApiError && err.status === 404) setState({ kind: 'not-found' });
        else {
          const message = err instanceof Error ? err.message : 'Failed to load overview';
          setResult((current) => current.ref === ref && current.state.kind === 'resolved'
            ? { ...current, error: message }
            : { ref, state: { kind: 'error', message } });
        }
      });
  }, [ref], 15_000);
  useEffect(() => {
    if (!ref) return undefined;
    const events = acquireSharedSse();
    events.on('session:execution-updated', refresh);
    events.on('session:overview-changed', refresh);
    events.on('request:updated', refresh);
    events.connect();
    window.addEventListener('focus', refresh);
    return () => {
      events.close();
      window.removeEventListener('focus', refresh);
    };
  }, [ref, refresh]);
  return useMemo(() => result.ref === ref
    ? { state: result.state, refreshError: result.error ?? null }
    : { state: ref ? initialState(ref) : { kind: 'idle' }, refreshError: null }, [ref, result]);
}
