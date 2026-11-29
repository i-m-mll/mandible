import { entityHref, shortRouteId, viewHref } from '../../routing';
import { issueRouteHref } from '../../resource-refs';
import { DetailPaneFooter } from '../../components/shared/DetailPaneFooter';
import { GroupedReferenceList } from '../../components/shared/GroupedReferenceList';
import { IssueReferenceRow } from '../../components/shared/IssuePill';
import { authState, issueState, sessionState } from '../../components/shared/status';
import type { BranchLinks } from './projects-links';

/** The footer of a branch with work units: their issues, approval requests and sessions. Null without any. */
export function branchFooter(links: BranchLinks | null): { content: JSX.Element; ariaLabel: string } | null {
  if (links === null) return null;
  const groups = [
    {
      key: 'issues', title: 'Issues',
      rows: links.issues.map((issue) => (
        <IssueReferenceRow key={issue.id} href={issueRouteHref(issue.display_id, issue.project_ref)}
          label={issue.display_id} title={issue.title} state={issueState(issue)} />
      )),
    },
    {
      key: 'auth', title: 'Approval requests',
      rows: links.auth_requests.map((request) => {
        const id = shortRouteId(request.id);
        return <IssueReferenceRow key={request.id} href={entityHref('auth', id)} label={id} title={request.title} state={authState(request.status, request.type)} />;
      }),
    },
    {
      key: 'sessions', title: 'Sessions',
      rows: links.sessions.map((session) => {
        const id = shortRouteId(session.id);
        return <IssueReferenceRow key={session.id} href={viewHref('console', { session: session.id })} label={id} title={session.title ?? ''} state={sessionState(session.liveness)} />;
      }),
    },
  ];
  const count = groups.reduce((sum, group) => sum + group.rows.length, 0);
  if (count === 0) return null;
  return {
    ariaLabel: 'Branch footer',
    content: (
      <DetailPaneFooter
        view="projects-branch"
        ariaLabel="Branch footer"
        tabs={[{ id: 'references', label: 'References', icon: 'issues', summary: { text: String(count) }, panel: <GroupedReferenceList groups={groups} /> }]}
      />
    ),
  };
}
