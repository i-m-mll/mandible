import { StatusIndicator } from '@window-shell/react/indicators';
import type { SessionOverviewIssue } from '../api';
import { IssueReferenceRow } from '../components/shared/IssuePill';
import { ReferenceRow } from '../components/shared/GroupedReferenceList';
import { issueState, workUnitState, type StatusEntry } from '../components/shared/status';
import { issueRouteHref } from '../resource-refs';
import './session-lists.css';

function linkTypeLabel(type: string): string {
  const words = type.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function workUnitEntry(unit: SessionOverviewIssue['work_units'][number]): StatusEntry {
  const entry = workUnitState(unit.state);
  return { ...entry, label: [entry.label, unit.branch, unit.repo_id].filter(Boolean).join(' · ') };
}

/** The issues a session touches, one row each, with a state mark per work unit held for it. */
export function SessionIssueList({ issues }: { issues: readonly SessionOverviewIssue[] }): JSX.Element {
  return (
    <div className="session-list">
      {issues.map((issue) => {
        const shortId = issue.short_id || issue.issue_id.slice(0, 7);
        return (
          <ReferenceRow
            key={issue.issue_id}
            className="session-list__row session-list__row--issue"
            data-issue-id={issue.issue_id}
            reference={(
              <IssueReferenceRow
                href={issueRouteHref(shortId)}
                label={shortId}
                title={issue.title}
                state={issueState(issue)}
                tip={issue.link_types.map(linkTypeLabel).join(', ') || undefined}
              />
            )}
            trailing={issue.work_units.length > 0 ? issue.work_units.map((unit) => (
              <span key={unit.id} data-work-unit-id={unit.id}>
                <StatusIndicator entry={workUnitEntry(unit)} display="icon" />
              </span>
            )) : undefined}
          />
        );
      })}
    </div>
  );
}
