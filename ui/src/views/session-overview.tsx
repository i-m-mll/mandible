import { FrameHeaderPortal, useFrameHeaderHost } from '../components/shared/FrameHeader';
import { DetailPaneReadingColumn, DetailPaneRow, metadataItems } from '../components/shared/DetailPaneShell';
import { formatSessionExecution } from "../../../src/session-execution-format";
import { acquireSharedSse } from "../sse-shared";
// Session Overview: one page per agent session, for every provider. The page
// is keyed on any session alias (a provider session id, a Claude subagent id,
// a `sessions.id`, a console session id) or a prefix of one: the explicit
// /overview?session=<ref> selection, else the tab-local agent_session
// binding. A prefix naming several sessions lists them to pick from. The
// binding is display/navigation-only: it is never attached to a mutation.
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { AppOperationalNoticeOutlet, useLiveLoad, useRouteLoad } from '../app-shell';
import { refreshAbandoned } from '../lib/coalesced-refresh';
import { DetailPaneNotice } from '../components/shared/DetailPaneNotice';
import {
  ApiError,
  getSessionOverview,
  getSessions,
  invalidateApiGetCache,
  type SessionDescendant,
  type Conversation,
  type ConversationControlSnapshot,
  type ConversationSpawnReceipt,
  type SessionOverview,
  type SessionOverviewAmbiguous,
  type SessionOverviewConversation,
  type SessionOverviewIssue,
  type SessionSummary,
} from '../api';
import { currentRoute, replaceRoute, routeWithParams, shortRouteId, viewHref } from '../routing';
import { resourceRefHref } from '../resource-refs';
import type { SessionRecord } from '../types/session';
import { CollapsiblePanel } from '../components/shared/CollapsiblePanel';
import { DetailPaneHeader } from '../components/shared/DetailPaneHeader';
import { command, useRegisterCommands, type RegistryCommand } from '../commands';
import { StatusIndicator } from '@window-shell/react/indicators';
import { issueState, sessionState, workUnitState } from '../components/shared/status';

export type ManagedConversationOverview = {
  conversation: Pick<Conversation, 'id' | 'title' | 'source' | 'cwd' | 'branch' | 'model' | 'started_at'> & { source_path?: string };
  control: ConversationControlSnapshot | null;
  spawn: ConversationSpawnReceipt | null;
};

type OverviewState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'resolved'; overview: SessionOverview }
  | { kind: 'ambiguous'; result: SessionOverviewAmbiguous }
  | { kind: 'not-found' }
  | { kind: 'error'; message: string };

export type SessionOverviewViewProps = {
  initialSessionId: string | null;
  agentBinding: string | null;
  embedded?: boolean;
  managedConversation?: ManagedConversationOverview;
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

function overviewHref(sessionId: string): string {
  return viewHref('overview', { session: shortRouteId(sessionId) });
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

function IssueRow({ issue }: { issue: SessionOverviewIssue }): JSX.Element {
  const shortId = issue.short_id || issue.issue_id.slice(0, 7);
  const resourceRef = `issue:${shortId}`;
  return (
    <tr>
      <td>
        <a data-resource-ref={resourceRef} href={resourceRefHref(resourceRef)}>{shortId}</a>
      </td>
      <td className="session-overview__cell-grow">{issue.title}</td>
      <td>
        <StatusIndicator entry={issueState(issue)} display="icon" />
      </td>
      <td>{issue.link_types.join(', ')}</td>
      <td>{formatTimestamp(issue.last_seen_at ?? issue.created_at)}</td>
    </tr>
  );
}

function WorkUnitRow({ issue, unit }: { issue: SessionOverviewIssue; unit: SessionOverviewIssue['work_units'][number] }): JSX.Element {
  return (
    <tr>
      <td>{issue.short_id}</td>
      <td>{unit.repo_id}</td>
      <td className="session-overview__cell-grow">{unit.branch ?? '—'}</td>
      <td>
        <StatusIndicator entry={workUnitState(unit.state)} display="icon" />
      </td>
      <td>{unit.kind}</td>
      <td>{formatTimestamp(unit.created_at)}</td>
    </tr>
  );
}

function ChildRow({ child }: { child: SessionDescendant }): JSX.Element {
  return (
    <tr>
      <td>
        <a href={overviewHref(child.id)}>{shortUuid(child.id)}</a>
      </td>
      <td>{child.provider ?? '—'}</td>
      <td><StatusIndicator entry={sessionState(child.liveness)} display="icon" /><ExecutionObservation session={child} /></td>
      <td className="session-overview__cell-grow">{child.agent ? `${child.agent} · ` : ''}{child.title ?? child.branch ?? '—'}</td>
      <td>{child.depth}</td>
      <td>{formatTimestamp(child.last_activity ?? child.started_at)}</td>
    </tr>
  );
}

function ConversationRow({ conversation }: { conversation: SessionOverviewConversation }): JSX.Element {
  return (
    <tr>
      <td className="session-overview__cell-grow">
        <a href={viewHref('console', { conversation: conversation.id })}>
          {conversation.title || shortUuid(conversation.id)}
        </a>
      </td>
      <td>{conversation.source}</td>
      <td>{conversation.block_count}</td>
      <td>{formatTimestamp(conversation.started_at)}</td>
      <td>{conversation.ended_at ? formatTimestamp(conversation.ended_at) : 'open'}</td>
    </tr>
  );
}

function SectionTable({
  label,
  columns,
  count,
  emptyText,
  children,
}: {
  label: string;
  columns: string[];
  count: number;
  emptyText: string;
  children?: ReactNode;
}): JSX.Element {
  const [expanded, setExpanded] = useState(true);
  return (
    <CollapsiblePanel
      className="session-overview__section"
      title={label}
      expanded={expanded}
      onExpandedChange={setExpanded}
    >
      {count === 0 ? (
        <p className="text-muted">{emptyText}</p>
      ) : (
        <div className="session-overview__table-wrap">
          <table className="session-overview__table">
            <thead>
              <tr>
                {columns.map((column) => <th key={column}>{column}</th>)}
              </tr>
            </thead>
            <tbody>{children}</tbody>
          </table>
        </div>
      )}
    </CollapsiblePanel>
  );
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

function SessionFacts({ session }: { session: SessionSummary }): JSX.Element {
  return (
    <dl className="session-overview__facts">
      <div><dt>Status</dt><dd><StatusIndicator entry={sessionState(session.liveness)} display="state" /></dd></div>
      <div><dt>Execution</dt><dd><ExecutionObservation session={session} /></dd></div>
      <div><dt>Provider</dt><dd>{session.provider ?? '—'}</dd></div>
      <div><dt>Branch</dt><dd>{overviewBranch(session.branch)}</dd></div>
      <div><dt>Cwd</dt><dd className="session-overview__path">{session.cwd ?? '—'}</dd></div>
      <div><dt>Started</dt><dd>{formatTimestamp(session.started_at)}</dd></div>
      <div><dt>Last activity</dt><dd>{formatTimestamp(session.last_activity)}</dd></div>
      {session.agent ? <div><dt>Agent</dt><dd>{session.agent}</dd></div> : null}
      {session.process ? (
        <div><dt>Process</dt><dd>{session.process.status}{session.process.pid ? ` · pid ${session.process.pid}` : ''}</dd></div>
      ) : null}
    </dl>
  );
}

const NO_SESSION_COMMANDS: readonly RegistryCommand[] = [];

/** The session's metadata for its header's ellipsis. */
function sessionMetadata(session: SessionSummary, agentBinding: string | null): { label: string; value: ReactNode }[] {
  return [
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

function OverviewSections({ overview }: { overview: SessionOverview }): JSX.Element {
  return (
    <>
      <SectionTable
        label="Linked issues"
        columns={['Issue', 'Title', 'Status', 'Link', 'Last seen']}
        count={overview.issues.items.length}
        emptyText="No explicit ledger issue links for this session."
      >
        {overview.issues.items.map((issue) => (
          <IssueRow key={issue.issue_id} issue={issue} />
        ))}
      </SectionTable>

      <SectionTable
        label="Work units"
        columns={['Issue', 'Repo', 'Branch', 'State', 'Kind', 'Created']}
        count={overview.issues.items.reduce((count, issue) => count + issue.work_units.length, 0)}
        emptyText="No work units held by this session or its descendants."
      >
        {overview.issues.items.flatMap((issue) => issue.work_units.map((unit) => (
          <WorkUnitRow key={unit.id} issue={issue} unit={unit} />
        )))}
      </SectionTable>

      <SectionTable
        label="Child sessions"
        columns={['Session', 'Provider', 'Status', 'Task', 'Depth', 'Last active']}
        count={overview.children.items.length}
        emptyText="No child sessions recorded."
      >
        {overview.children.items.map((child) => (
          <ChildRow key={child.id} child={child} />
        ))}
      </SectionTable>
      {overview.children.truncated ? (
        <p className="text-muted">
          Child list truncated (depth limit {overview.children.depth_limit}, count limit{' '}
          {overview.children.count_limit}).
        </p>
      ) : null}

      <SectionTable
        label="Conversations"
        columns={['Conversation', 'Source', 'Blocks', 'Started', 'Ended']}
        count={overview.conversations.items.length}
        emptyText="No indexed conversations for this session."
      >
        {overview.conversations.items.map((conversation) => (
          <ConversationRow key={conversation.id} conversation={conversation} />
        ))}
      </SectionTable>
    </>
  );
}

export function SessionOverviewView({
  initialSessionId,
  agentBinding,
  embedded = false,
  managedConversation,
}: SessionOverviewViewProps): JSX.Element {
  const routeRef = initialSessionId ?? agentBinding;
  const [selection, setSelection] = useState({ routeRef, value: routeRef });
  const selectedRef = selection.routeRef === routeRef ? selection.value : routeRef;
  const setSelectedRef = (value: string | null) => setSelection({ routeRef, value });
  const [result, setResult] = useState<{ ref: string | null; state: OverviewState; error?: string }>({ ref: null, state: { kind: 'idle' } });
  const state: OverviewState = result.ref === selectedRef ? result.state : selectedRef ? { kind: 'loading' } : { kind: 'idle' };
  const [pickerError, setPickerError] = useState<string | null>(null);
  const scrollOwnerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setSelection((current) => current.routeRef === routeRef ? current : { routeRef, value: routeRef });
  }, [routeRef]);

  // One live load: on activation and selection change, every 15 s, on execution events and
  // window focus. The last good snapshot stays visible while a refresh runs.
  const loadedOverviewRef = useRef<string | null>(null);
  const refreshOverview = useLiveLoad((signal) => {
    if (!selectedRef) return undefined;
    const ref = selectedRef;
    const refreshing = loadedOverviewRef.current === ref;
    if (refreshing) invalidateApiGetCache(`/api/sessions/${encodeURIComponent(ref)}/overview`);
    loadedOverviewRef.current = ref;
    const setState = (state: OverviewState) => setResult({ ref, state });
    setResult((current) => current.ref === ref && current.state.kind === 'resolved'
      ? current : { ref, state: { kind: 'loading' } });
    const show = (payload: SessionOverview | SessionOverviewAmbiguous) => {
      setState(payload.status === 'ambiguous'
        ? { kind: 'ambiguous', result: payload }
        : { kind: 'resolved', overview: payload });
    };
    return getSessionOverview(ref, { signal, onCached: refreshing ? undefined : show })
      .then((payload) => {
        if (signal.aborted) return;
        show(payload);
        if (payload.status !== 'ambiguous' && !embedded && !initialSessionId) writeSessionParam(payload.session.id);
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
  }, [selectedRef, embedded, initialSessionId], 15_000);
  useEffect(() => {
    const events = acquireSharedSse();
    events.on("session:execution-updated", refreshOverview);
    events.connect();
    window.addEventListener('focus', refreshOverview);
    return () => {
      events.close();
      window.removeEventListener('focus', refreshOverview);
    };
  }, [refreshOverview]);

  const handleSelect = useCallback((sessionId: string) => {
    setSelectedRef(sessionId);
    writeSessionParam(sessionId);
  }, [routeRef]);

  const handleClearSelection = useCallback(() => {
    setSelectedRef(null);
    writeSessionParam(null);
  }, [routeRef]);

  const session = state.kind === 'resolved' ? state.overview.session : null;
  const sessionCommands: readonly RegistryCommand[] = session && !embedded ? [
    command('session.change', { enabled: true, run: handleClearSelection }),
  ] : NO_SESSION_COMMANDS;
  useRegisterCommands(sessionCommands);
  const sharedHeader = !embedded && session ? (
    <DetailPaneHeader
      variant="entity"
      identity={{ ref: session.id }}
      title={sessionLabel(session)}
      state={{ entry: sessionState(session.liveness) }}
      menu={{ commands: sessionCommands, metadata: sessionMetadata(session, agentBinding) }}
    />
  ) : !embedded ? <DetailPaneHeader variant="compact" title="Session Overview" /> : null;

  const frameHeaderHost = useFrameHeaderHost(!embedded);
  const errorMessage = state.kind === 'error' ? state.message : (result.ref === selectedRef ? result.error : null) ?? pickerError;

  return (
    <div ref={scrollOwnerRef} className={`view session-overview${embedded ? ' session-overview--embedded' : ''}`}>
      <DetailPaneRow>{frameHeaderHost ? <FrameHeaderPortal host={frameHeaderHost}>{sharedHeader}</FrameHeaderPortal> : sharedHeader}</DetailPaneRow>
      <AppOperationalNoticeOutlet registerAsMain={!embedded} />
      {errorMessage ? (
        <DetailPaneNotice severity="error" density="compact" title="Session overview unavailable">
          {errorMessage}
        </DetailPaneNotice>
      ) : null}

      {!managedConversation && selectedRef && state.kind === 'not-found' ? (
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

      {!managedConversation && (!selectedRef || (state.kind === 'not-found' && !embedded)) ? (
        <SessionPicker onSelect={handleSelect} onErrorChange={setPickerError} />
      ) : (
        <div className="session-overview__body">
          {state.kind === 'loading' && !managedConversation ? <p className="text-muted">Loading overview…</p> : null}
          {state.kind === 'resolved' ? (
            <DetailPaneReadingColumn metadata={embedded ? undefined : metadataItems(
              state.overview.session.provider, overviewBranch(state.overview.session.branch), formatSessionExecution(state.overview.session.execution),
            )}>
              {embedded && !managedConversation ? (
                <section className="session-overview__section" aria-label="Session">
                  <SessionFacts session={state.overview.session} />
                </section>
              ) : null}
              <OverviewSections overview={state.overview} />
            </DetailPaneReadingColumn>
          ) : null}
        </div>
      )}
    </div>
  );
}
