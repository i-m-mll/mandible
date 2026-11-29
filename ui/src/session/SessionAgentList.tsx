import type { CSSProperties, MouseEvent, ReactNode } from 'react';
import { FadeText, StatusIndicator } from '@window-shell/react/indicators';
import { sessionDisplayName } from '../../../src/session-name';
import type { SessionDescendant, SessionOverviewConversation, WorkflowRun } from '../api';
import { AgentProviderMark } from '../components/shared/OfficialProviderMark';
import { DetailPaneNotice } from '../components/shared/DetailPaneNotice';
import { GroupedReferenceList, ReferenceRow } from '../components/shared/GroupedReferenceList';
import { sessionState, stepState } from '../components/shared/status';
import { formatRelativeTime } from '../lib/format';
import { viewHref } from '../routing';
import './session-lists.css';

export type SessionAgentListProps = {
  /** The provider of the session whose descendants these are. */
  provider: string | null;
  /** The session's descendants, each naming its parent. */
  descendants: readonly SessionDescendant[];
  truncated: boolean;
  limits: { depth: number; count: number };
  runs?: readonly WorkflowRun[];
  onOpenRun?(id: string): void;
  transcripts: readonly SessionOverviewConversation[];
  /** The transcript the host already shows, left out of the transcripts. */
  currentConversationId?: string;
  /** Opens a conversation in place; without it, the conversation's link navigates. */
  onOpenConversation?(id: string): void;
};

function conversationHref(id: string): string {
  return viewHref('console', { conversation: id });
}

function formatSpan(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function agentDuration(child: SessionDescendant): string | null {
  const start = child.started_at ? Date.parse(child.started_at) : NaN;
  const endValue = child.ended_at ?? child.last_activity;
  const end = endValue ? Date.parse(endValue) : NaN;
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return null;
  return formatSpan(Math.floor((end - start) / 1000));
}

/** Descendants in tree order: each child directly after its parent, siblings in listed order. */
function treeOrder(children: readonly SessionDescendant[]): SessionDescendant[] {
  const ids = new Set(children.map((child) => child.id));
  const byParent = new Map<string, SessionDescendant[]>();
  const roots: SessionDescendant[] = [];
  for (const child of children) {
    if (!ids.has(child.parent_id)) roots.push(child);
    else byParent.set(child.parent_id, [...(byParent.get(child.parent_id) ?? []), child]);
  }
  const ordered: SessionDescendant[] = [];
  const visit = (child: SessionDescendant) => {
    ordered.push(child);
    for (const next of byParent.get(child.id) ?? []) visit(next);
  };
  roots.forEach(visit);
  return ordered;
}

function ConversationLink({ id, className, onOpen, children }: {
  id: string | null;
  className: string;
  onOpen?(id: string): void;
  children: ReactNode;
}): JSX.Element {
  if (!id) return <span className={className}>{children}</span>;
  const open = onOpen && ((event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onOpen(id);
  });
  return <a className={className} href={conversationHref(id)} onClick={open}>{children}</a>;
}

/** The agents a session spawned, as a tree, then its workflow runs and its other transcripts. */
export function SessionAgentList({
  provider,
  descendants,
  truncated,
  limits,
  runs = [],
  onOpenRun,
  transcripts,
  currentConversationId,
  onOpenConversation,
}: SessionAgentListProps): JSX.Element {
  const minDepth = Math.min(...descendants.map((child) => child.depth));
  const providers = new Map(descendants.map((child) => [child.id, child.provider]));
  const parentProvider = (child: SessionDescendant) => providers.has(child.parent_id) ? providers.get(child.parent_id) : provider;
  const runRows = runs.map((run) => (
    <ReferenceRow
      key={run.id}
      className="session-list__row"
      reference={onOpenRun ? (
        <button type="button" className="session-list__link" onClick={() => onOpenRun(run.id)}>
          <StatusIndicator entry={stepState(run.status)} display="icon" />
          <FadeText className="session-list__name">{run.workflow_name || run.provider_run_id}</FadeText>
        </button>
      ) : (
        <span className="session-list__link">
          <StatusIndicator entry={stepState(run.status)} display="icon" />
          <FadeText className="session-list__name">{run.workflow_name || run.provider_run_id}</FadeText>
        </span>
      )}
      trailing={<span className="session-list__meta">{run.completed_workers}/{run.total_workers}</span>}
    />
  ));
  const transcriptRows = transcripts.filter((conversation) => conversation.id !== currentConversationId).map((conversation) => (
    <ReferenceRow
      key={conversation.id}
      className="session-list__row"
      reference={(
        <ConversationLink id={conversation.id} className="session-list__link" onOpen={onOpenConversation}>
          <FadeText className="session-list__name">{conversation.title || conversation.id.slice(0, 8)}</FadeText>
        </ConversationLink>
      )}
      trailing={<span className="session-list__meta">{formatRelativeTime(conversation.started_at)}</span>}
    />
  ));
  return (
    <div className="session-agent-list">
      {descendants.length > 0 && (
        <div className="session-list">
          {treeOrder(descendants).map((child) => {
            const duration = agentDuration(child);
            const name = sessionDisplayName(child);
            const mark = <AgentProviderMark provider={child.provider} className="session-list__provider" />;
            const markAtRest = child.provider !== parentProvider(child);
            return (
              <ReferenceRow
                key={child.id}
                className="session-list__row session-list__row--agent"
                data-session-id={child.id}
                style={{ '--session-list-depth': child.depth - minDepth } as CSSProperties}
                reference={(
                  <ConversationLink id={child.conversation_id} className="session-list__link" onOpen={onOpenConversation}>
                    <StatusIndicator entry={sessionState(child.liveness)} display="icon" />
                    <FadeText className="session-list__name">{name}</FadeText>
                    {child.agent && child.agent !== name && <span className="type-badge type-badge--sm">{child.agent}</span>}
                  </ConversationLink>
                )}
                summary={child.task && child.task !== name ? <FadeText className="session-list__summary">{child.task}</FadeText> : undefined}
                hover={(
                  <>
                    {child.model && <span className="session-list__fact">{child.model}</span>}
                    {child.effort && <span className="session-list__fact">{child.effort}</span>}
                    {!markAtRest && mark}
                  </>
                )}
                trailing={markAtRest || duration ? (
                  <>
                    {markAtRest && mark}
                    {duration && <span className="session-list__meta">{duration}</span>}
                  </>
                ) : undefined}
              />
            );
          })}
        </div>
      )}
      {truncated && (
        <DetailPaneNotice severity="info" density="compact" placement="inline">
          Depth limit {limits.depth}, count limit {limits.count}.
        </DetailPaneNotice>
      )}
      <GroupedReferenceList groups={[
        { key: 'runs', title: 'Workflow runs', rows: runRows },
        { key: 'transcripts', title: 'Other transcripts', rows: transcriptRows },
      ]} />
    </div>
  );
}
