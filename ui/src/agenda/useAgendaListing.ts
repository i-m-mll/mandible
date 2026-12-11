import { useEffect, useMemo, useRef, useState } from 'react';
import { useLiveLoad } from '../app-shell';
import { refreshAbandoned } from '../lib/coalesced-refresh';
import { acquireSharedSse } from '../sse-shared';
import { agendaItemsPath, getAgendaItems, invalidateApiGetCache } from '../api';
import type { AgendaItemsListing, AgendaListedItem } from '../../../src/contracts';
import { agendaItems } from './agenda-items';

/** One scope of the agenda read: every session's, or those of the agendas `session` held. */
type Snapshot = { session: string | null; open: AgendaItemsListing | null; closed: AgendaItemsListing | null; error: string | null };

export type AgendaListingLoad = {
  /** The items in the agenda's order: the open ones, and the closed ones once they are loaded. */
  items: readonly AgendaListedItem[];
  /** Whether the open items have loaded. */
  settled: boolean;
  /** The number of closed items: the server's count until they are loaded, then theirs; null before the first read. */
  closedCount: number | null;
  /** Whether the closed items have loaded. */
  closedLoaded: boolean;
  /** The last read failure, while the last good rows stay shown. */
  error: string | null;
};

/**
 * The live agenda of every session, or of the agendas `session` held: open items and the closed count always, closed
 * items while `withClosed`. Loaded on change, every 15 s, on agenda and execution events and on window focus; the last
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
    items: agendaItems(current?.open ?? null, closed),
    settled: current?.open != null,
    closedCount: closed?.items.length ?? current?.open?.closed_count ?? null,
    closedLoaded: closed !== null,
    error: current?.error ?? null,
  }), [current?.open, closed, current?.error]);
}
