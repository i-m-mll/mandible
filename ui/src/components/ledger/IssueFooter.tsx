import { StatusIndicator } from '@window-shell/react/indicators';
import { useContext, useState } from 'react';
import { openConversationExternally } from '../../api';
import type {
  LedgerIssueDetailProjection,
  LedgerIssueDetailRelationship,
  LedgerIssueDetailSession,
  LedgerIssueDetailWorkUnit,
  LedgerIssueSummaryRef,
} from '../../api';
import type { LedgerRelationshipType } from '../../../../src/ledger/types';
import { formatRelativeTime } from '../../lib/format';
import { issueRouteHref } from '../../resource-refs';
import { navigateTo, viewHref } from '../../routing';
import { SessionOpenTargetContext } from '../../session-open-target';
import { Icon } from '../icons/Icon';
import { appTip } from '../shared/AppHoverTips';
import { DetailPaneFooter, type DetailPaneFooterTab } from '../shared/DetailPaneFooter';
import { DetailPaneIconAction } from '../shared/DetailPaneIconAction';
import { DetailPaneNotice } from '../shared/DetailPaneNotice';
import { GroupedReferenceList, ReferenceRow } from '../shared/GroupedReferenceList';
import { SessionItemRow, type SessionItemAction } from '../../session/SessionItemRow';
import { IssueReferenceRow } from '../shared/IssuePill';
import { issueState, sessionState, STATES, workUnitState } from '../shared/status';
import { AssociatedArtifactList } from './AssociatedArtifactList';

type OpenIssue = (displayId: string, projectRef: string) => void;
type OpenSession = (session: LedgerIssueDetailSession) => void;

/** One of an issue's parent_child edges to a child that resolved. */
export type IssueChild = LedgerIssueDetailRelationship & { related_issue: LedgerIssueSummaryRef };

/**
 * The issue's footer: its work units and sessions, its prerequisites, the issues it references and is referenced by,
 * its children, and its associated artifacts.
 */
export function IssueFooter({ view, detail, relationships, issueChildren, onOpenIssue, onOpenSession }: {
  view: string;
  detail: LedgerIssueDetailProjection;
  /** The issue's relationships other than its children. */
  relationships: readonly LedgerIssueDetailRelationship[];
  issueChildren: readonly IssueChild[];
  onOpenIssue?: OpenIssue;
  onOpenSession?: OpenSession;
}): JSX.Element {
  const live = detail.sessions.filter((session) => session.liveness === 'live').length;
  const prerequisites = detail.dependencies ?? [];
  const artifacts = detail.associated_artifacts ?? [];
  const tabs: DetailPaneFooterTab[] = [
    {
      id: 'sessions', label: 'Sessions', icon: 'chat',
      ...(detail.sessions.length ? {
        summary: live > 0
          ? { state: sessionState('live'), text: `${live} live · ${detail.sessions.length}` }
          : { text: String(detail.sessions.length) },
        panel: <SessionsPanel workUnits={detail.work_units} sessions={detail.sessions} onOpenSession={onOpenSession} />,
      } : { empty: true }),
    },
    {
      id: 'prerequisites', label: 'Prerequisites', icon: 'workflow',
      ...(prerequisites.length ? {
        summary: prerequisitesSummary(prerequisites),
        panel: (
          <div className="issue-footer__issue-rows">
            {prerequisites.map((prerequisite) => (
              <IssueRow key={prerequisite.id} issue={prerequisite} projectId={detail.project.id} onOpenIssue={onOpenIssue} />
            ))}
          </div>
        ),
      } : { empty: true }),
    },
    {
      id: 'relationships', label: 'Relationships', icon: 'graph',
      ...(relationships.length ? {
        summary: { text: String(relationships.length) },
        panel: <RelationshipsPanel relationships={relationships} projectId={detail.project.id} onOpenIssue={onOpenIssue} />,
      } : { empty: true }),
    },
    {
      id: 'children', label: 'Children', icon: 'issues',
      ...(issueChildren.length ? {
        summary: { text: String(issueChildren.length) },
        panel: (
          <div className="issue-footer__issue-rows">
            {issueChildren.map(({ id, related_issue: child }) => (
              <IssueRow key={id} issue={child} projectId={detail.project.id} onOpenIssue={onOpenIssue} />
            ))}
          </div>
        ),
      } : { empty: true }),
    },
    {
      id: 'artifacts', label: 'Artifacts', icon: 'artifacts',
      ...(artifacts.length ? {
        summary: { text: String(artifacts.length) },
        panel: <AssociatedArtifactList artifacts={artifacts} />,
      } : { empty: true }),
    },
  ];
  return <DetailPaneFooter view={view} tabs={tabs} ariaLabel="Issue footer" />;
}

/** Closed prerequisites out of all, done once every one is closed. */
function prerequisitesSummary(prerequisites: readonly LedgerIssueSummaryRef[]) {
  const closed = prerequisites.filter((prerequisite) => prerequisite.status !== 'open').length;
  return {
    state: closed === prerequisites.length ? STATES.step.done : STATES.step.waiting,
    text: `${closed}/${prerequisites.length}`,
  };
}

function IssueRow({ issue, projectId, onOpenIssue }: {
  issue: LedgerIssueSummaryRef;
  projectId: string;
  onOpenIssue?: OpenIssue;
}): JSX.Element {
  return (
    <ReferenceRow reference={(
      <IssueReferenceRow
        href={issueRouteHref(issue.display_id, issue.project_ref)}
        label={issue.project_id === projectId ? issue.display_id : `${issue.project_ref}/${issue.display_id}`}
        title={issue.title}
        state={issueState(issue)}
        onOpen={onOpenIssue && (() => onOpenIssue(issue.display_id, issue.project_ref))}
      />
    )} />
  );
}

/** Each relationship type's heading from this issue's side: as the source of the edge, and as its target. */
const RELATIONSHIP_GROUPS: Record<LedgerRelationshipType, Record<LedgerIssueDetailRelationship['direction'], string>> = {
  parent_child: { incoming: 'Parent', outgoing: 'Children' },
  blocks: { incoming: 'Blocked by', outgoing: 'Blocks' },
  duplicate_of: { incoming: 'Duplicated by', outgoing: 'Duplicate of' },
  fixed_by: { incoming: 'Fixes', outgoing: 'Fixed by' },
  caused_by: { incoming: 'Causes', outgoing: 'Caused by' },
  implements: { incoming: 'Implemented by', outgoing: 'Implements' },
  tests: { incoming: 'Tested by', outgoing: 'Tests' },
  related: { incoming: 'Related', outgoing: 'Related' },
  references: { incoming: 'Referenced by', outgoing: 'References' },
};

const RELATIONSHIP_GROUP_ORDER = (Object.keys(RELATIONSHIP_GROUPS) as LedgerRelationshipType[])
  .flatMap((type) => [RELATIONSHIP_GROUPS[type].incoming, RELATIONSHIP_GROUPS[type].outgoing]);

function RelationshipsPanel({ relationships, projectId, onOpenIssue }: {
  relationships: readonly LedgerIssueDetailRelationship[];
  projectId: string;
  onOpenIssue?: OpenIssue;
}): JSX.Element {
  const rows = new Map<string, JSX.Element[]>();
  for (const relationship of relationships) {
    const title = RELATIONSHIP_GROUPS[relationship.relationship_type][relationship.direction];
    rows.set(title, [...rows.get(title) ?? [], relationship.related_issue
      ? <IssueRow key={relationship.id} issue={relationship.related_issue} projectId={projectId} onOpenIssue={onOpenIssue} />
      : <ReferenceRow key={relationship.id} reference={<span className="issue-reference-row"><span className="issue-pill issue-pill__id issue-pill--unresolved">missing</span></span>} />]);
  }
  const groups = RELATIONSHIP_GROUP_ORDER.filter((title, index, all) => all.indexOf(title) === index)
    .map((title) => ({ key: title, title, rows: rows.get(title) ?? [] }));
  return <GroupedReferenceList groups={groups} />;
}

type SessionTarget = SessionItemAction;

/** Where a click on the session opens it, and where its hover action opens it: the preferred target first. */
function useSessionTargets(onOpenSession: OpenSession | undefined, onError: (message: string) => void) {
  const preferred = useContext(SessionOpenTargetContext);
  return (session: LedgerIssueDetailSession): { primary?: SessionTarget; secondary?: SessionTarget } => {
    const inMandible: SessionTarget | undefined = onOpenSession && {
      label: 'Open in Mandible', icon: 'chat', run: () => onOpenSession(session),
    };
    const navigation = session.external_navigation;
    const conversationId = session.conversation_id;
    const inProvider: SessionTarget | undefined = navigation && conversationId ? {
      label: navigation.label, icon: 'openLink',
      run: () => void openConversationExternally(conversationId).catch((error: unknown) => {
        onError(`${navigation.label} failed: ${error instanceof Error ? error.message : String(error)}`);
      }),
    } : undefined;
    const [primary, secondary] = preferred === 'Provider app' ? [inProvider, inMandible] : [inMandible, inProvider];
    return primary ? { primary, secondary } : { primary: secondary };
  };
}

/** Where a unit's branch is delivered: into its parent branch, or as the branch that collects others. */
function unitDelivery(unit: LedgerIssueDetailWorkUnit): { label: string; tip: string } | null {
  if (unit.kind === 'partition' && unit.parent_branch) return { label: `→ ${unit.parent_branch}`, tip: `Merges into ${unit.parent_branch}` };
  if (unit.kind === 'integration' && unit.collects > 0) return { label: String(unit.collects), tip: `Collects ${unit.collects} ${unit.collects === 1 ? 'branch' : 'branches'}` };
  return null;
}

/** Each work unit as a node, with the sessions that held it beneath. */
function SessionsPanel({ workUnits, sessions, onOpenSession }: {
  workUnits: readonly LedgerIssueDetailWorkUnit[];
  sessions: readonly LedgerIssueDetailSession[];
  onOpenSession?: OpenSession;
}): JSX.Element {
  const [openError, setOpenError] = useState<string | null>(null);
  const targets = useSessionTargets(onOpenSession, setOpenError);
  const byId = new Map(sessions.map((session) => [session.id, session]));
  return (
    <div className="issue-footer__lists">
      {openError && (
        <DetailPaneNotice severity="error" density="compact" source="issue.session-open"
          actions={<DetailPaneIconAction label="Dismiss" onClick={() => setOpenError(null)}><Icon name="dismiss" /></DetailPaneIconAction>}>
          {openError}
        </DetailPaneNotice>
      )}
      <GroupedReferenceList groups={workUnits.map((unit) => {
        const delivery = unitDelivery(unit);
        const branch = unit.branch;
        return {
          key: unit.id,
          title: branch ?? unit.id.slice(0, 8),
          status: <StatusIndicator entry={workUnitState(unit.state)} display="icon" />,
          actions: (
            <>
              {delivery && <span className="type-badge type-badge--sm" {...appTip(delivery.tip)}>{delivery.label}</span>}
              {branch && (
                <DetailPaneIconAction label="Open branch" onClick={() => navigateTo(viewHref('projects', { repo: unit.repo_id, branch }))}>
                  <Icon name="projects" size={14} />
                </DetailPaneIconAction>
              )}
            </>
          ),
          rows: unit.session_ids.flatMap((id) => {
            const session = byId.get(id);
            if (!session) return [];
            const { primary, secondary } = targets(session);
            return [(
              <SessionItemRow key={id} session={session} providerMarkAtRest
                fact={formatRelativeTime(session.last_activity, { zeroIsEmpty: true })}
                open={primary && { label: primary.label, run: primary.run }} secondary={secondary} />
            )];
          }),
        };
      })} />
    </div>
  );
}
