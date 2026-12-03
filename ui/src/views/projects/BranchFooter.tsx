import { entityHref, shortRouteId, viewHref } from '../../routing';
import { issueRouteHref } from '../../resource-refs';
import { DetailPaneFooter } from '../../components/shared/DetailPaneFooter';
import { GroupedReferenceList, ReferenceRow } from '../../components/shared/GroupedReferenceList';
import { IssueReferenceRow } from '../../components/shared/IssuePill';
import { requestState, issueState, sessionState } from '../../components/shared/status';
import type { BranchLinks } from './projects-links';

/** The footer of a branch with work units: their issues, approval requests and sessions. Null without any. */
export function branchFooter(links: BranchLinks | null): { content: JSX.Element; ariaLabel: string } | null {
  if (links === null) return null;
  const groups = [
    {
      key: 'issues', title: 'Issues',
      rows: links.issues.map((issue) => (
        <ReferenceRow key={issue.id} reference={(
          <IssueReferenceRow href={issueRouteHref(issue.display_id, issue.project_ref)}
            label={issue.display_id} title={issue.title} state={issueState(issue)} />
        )} />
      )),
    },
    {
      key: 'request', title: 'Merge requests',
      rows: links.requests.map((request) => {
        const id = shortRouteId(request.id);
        return <ReferenceRow key={request.id} reference={<IssueReferenceRow href={entityHref('request', id)} label={id} title={request.title} state={requestState(request.status, request.type)} />} />;
      }),
    },
    {
      key: 'sessions', title: 'Sessions',
      rows: links.sessions.map((session) => {
        const id = shortRouteId(session.id);
        return <ReferenceRow key={session.id} reference={<IssueReferenceRow href={viewHref('console', { session: session.id })} label={id} title={session.title ?? ''} state={sessionState(session.liveness)} />} />;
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
