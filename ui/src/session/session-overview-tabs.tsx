import { useMemo, type ReactNode } from 'react';
import { parseAppPath } from '../../../src/app-routes';
import type { AppRightSidebarTab } from '../app-shell';
import type { SessionOverview, WorkflowRun } from '../api';
import type { ChatEntityClickAction } from '../../../src/contracts';
import { ChatEntityLinkBoundary, type ChatPreviewTarget } from '../chat/ChatEntityLinkBoundary';
import { DetailPaneNotice } from '../components/shared/DetailPaneNotice';
import { DetailPaneShell } from '../components/shared/DetailPaneShell';
import { sessionState, STATES, stepState } from '../components/shared/status';
import type { TabLineSummary } from '../components/shared/TabLine';
import { SessionAgentList } from './SessionAgentList';
import { SessionApprovalList } from './SessionApprovalList';
import { SessionIssueList } from './SessionIssueList';
import { SessionReminderList } from './SessionReminderList';
import type { SessionOverviewLoad } from './useSessionOverview';
import { attentionCount } from '../agenda/agenda-items';
import { AgendaSequence, closedUnfolded, useAgendaReview, useAgendaSequenceFold } from '../agenda/AgendaSequence';
import { useAgendaListing, type AgendaListingLoad } from '../agenda/useAgendaListing';
import type { SidebarFold } from '../components/shared/sidebar-fold';

/** The tabs of a session's overview, in their default order. */
export const SESSION_OVERVIEW_TAB_IDS = ['agenda', 'approvals', 'reminders', 'issues', 'agents'] as const;
export type SessionOverviewTabId = (typeof SESSION_OVERVIEW_TAB_IDS)[number];

/**
 * Where the tabs are shown: beside a chat, where a tab's body is a sidebar detail pane carrying its own read failure;
 * or on the overview page, which shows a read failure once for all tabs.
 */
export type SessionOverviewTabsPresentation = 'sidebar' | 'page';

export type SessionOverviewTabsOptions = {
  load: SessionOverviewLoad;
  presentation: SessionOverviewTabsPresentation;
  /** What a click on an entity link does inside the tabs; without it links navigate. */
  links?: { action: ChatEntityClickAction | null; onPreview(target: ChatPreviewTarget): void };
  runs?: readonly WorkflowRun[];
  onOpenRun?(id: string): void;
  onOpenConversation?(id: string): void;
  /** The session's agenda, as `useSessionAgenda` reads it; without it there is no Agenda tab. */
  agenda?: SessionAgenda;
};

/** The agenda items of the agendas a session held, with the review and fold of the Agenda tab that shows them. */
export type SessionAgenda = {
  /** The session filter, once the overview has resolved the session; null before. */
  session: string | null;
  load: AgendaListingLoad;
  fold: SidebarFold;
};

/** The session filter of an overview: the `session` parameter of its own agenda link. */
function overviewAgendaSession(load: SessionOverviewLoad): string | null {
  return load.state.kind === 'resolved' ? new URL(load.state.overview.url, window.location.origin).searchParams.get('session') : null;
}

/** The agenda of the overview's session, read live once the overview has resolved which session that is. */
export function useSessionAgenda(load: SessionOverviewLoad): SessionAgenda {
  const session = overviewAgendaSession(load);
  const fold = useAgendaSequenceFold();
  const listing = useAgendaListing(session ?? '', session !== null && closedUnfolded(fold), session !== null);
  return useMemo(() => ({ session, load: listing, fold }), [fold, listing, session]);
}

/** A session's agenda items in sequence, answerable in place, with Add rule and Send on the Rules heading. */
function SessionAgendaSequence({ session, load, fold }: { session: string; load: AgendaListingLoad; fold: SidebarFold }): JSX.Element {
  const review = useAgendaReview(`agenda:${session}`, load.items);
  return (
    <AgendaSequence items={load.items} review={review} fold={fold} closed={{ count: load.closedCount, loaded: load.closedLoaded }}
      actions={{ kind: 'heading', ruleTarget: { session } }} session={session} shownFor={session} />
  );
}

function TabBody({ load, presentation, links, children }: Pick<SessionOverviewTabsOptions, 'load' | 'presentation' | 'links'> & {
  children(overview: SessionOverview): ReactNode;
}): JSX.Element {
  const { state, refreshError } = load;
  const content = state.kind === 'resolved' ? (
    <ChatEntityLinkBoundary defaultAction={links?.action ?? null} onPreview={links?.onPreview ?? (() => undefined)}>
      {children(state.overview)}
    </ChatEntityLinkBoundary>
  ) : null;
  if (presentation === 'page') return <>{content}</>;
  const error = state.kind === 'error' ? state.message : refreshError;
  return (
    <DetailPaneShell
      as="section"
      variant="compact"
      presentation="sidebar"
      className="chat-right-sidebar__detail"
      bodyClassName="chat-right-sidebar__content"
    >
      {error && (
        <DetailPaneNotice severity="error" density="compact" placement="inline" title="Session overview unavailable">
          {error}
        </DetailPaneNotice>
      )}
      {content}
    </DetailPaneShell>
  );
}

type TabFrame = Pick<Extract<AppRightSidebarTab, { content: ReactNode }>, 'id' | 'label' | 'icon' | 'content'>;

/**
 * A tab whose state comes from the session overview. Once the overview is resolved, `shown` says whether the tab has
 * anything to show and with which summary. It is pending while the overview loads, keeps its content to show a read
 * failure, and is empty when there is nothing to show.
 */
function overviewTab(load: SessionOverviewLoad, shown: (overview: SessionOverview) => { summary?: TabLineSummary } | null,
  tab: TabFrame): AppRightSidebarTab {
  const { state } = load;
  const resolved = state.kind === 'resolved' ? shown(state.overview) : null;
  const base = { ...tab, scrollOwner: 'detail' as const };
  if (resolved) return { ...base, ...resolved };
  if (state.kind === 'loading') return { ...base, pending: true };
  if (state.kind === 'error') return base;
  return { id: tab.id, label: tab.label, icon: tab.icon, scrollOwner: 'detail', empty: true };
}

/** The Agenda tab: the session's items in sequence, answerable in place, counted by the items that wait on the user. */
function agendaTab(agenda: SessionAgenda, overview: SessionOverviewLoad,
  body: (children: (overview: SessionOverview) => ReactNode) => ReactNode): AppRightSidebarTab {
  const frame = { id: 'agenda', label: 'Agenda', icon: 'sessionOverview' as const, scrollOwner: 'detail' as const };
  const { session } = agenda;
  if (session === null) return overview.state.kind === 'loading' ? { ...frame, pending: true, content: null } : { ...frame, empty: true };
  if (!agenda.load.settled) return { ...frame, pending: true, content: body(() => null) };
  if (agenda.load.items.length === 0 && !agenda.load.closedCount && !agenda.load.error) return { ...frame, empty: true };
  const attention = attentionCount(agenda.load.items);
  return {
    ...frame,
    ...attention === 0 ? {} : { summary: { text: String(attention) } },
    content: body(() => (<>
      {agenda.load.error && (
        <DetailPaneNotice severity="error" density="compact" placement="inline" title="Agenda unavailable">{agenda.load.error}</DetailPaneNotice>
      )}
      <SessionAgendaSequence session={session} load={agenda.load} fold={agenda.fold} />
    </>)),
  };
}

const counted = (count: number, summary: TabLineSummary = {}) => count === 0 ? null : { summary: { text: String(count), ...summary } };

/**
 * A session's tabs, one set for every right sidebar that shows a session: approvals, reminders, issues and agents, led by
 * the Agenda tab where the host has no item sequence of its own (Chat).
 */
export function sessionOverviewTabs(options: SessionOverviewTabsOptions): AppRightSidebarTab[] {
  const { load, runs = [], onOpenRun, onOpenConversation } = options;
  const body = (children: (overview: SessionOverview) => ReactNode) => <TabBody {...options}>{children}</TabBody>;
  return [
    ...options.agenda ? [agendaTab(options.agenda, load, body)] : [],
    overviewTab(load, (overview) => counted(overview.approvals.length), {
      id: 'approvals',
      label: 'Approvals',
      icon: 'request',
      content: body((overview) => <SessionApprovalList approvals={overview.approvals} />),
    }),
    overviewTab(load, (overview) => counted(overview.reminders.length), {
      id: 'reminders',
      label: 'Reminders',
      icon: 'reminderArmed',
      content: body((overview) => <SessionReminderList reminders={overview.reminders} />),
    }),
    overviewTab(load, (overview) => counted(overview.issues.items.length), {
      id: 'issues',
      label: 'Issues',
      icon: 'issues',
      content: body((overview) => <SessionIssueList issues={overview.issues.items} />),
    }),
    overviewTab(load, (overview) => {
      const descendants = overview.children.items;
      const live = descendants.some(child => sessionState(child.liveness) === STATES.session.live)
        || runs.some(run => stepState(run.status) === STATES.step.running);
      return counted(descendants.length + runs.length + overview.forks.items.length, live ? { state: STATES.step.running } : {});
    }, {
      id: 'agents',
      label: 'Agents',
      icon: 'subagentActivity',
      content: body((overview) => (
        <SessionAgentList
          provider={overview.session.provider}
          descendants={overview.children.items}
          truncated={overview.children.truncated}
          limits={{ depth: overview.children.depth_limit, count: overview.children.count_limit }}
          runs={runs}
          onOpenRun={onOpenRun}
          forks={overview.forks.items}
          onOpenConversation={onOpenConversation}
        />
      )),
    }),
  ];
}

/**
 * Whether `url` is the agenda of `overview`'s session: the app's own agenda route naming the session by its
 * id, its provider session id, or a prefix of either as the overview's own link shortens it.
 */
export function isOwnOverviewLink(url: URL, overview: SessionOverview, origin: string): boolean {
  if (url.origin !== origin) return false;
  const route = parseAppPath(url.pathname);
  if (route.kind !== 'view' || route.tab !== 'agenda') return false;
  const ref = url.searchParams.get('session')?.trim();
  if (!ref) return false;
  const own = new URL(overview.url, origin).searchParams.get('session');
  const ids = [overview.session.id, overview.session.provider_session_id].filter((id): id is string => Boolean(id));
  return ref === own || ids.some(id => ref.length >= 8 && id.startsWith(ref));
}
