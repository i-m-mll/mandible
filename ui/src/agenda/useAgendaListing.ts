import { useEffect, useMemo, useRef, useState } from 'react';
import { useLiveLoad } from '../app-shell';
import { refreshAbandoned } from '../lib/coalesced-refresh';
import { acquireSharedSse } from '../sse-shared';
import { agendaItemsPath, getAgendaItems, invalidateApiGetCache } from '../api';
import type { AgendaItemsListing } from '../../../src/contracts';
import { agendaRows, type AgendaRow } from './agenda-rows';

/** One scope of the agenda read: every session's, or those of the agendas `session` held. */
type Snapshot = { session: string | null; open: AgendaItemsListing | null; closed: AgendaItemsListing | null; error: string | null };

export type AgendaListingLoad = {
  /** The rows in the agenda's order: open items and derived rows, and closed items once they are loaded. */
  rows: readonly AgendaRow[];
  /** Whether the open items have loaded. */
  settled: boolean;
  /** Whether the closed items have loaded. */
  closedLoaded: boolean;
  /** The last read failure, while the last good rows stay shown. */
  error: string | null;
};

/**
 * The live agenda of every session, or of the agendas `session` held: open items always, closed items while
 * `withClosed`. Loaded on change, every 15 s, on agenda, execution and request events and on window focus; the last
 * good snapshot stays shown while a refresh runs, so a refetch never clears what is shown. Nothing is read while not
 * `enabled`.
 */
export function useAgendaListing(session: string | null, withClosed: boolean, enabled = true): AgendaListingLoad {
  const [snapshot, setSnapshot] = useState<Snapshot>({ session, open: null, closed: null, error: null });
  const loaded = useRef<string | null | undefined>(undefined);
  const refresh = useLiveLoad((signal) => {
    if (!enabled) return Promise.resolve();
    // The first read of a scope may show the warmed copy; every later one goes to the network.
    const refreshing = loaded.current === session;
    loaded.current = session;
    const showOpen = (open: AgendaItemsListing) => setSnapshot((current) => current.session === session
      ? { ...current, open } : { session, open, closed: null, error: null });
    const read = async (closed: boolean) => {
      if (refreshing) invalidateApiGetCache((key) => key.endsWith(agendaItemsPath({ closed, session })));
      return getAgendaItems({ closed, session }, { signal, onCached: refreshing || closed ? undefined : showOpen });
    };
    return Promise.all([read(false), withClosed ? read(true) : Promise.resolve(null)])
      .then(([open, closed]) => {
        if (signal.aborted) return;
        setSnapshot((current) => ({
          session, open, error: null,
          closed: closed ?? (current.session === session ? current.closed : null),
        }));
      })
      .catch((err: unknown) => {
        if (refreshAbandoned(signal)) return;
        const message = err instanceof Error ? err.message : 'Failed to load the agenda';
        setSnapshot((current) => current.session === session ? { ...current, error: message } : { session, open: null, closed: null, error: message });
      });
  }, [session, withClosed, enabled], 15_000);
  useEffect(() => {
    const events = acquireSharedSse();
    events.on('agenda:changed', refresh);
    events.on('session:execution-updated', refresh);
    events.on('request:updated', refresh);
    events.connect();
    window.addEventListener('focus', refresh);
    return () => {
      events.close();
      window.removeEventListener('focus', refresh);
    };
  }, [refresh]);
  const current = snapshot.session === session ? snapshot : null;
  const closed = withClosed ? current?.closed ?? null : null;
  return useMemo(() => ({
    rows: agendaRows(current?.open ?? null, closed),
    settled: current?.open != null,
    closedLoaded: closed !== null,
    error: current?.error ?? null,
  }), [current?.open, closed, current?.error]);
}
