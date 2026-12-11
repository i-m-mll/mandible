import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { FadeText, StatusIndicator } from '@window-shell/react/indicators';
import { appPath } from '../../../src/app-routes';
import type { AgendaItemResponse, AgendaListedItem } from '../../../src/contracts';
import { AppOperationalNoticeOutlet, useLiveLoad, useRegisterAppRightSidebar, type AppRightSidebarDescriptor } from '../app-shell';
import {
  ApiError, codexThreadLink, dispatchAgendaItems, getAgendaItem, getAgendaItems, getSessions, handAgendaItems, listAgentDispatchProviders,
  type AgendaItemsDispatchResult, type AgentDispatchProvider, invalidateApiGetCache, closeAgendaItem, editAgendaRule, pinAgendaItem,
  reopenAgendaItem,
} from '../api';
import { ViewSidebar } from '../components/ViewSidebar';
import { Icon } from '../components/icons/Icon';
import { IdentityEvidenceMark } from '../components/shared/DetailHeaderIdentity';
import { submissionEvidence } from '../components/shared/SignedAction';
import { DetailPaneHeader, type DetailPaneHeaderVersions } from '../components/shared/DetailPaneHeader';
import { appTip } from '../components/shared/AppHoverTips';
import { DetailPaneIconAction } from '../components/shared/DetailPaneIconAction';
import { DetailPaneNotice } from '../components/shared/DetailPaneNotice';
import { DetailPaneReadingColumn, DetailPaneShell } from '../components/shared/DetailPaneShell';
import { EntityFilterMenu, entityFilterCount, useEntityQuery } from '../components/shared/EntityFilterMenu';
import { EntityRouteState, isUnopenedEntityRoute } from '../components/shared/EntityRouteState';
import { GroupedReferenceList, ReferenceRow } from '../components/shared/GroupedReferenceList';
import { SidebarArrangedList, useSidebarArrangement } from '../components/shared/SidebarArrangement';
import { SidebarItemRow } from '../components/shared/SidebarItemRow';
import { SidebarSearchFilterHeader } from '../components/shared/SidebarSearchFilterHeader';
import { sidebarRowSections } from '../components/shared/sidebar-arrangement';
import { useSidebarFold, type SidebarFold } from '../components/shared/sidebar-fold';
import { agendaItemState, requestState, STATES } from '../components/shared/status';
import type { CommandMenuEntry } from '../commands';
import { useEditedFilter } from '../hooks/useEditedFilter';
import { useEntityRoute } from '../hooks/useEntityRoute';
import { formatRelativeTime } from '../lib/format';
import { refreshAbandoned } from '../lib/coalesced-refresh';
import { formatEntityFilter, matchesEntityFilter, parseEntityFilter } from '../query/entity-filter';
import { useAppRightSidebarState } from '../right-sidebar-state';
import { currentRoute, navigateTo, replaceRoute, routeWithParams } from '../routing';
import { useAgendaOnScreen } from '../agenda/agenda-presence';
import { sessionOverviewTabs } from '../session/session-overview-tabs';
import { useSessionOverview } from '../session/useSessionOverview';
import { acquireSharedSse } from '../sse-shared';
import { AGENDA_DECLARATION, AGENDA_SESSION_FIELD_KEY, agendaRowTitle } from '../types/entity-metadata';
import type { SessionRecord } from '../types/session';
import { VIEW_SIDEBAR_GEOMETRY } from '../view-sidebar-geometry';
import type { PaneLayout } from '../pane-layout';
import { type AgendaRow } from '../agenda/agenda-rows';
import {
  AgendaItemOutcome, AgendaItemReview, AgendaReviewNotices, AgendaSendAction, AgendaSequence, closedUnfolded, EarlierVersionMarker, RuleEditor,
  UnconfirmedRuleMark, useAgendaReview, useAgendaSequenceFold, versionParam, type AgendaReview, type RuleTarget, type ShownVersion,
} from '../agenda/AgendaSequence';
import { useAgendaListing } from '../agenda/useAgendaListing';

export type AgendaViewProps = {
  /** The ref of an `/agenda-item/<ref>` path: the item shown alone. */
  itemRef?: string | null;
  /** The `session` parameter: the session filter, which narrows the agenda to the agendas that session held. */
  session: string | null;
  /** The `version` parameter: a prefix of the round id of the selected item's version to show. */
  version: string | null;
  sidebarHidden?: boolean;
};

export async function warmInitialData(params: Record<string, string>): Promise<void> {
  await getAgendaItems({ closed: false, session: params.session?.trim() || null });
}

/** The sidebar's node of closed items, which starts folded and loads its items when unfolded. */
const CLOSED_NODE = 'position:closed';

/** A fold whose Closed node starts folded. */
function withClosedFolded(fold: SidebarFold): SidebarFold {
  const byDefault = (node: string, value = true) => (node === CLOSED_NODE ? false : value);
  return {
    expanded: (node, value) => fold.expanded(node, byDefault(node, value)),
    toggle: (node, value) => fold.toggle(node, byDefault(node, value)),
    reveal: (node, value) => fold.reveal(node, byDefault(node, value)),
    carry: fold.carry,
  };
}

/** Writes the session filter, the `session` route parameter, keeping the rest of the route. */
function writeSession(session: string | null): void {
  replaceRoute(routeWithParams(routeOf(), { session }));
}

function routeOf() {
  const route = currentRoute();
  return route.entity ? { kind: 'entity' as const, entity: route.entity.kind, ref: route.entity.ref } : { kind: 'view' as const, tab: 'agenda' as const };
}

/** Opens an item alone, keeping the session filter. */
function openItem(item: AgendaListedItem): void {
  navigateTo(routeWithParams({ kind: 'entity', entity: 'agenda-item', ref: item.short_id }, { version: null }));
}

function rowLeading(row: AgendaRow): ReactNode {
  switch (row.kind) {
    case 'item': return <StatusIndicator entry={agendaItemState(row.item.kind, row.item.state.status)} display="icon" />;
    case 'approval': return <StatusIndicator entry={requestState('pending', row.approval.type as never)} display="icon" />;
    case 'reminder': return <StatusIndicator entry={STATES.reminder[row.reminder.lifecycle]} display="icon" />;
  }
}

/** The project label of a project id, from the rows that carry it. */
function useProjectLabel(rows: readonly AgendaRow[]): (projectId: string) => string {
  const labels = useMemo(() => new Map(rows.flatMap(row => row.kind === 'item' && row.item.project
    ? [[row.item.project.id, row.item.project.display_name] as const] : [])), [rows]);
  return useCallback((projectId: string) => labels.get(projectId) ?? projectId, [labels]);
}

/** The one session the items hold in common, by provider session id, or null when they are of several or none. */
function sharedSession(rows: readonly AgendaRow[]): string | null {
  const sessions = new Set(rows.flatMap(row => row.kind === 'item' && row.item.holder ? [row.item.holder.session.provider_session_id] : []));
  return sessions.size === 1 ? [...sessions][0] : null;
}

/** The running agent sessions an item can be handed to. */
function useRunningSessions(): SessionRecord[] {
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  useEffect(() => {
    let cancelled = false;
    getSessions<SessionRecord>('?status=active&parent_id=null').then(rows => { if (!cancelled) setSessions(rows); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, []);
  return sessions;
}

function sessionLabel(session: SessionRecord): string {
  const place = session.cwd?.replace(/\/+$/, '').split('/').at(-1);
  return session.task || session.intent || [session.app, place].filter(Boolean).join(' · ') || session.id || 'Session';
}

/** A hand-over to a new session: the provider's result for the item, which only a started Codex thread or a failure shows. */
type Dispatched = { itemId: string; event: AgendaItemsDispatchResult['event'] };

const PROVIDER_TITLE: Record<AgentDispatchProvider, string> = { claude: 'New Claude session', codex: 'New Codex thread' };

/** The ellipsis commands of an item: pin, close or reopen, and hand to a running session or a new one. */
function itemCommands(item: AgendaListedItem, review: AgendaReview, hand: HandTargets): CommandMenuEntry[] {
  const closed = item.state.status === 'closed';
  const pinned = item.pinned_at !== null;
  const run = (work: () => Promise<unknown>) => () => void review.act(work).catch(() => undefined);
  const holder = item.holder?.session.provider_session_id;
  const targets = hand.running.filter(session => session.id && session.id !== holder);
  const groups = [
    ...targets.length > 0 ? [{ commands: targets.map(session => ({
      id: `agenda-item:hand:${session.id}`, title: sessionLabel(session), enabled: true as const,
      run: run(() => handAgendaItems(session.id!, [item.id])),
    })) }] : [],
    ...hand.providers.length > 0 ? [{ commands: hand.providers.map(provider => ({
      id: `agenda-item:dispatch:${provider}`, title: PROVIDER_TITLE[provider], enabled: true as const,
      run: run(async () => hand.onDispatched({ itemId: item.id, event: (await dispatchAgendaItems([`agenda-item:${item.id}`], provider)).event })),
    })) }] : [],
  ];
  return [
    ...closed ? [] : [{ id: `agenda-item:pin`, title: pinned ? 'Unpin' : 'Pin', enabled: true as const, run: run(() => pinAgendaItem(item.id, !pinned)) }],
    closed
      ? { id: 'agenda-item:reopen', title: item.kind === 'rule' ? 'Reinstate rule' : 'Reopen item', enabled: true as const, run: run(() => reopenAgendaItem(item.id)) }
      : { id: 'agenda-item:close', title: item.kind === 'rule' ? 'Withdraw rule' : 'Close item', enabled: true as const, run: run(() => closeAgendaItem(item.id)) },
    ...closed ? [] : [{
      id: 'agenda-item:hand', title: 'Hand to session', reason: groups.length === 0 ? 'No session to hand to' : undefined, submenu: groups,
    }],
  ];
}

/** Where an item can be handed: the running sessions, the providers that can start a new one, and what a start reported. */
type HandTargets = { running: readonly SessionRecord[]; providers: readonly AgentDispatchProvider[]; onDispatched(result: Dispatched): void };

/** The providers whose app can start a new session for handed items. */
function useDispatchProviders(): AgentDispatchProvider[] {
  const [providers, setProviders] = useState<AgentDispatchProvider[]>([]);
  useEffect(() => {
    let cancelled = false;
    listAgentDispatchProviders().then(list => { if (!cancelled) setProviders(list); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, []);
  return providers;
}

function moveText(move: NonNullable<AgendaItemResponse['moves']>[number]): string {
  const by = move.moved_by.kind === 'user' ? 'you' : move.moved_by.agent_ref;
  return `Item ${move.from.ordinal} → ${move.to.ordinal}, by ${by}, ${formatRelativeTime(move.moved_at)}`;
}

/** An item's metadata for its header's ellipsis. */
function itemMetadata(item: AgendaListedItem, detail: AgendaItemResponse | null): { label: string; value: ReactNode }[] {
  return [
    { label: 'Holder', value: item.holder ? `${item.holder.agent_ref}${item.holder.gone ? ' (gone)' : ''}` : '—' },
    { label: 'Agenda', value: `${item.agenda.name ?? item.agenda.id.slice(0, 8)}, item ${item.ordinal}` },
    { label: 'Author', value: item.author.kind === 'user' ? 'You' : item.author.agent_ref },
    { label: 'Created', value: formatRelativeTime(item.created_at) },
    { label: 'Updated', value: formatRelativeTime(item.updated_at) },
    ...(detail?.moves ?? []).map((move, index) => ({ label: index === 0 ? 'Moves' : '', value: moveText(move) })),
  ];
}

/** One item's detail read: its submissions, moves and versions, refreshed when an agenda changes. */
function useAgendaItemDetail(itemId: string): AgendaItemResponse | null {
  const [detail, setDetail] = useState<{ id: string; value: AgendaItemResponse } | null>(null);
  const refresh = useLiveLoad((signal) => {
    invalidateApiGetCache((key) => key.includes(`/api/agenda/items/${encodeURIComponent(`agenda-item:${itemId}`)}`));
    return getAgendaItem(itemId, { signal })
      .then((value) => { if (!signal.aborted) setDetail({ id: itemId, value }); })
      .catch((error: unknown) => { if (!refreshAbandoned(signal) && !(error instanceof ApiError)) throw error; });
  }, [itemId]);
  useEffect(() => {
    const events = acquireSharedSse();
    events.on('agenda:changed', refresh);
    events.connect();
    return () => events.close();
  }, [refresh]);
  return detail?.id === itemId ? detail.value : null;
}

/** The submissions on an item, in a folded group. */
function Submissions({ detail }: { detail: AgendaItemResponse }): JSX.Element | null {
  const submissions = detail.submissions ?? [];
  if (submissions.length === 0) return null;
  return (
    <GroupedReferenceList groups={[{
      key: 'submissions', title: 'Submissions', foldedByDefault: true,
      rows: [...submissions].reverse().map(submission => (
        <ReferenceRow
          key={submission.submission_id}
          className="session-list__row"
          reference={(
            <span className="session-list__link">
              <StatusIndicator entry={submission.received ? STATES.step.done : STATES.step.waiting} display="icon" />
              <FadeText className="session-list__name">{`Submission ${submission.ordinal}${submission.current_version ? '' : ' · earlier version'}`}</FadeText>
            </span>
          )}
          trailing={<span className="session-list__meta"><IdentityEvidenceMark evidence={submissionEvidence(submission.attestation)} />{formatRelativeTime(submission.created_at)}</span>}
          detail={(
            <dl className="agenda-sequence__answers">
              {submission.answers.map(answer => (
                <div key={answer.key} style={{ display: 'contents' }}><dt>{answer.key}</dt><dd>{JSON.stringify(answer.value)}</dd></div>
              ))}
              {submission.annotations.map(note => (
                <div key={note.annotation_event_id} style={{ display: 'contents' }}><dt>{note.quote}</dt><dd>{note.body ?? note.replacement_text}</dd></div>
              ))}
            </dl>
          )}
        />
      )),
    }]} />
  );
}

/** One item, alone: its versions in the header, its text with the review of the shown version, and its submissions. */
function AgendaItemDetail({ item, version, review, onDispatched, dispatched }: {
  item: AgendaListedItem; version: string | null; review: AgendaReview; onDispatched(result: Dispatched): void; dispatched: Dispatched | null;
}): JSX.Element {
  const running = useRunningSessions();
  const providers = useDispatchProviders();
  const hand = useMemo((): HandTargets => ({ running, providers, onDispatched }), [onDispatched, providers, running]);
  const event = dispatched?.itemId === item.id ? dispatched.event : null;
  const detail = useAgendaItemDetail(item.id);
  const [editing, setEditing] = useState(false);
  const versions = detail?.versions ?? [];
  const chosen = version ? versions.find(entry => entry.round_id.startsWith(version) && !entry.current) ?? null : null;
  const shown: ShownVersion = chosen ? { kind: 'earlier', version: chosen } : { kind: 'current' };
  const currentStored = versions.find(entry => entry.current);
  const selectVersion = (id: string) => {
    const entry = versions.find(candidate => candidate.round_id === id);
    replaceRoute(routeWithParams(routeOf(), { version: entry && !entry.current ? versionParam(entry.round_id) : null }));
  };
  const header: DetailPaneHeaderVersions | undefined = versions.length > 0 && (versions.length > 1 || !currentStored) ? {
    label: 'Item version',
    items: versions.map((entry, index) => ({
      id: entry.round_id, number: index + 1,
      label: entry.submitted_at === null ? undefined : `sent ${formatRelativeTime(entry.submitted_at)}`,
      ref: { kind: 'agenda-item', id: item.short_id },
    })),
    selected: chosen?.round_id ?? currentStored?.round_id ?? 'current',
    onSelect: selectVersion,
    current: currentStored ? { item: currentStored.round_id } : { id: 'current' },
  } : undefined;
  const closed = item.state.status === 'closed' ? item.state : null;
  const rule = item.kind === 'rule' && !closed && shown.kind === 'current';
  return (
    <DetailPaneShell
      headerPlacement="frame"
      className="agenda-detail"
      bodyClassName="agenda-detail__body"
      header={(
        <DetailPaneHeader
          variant="entity"
          identity={{ kind: 'agenda-item', id: item.short_id, link: { entity: 'agenda-item', ref: item.short_id } }}
          title={item.title}
          state={{ entry: agendaItemState(item.kind, item.state.status) }}
          versions={header}
          menu={{ commands: itemCommands(item, review, hand), metadata: itemMetadata(item, detail) }}
          actions={<>
            {event?.status === 'started' && event.session_id && (
              <a className="detail-pane-menu-trigger" href={codexThreadLink(event.session_id)} aria-label="Open the new thread" {...appTip('Open the new thread')}>
                <Icon name="openLink" />
              </a>
            )}
            {rule && <DetailPaneIconAction label="Edit rule" aria-pressed={editing} onClick={() => setEditing(current => !current)}><Icon name="toolEdit" /></DetailPaneIconAction>}
            {rule && item.author.kind === 'agent' && (
              <DetailPaneIconAction label="Confirm rule" onClick={() => void review.act(() => editAgendaRule(item.id, { title: item.title, body: item.body })).catch(() => undefined)}>
                <Icon name="approve" />
              </DetailPaneIconAction>
            )}
            <AgendaSendAction review={review} />
          </>}
        />
      )}
    >
      <DetailPaneReadingColumn>
        <AgendaReviewNotices review={review} />
        {event?.status === 'failed' && (
          <DetailPaneNotice severity="error" density="compact" placement="inline" title="The new session did not start">{event.error}</DetailPaneNotice>
        )}
        <span className="session-list__meta"><UnconfirmedRuleMark item={item} />{shown.kind === 'current' && <EarlierVersionMarker item={item} />}</span>
        {closed && <AgendaItemOutcome outcome={closed.outcome} />}
        {editing && rule ? <RuleEditor item={item} review={review} onDone={() => setEditing(false)} /> : (
          <AgendaItemReview key={shown.kind === 'current' ? 'current' : shown.version.round_id} item={item} version={shown} review={review}>
            {(title, body) => <>{shown.kind === 'earlier' && title}{body}</>}
          </AgendaItemReview>
        )}
        {detail && <Submissions detail={detail} />}
      </DetailPaneReadingColumn>
    </DetailPaneShell>
  );
}

/** The rows in the order the sidebar shows them, each once. */
function sidebarOrder(sections: Parameters<typeof sidebarRowSections<AgendaRow>>[0]): AgendaRow[] {
  const seen = new Set<string>();
  return sidebarRowSections(sections).flatMap(section => section.rows).filter(row => !seen.has(row.id) && Boolean(seen.add(row.id)));
}

/**
 * The Agenda: every session's agenda items in one view. The left sidebar lists them by position; the main area shows the
 * item selected alone, several selected together, or with none selected every filtered item in sidebar order. The
 * `session` parameter filters to the agendas a session held.
 */
export function AgendaView({ itemRef = null, session, version, sidebarHidden = false }: AgendaViewProps): JSX.Element {
  const itemRoute = useEntityRoute('agenda-item', itemRef);
  const selectedId = itemRoute.status === 'resolved' ? String(itemRoute.entity.id) : null;
  const selectedClosed = itemRoute.status === 'resolved' && (itemRoute.entity.state as { status?: string } | undefined)?.status === 'closed';
  const sidebarFold = withClosedFolded(useSidebarFold('agenda'));
  const sequenceFold = useAgendaSequenceFold();
  const withClosed = selectedClosed || closedUnfolded(sequenceFold) || sidebarFold.expanded(CLOSED_NODE);
  const load = useAgendaListing(session, withClosed);
  const projectLabel = useProjectLabel(load.rows);

  const [storedQuery, setStoredQuery] = useEditedFilter('mandible.agenda.filter:v1', '');
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const query = session ? `${storedQuery} ${AGENDA_SESSION_FIELD_KEY}:${session}`.trim() : storedQuery;
  const agendaQuery = useEntityQuery(AGENDA_DECLARATION, query, load.rows, projectLabel);
  // The query's session token is the `session` route parameter; the rest of the query is kept in the browser.
  const setQuery = (next: string) => {
    const filter = parseEntityFilter(agendaQuery.model, next);
    const nextSession = filter.values[AGENDA_SESSION_FIELD_KEY]?.[0] ?? null;
    setStoredQuery(formatEntityFilter(agendaQuery.model, { ...filter, values: { ...filter.values, [AGENDA_SESSION_FIELD_KEY]: [] } }));
    if (nextSession !== session) writeSession(nextSession);
  };
  const rowFilter = useMemo(() => ({ ...agendaQuery.filter, values: { ...agendaQuery.filter.values, [AGENDA_SESSION_FIELD_KEY]: [] } }), [agendaQuery.filter]);
  const filteredRows = useMemo(() => load.rows.filter(row => matchesEntityFilter(agendaQuery.model, rowFilter, row)), [agendaQuery.model, load.rows, rowFilter]);
  const searching = Boolean(rowFilter.text.trim());
  const pin = useMemo(() => ({
    pinned: (row: AgendaRow) => row.kind === 'item' && row.item.pinned_at !== null,
    toggle: (row: AgendaRow) => { if (row.kind === 'item') void pinAgendaItem(row.item.id, row.item.pinned_at === null).catch(() => undefined); },
  }), []);
  const arrangement = useSidebarArrangement<AgendaRow>({
    view: 'agenda',
    declaration: AGENDA_DECLARATION,
    rows: filteredRows,
    getId: (row) => row.id,
    projectLabel,
    rowLabel: agendaRowTitle,
    searching,
    filtered: searching || agendaQuery.constrained > 0,
    emptyGroups: EMPTY_GROUPS,
    pin,
  });
  const ordered = useMemo(() => sidebarOrder(arrangement.sections), [arrangement.sections]);
  const [together, setTogether] = useState<readonly string[]>([]);
  const selectedRow = selectedId ? load.rows.find(row => row.id === selectedId) ?? null : null;
  const shownRows = together.length > 1
    ? ordered.filter(row => together.includes(row.id))
    : selectedRow ? [selectedRow] : ordered;
  const shownItems = shownRows.flatMap(row => row.kind === 'item' ? [row.item] : []);
  const review = useAgendaReview('agenda', shownItems);
  const [dispatched, setDispatched] = useState<Dispatched | null>(null);
  const ruleTarget: RuleTarget | null = session ? { session } : null;
  const mainRef = useRef<HTMLDivElement>(null);
  useAgendaOnScreen(session, mainRef);

  const common = sharedSession(shownRows);
  const overview = useSessionOverview(common);
  const [rightState, updateRightState] = useAppRightSidebarState('agenda', { open: true, width: 360 }, { minWidth: 280, maxWidth: 640 });
  const descriptor = useMemo((): AppRightSidebarDescriptor => ({
    id: 'agenda-right-sidebar',
    ariaLabel: 'Agenda sidebar',
    open: rightState.open,
    width: rightState.width,
    minWidth: 280,
    maxWidth: 640,
    onOpenChange: (open) => updateRightState({ open }),
    onWidthChange: (width) => updateRightState({ width }),
    tabs: common ? sessionOverviewTabs({ load: overview, presentation: 'sidebar' }).filter(tab => tab.id !== 'overview') : [],
    layout: rightState.layout,
    onLayoutChange: (layout: PaneLayout) => updateRightState({ layout }),
  }), [common, overview, rightState, updateRightState]);
  useRegisterAppRightSidebar(common ? descriptor : null);

  const main = (() => {
    if (itemRef && isUnopenedEntityRoute(itemRoute)) return <EntityRouteState kind="agenda-item" resolution={itemRoute} />;
    if (together.length <= 1 && selectedRow?.kind === 'item') {
      return <AgendaItemDetail key={selectedRow.id} item={selectedRow.item} version={version} review={review} onDispatched={setDispatched} dispatched={dispatched} />;
    }
    const title = together.length > 1 ? `${together.length} selected` : 'Agenda';
    return (
      <DetailPaneShell
        headerPlacement="frame"
        className="agenda-detail"
        bodyClassName="agenda-detail__body"
        header={<DetailPaneHeader variant="compact" title={title} actions={<AgendaSendAction review={review} />} />}
      >
        <DetailPaneReadingColumn>
          {load.error && <DetailPaneNotice severity="error" density="compact" placement="inline" title="Agenda unavailable">{load.error}</DetailPaneNotice>}
          <AgendaSequence rows={shownRows} review={review} fold={sequenceFold} closedLoaded={load.closedLoaded} ruleTarget={together.length > 1 ? null : ruleTarget} />
        </DetailPaneReadingColumn>
      </DetailPaneShell>
    );
  })();

  return (
    <div className="agenda-view">
      <ViewSidebar
        {...VIEW_SIDEBAR_GEOMETRY.agenda}
        hidden={sidebarHidden}
        ariaLabel="Agenda"
        className="agenda-sidebar"
        as="div"
        header={(
          <SidebarSearchFilterHeader
            value={query}
            onValueChange={setQuery}
            placeholder="Search the agenda..."
            searchAriaLabel="Search the agenda"
            clearAriaLabel="Clear agenda search"
            inputType="text"
            onBlurWithin={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFilterMenuOpen(false);
            }}
            complete={agendaQuery.complete}
            filterTrigger={{
              ariaLabel: 'Agenda filters',
              title: 'Agenda filters',
              open: filterMenuOpen,
              count: entityFilterCount(agendaQuery, arrangement.sort),
              onToggle: () => setFilterMenuOpen(current => !current),
            }}
            panel={filterMenuOpen ? {
              id: 'agenda-filter-panel',
              variant: 'popover',
              ariaLabel: 'Agenda filter and sort controls',
              onDismiss: () => setFilterMenuOpen(false),
              children: (
                <EntityFilterMenu
                  state={agendaQuery}
                  query={query}
                  onQueryChange={setQuery}
                  groupBy={{ options: arrangement.groupByOptions, value: arrangement.groupBy, onChange: arrangement.setGroupBy }}
                  sort={arrangement.sort}
                />
              ),
            } : undefined}
          />
        )}
      >
        <SidebarArrangedList
          ariaLabel="Agenda"
          selectedId={selectedId}
          onSelect={(row) => { if (row.kind === 'item') openItem(row.item); }}
          arrangement={arrangement}
          fold={sidebarFold}
          settled={load.settled}
          onSelectionChange={setTogether}
          renderRow={(row, place) => {
            const title = agendaRowTitle(row);
            const select = () => {
              if (row.kind === 'item') openItem(row.item);
              else if (row.kind === 'approval') navigateTo(appPath({ kind: 'entity', entity: 'request', ref: row.approval.short_id }));
            };
            return (
              <SidebarItemRow
                key={place.key}
                itemId={row.id}
                label={title}
                selectionLabel={title}
                selected={row.id === selectedId}
                ariaCurrent={row.id === selectedId ? 'true' : undefined}
                onSelect={select}
                leading={rowLeading(row)}
                badges={row.kind === 'item' ? <><UnconfirmedRuleMark item={row.item} /><EarlierVersionMarker item={row.item} /></> : null}
                actions={row.kind === 'item' ? place.actions() : undefined}
              />
            );
          }}
        />
      </ViewSidebar>
      <div className="agenda-main" ref={mainRef}>
        <AppOperationalNoticeOutlet registerAsMain />
        {main}
      </div>
    </div>
  );
}

const EMPTY_GROUPS: readonly string[] = ['rules', 'closed'];
