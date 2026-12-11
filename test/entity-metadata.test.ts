import { expect, it } from 'vitest';
import type { BriefingGroup, ConversationSidebarConversation } from '../ui/src/api';
import type { FeedbackCollection } from '../ui/src/views/feedback/collection-model';
import type { IssueRepoSummary, IssueSummary } from '../ui/src/views/issues';
import {
  APPROVAL_DECLARATION,
  ARTIFACT_DECLARATION,
  BRIEFING_DECLARATION,
  BRIEFING_GROUP_DECLARATION,
  CONVERSATION_DECLARATION,
  ISSUE_DECLARATION,
  SPACE_DECLARATION,
  type EntityDeclaration,
  type IssueRow,
} from '../ui/src/types/entity-metadata';
import { normalizeEntitySort, sortEntityRows, type EntitySort } from '../ui/src/query/entity-sort';
import {
  completeEntityQuery,
  entityQueryModel,
  fieldDomains,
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

it('gives a briefing group the projects of all its members, subgroups included', () => {
  const projects = BRIEFING_GROUP_DECLARATION.projects(group([
    { kind: 'briefing', briefing: briefing('a', ['p-alpha']), source: null },
    { kind: 'subgroup', name: 'Sub', members: [
      { kind: 'briefing', briefing: briefing('b', ['p-beta', 'p-alpha']), source: null },
      { kind: 'briefing', briefing: briefing('d', ['p-gamma']), source: null },
    ] },
    { kind: 'briefing', briefing: briefing('c', []), source: null },
  ]));
  expect(projects).toEqual(['p-alpha', 'p-beta', 'p-gamma']);
  expect(BRIEFING_GROUP_DECLARATION.projects(group([{ kind: 'briefing', briefing: briefing('c', []), source: null }]))).toEqual([]);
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
      tags: [], author: 'agent', created_at: '2026-01-01T00:00:00.000Z', ...issue },
    repo: { repo_id: 'mandible', repo_name: 'mandible', repo_root: '/work/mandible', open_count: 0, delivered_count: 0,
      closed_count: 0, issues: [], ...repo },
  };
}

it('gives an issue its project, and none for a scanner-only repo', () => {
  expect(ISSUE_DECLARATION.projects(issueRow({}, { project_id: 'p-mandible' }))).toEqual(['p-mandible']);
  expect(ISSUE_DECLARATION.projects(issueRow({}))).toEqual([]);
});

const ISSUES = entityQueryModel(ISSUE_DECLARATION);

it('parses Issues filter tokens as the Issues view always has', () => {
  expect(parseEntityFilter(ISSUES, 'sidebar status:bogus status:closed kind:Bug,feature kind:bug resolution:nope mood:x'))
    .toEqual({ text: 'sidebar mood:x', values: { status: ['closed'], kind: ['bug', 'feature'] } });
  expect(formatEntityFilter(ISSUES, parseEntityFilter(ISSUES, 'priority:high kind:bug resolution:delivered status:all foo')))
    .toBe('foo status:all resolution:delivered kind:bug priority:high');
});

it('edits one field of an Issues filter and keeps the rest', () => {
  expect(toggleFieldValue(ISSUES, 'status:open kind:bug', 'kind', 'feature')).toBe('status:open kind:bug,feature');
  expect(toggleFieldValue(ISSUES, 'status:open kind:bug', 'kind', 'bug')).toBe('status:open');
  expect(withFieldValues(ISSUES, 'request status:open resolution:wontfix', 'resolution', [])).toBe('request status:open');
});

it('matches issues on every field constraint and on title, id, or repo text', () => {
  const matches = (query: string, row: IssueRow) => matchesEntityFilter(ISSUES, parseEntityFilter(ISSUES, query), row);
  const closedBug = issueRow({ status: 'closed', kind: 'bug', resolution: 'delivered', priority: 'high', tags: ['ui'] });
  expect(matches('status:open', closedBug)).toBe(false);
  expect(matches('status:all', closedBug)).toBe(true);
  expect(matches('status:closed kind:feature,bug resolution:delivered priority:high', closedBug)).toBe(true);
  expect(matches('resolution:wontfix', closedBug)).toBe(false);
  expect(matches('tag:UI', closedBug)).toBe(true);
  expect(matches('tag:docs', closedBug)).toBe(false);
  expect(matches('kind:unknown', issueRow({ kind: 'nonsense' }))).toBe(true);
  expect(matches('priority:normal', issueRow({}))).toBe(true);
  expect(matches('SIDEBAR', closedBug)).toBe(true);
  expect(matches('abc12', closedBug)).toBe(true);
  expect(matches('work/mand', closedBug)).toBe(true);
  expect(matches('timeline', closedBug)).toBe(false);
});

it('bounds a timestamp field by a signed duration from now and by a local day, every bound at once', () => {
  const now = new Date(2026, 11, 10, 12).getTime();
  const day = 86_400_000;
  const matches = (query: string, created: number | null) => matchesEntityFilter(
    ISSUES, parseEntityFilter(ISSUES, query), issueRow({ created_at: created === null ? null : new Date(created).toISOString() } as never), now,
  );
  expect(matches('created:<-7d', now - 8 * day)).toBe(true);
  expect(matches('created:<-7d', now - 6 * day)).toBe(false);
  expect(matches('created:>-1w', now - 6 * day)).toBe(true);
  expect(matches('created:>-1w', now - 8 * day)).toBe(false);
  expect(matches('created:<+1d', now + 2 * 3_600_000)).toBe(true);
  expect(matches('created:<-7d', null)).toBe(false);
  const noonDec1 = new Date(2026, 11, 1, 12).getTime();
  expect(matches('created:<2026-12-01', noonDec1)).toBe(false);
  expect(matches('created:>2026-12-01', noonDec1)).toBe(false);
  expect(matches('created:>2026-11-30,<2026-12-02', noonDec1)).toBe(true);
  expect(matches('created:<2026-12-02', noonDec1)).toBe(true);
  expect(parseEntityFilter(ISSUES, 'created:<7d,>2026-02-30 created:<-12H').values).toEqual({ created: ['<-12h'] });
  expect(formatEntityFilter(ISSUES, parseEntityFilter(ISSUES, 'x created:<-7d,>2026-11-01'))).toBe('x created:<-7d,>2026-11-01');
});

/** Every entity a sidebar lists, with a row that belongs to project `p-alpha`, named "Alpha Project". */
const PROJECT_ROWS: Array<[string, EntityDeclaration<never>, unknown]> = [
  ['issue', ISSUE_DECLARATION as never, issueRow({}, { project_id: 'p-alpha' })],
  ['approval', APPROVAL_DECLARATION as never, { project_ids: ['p-alpha'] }],
  ['briefing', BRIEFING_DECLARATION as never, briefing('a', ['p-alpha'])],
  ['briefing group', BRIEFING_GROUP_DECLARATION as never, group([{ kind: 'briefing', briefing: briefing('a', ['p-alpha']) }])],
  ['conversation', CONVERSATION_DECLARATION as never, { canonical_project_id: 'p-alpha', block_count: 3, archived_at: null }],
  ['artifact', ARTIFACT_DECLARATION as never, { project_ids: ['p-alpha'], latest_artifact: null, repo_id: null }],
  ['space', SPACE_DECLARATION as never, { project_id: 'p-alpha', default_renderer: 'canvas' }],
];

it.each(PROJECT_ROWS)('parses, matches and completes project tokens for a %s', (_entity, declaration, row) => {
  const model = entityQueryModel(declaration, (id) => (id === 'p-alpha' ? 'Alpha Project' : id));
  const domains = fieldDomains(model, [row as never]);
  expect(matchesEntityFilter(model, parseEntityFilter(model, 'project:alpha-project'), row as never)).toBe(true);
  expect(matchesEntityFilter(model, parseEntityFilter(model, 'project:beta'), row as never)).toBe(false);
  expect(completeEntityQuery(model, 'x proj', 6, domains)).toEqual({ from: 2, to: 6, options: [{ label: 'project:', insert: 'project:' }] });
  expect(completeEntityQuery(model, 'project:al', 10, domains))
    .toEqual({ from: 8, to: 10, options: [{ label: 'alpha-project', insert: 'alpha-project ' }] });
});

it('reads a lifecycle token the same way for conversations and briefing groups, with active as the default', () => {
  const conversations = entityQueryModel(CONVERSATION_DECLARATION);
  const groups = entityQueryModel(BRIEFING_GROUP_DECLARATION);
  const archivedChat = { archived_at: 5, block_count: 1 } as ConversationSidebarConversation;
  const archivedGroup = { ...group(null), archivedAt: 5 };
  for (const [model, row] of [[conversations, archivedChat], [groups, archivedGroup]] as const) {
    const domains = fieldDomains(model as never, []);
    expect(matchesEntityFilter(model as never, parseEntityFilter(model as never, ''), row)).toBe(false);
    expect(matchesEntityFilter(model as never, parseEntityFilter(model as never, 'lifecycle:Archived'), row)).toBe(true);
    expect(completeEntityQuery(model as never, 'lifecycle:ar', 12, domains)?.options).toEqual([{ label: 'archived', insert: 'archived ' }]);
  }
  expect(formatEntityFilter(conversations, parseEntityFilter(conversations, 'lifecycle:active foo'))).toBe('foo');
});

it('completes the value after a comma without repeating chosen ones', () => {
  expect(completeEntityQuery(ISSUES, 'kind:bug,', 9, fieldDomains(ISSUES, []))?.options.map((option) => option.label))
    .not.toContain('bug');
  expect(completeEntityQuery(ISSUES, 'kind:bug,fe', 11, fieldDomains(ISSUES, [])))
    .toEqual({ from: 9, to: 11, options: [{ label: 'feature', insert: 'feature ' }] });
  expect(completeEntityQuery(ISSUES, 'nothing:x', 9, fieldDomains(ISSUES, []))).toBeNull();
});

it('sorts rows by a declared field in either direction, keeping rows without a value last', () => {
  const rows = [issueRow({ id: 'a', priority: 'low' }), issueRow({ id: 'b', priority: 'urgent' }), issueRow({ id: 'c', title: '' })];
  const ids = (sort: EntitySort) => sortEntityRows(ISSUE_DECLARATION, sort, rows).map((row) => row.issue.id);
  expect(ids('priority:asc')).toEqual(['a', 'c', 'b']);
  expect(ids('priority:desc')).toEqual(['b', 'c', 'a']);
  expect(ids('title:asc')).toEqual(['a', 'b', 'c']);
  expect(normalizeEntitySort(ISSUE_DECLARATION, 'natural')).toBe(ISSUE_DECLARATION.defaultSort);
  expect(normalizeEntitySort(APPROVAL_DECLARATION, 'natural')).toBe('natural');
  expect(normalizeEntitySort(ISSUE_DECLARATION, 'bogus:asc')).toBe(ISSUE_DECLARATION.defaultSort);
});

it('copies a row as its kind\'s authored reference with a short id', () => {
  expect(ISSUE_DECLARATION.reference!(issueRow({ id: '1559d2fe633399c354f51a15fff56b3a187063434be5881e06c0402e528cd809' }))).toBe('[issue:1559d2f]');
  expect(APPROVAL_DECLARATION.reference!({ id: 'bb4c2119d0e1f2a3b4c5d6e7f8091a2b' })).toBe('[request:bb4c211]');
  expect(BRIEFING_DECLARATION.reference!(briefing('ac214a95', []))).toBe('[briefing:ac214a95]');
});
