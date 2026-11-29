import type { ReactNode } from 'react';
import type { AppRightSidebarTab } from '../app-shell';
import type { TabLineSummary } from '../components/shared/TabLine';
import type { ChatEntityClickAction } from '../../../src/contracts';
import type { SessionOverview, WorkflowRun } from '../api';
import { DetailPaneNotice } from '../components/shared/DetailPaneNotice';
import { DetailPaneShell } from '../components/shared/DetailPaneShell';
import { SessionAgentList } from '../session/SessionAgentList';
import { SessionIssueList } from '../session/SessionIssueList';
import type { SessionOverviewLoad } from '../session/useSessionOverview';
import { ChatEntityLinkBoundary, type ChatPreviewTarget } from './ChatEntityLinkBoundary';

function ChatSidebarDetail({ children }: { children: ReactNode }): JSX.Element {
  return (
    <DetailPaneShell
      as="section"
      variant="compact"
      presentation="sidebar"
      className="chat-right-sidebar__detail"
      bodyClassName="chat-right-sidebar__content"
    >
      {children}
    </DetailPaneShell>
  );
}

/** The overview's body once resolved, with a notice when it could not be read. */
function ChatOverviewBody({ load, children }: {
  load: SessionOverviewLoad;
  children(overview: SessionOverview): ReactNode;
}): JSX.Element {
  const { state, refreshError } = load;
  const error = state.kind === 'error' ? state.message : refreshError;
  return (
    <ChatSidebarDetail>
      {error && (
        <DetailPaneNotice severity="error" density="compact" placement="inline" title="Session overview unavailable">
          {error}
        </DetailPaneNotice>
      )}
      {state.kind === 'resolved' && children(state.overview)}
    </ChatSidebarDetail>
  );
}

type OverviewTab = Omit<Extract<AppRightSidebarTab, { content: ReactNode }>, 'summary' | 'empty'>;

/**
 * A tab whose state comes from the session overview. Once the overview is resolved the tab carries `summarize`'s
 * summary, or is empty when that is null; while the overview loads or cannot be read, the tab carries no state.
 */
export function overviewTab(load: SessionOverviewLoad, summarize: (overview: SessionOverview) => TabLineSummary | null, tab: OverviewTab): AppRightSidebarTab {
  if (load.state.kind !== 'resolved') return tab;
  const summary = summarize(load.state.overview);
  return summary ? { ...tab, summary } : { id: tab.id, label: tab.label, icon: tab.icon, scrollOwner: tab.scrollOwner, empty: true };
}

export function ChatIssues({ load, linkAction, onPreview }: {
  load: SessionOverviewLoad;
  linkAction: ChatEntityClickAction | null;
  onPreview(target: ChatPreviewTarget): void;
}): JSX.Element {
  return (
    <ChatOverviewBody load={load}>
      {(overview) => (
        <ChatEntityLinkBoundary defaultAction={linkAction} onPreview={onPreview}>
          <SessionIssueList issues={overview.issues.items} />
        </ChatEntityLinkBoundary>
      )}
    </ChatOverviewBody>
  );
}

export function ChatAgents({ load, runs, onOpenRun, conversationId, onOpenConversation }: {
  load: SessionOverviewLoad;
  runs: readonly WorkflowRun[];
  onOpenRun(id: string): void;
  conversationId: string;
  onOpenConversation(id: string): void;
}): JSX.Element {
  return (
    <ChatOverviewBody load={load}>
      {(overview) => (
        <SessionAgentList
          descendants={overview.children.items}
          truncated={overview.children.truncated}
          limits={{ depth: overview.children.depth_limit, count: overview.children.count_limit }}
          runs={runs}
          onOpenRun={onOpenRun}
          transcripts={overview.conversations.items}
          currentConversationId={conversationId}
          onOpenConversation={onOpenConversation}
        />
      )}
    </ChatOverviewBody>
  );
}
