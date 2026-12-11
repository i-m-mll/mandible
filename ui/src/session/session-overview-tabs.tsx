import type { ReactNode } from 'react';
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
import { SessionIssueList } from './SessionIssueList';
import { overviewHasRows, overviewUserMoveCount, SessionOverviewList } from './SessionOverviewList';
import type { SessionOverviewLoad } from './useSessionOverview';

/** The tabs of a session's overview, in their default order. */
export const SESSION_OVERVIEW_TAB_IDS = ['overview', 'issues', 'agents'] as const;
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
  /** The id of an agenda item the overview tab unfolds and scrolls to. */
  focusItem?: string | null;
};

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

const counted = (count: number, summary: TabLineSummary = {}) => count === 0 ? null : { summary: { text: String(count), ...summary } };

/** The overview, issues and agents tabs of a session, as the chat sidebar and the overview page both show them. */
export function sessionOverviewTabs(options: SessionOverviewTabsOptions): AppRightSidebarTab[] {
  const { load, runs = [], onOpenRun, onOpenConversation } = options;
  const body = (children: (overview: SessionOverview) => ReactNode) => <TabBody {...options}>{children}</TabBody>;
  return [
    overviewTab(load, (overview) => {
      if (!overviewHasRows(overview)) return null;
      const moves = overviewUserMoveCount(overview);
      return moves === 0 ? {} : { summary: { text: String(moves) } };
    }, {
      id: 'overview',
      label: 'Overview',
      icon: 'sessionOverview',
      content: body((overview) => <SessionOverviewList overview={overview} focusItem={options.focusItem} />),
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
 * Whether `url` is the overview page of `overview`'s session: the app's own overview route naming the session by its
 * id, its provider session id, or a prefix of either as the overview's own link shortens it.
 */
export function isOwnOverviewLink(url: URL, overview: SessionOverview, origin: string): boolean {
  if (url.origin !== origin) return false;
  const route = parseAppPath(url.pathname);
  if (route.kind !== 'view' || route.tab !== 'overview') return false;
  const ref = url.searchParams.get('session')?.trim();
  if (!ref) return false;
  const own = new URL(overview.url, origin).searchParams.get('session');
  const ids = [overview.session.id, overview.session.provider_session_id].filter((id): id is string => Boolean(id));
  return ref === own || ids.some(id => ref.length >= 8 && id.startsWith(ref));
}
