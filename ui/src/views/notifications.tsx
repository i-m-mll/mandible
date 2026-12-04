import { useCallback, useEffect, useMemo, useState } from 'react';
import { StatusIndicator } from '@window-shell/react/indicators';
import { DOMAIN_EVENTS } from '../../../src/contracts';
import type { NotificationGroupBy, NotificationSubjectKind } from '../../../src/notices/contract';
import type { NotificationTarget } from '../../../src/notices/notification-log';
import {
  canPerformOperation,
  getNotification,
  getNotifications,
  invalidateApiGetCache,
  markAllNotificationsRead,
  markNotificationRead,
  type InstanceInfo,
  type NotificationDetail,
  type NotificationListItem,
  type NotificationQuery,
} from '../api';
import { useLiveLoad, useViewActive } from '../app-shell';
import { ViewSidebar } from '../components/ViewSidebar';
import { EntityFilterMenu, entityFilterCount, useEntityQuery } from '../components/shared/EntityFilterMenu';
import { DetailPaneHeader } from '../components/shared/DetailPaneHeader';
import { DetailPaneNotice } from '../components/shared/DetailPaneNotice';
import { DetailPaneReadingColumn, DetailPaneShell } from '../components/shared/DetailPaneShell';
import { SidebarArrangedList, storedSidebarGroupBy, useSidebarArrangement } from '../components/shared/SidebarArrangement';
import { sidebarGroupByOptions, type SidebarGroupBy, type SidebarItemSection } from '../components/shared/sidebar-arrangement';
import { useSidebarFold } from '../components/shared/sidebar-fold';
import { SIDEBAR_GROUP_LIMIT_DEFAULT, useSidebarGroupLimit } from '../components/shared/sidebar-group-settings';
import type { SidebarSectionPaging } from '../components/shared/sidebar-tree';
import { SidebarItemRow } from '../components/shared/SidebarItemRow';
import { SidebarSearchFilterHeader } from '../components/shared/SidebarSearchFilterHeader';
import { STATES } from '../components/shared/status';
import { readPersistedViewState, usePersistedViewState } from '../hooks/usePersistedViewState';
import { formatAbsoluteTime, formatRelativeTime } from '../lib/format';
import { entityQueryModel, parseEntityFilter, type EntityFilter } from '../query/entity-filter';
import { currentRoute, entityHref, replaceRoute, routeWithParams, shortRouteId, viewHref } from '../routing';
import { typedRef } from '../identity-refs';
import { acquireSharedSse } from '../sse-shared';
import { fieldValueLabel, notificationDeclaration, notificationRecipients, notificationUnread } from '../types/entity-metadata';
import { VIEW_SIDEBAR_GEOMETRY } from '../view-sidebar-geometry';

const VIEW_STATE_KEY = 'mandible.notifications.view:v1';
/** How many more rows of a group one Show more loads, once its first rows are shown. */
const MORE_PAGE = 25;

type ViewState = { selectedId: string | null; query: string };

function normalizeViewState(value: unknown): ViewState {
  const record = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  return {
    selectedId: typeof record.selectedId === 'string' && record.selectedId ? record.selectedId : null,
    query: typeof record.query === 'string' ? record.query : '',
  };
}

const NO_RECIPIENTS = notificationDeclaration(notificationRecipients([]));

function serverGroupBy(groupBy: SidebarGroupBy): NotificationGroupBy | null {
  if (groupBy === 'field:recipient') return 'recipient';
  if (groupBy === 'field:kind') return 'kind';
  return null;
}

/** The group a row pages in, keyed as the server keys it. */
function groupKeyOf(row: NotificationListItem, groupBy: NotificationGroupBy | null): string {
  if (groupBy === 'recipient') return row.recipient.key;
  if (groupBy === 'kind') return row.subject.kind;
  return '';
}

function firstPage(filter: EntityFilter, groupBy: NotificationGroupBy | null, limit: number): NotificationQuery {
  return {
    kinds: (filter.values.kind ?? []) as NotificationSubjectKind[],
    unread: filter.values.unread?.includes('yes') ? true : null,
    text: filter.text,
    groupBy,
    limit,
  };
}

export async function warmInitialData(): Promise<void> {
  const { query } = readPersistedViewState(VIEW_STATE_KEY, normalizeViewState, { selectedId: null, query: '' });
  const filter = parseEntityFilter(entityQueryModel(NO_RECIPIENTS), query);
  const groupBy = storedSidebarGroupBy('notifications', sidebarGroupByOptions(NO_RECIPIENTS), NO_RECIPIENTS.defaultGroupBy);
  await getNotifications(firstPage(filter, serverGroupBy(groupBy), SIDEBAR_GROUP_LIMIT_DEFAULT));
}

/** The rows held for one query of the log, and each group's total under it. */
type Log = { path: string; rows: NotificationListItem[]; totals: ReadonlyMap<string, number> };

function newestFirst(rows: Iterable<NotificationListItem>): NotificationListItem[] {
  return [...new Map([...rows].map((row) => [row.id, row])).values()]
    .sort((a, b) => b.raised_at - a.raised_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

function targetLink(target: NotificationTarget): { href: string; label: string } {
  switch (target.kind) {
    case 'request':
      return { href: entityHref('request', target.id), label: typedRef({ kind: 'request', id: target.id }) };
    case 'conversation':
      return { href: viewHref('console', { conversation: target.id }), label: `conversation:${shortRouteId(target.id)}` };
    case 'reminder':
      return { href: viewHref('tasks', { task: `mandible-reminder:${target.id}` }), label: typedRef({ kind: 'reminder', id: target.id }) };
  }
}

function stateOf(row: NotificationListItem) {
  if (row.recipient.kind === 'user') return row.delivered_at === null ? STATES.notification.unread : STATES.notification.read;
  return row.delivered_at === null ? STATES.notification.undelivered : STATES.notification.delivered;
}

function recipientName(row: NotificationListItem): string {
  return row.recipient.kind === 'user' ? 'You' : row.recipient.name;
}

const KIND = NO_RECIPIENTS.fields.find((field) => field.key === 'kind')!;

function rowTitle(row: NotificationListItem): string {
  return row.title || fieldValueLabel(KIND, row.subject.kind);
}

function Time({ value }: { value: number }): JSX.Element {
  return <time dateTime={new Date(value).toISOString()}>{formatAbsoluteTime(value)}</time>;
}

function NotificationBody({ notification }: { notification: NotificationDetail }): JSX.Element {
  const link = notification.target ? targetLink(notification.target) : null;
  return (
    <DetailPaneReadingColumn>
      {notification.text ? <p className="notification-detail__text">{notification.text}</p> : null}
      {link ? (
        <p className="notification-detail__target">
          <a className="artifact-xref resource-ref__link" href={link.href}>{link.label}</a>
        </p>
      ) : null}
    </DetailPaneReadingColumn>
  );
}

export function NotificationsView({
  instance = null,
  unread = 0,
  sidebarHidden,
  initialNotificationId = null,
}: {
  instance?: InstanceInfo | null;
  unread?: number;
  sidebarHidden?: boolean;
  initialNotificationId?: string | null;
}): JSX.Element {
  const [viewState, setViewState] = usePersistedViewState(
    VIEW_STATE_KEY,
    normalizeViewState,
    { selectedId: null, query: '' },
  );
  const selectedId = initialNotificationId?.trim() || viewState.selectedId;
  const query = viewState.query;
  const setQuery = (next: string) => setViewState((current) => ({ ...current, query: next }));
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [log, setLog] = useState<Log | null>(null);
  const [loadingGroup, setLoadingGroup] = useState<string | null>(null);
  const [detail, setDetail] = useState<NotificationDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const rows = log?.rows ?? [];
  const recipients = useMemo(() => notificationRecipients(rows), [rows]);
  const recipientKey = recipients.values.join('\n');
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the declaration changes only when the recipients do
  const declaration = useMemo(() => notificationDeclaration(recipients), [recipientKey]);
  const notificationQuery = useEntityQuery(declaration, query, rows);
  const searching = Boolean(notificationQuery.filter.text.trim());
  const fold = useSidebarFold('notifications', searching);
  const arrangement = useSidebarArrangement<NotificationListItem>({
    view: 'notifications',
    declaration,
    rows,
    getId: (row) => row.id,
    projectLabel: (id) => id,
    rowLabel: rowTitle,
    searching,
    filtered: searching || notificationQuery.constrained > 0,
  });
  const groupBy = serverGroupBy(arrangement.groupBy);
  const groupLimit = useSidebarGroupLimit();
  const page = useMemo(
    () => firstPage(notificationQuery.filter, groupBy, groupLimit),
    [notificationQuery.filter, groupBy, groupLimit],
  );
  const path = JSON.stringify(page);

  const refresh = useLiveLoad(async (signal) => {
    try {
      const response = await getNotifications(page, signal);
      if (signal.aborted) return;
      setLog((current) => ({
        path,
        rows: current?.path === path ? newestFirst([...current.rows, ...response.notifications]) : response.notifications,
        totals: new Map(response.groups.map((group) => [group.key, group.total])),
      }));
      setError(null);
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [path]);

  const refreshDetail = useLiveLoad(async (signal) => {
    if (!selectedId) return setDetail(null);
    try {
      const next = await getNotification(selectedId, signal);
      if (!signal.aborted) setDetail(next);
    } catch (cause) {
      if (!signal.aborted) setDetail(null);
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [selectedId]);

  const viewActive = useViewActive();
  useEffect(() => {
    if (!viewActive) return undefined;
    const client = acquireSharedSse();
    const off = client.on(DOMAIN_EVENTS.NOTIFICATION_CHANGED, () => {
      invalidateApiGetCache('/api/notifications');
      refresh();
      refreshDetail();
    });
    client.connect();
    return () => {
      off();
      client.close();
    };
  }, [refresh, refreshDetail, viewActive]);

  const loadMore = useCallback(async (key: string) => {
    if (!log) return;
    const held = log.rows.filter((row) => groupKeyOf(row, page.groupBy) === key);
    const oldest = held[held.length - 1];
    if (!oldest) return;
    setLoadingGroup(key);
    try {
      const response = await getNotifications({
        ...page,
        limit: MORE_PAGE,
        group: { key, before: { raised_at: oldest.raised_at, id: oldest.id } },
      });
      setLog((current) => current && current.path === log.path ? {
        ...current,
        rows: newestFirst([...current.rows, ...response.notifications]),
      } : current);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoadingGroup(null);
    }
  }, [log, page]);

  const paging = useCallback((section: SidebarItemSection<NotificationListItem>): SidebarSectionPaging | undefined => {
    if (!log || section.kind === 'pinned' || section.kind === 'category' || section.rows.length === 0) return undefined;
    const key = groupKeyOf(section.rows[0], page.groupBy);
    const held = log.rows.filter((row) => groupKeyOf(row, page.groupBy) === key).length;
    return {
      total: section.rows.length + Math.max(0, (log.totals.get(key) ?? 0) - held),
      loading: loadingGroup === key,
      onShowMore: () => void loadMore(key),
    };
  }, [loadMore, loadingGroup, log, page.groupBy]);

  const applyRead = useCallback((updated: Pick<NotificationListItem, 'id' | 'delivered_at'>[]) => {
    const marks = new Map(updated.map((row) => [row.id, row.delivered_at]));
    setLog((current) => current && {
      ...current,
      rows: current.rows.map((row) => (marks.has(row.id) ? { ...row, delivered_at: marks.get(row.id)! } : row)),
    });
    setDetail((current) => (current && marks.has(current.id) ? { ...current, delivered_at: marks.get(current.id)! } : current));
  }, []);

  const select = (row: NotificationListItem) => {
    setViewState((current) => ({ ...current, selectedId: row.id }));
    if (currentRoute().tab === 'notifications') {
      replaceRoute(routeWithParams({ kind: 'view', tab: 'notifications' }, { notification: row.id }));
    }
    if (notificationUnread(row) && canPerformOperation(instance, 'POST', `/api/notifications/${encodeURIComponent(row.id)}/read`)) {
      markNotificationRead(row.id)
        .then((updated) => applyRead([updated]))
        .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
    }
  };

  const readAll = async () => {
    try {
      const { ids, read_at: readAt } = await markAllNotificationsRead();
      applyRead(ids.map((id) => ({ id, delivered_at: readAt })));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const canReadAll = unread > 0 && canPerformOperation(instance, 'POST', '/api/notifications/read');

  const selected = detail && detail.id === selectedId ? detail : null;

  return (
    <div className={`notifications-layout${sidebarHidden ? ' notifications-layout--sidebar-hidden' : ''}`}>
      <ViewSidebar
        {...VIEW_SIDEBAR_GEOMETRY.notifications}
        className="notifications-sidebar"
        ariaLabel="Notifications"
        hidden={sidebarHidden}
        header={(
          <SidebarSearchFilterHeader
            value={query}
            onValueChange={setQuery}
            complete={notificationQuery.complete}
            placeholder="Search notifications..."
            searchAriaLabel="Search notifications"
            clearAriaLabel="Clear notification search"
            actions={canReadAll ? [{
              icon: 'markAllRead', label: 'Mark all read', tip: 'Mark all read', disabled: false, busy: false,
              onClick: () => void readAll(),
            }] : undefined}
            filterTrigger={{
              ariaLabel: 'Notification filters',
              title: 'Notification filters',
              open: filterMenuOpen,
              count: entityFilterCount(notificationQuery, arrangement.sort),
              onToggle: () => setFilterMenuOpen((open) => !open),
            }}
            panel={filterMenuOpen ? {
              id: 'notifications-filter-panel',
              variant: 'popover',
              ariaLabel: 'Notification filter and grouping controls',
              onDismiss: () => setFilterMenuOpen(false),
              children: (
                <EntityFilterMenu
                  state={notificationQuery}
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
          ariaLabel="Notifications"
          arrangement={arrangement}
          fold={fold}
          selectedId={selectedId}
          onSelect={select}
          paging={paging}
          settled={log?.path === path}
          renderRow={(row, place) => {
            const state = stateOf(row);
            return (
              <SidebarItemRow
                key={place.key}
                itemId={row.id}
                label={rowTitle(row)}
                selectionLabel={`Select ${rowTitle(row)}`}
                selectionDescription={`${recipientName(row)} · ${state.label} · ${formatRelativeTime(row.raised_at, { style: 'recent' })}`}
                selected={row.id === selectedId}
                ariaCurrent={row.id === selectedId ? 'true' : undefined}
                onSelect={() => select(row)}
                leading={<StatusIndicator entry={state} display="icon" />}
                actions={place.actions()}
                reorder={place.reorder}
                drag={place.drag}
              />
            );
          }}
        />
      </ViewSidebar>

      <DetailPaneShell
        headerPlacement="frame"
        className="notifications-detail"
        bodyClassName="notifications-detail__body"
        header={selected ? (
          <DetailPaneHeader
            variant="entity"
            identity={{ kind: 'notification', id: selected.id }}
            title={rowTitle(selected)}
            state={{ entry: stateOf(selected) }}
            menu={{
              metadata: [
                { label: 'Recipient', value: recipientName(selected) },
                ...selected.recipient.kind === 'session'
                  ? [{ label: 'Agent', value: selected.recipient.responsible_agent_ref }] : [],
                ...selected.sender_agent_ref ? [{ label: 'Sender', value: selected.sender_agent_ref }] : [],
                { label: 'Raised', value: <Time value={selected.raised_at} /> },
                ...selected.delivered_at !== null ? [{
                  label: selected.recipient.kind === 'user' ? 'Read' : 'Delivered',
                  value: <Time value={selected.delivered_at} />,
                }] : [],
              ],
            }}
          />
        ) : (
          <DetailPaneHeader variant="compact" title="Notifications" />
        )}
        notice={error ? (
          <DetailPaneNotice severity="error" density="compact" source="notifications-load" title="Notifications could not be loaded">
            {error}
          </DetailPaneNotice>
        ) : null}
      >
        {selected ? <NotificationBody notification={selected} /> : null}
      </DetailPaneShell>
    </div>
  );
}
