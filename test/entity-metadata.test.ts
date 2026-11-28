import { expect, it } from 'vitest';
import type { BriefingGroup, ConversationSidebarConversation } from '../ui/src/api';
import type { FeedbackCollection } from '../ui/src/views/feedback/collection-model';
import type { IssueRepoSummary, IssueSummary } from '../ui/src/views/issues';
import {
  BRIEFING_GROUP_DECLARATION,
  CONVERSATION_DECLARATION,
  ISSUE_DECLARATION,
  type IssueRow,
} from '../ui/src/types/entity-metadata';
import {
  formatEntityFilter,
  matchesEntityFilter,
  parseEntityFilter,
  toggleFieldValue,
  withFieldValues,
} from '../ui/src/query/entity-filter';

function briefing(id: string, projectIds: string[]): FeedbackCollection {
  return {
    id: `briefing:${id}`, collectionId: id, label: id, description: null, publicationMode: null,
    unansweredDirectiveCount: 0, latestRoundId: `round-${id}`, createdAt: 0, updatedAt: 0, projectIds,
  };
}

function group(layout: NonNullable<BriefingGroup['current']>['layout'] | null): BriefingGroup {
  return {
    id: 'group', key: 'group', name: 'Group', createdAt: 0, updatedAt: 0,
    current: layout === null ? null : { id: 'bundle', name: 'Group', createdAt: 0, updatedAt: 0, members: [], layout },
    updates: [], destinations: [], destinationHistory: [],
  };
}

it('gives a briefing group the projects of all its members, tracked ones and subgroups included', () => {
  const projects = BRIEFING_GROUP_DECLARATION.projects(group([
    { kind: 'briefing', briefing: briefing('a', ['p-alpha']) },
    { kind: 'subgroup', name: 'Sub', briefings: [], members: [
      { kind: 'briefing', briefing: briefing('b', ['p-beta', 'p-alpha']) },
      { kind: 'tracked', tracked: { project_id: 'p-gamma', project_key: 'gamma', path: 'doc.md', commit_sha: null, content: null } },
    ] },
    { kind: 'briefing', briefing: briefing('c', []) },
  ]));
  expect(projects).toEqual(['p-alpha', 'p-beta', 'p-gamma']);
  expect(BRIEFING_GROUP_DECLARATION.projects(group([{ kind: 'briefing', briefing: briefing('c', []) }]))).toEqual([]);
  expect(BRIEFING_GROUP_DECLARATION.projects(group(null))).toEqual([]);
});

it('gives a conversation its canonical project, and none without one', () => {
  const conversation = (canonical: string | null) => ({ canonical_project_id: canonical }) as ConversationSidebarConversation;
  expect(CONVERSATION_DECLARATION.projects(conversation('p-alpha'))).toEqual(['p-alpha']);
  expect(CONVERSATION_DECLARATION.projects(conversation(null))).toEqual([]);
});

function issueRow(issue: Partial<IssueSummary>, repo: Partial<IssueRepoSummary> = {}): IssueRow {
  return {
    issue: { id: 'abc1234', repo_id: 'mandible', repo_name: 'mandible', title: 'Fix the sidebar', status: 'open',
      labels: [], author: 'agent', created_at: '2026-01-01T00:00:00.000Z', ...issue },
    repo: { repo_id: 'mandible', repo_name: 'mandible', repo_root: '/work/mandible', open_count: 0, delivered_count: 0,
      closed_count: 0, issues: [], ...repo },
  };
}

it('gives an issue its project, and none for a scanner-only repo', () => {
  expect(ISSUE_DECLARATION.projects(issueRow({}, { project_id: 'p-mandible' }))).toEqual(['p-mandible']);
  expect(ISSUE_DECLARATION.projects(issueRow({}))).toEqual([]);
});

it('parses Issues filter tokens as the Issues view always has', () => {
  expect(parseEntityFilter(ISSUE_DECLARATION, 'sidebar status:bogus status:closed kind:Bug,feature kind:bug resolution:nope label:x'))
    .toEqual({ text: 'sidebar label:x', values: { status: ['closed'], kind: ['bug', 'feature'] } });
  expect(formatEntityFilter(ISSUE_DECLARATION, parseEntityFilter(ISSUE_DECLARATION, 'priority:high kind:bug resolution:delivered status:all foo')))
    .toBe('foo status:all resolution:delivered kind:bug priority:high');
});

it('edits one field of an Issues filter and keeps the rest', () => {
  expect(toggleFieldValue(ISSUE_DECLARATION, 'status:open kind:bug', 'kind', 'feature')).toBe('status:open kind:bug,feature');
  expect(toggleFieldValue(ISSUE_DECLARATION, 'status:open kind:bug', 'kind', 'bug')).toBe('status:open');
  expect(withFieldValues(ISSUE_DECLARATION, 'auth status:open resolution:wontfix', 'resolution', [])).toBe('auth status:open');
});

it('matches issues on every field constraint and on title, id, or repo text', () => {
  const matches = (query: string, row: IssueRow) => matchesEntityFilter(ISSUE_DECLARATION, parseEntityFilter(ISSUE_DECLARATION, query), row);
  const closedBug = issueRow({ status: 'closed', kind: 'bug', resolution: 'delivered', priority: 'high' });
  expect(matches('status:open', closedBug)).toBe(false);
  expect(matches('status:all', closedBug)).toBe(true);
  expect(matches('status:closed kind:feature,bug resolution:delivered priority:high', closedBug)).toBe(true);
  expect(matches('resolution:wontfix', closedBug)).toBe(false);
  expect(matches('kind:unknown', issueRow({ kind: 'nonsense' }))).toBe(true);
  expect(matches('priority:normal', issueRow({}))).toBe(true);
  expect(matches('SIDEBAR', closedBug)).toBe(true);
  expect(matches('abc12', closedBug)).toBe(true);
  expect(matches('work/mand', closedBug)).toBe(true);
  expect(matches('timeline', closedBug)).toBe(false);
});
