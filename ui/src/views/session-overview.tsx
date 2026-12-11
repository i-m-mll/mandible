import { FrameHeaderPortal, useFrameHeaderHost } from '../components/shared/FrameHeader';
import { DetailPaneReadingColumn, DetailPaneRow } from '../components/shared/DetailPaneShell';
import { formatSessionExecution } from "../../../src/session-execution-format";
// Session Overview: one page per agent session, for every provider. The page
// is keyed on any session alias (a provider session id, a Claude subagent id,
// a `sessions.id`, a console session id) or a prefix of one: the explicit
// /overview?session=<ref> selection, else the tab-local agent_session
// binding. A prefix naming several sessions lists them to pick from. The
// binding is display/navigation-only: it is never attached to a mutation.
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { AppOperationalNoticeOutlet, useRouteLoad } from '../app-shell';
import { DetailPaneNotice } from '../components/shared/DetailPaneNotice';
import {
  getSessionOverview,
  getSessions,
  type SessionSummary,
} from '../api';
import { currentRoute, replaceRoute, routeWithParams, shortRouteId } from '../routing';
import type { SessionRecord } from '../types/session';
import { DetailPaneHeader } from '../components/shared/DetailPaneHeader';
import { EntityRouteState, isUnopenedEntityRoute } from '../components/shared/EntityRouteState';
import { useEntityRoute, type EntityRouteResolution } from '../hooks/useEntityRoute';
import type { AgendaItem, AgendaSession } from '../../../src/contracts';
import { command, useRegisterCommands, type RegistryCommand } from '../commands';
import { StatusIndicator } from '@window-shell/react/indicators';
import { sessionState } from '../components/shared/status';
import { TabLine } from '../components/shared/TabLine';
import { SESSION_OVERVIEW_TAB_IDS, sessionOverviewTabs } from '../session/session-overview-tabs';
import { useSessionOverview, type SessionOverviewLoad } from '../session/useSessionOverview';

export type SessionOverviewViewProps = {
  /** The ref of an `/agenda-item/<ref>` path: the overview of the item's holder, with the item unfolded. */
  itemRef?: string | null;
  initialSessionId: string | null;
  /** The `show` parameter: which of the overview's tabs is shown. */
  shownTab?: string | null;
  agentBinding: string | null;
};

export async function warmInitialData(
  params: Record<string, string>,
  context: { agentBinding: string | null },
): Promise<void> {
  const sessionRef = params.session?.trim() || context.agentBinding;
  if (sessionRef) {
    await getSessionOverview(sessionRef);
    return;
  }
  await getSessions<SessionRecord>();
}

function overviewBranch(branch: string | null): string {
  return branch === 'HEAD' ? 'No named branch recorded' : branch ?? '—';
}

function formatTimestamp(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  const date = typeof value === 'number' ? new Date(value) : new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function shortUuid(value: string): string {
  return value.length > 13 ? `${value.slice(0, 13)}…` : value;
}

/** Update the /overview session param in place so refreshes keep the selection. */
function writeSessionParam(sessionId: string | null): void {
  if (typeof window === 'undefined') return;
  if (currentRoute().tab !== 'overview') return;
  replaceRoute(routeWithParams({ kind: 'view', tab: 'overview' }, { session: sessionId ? shortRouteId(sessionId) : null }));
}

function ExecutionObservation({ session }: { session: SessionSummary }): JSX.Element {
  const observation = session.execution;
  const failure = observation?.state.kind === 'failure' ? observation.state.error : null;
  return <div>
    <span>{formatSessionExecution(observation)}</span>
    {observation && <small> · {observation.source} · {formatTimestamp(observation.observed_at)}</small>}
    {failure?.message && <div>{failure.message}</div>}
    {(failure?.details || failure?.data) && <details><summary>Error details</summary>
      {failure.details && <pre>{failure.details}</pre>}{failure.data && <pre>{JSON.stringify(failure.data, null, 2)}</pre>}
    </details>}
    {observation?.source === 'codex_hook' && <small>External Codex does not report API failures</small>}
  </div>;
}

function sessionLabel(session: SessionSummary): string {
  if (session.title) return session.title;
  if (session.cwd) return session.cwd.replace(/\\/g, '/').replace(/\/+$/, '').split('/').at(-1) || 'Session';
  return session.provider ? `${session.provider.charAt(0).toUpperCase()}${session.provider.slice(1)} session` : 'Session';
}

function SessionPicker({
  onSelect,
  onErrorChange,
}: {
  onSelect: (sessionId: string) => void;
  onErrorChange: (error: string | null) => void;
}): JSX.Element {
  const [sessions, setSessions] = useState<SessionRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useRouteLoad((registerInitialRouteLoad) => {
    let cancelled = false;
    const initialLoad = getSessions<SessionRecord>(undefined, { onCached: setSessions })
      .then((rows) => {
        if (!cancelled) {
          setSessions(rows);
          onErrorChange(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : 'Failed to load sessions';
          setError(message);
          onErrorChange(message);
        }
      });
    registerInitialRouteLoad(initialLoad);
    return () => {
      cancelled = true;
      onErrorChange(null);
    };
  }, [onErrorChange]);

  if (error) return <p className="text-muted">Sessions unavailable.</p>;
  if (sessions === null) return <p className="text-muted">Loading sessions…</p>;
  if (sessions.length === 0) return <p className="text-muted">No sessions registered.</p>;

  return (
    <ul className="session-overview__picker" aria-label="Session picker">
      {sessions.map((session) => {
        const id = session.id ?? session.session_id ?? '';
        if (!id) return null;
        return (
          <li key={id}>
            <button type="button" onClick={() => onSelect(id)}>
              <span className="session-overview__picker-id">{shortUuid(id)}</span>
              <span className="session-overview__picker-app">{session.app ?? '?'}</span>
              <StatusIndicator entry={sessionState(session.status ?? 'unknown')} display="icon" />
              <span className="session-overview__picker-task">
                {session.task ?? session.branch ?? session.cwd ?? ''}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

const NO_SESSION_COMMANDS: readonly RegistryCommand[] = [];

/** The session's metadata for its header's ellipsis. */
function sessionMetadata(session: SessionSummary, agentBinding: string | null): { label: string; value: ReactNode }[] {
  return [
    ...(session.provider ? [{ label: 'Provider', value: session.provider }] : []),
    { label: 'Branch', value: overviewBranch(session.branch) },
    { label: 'Execution', value: <ExecutionObservation session={session} /> },
    { label: 'Cwd', value: <span className="session-overview__path">{session.cwd ?? '—'}</span> },
    { label: 'Started', value: formatTimestamp(session.started_at) },
    { label: 'Last activity', value: formatTimestamp(session.last_activity) },
    ...(session.agent ? [{ label: 'Agent', value: session.agent }] : []),
    { label: 'Agent binding', value: agentBinding ?? '—' },
    ...(session.process ? [{
      label: 'Process', value: `${session.process.status}${session.process.pid ? ` · pid ${session.process.pid}` : ''}`,
    }] : []),
    { label: 'Process session', value: session.process?.id ?? '—' },
    { label: 'Conversation', value: session.conversation_id ?? '—' },
  ];
}

/** The overview's tabs at page width; the shown tab is the `show` parameter, the overview tab by default. */
function OverviewPageTabs({ load, shownTab, focusItem }: {
  load: SessionOverviewLoad; shownTab: string | null; focusItem: string | null;
}): JSX.Element {
  const tabs = sessionOverviewTabs({ load, presentation: 'page', focusItem });
  const requested = tabs.find(tab => tab.id === (focusItem ? SESSION_OVERVIEW_TAB_IDS[0] : shownTab) && !tab.empty);
  const shown = requested ?? tabs.find(tab => !tab.empty) ?? null;
  return (
    <div className="session-overview__tabs">
      <TabLine ariaLabel="Session overview" tabs={tabs} active={shown?.id ?? null} edge="bottom" idPrefix="session-overview"
        onActivate={(id) => {
          if (currentRoute().tab !== 'overview') return;
          replaceRoute(routeWithParams({ kind: 'view', tab: 'overview' }, { show: id === SESSION_OVERVIEW_TAB_IDS[0] ? null : id }));
        }} />
      {tabs.map(tab => tab.empty ? null : (
        <div key={tab.id} id={`session-overview-panel-${tab.id}`} role="tabpanel" aria-labelledby={`session-overview-tab-${tab.id}`}
          hidden={tab.id !== shown?.id}>
          {tab.content}
        </div>
      ))}
    </div>
  );
}

/** The session and item an `/agenda-item/<ref>` path opens: the holder of the item's agenda. */
function agendaItemTarget(resolution: EntityRouteResolution): { item: string; session: string | null } | null {
  if (resolution.status !== 'resolved') return null;
  const entity = resolution.entity as unknown as Pick<AgendaItem, 'id'> & { holder: AgendaSession | null };
  return { item: entity.id, session: entity.holder?.provider_session_id ?? null };
}

export function SessionOverviewView({ itemRef = null, ...props }: SessionOverviewViewProps): JSX.Element {
  const itemRoute = useEntityRoute('agenda-item', itemRef);
  if (!itemRef) return <SessionOverviewPage {...props} focusItem={null} />;
  if (isUnopenedEntityRoute(itemRoute)) return <EntityRouteState kind="agenda-item" resolution={itemRoute} />;
  const target = agendaItemTarget(itemRoute);
  if (!target) return <SessionOverviewPage {...props} focusItem={null} />;
  if (!target.session) {
    return (
      <div className="view session-overview">
        <DetailPaneNotice severity="warning" density="compact" title="Agenda item has no holder">
          No session holds the agenda of agenda-item:{itemRef}.
        </DetailPaneNotice>
      </div>
    );
  }
  return <SessionOverviewPage {...props} initialSessionId={target.session} focusItem={target.item} />;
}

function SessionOverviewPage({ initialSessionId, shownTab = null, agentBinding, focusItem }: Omit<SessionOverviewViewProps, 'itemRef'> & {
  focusItem: string | null;
}): JSX.Element {
  const routeRef = initialSessionId ?? agentBinding;
  const [selection, setSelection] = useState({ routeRef, value: routeRef });
  // A route without a session (the rail's link) returns to the session last shown.
  const keeps = (current: { routeRef: string | null }) => current.routeRef === routeRef || routeRef === null;
  const selectedRef = keeps(selection) ? selection.value : routeRef;
  const setSelectedRef = (value: string | null) => setSelection({ routeRef, value });
  const load = useSessionOverview(selectedRef);
  const { state, refreshError } = load;
  const [pickerError, setPickerError] = useState<string | null>(null);

  useEffect(() => {
    setSelection((current) => keeps(current) ? current : { routeRef, value: routeRef });
  }, [routeRef]);

  const resolvedSessionId = state.kind === 'resolved' ? state.overview.session.id : null;
  useEffect(() => {
    if (resolvedSessionId && !initialSessionId) writeSessionParam(resolvedSessionId);
  }, [resolvedSessionId, initialSessionId]);

  const handleSelect = useCallback((sessionId: string) => {
    setSelectedRef(sessionId);
    writeSessionParam(sessionId);
  }, [routeRef]);

  const handleClearSelection = useCallback(() => {
    setSelectedRef(null);
    writeSessionParam(null);
  }, [routeRef]);

  const session = state.kind === 'resolved' ? state.overview.session : null;
  const sessionCommands: readonly RegistryCommand[] = session ? [
    command('session.change', { enabled: true, run: handleClearSelection }),
  ] : NO_SESSION_COMMANDS;
  useRegisterCommands(sessionCommands);
  const sharedHeader = session ? (
    <DetailPaneHeader
      variant="entity"
      identity={{ kind: 'session', id: session.id }}
      title={sessionLabel(session)}
      state={{ entry: sessionState(session.liveness) }}
      menu={{ commands: sessionCommands, metadata: sessionMetadata(session, agentBinding) }}
    />
  ) : <DetailPaneHeader variant="compact" title="Session Overview" />;

  const frameHeaderHost = useFrameHeaderHost(true);
  const errorMessage = state.kind === 'error' ? state.message : refreshError ?? pickerError;

  return (
    <div className="view session-overview">
      <DetailPaneRow>{frameHeaderHost ? <FrameHeaderPortal host={frameHeaderHost}>{sharedHeader}</FrameHeaderPortal> : sharedHeader}</DetailPaneRow>
      <AppOperationalNoticeOutlet registerAsMain />
      {errorMessage ? (
        <DetailPaneNotice severity="error" density="compact" title="Session overview unavailable">
          {errorMessage}
        </DetailPaneNotice>
      ) : null}

      {selectedRef && state.kind === 'not-found' ? (
        <div className="session-overview__binding" role="status">
          No session matches <code>{shortUuid(selectedRef)}</code>.
        </div>
      ) : null}

      {selectedRef && state.kind === 'ambiguous' ? (
        <>
          <div className="session-overview__binding" role="status">
            {state.result.truncated
              ? <>Session <code>{shortUuid(selectedRef)}</code> matches too many sessions to list; use a longer id.</>
              : <>Session <code>{shortUuid(selectedRef)}</code> matches several sessions; pick one.</>}
          </div>
          <ul className="session-overview__picker" aria-label="Matching sessions">
            {state.result.candidates.map((candidate) => (
              <li key={candidate.id}>
                <button type="button" onClick={() => handleSelect(candidate.id)}>
                  <span className="session-overview__picker-id">{shortUuid(candidate.id)}</span>
                  <span className="session-overview__picker-app">{candidate.provider ?? '?'}</span>
                  <StatusIndicator entry={sessionState(candidate.liveness)} display="icon" />
                  <span className="session-overview__picker-task">{candidate.title ?? candidate.cwd ?? ''}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {!selectedRef || state.kind === 'not-found' ? (
        <SessionPicker onSelect={handleSelect} onErrorChange={setPickerError} />
      ) : (
        <div className="session-overview__body">
          {state.kind === 'resolved' ? (
            <DetailPaneReadingColumn>
              <OverviewPageTabs load={load} shownTab={shownTab} focusItem={focusItem} />
            </DetailPaneReadingColumn>
          ) : null}
        </div>
      )}
    </div>
  );
}
