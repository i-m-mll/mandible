import { entityHref } from '../../../src/app-routes';
import type { RequestType, SessionOverviewApproval } from '../../../src/contracts';
import { ReferenceRow } from '../components/shared/GroupedReferenceList';
import { IssueReferenceRow } from '../components/shared/IssuePill';
import { requestState } from '../components/shared/status';
import { formatRelativeTime } from '../lib/format';
import './session-lists.css';

/** The requests awaiting the user's approval that a session or a descendant answers for, one row each, opening the request. */
export function SessionApprovalList({ approvals }: { approvals: readonly SessionOverviewApproval[] }): JSX.Element {
  return (
    <div className="session-list">
      {approvals.map((approval) => (
        <ReferenceRow
          key={approval.request_id}
          className="session-list__row session-list__row--issue"
          data-request-id={approval.request_id}
          reference={(
            <IssueReferenceRow
              href={entityHref('request', approval.short_id)}
              label={approval.short_id}
              title={approval.title}
              state={requestState('pending', approval.type as RequestType)}
            />
          )}
          trailing={<span className="session-list__meta">{formatRelativeTime(approval.created_at)}</span>}
        />
      ))}
    </div>
  );
}
