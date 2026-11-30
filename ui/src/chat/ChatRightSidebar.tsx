import { useQueries } from '@tanstack/react-query';
import { useMemo, type ReactNode } from 'react';
import { resolvedArtifactRecord } from '../../../src/artifact-identity';
import { useViewActive, type AppRightSidebarTab } from '../app-shell';
import { queryClient } from '../query/client';
import { artifactResolutionOptions, detailQueryData, issueDetailOptions } from '../query/details';
import { compactLongIdSegments, displayResourceRef } from '../resource-refs';
import { artifactTitle } from '../views/artifacts';
import { ReferenceDetailContent } from '../views/reference-detail';
import type { EntityTab } from './entity-tabs-state';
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

type OverviewTab = Omit<Extract<AppRightSidebarTab, { content: ReactNode }>, 'summary' | 'empty' | 'pending'>;

/**
 * A tab whose state comes from the session overview. Once the overview is resolved the tab carries `summarize`'s
 * summary, or is empty when that is null. It is pending while the overview loads, keeps its content to show a read
 * failure, and is empty when there is no overview to show.
 */
export function overviewTab(load: SessionOverviewLoad, summarize: (overview: SessionOverview) => TabLineSummary | null, tab: OverviewTab): AppRightSidebarTab {
  const { state } = load;
  const summary = state.kind === 'resolved' ? summarize(state.overview) : null;
  if (summary) return { ...tab, summary };
  if (state.kind === 'loading') return { ...tab, pending: true };
  if (state.kind === 'error') return tab;
  return { id: tab.id, label: tab.label, icon: tab.icon, scrollOwner: tab.scrollOwner, empty: true };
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

export function ChatAgents({ load, runs, onOpenRun, onOpenConversation }: {
  load: SessionOverviewLoad;
  runs: readonly WorkflowRun[];
  onOpenRun(id: string): void;
  onOpenConversation(id: string): void;
}): JSX.Element {
  return (
    <ChatOverviewBody load={load}>
      {(overview) => (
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
      )}
    </ChatOverviewBody>
  );
}

/** Each entity tab's title by tab id, once its entity has been read; until then the tab carries its link text. */
export function useEntityTitles(tabs: readonly EntityTab[]): ReadonlyMap<string, string> {
  const active = useViewActive();
  const issues = tabs.filter(tab => tab.target.kind === 'issue');
  const artifacts = tabs.filter(tab => tab.target.kind === 'artifact');
  const issueTitles = useQueries({
    queries: issues.map(({ target }) => ({
      ...issueDetailOptions(target.ref, target.kind === 'issue' ? target.repoId : undefined),
      enabled: active,
    })),
  }, queryClient);
  const artifactTitles = useQueries({
    queries: artifacts.map(({ target }) => ({ ...artifactResolutionOptions(target.ref), enabled: active })),
  }, queryClient);
  const entries: [string, string][] = [];
  issues.forEach((tab, index) => {
    const detail = detailQueryData(issueTitles[index]!, issueDetailOptions(tab.target.ref, tab.target.kind === 'issue' ? tab.target.repoId : undefined));
    if (detail?.title) entries.push([tab.id, detail.title]);
  });
  artifacts.forEach((tab, index) => {
    const record = resolvedArtifactRecord(detailQueryData(artifactTitles[index]!, artifactResolutionOptions(tab.target.ref)));
    if (record) entries.push([tab.id, artifactTitle(record)]);
  });
  const key = JSON.stringify(entries);
  return useMemo(() => new Map(JSON.parse(key) as [string, string][]), [key]);
}

function entityShortRef(tab: EntityTab): string {
  return tab.target.kind === 'issue' ? compactLongIdSegments(tab.target.ref) : displayResourceRef(tab.target.ref).replace(/^artifact:/i, '');
}

/** An entity tab of the chat's right area. */
export function entityTab(tab: EntityTab, title: string | undefined, { onKeep, onClose }: {
  onKeep(): void;
  onClose(): void;
}): AppRightSidebarTab {
  return {
    id: tab.id,
    label: title ?? tab.target.label,
    icon: tab.target.kind === 'issue' ? 'issues' : 'artifacts',
    text: entityShortRef(tab),
    scrollOwner: 'detail',
    onClose,
    content: <ReferenceDetailContent target={tab.target} presentation="sidebar" />,
    ...tab.kept ? {} : {
      transient: true,
      commands: [{ id: `entity-tab.keep:${tab.id}`, title: 'Keep open', enabled: true as const, run: onKeep }],
    },
  };
}
