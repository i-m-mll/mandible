import type { StatusTable } from '@window-shell/react/indicators';
import { AGENDA_POSITIONS, REQUEST_STATUSES, REQUEST_TYPES, SPACE_RENDERERS, type Space } from '../../../src/contracts';
import { holderRef, POSITION_TITLES, rowCreatedAt, rowPosition, type AgendaRow } from '../agenda/agenda-rows';
import { CONVERSATION_SOURCES } from '../../../src/parsers/types';
import type { TaggedRow } from '../../../src/tags/tag';
import { NOTIFICATION_SUBJECT_KINDS } from '../../../src/notices/contract';
import type { ArtifactSeriesSummary, BriefingGroup, ConversationSidebarConversation, NotificationListItem, TaskInventoryItem } from '../api';
import type { EntitySort } from '../query/entity-sort';
import { STATES } from '../components/shared/status';
import { BRANCH_STATUSES, type BranchStatus } from '../views/projects/projects-model';
import type { MandibleRequest } from '../views/request';
import { VOCABULARY } from '../components/shared/vocabulary';
import { typedRef, type EntityRef } from '../identity-refs';
import { spaceTypeLabel } from '../views/spaces/SpaceTypeIndicator';
import type { FeedbackCollection } from '../views/feedback/collection-model';
import type { IssueRepoSummary, IssueSummary } from '../views/issues';
import {
  LEDGER_ISSUE_KINDS,
  LEDGER_ISSUE_RESOLUTIONS,
  LEDGER_ISSUE_STATUSES,
  LEDGER_PRIORITIES,
  normalizeLedgerIssueKind,
  normalizeLedgerIssuePriority,
} from './issues';

/**
 * Each entity type declares its fields once. Filter menus, search tokens,
 * Group-by and Sort options are read from these declarations, so a field
 * behaves the same in every view that lists the entity.
 */

/** What a field can be used for in a list. */
type FieldUses = { filter: boolean; group: boolean; sort: boolean };

type FieldBase = FieldUses & {
  /** The `key:` of its search token. */
  key: string;
  label: string;
};

/**
 * A closed vocabulary. A filter selects one value or any of several. `any`
 * names a token value that selects every row and is kept as written.
 */
export type EnumField<Row> = FieldBase & Vocabulary & {
  type: 'enum';
  select: 'one' | 'many';
  any?: 'all';
  /** The value a one-value filter has while the query names none. */
  default?: string;
  value: (row: Row) => string | null;
};

/** A closed field's values in declared order, and the name menus and group headings give each. */
export type Vocabulary = { values: readonly string[]; valueLabels: Readonly<Record<string, string>> };

function vocabulary<Value extends string>(values: readonly Value[], labels: Readonly<Record<Value, string>>): Vocabulary {
  return { values, valueLabels: labels };
}

/** A status field's values named as its state table names them. */
function stateVocabulary<Value extends string>(values: readonly Value[], table: StatusTable<Value>): Vocabulary {
  return vocabulary(values, Object.fromEntries(values.map((value) => [value, table[value].label])) as Record<Value, string>);
}

/** How a list names a field's value: a closed field's declared name, or the value as the rows hold it. */
export function fieldValueLabel<Row>(field: EntityField<Row>, value: string): string {
  return field.type === 'enum' ? field.valueLabels[value] ?? value : value;
}

/** A filter on an open field selects one value or any of several; by default, several. */
type OpenSelect = { select?: 'one' | 'many' };

/** Whether a filter value need only occur within a value of an open field; by default it is the whole value. */
type OpenMatch = { match?: 'exact' | 'contains' };

export type TagsField<Row> = FieldBase & OpenSelect & OpenMatch & {
  type: 'tags';
  value: (row: Row) => readonly string[];
};

/** The key of every entity's Tag field, its `tag:` filter token and its `field:tag` grouping. */
export const TAG_FIELD_KEY = 'tag';

/** The Tag field of a taggable entity: filters and groups by `tags`, the row's effective tags. */
export function tagField<Row>(tags: (row: Row) => readonly string[]): TagsField<Row> {
  return { key: TAG_FIELD_KEY, label: 'Tag', type: 'tags', filter: true, group: true, sort: false, value: tags };
}

export type TextField<Row> = FieldBase & OpenSelect & OpenMatch & {
  type: 'text';
  value: (row: Row) => string | null;
};

/** Milliseconds since the epoch, the one timestamp encoding of every declaration. */
export type TimestampField<Row> = FieldBase & {
  type: 'timestamp';
  value: (row: Row) => number | null;
};

export type NumberField<Row> = FieldBase & {
  type: 'number';
  value: (row: Row) => number | null;
};

export type EntityField<Row> =
  | EnumField<Row>
  | TagsField<Row>
  | TextField<Row>
  | TimestampField<Row>
  | NumberField<Row>;

export type EntityKind =
  | 'issue' | 'approval' | 'briefing' | 'briefing-group' | 'conversation' | 'artifact' | 'space' | 'task' | 'branch'
  | 'notification' | 'agenda-item';

/** How a list names several entities of a kind. */
export const ENTITY_PLURALS: Record<EntityKind, string> = {
  issue: 'issues',
  approval: 'requests',
  briefing: 'briefings',
  'briefing-group': 'briefing groups',
  conversation: 'chats',
  artifact: 'artifacts',
  space: 'spaces',
  task: 'tasks',
  branch: 'branches',
  notification: 'notifications',
  'agenda-item': 'agenda items',
};

export type EntityDeclaration<Row> = {
  entity: EntityKind;
  fields: readonly EntityField<Row>[];
  /** The strings free search text is matched against. */
  search: (row: Row) => readonly (string | null | undefined)[];
  /**
   * The ids of the projects the row belongs to: none, one, or several. An entity that is not kept in projects has
   * none, and offers neither a `project:` token nor Group by Project.
   */
  projects?: (row: Row) => readonly string[];
  /**
   * The authored reference a row is copied as, such as `[issue:<id>]`; null for a row of a kind without one. A list
   * whose declaration has none cannot select several rows.
   */
  reference?: (row: Row) => string | null;
  /** The name of the order a view gives its rows itself, where it has one; it is then a Sort choice. */
  naturalOrder?: string;
  defaultSort: EntitySort;
  /** The Group-by choice a view starts with, where it is not by project or none: a grouping field. */
  defaultGroupBy?: `field:${string}`;
};

/** The declaration of an entity kept in projects. */
export type ProjectEntityDeclaration<Row> = EntityDeclaration<Row> & Required<Pick<EntityDeclaration<Row>, 'projects'>>;

/** An entity's authored Markdown reference, `[<kind>:<short id>]`. */
export function authoredRef(ref: EntityRef): string {
  return `[${typedRef(ref)}]`;
}

function epochMs(value: string | number | null | undefined): number | null {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

const SORT_ONLY: FieldUses = { filter: false, group: false, sort: true };

/** Every timestamp sorts, and filters by relative and absolute bounds. */
const TIMESTAMP_USES: FieldUses = { filter: true, group: false, sort: true };

function pathBasename(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const parts = value.trim().replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? value.trim();
}

const ISSUE_KIND_LABELS = {
  bug: 'Bug', feature: 'Feature', maintenance: 'Maintenance', experiment: 'Experiment', tracker: 'Tracker', umbrella: 'Umbrella',
  annotation: 'Annotation', unknown: 'Unknown',
} as const;

const PRIORITY_LABELS = { low: 'Low', normal: 'Normal', high: 'High', urgent: 'Urgent' } as const;

const YES_NO = ['yes', 'no'] as const;
const YES_NO_LABELS = { yes: 'Yes', no: 'No' } as const;

export type IssueRow = { issue: IssueSummary; repo: IssueRepoSummary };

export const ISSUE_DECLARATION: ProjectEntityDeclaration<IssueRow> = {
  entity: 'issue',
  fields: [
    {
      key: 'status', label: 'Status', type: 'enum', ...stateVocabulary(LEDGER_ISSUE_STATUSES, STATES.issue), select: 'one', any: 'all',
      filter: true, group: true, sort: false,
      value: ({ issue }) => (issue.status === 'open' ? 'open' : 'closed'),
    },
    {
      key: 'resolution', label: 'Resolution', type: 'enum', ...stateVocabulary(LEDGER_ISSUE_RESOLUTIONS, STATES.issue), select: 'one',
      filter: true, group: true, sort: false,
      value: ({ issue }) => issue.resolution ?? null,
    },
    {
      key: 'kind', label: 'Kind', type: 'enum', ...vocabulary(LEDGER_ISSUE_KINDS, ISSUE_KIND_LABELS), select: 'many',
      filter: true, group: true, sort: false,
      value: ({ issue }) => normalizeLedgerIssueKind(issue.kind),
    },
    {
      key: 'priority', label: 'Priority', type: 'enum', ...vocabulary(LEDGER_PRIORITIES, PRIORITY_LABELS), select: 'many',
      filter: true, group: true, sort: true,
      value: ({ issue }) => normalizeLedgerIssuePriority(issue.priority),
    },
    tagField(({ issue }) => issue.tags),
    { key: 'title', label: 'Title', type: 'text', ...SORT_ONLY, value: ({ issue }) => issue.title },
    { key: 'created', label: 'Created', type: 'timestamp', ...TIMESTAMP_USES, value: ({ issue }) => epochMs(issue.created_at) },
  ],
  search: ({ issue, repo }) => [
    repo.project_key, repo.repo_id, repo.repo_name, repo.repo_root, pathBasename(repo.repo_root),
    issue.title, issue.id,
  ],
  projects: ({ repo }) => (repo.project_id ? [repo.project_id] : []),
  reference: ({ issue }) => authoredRef({ kind: 'issue', id: issue.id }),
  defaultSort: 'created:desc',
};

const APPROVAL_QUEUES = ['active', 'historical'] as const;
const HISTORICAL_APPROVAL_STATUSES = new Set(['completed', 'rejected', 'withdrawn', 'superseded', 'returned', 'dismissed', 'error']);

/**
 * The status a request presents. An ungated merge Mandible has admitted but not
 * yet landed waits for its requester's merge commit, not for approval, so it
 * presents as executing and never as pending.
 */
export function approvalStatus(request: { status?: string; state?: string; approval_required?: boolean | null }): string {
  const status = request.status || request.state || 'pending';
  return status === 'pending' && request.approval_required === false ? 'executing' : status;
}

/** Whether an approval status is final, which puts the request in the historical queue. */
export function isHistoricalApprovalStatus(status: string): boolean {
  return HISTORICAL_APPROVAL_STATUSES.has(status);
}

export const APPROVAL_DECLARATION: ProjectEntityDeclaration<MandibleRequest> = {
  entity: 'approval',
  fields: [
    {
      key: 'queue', label: 'Queue', type: 'enum', ...vocabulary(APPROVAL_QUEUES, { active: 'Active', historical: 'Historical' }), select: 'one', any: 'all', default: 'all',
      filter: true, group: false, sort: false,
      value: (request) => (isHistoricalApprovalStatus(approvalStatus(request)) ? 'historical' : 'active'),
    },
    {
      key: 'status', label: 'Status', type: 'enum', ...stateVocabulary(REQUEST_STATUSES, STATES.request), select: 'many',
      filter: true, group: true, sort: true,
      value: (request) => approvalStatus(request),
    },
    {
      key: 'type', label: 'Kind', type: 'enum', ...vocabulary(REQUEST_TYPES, Object.fromEntries(REQUEST_TYPES.map((type) => [type, VOCABULARY.requestType.entries[type].label])) as Record<(typeof REQUEST_TYPES)[number], string>), select: 'many',
      filter: true, group: true, sort: false,
      value: (request) => request.type ?? 'merge',
    },
    { key: 'branch', label: 'Branch', type: 'text', filter: true, group: true, sort: false, value: (request) => request.head_branch ?? request.head ?? null },
    tagField((request) => request.tags ?? []),
    { key: 'title', label: 'Title', type: 'text', ...SORT_ONLY, value: (request) => request.title ?? null },
    { key: 'created', label: 'Created', type: 'timestamp', ...TIMESTAMP_USES, value: (request) => epochMs(request.created_at) },
    { key: 'updated', label: 'Updated', type: 'timestamp', ...TIMESTAMP_USES, value: (request) => epochMs(request.updated_at) },
    { key: 'resolved', label: 'Resolved', type: 'timestamp', ...TIMESTAMP_USES, value: (request) => epochMs(request.resolved_at) },
  ],
  search: (request) => [
    request.id ?? request.request_id, request.title, request.status ?? request.state, request.type,
    request.repo, request.head_branch ?? request.head, request.base_branch ?? request.base, request.commit_message,
  ],
  projects: (request) => request.project_ids ?? [],
  reference: (request) => {
    const id = request.id || request.request_id;
    return id ? authoredRef({ kind: 'request', id }) : null;
  },
  naturalOrder: 'Queue',
  defaultSort: 'natural',
};

const LIFECYCLES = ['active', 'archived'] as const;

/** A row is archived while it has an archive time. `all` is the token that keeps both. */
function lifecycleField<Row>(archivedAt: (row: Row) => number | null | undefined, options: { any?: 'all' } = {}): EnumField<Row> {
  return {
    key: 'lifecycle', label: 'Lifecycle', type: 'enum', ...vocabulary(LIFECYCLES, { active: 'Active', archived: 'Archived' }), select: 'one', default: 'active', ...options,
    filter: true, group: false, sort: false,
    value: (row) => (archivedAt(row) == null ? 'active' : 'archived'),
  };
}

const PUBLICATION_MODES = ['reviewed-document', 'published-report'] as const;

export const BRIEFING_DECLARATION: ProjectEntityDeclaration<FeedbackCollection> = {
  entity: 'briefing',
  fields: [
    lifecycleField((briefing) => briefing.archivedAt, { any: 'all' }),
    {
      key: 'publication', label: 'Publication', type: 'enum', ...vocabulary(PUBLICATION_MODES, { 'reviewed-document': 'Reviewed document', 'published-report': 'Published report' }), select: 'many',
      filter: true, group: true, sort: false,
      value: (briefing) => briefing.publicationMode,
    },
    tagField((briefing) => briefing.tags),
    { key: 'unanswered', label: 'Unanswered', type: 'number', ...SORT_ONLY, value: (briefing) => briefing.unansweredDirectiveCount },
    { key: 'title', label: 'Title', type: 'text', ...SORT_ONLY, value: (briefing) => briefing.label },
    { key: 'created', label: 'Created', type: 'timestamp', ...TIMESTAMP_USES, value: (briefing) => epochMs(briefing.createdAt) },
    { key: 'updated', label: 'Updated', type: 'timestamp', ...TIMESTAMP_USES, value: (briefing) => epochMs(briefing.updatedAt) },
  ],
  search: (briefing) => [briefing.label, briefing.description, briefing.collectionId],
  projects: (briefing) => briefing.projectIds,
  reference: (briefing) => authoredRef({ kind: 'briefing', id: briefing.id }),
  naturalOrder: 'Activity',
  defaultSort: 'natural',
};

/** A group belongs to every project of a member of its current layout. */
function briefingGroupProjects(group: BriefingGroup): string[] {
  const projects = new Set<string>();
  for (const entry of group.current?.layout ?? []) {
    for (const leaf of entry.kind === 'subgroup' ? entry.members : [entry]) leaf.briefing.projectIds.forEach((id) => projects.add(id));
  }
  return [...projects].sort();
}


export const BRIEFING_GROUP_DECLARATION: ProjectEntityDeclaration<BriefingGroup> = {
  entity: 'briefing-group',
  fields: [
    lifecycleField((group) => group.archivedAt, { any: 'all' }),
    { key: 'title', label: 'Name', type: 'text', ...SORT_ONLY, value: (group) => group.name },
    { key: 'created', label: 'Created', type: 'timestamp', ...TIMESTAMP_USES, value: (group) => epochMs(group.createdAt) },
    { key: 'updated', label: 'Updated', type: 'timestamp', ...TIMESTAMP_USES, value: (group) => epochMs(group.updatedAt) },
  ],
  search: (group) => [group.name, group.key],
  projects: briefingGroupProjects,
  naturalOrder: 'Activity',
  defaultSort: 'natural',
};

export const CONVERSATION_SOURCE_LABELS: Readonly<Record<(typeof CONVERSATION_SOURCES)[number], string>> = {
  claude_code: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

/** A Chat sidebar row: a conversation, and the owner of the live session running it while one does. */
export type ChatSidebarConversation = ConversationSidebarConversation & { owner?: { display_name: string } | null };

export const CONVERSATION_DECLARATION: ProjectEntityDeclaration<ChatSidebarConversation> = {
  entity: 'conversation',
  fields: [
    lifecycleField((conversation) => conversation.archived_at),
    {
      key: 'source', label: 'Provider', type: 'enum', ...vocabulary(CONVERSATION_SOURCES, CONVERSATION_SOURCE_LABELS), select: 'many',
      filter: true, group: true, sort: false,
      value: (conversation) => conversation.source,
    },
    {
      key: 'starred', label: 'Starred', type: 'enum', ...vocabulary(YES_NO, YES_NO_LABELS), select: 'one',
      filter: true, group: false, sort: false,
      value: (conversation) => (conversation.starred ? 'yes' : 'no'),
    },
    {
      key: 'empty', label: 'Empty', type: 'enum', ...vocabulary(YES_NO, YES_NO_LABELS), select: 'one', any: 'all', default: 'no',
      filter: true, group: false, sort: false,
      value: (conversation) => (conversation.block_count > 0 ? 'no' : 'yes'),
    },
    tagField((conversation) => conversation.tags),
    { key: 'owner', label: 'Owner', type: 'text', filter: true, group: true, sort: false, value: (conversation) => conversation.owner?.display_name ?? null },
    { key: 'title', label: 'Title', type: 'text', filter: false, group: false, sort: false, value: (conversation) => conversation.title },
    { key: 'started', label: 'Started', type: 'timestamp', ...TIMESTAMP_USES, value: (conversation) => epochMs(conversation.started_at) },
    { key: 'blocks', label: 'Blocks', type: 'number', ...SORT_ONLY, value: (conversation) => conversation.block_count },
  ],
  search: (conversation) => [conversation.title, conversation.summary, conversation.id],
  projects: (conversation) => (conversation.canonical_project_id ? [conversation.canonical_project_id] : []),
  defaultSort: 'started:desc',
};

const ARTIFACT_SOURCE_KINDS = ['tracked_repo', 'local_only', 'managed', 'mixed'] as const;

/** A filter the artifact list request applies; the rows hold the values it filters on. */
const SERVER_FILTER = { filter: true, group: false, sort: false, select: 'one' } as const;

function artifactSchemes(artifact: ArtifactSeriesSummary): string[] {
  const latest = artifact.latest_artifact;
  if (!latest) return [];
  const uriScheme = latest.uri.match(/^([a-z][a-z0-9+.-]*):/i)?.[1]?.toLowerCase();
  return [...new Set([
    ...(latest.aliases ?? []).map((alias) => alias.scheme),
    ...(latest.alias_schemes ?? []),
    ...(uriScheme ? [uriScheme] : []),
  ])];
}

export const ARTIFACT_DECLARATION: ProjectEntityDeclaration<ArtifactSeriesSummary> = {
  entity: 'artifact',
  fields: [
    {
      key: 'source', label: 'Source', type: 'enum', ...vocabulary(ARTIFACT_SOURCE_KINDS, { tracked_repo: 'Tracked', local_only: 'Local', managed: 'Managed', mixed: 'Mixed' }), select: 'many',
      filter: true, group: true, sort: false,
      value: (artifact) => artifact.source_kind,
    },
    tagField((artifact) => artifact.tags),
    { key: 'scheme', label: 'Location', type: 'tags', ...SERVER_FILTER, value: artifactSchemes },
    { key: 'custody', label: 'Custody', type: 'text', ...SERVER_FILTER, value: (artifact) => artifact.latest_artifact?.custody_mode ?? null },
    { key: 'availability', label: 'Availability', type: 'text', ...SERVER_FILTER, value: (artifact) => artifact.latest_artifact?.availability ?? null },
    { key: 'provider', label: 'Provider', type: 'text', ...SERVER_FILTER, value: (artifact) => artifact.latest_artifact?.provider_id ?? null },
    { key: 'role', label: 'Role', type: 'text', ...SERVER_FILTER, value: (artifact) => artifact.latest_artifact?.role ?? null },
    {
      key: 'location', label: 'Path or locator', type: 'text', match: 'contains', ...SERVER_FILTER,
      value: (artifact) => artifact.latest_artifact?.uri ?? null,
    },
    { key: 'title', label: 'Title', type: 'text', ...SORT_ONLY, value: (artifact) => artifact.title ?? artifact.logical_name },
    { key: 'versions', label: 'Versions', type: 'number', ...SORT_ONLY, value: (artifact) => artifact.version_count },
    { key: 'created', label: 'Created', type: 'timestamp', ...TIMESTAMP_USES, value: (artifact) => epochMs(artifact.created_at) },
    { key: 'updated', label: 'Updated', type: 'timestamp', ...TIMESTAMP_USES, value: (artifact) => epochMs(artifact.updated_at) },
  ],
  search: (artifact) => [artifact.title, artifact.logical_name, artifact.ref, artifact.series_key],
  projects: (artifact) => artifact.project_ids,
  reference: (artifact) => authoredRef({ kind: 'artifact-series', id: artifact.ref || artifact.id }),
  defaultSort: 'updated:desc',
};

export const SPACE_DECLARATION: ProjectEntityDeclaration<Space & TaggedRow> = {
  entity: 'space',
  fields: [
    {
      key: 'renderer', label: 'Type', type: 'enum', ...vocabulary(SPACE_RENDERERS, Object.fromEntries(SPACE_RENDERERS.map((renderer) => [renderer, spaceTypeLabel(renderer)])) as Record<(typeof SPACE_RENDERERS)[number], string>), select: 'many',
      filter: true, group: true, sort: false,
      value: (space) => space.default_renderer,
    },
    tagField((space) => space.tags),
    { key: 'title', label: 'Title', type: 'text', ...SORT_ONLY, value: (space) => space.title },
    { key: 'created', label: 'Created', type: 'timestamp', ...TIMESTAMP_USES, value: (space) => space.created_at },
    { key: 'updated', label: 'Updated', type: 'timestamp', ...TIMESTAMP_USES, value: (space) => space.updated_at },
  ],
  search: (space) => [space.title, space.description, space.id],
  projects: (space) => (space.project_id ? [space.project_id] : []),
  naturalOrder: 'Project order',
  defaultSort: 'natural',
};

export function taskName(task: TaskInventoryItem): string {
  return task.source_kind === 'executor' ? task.task.display_name : task.reminder.revision.payload.message;
}

/** Executor tasks and Mandible's reminders. A reminder is kept in its project; an executor task is in none. */
export const TASK_DECLARATION: ProjectEntityDeclaration<TaskInventoryItem> = {
  entity: 'task',
  fields: [
    {
      key: 'source', label: 'Source', type: 'enum', ...vocabulary(['executor', 'mandible'], { executor: 'Executor', mandible: 'Reminders' }), select: 'one', any: 'all',
      filter: true, group: true, sort: false,
      value: (task) => task.source_kind,
    },
    {
      key: 'freshness', label: 'Executor freshness', type: 'enum', ...stateVocabulary(['current', 'stale', 'unknown'], STATES.freshness), select: 'one',
      any: 'all', filter: true, group: true, sort: false,
      value: (task) => (task.source_kind === 'executor' ? task.freshness : null),
    },
    tagField((task) => (task.source_kind === 'mandible' ? task.reminder.tags : [])),
    { key: 'name', label: 'Name', type: 'text', ...SORT_ONLY, value: taskName },
  ],
  search: (task) => (task.source_kind === 'executor'
    ? [task.task.display_name, task.task.task_id, task.executor, task.task.management_mode]
    : [task.reminder.revision.payload.message, task.reminder.project_key, task.reminder.lifecycle]),
  projects: (task) => (task.source_kind === 'mandible' ? [task.reminder.project_id] : []),
  naturalOrder: 'Inventory order',
  defaultSort: 'natural',
};

/** A linked issue's state, for the Issue field: open when any linked issue is open. */
export const BRANCH_ISSUE_STATES = ['open', 'closed', 'none'] as const;
export type BranchIssueState = (typeof BRANCH_ISSUE_STATES)[number];

/** A local branch as the Projects sidebar lists it, under its repository. */
export type BranchRow = {
  /** `<repo id>:<branch>`; Git branch names contain no colon. */
  id: string;
  repoId: string;
  repoTitle: string;
  repoPath: string;
  branch: string;
  excluded: boolean;
  status: BranchStatus;
  issueState: BranchIssueState;
  /** The ids and titles of the issues its work units belong to. */
  issues: readonly { id: string; title: string }[];
  /** Milliseconds since the epoch of its last commit, or 0 when unknown. */
  activity: number;
  /** Commits ahead of the default branch. */
  ahead: number;
};

/**
 * The Projects view's branches, grouped by repository. A row's project is its repository, not a ledger project;
 * `excluded` is read by the server, which lists excluded repositories only when asked to.
 */
export const BRANCH_DECLARATION: ProjectEntityDeclaration<BranchRow> = {
  entity: 'branch',
  fields: [
    {
      key: 'status', label: 'Status', type: 'enum',
      ...vocabulary(BRANCH_STATUSES, { uncommitted: 'Uncommitted', unpushed: 'Unpushed', ahead: 'Ahead', even: 'Even' }),
      select: 'many', filter: true, group: true, sort: false,
      value: (row) => row.status,
    },
    {
      key: 'issue', label: 'Issue state', type: 'enum',
      ...vocabulary(BRANCH_ISSUE_STATES, { open: 'Open issue', closed: 'Closed issue', none: 'No issue' }),
      select: 'many', filter: true, group: true, sort: false,
      value: (row) => row.issueState,
    },
    {
      key: 'excluded', label: 'Excluded', type: 'enum', ...vocabulary(YES_NO, { yes: 'Excluded', no: 'Included' }), select: 'one', any: 'all', default: 'no',
      filter: true, group: false, sort: false,
      value: (row) => (row.excluded ? 'yes' : 'no'),
    },
    { key: 'name', label: 'Name', type: 'text', ...SORT_ONLY, value: (row) => row.branch },
    { key: 'activity', label: 'Last activity', type: 'timestamp', ...TIMESTAMP_USES, value: (row) => row.activity || null },
    { key: 'ahead', label: 'Ahead', type: 'number', ...SORT_ONLY, value: (row) => row.ahead },
  ],
  search: (row) => [row.branch, row.repoTitle, row.repoPath, ...row.issues.flatMap((issue) => [issue.id, issue.title])],
  projects: (row) => [row.repoId],
  defaultSort: 'activity:desc',
};

const NOTIFICATION_KIND_LABELS = {
  request: 'Request', reminder: 'Reminder', credential_leak: 'Credential leak',
  convergence_failure: 'Convergence failure', message: 'Message',
  agenda_submission: 'Agenda review', agenda_close: 'Agenda item closed', agenda_reopen: 'Agenda item reopened', agenda_rule: 'Agenda rule changed', agenda_hand: 'Agenda items handed over',
} as const;

/** Whether a row is a notification for the user that the user has not read. */
export function notificationUnread(row: NotificationListItem): boolean {
  return row.recipient.kind === 'user' && row.delivered_at === null;
}

/**
 * The notification log, which the server filters and pages: `kind`, `unread` and the search text are read by the
 * server. Its recipients are the groups the rows name, the user's first, then sessions in the order given.
 */
export function notificationDeclaration(recipients: Vocabulary): EntityDeclaration<NotificationListItem> {
  return {
    entity: 'notification',
    fields: [
      {
        key: 'recipient', label: 'Recipient', type: 'enum', ...recipients, select: 'one',
        filter: false, group: true, sort: false,
        value: (row) => row.recipient.key,
      },
      {
        key: 'kind', label: 'Kind', type: 'enum', ...vocabulary(NOTIFICATION_SUBJECT_KINDS, NOTIFICATION_KIND_LABELS), select: 'many',
        filter: true, group: true, sort: false,
        value: (row) => row.subject.kind,
      },
      {
        key: 'unread', label: 'Unread', type: 'enum', ...vocabulary(['yes'], { yes: 'Unread' }), select: 'one',
        filter: true, group: false, sort: false,
        value: (row) => (notificationUnread(row) ? 'yes' : 'no'),
      },
    ],
    search: (row) => [row.title],
    naturalOrder: 'Newest first',
    defaultSort: 'natural',
    defaultGroupBy: 'field:recipient',
  };
}

/** The recipients of `rows` as a vocabulary: the user, then each session in the order its first row comes. */
export function notificationRecipients(rows: readonly NotificationListItem[]): Vocabulary {
  const labels: Record<string, string> = { user: 'You' };
  for (const row of rows) {
    if (row.recipient.kind === 'session' && !(row.recipient.key in labels)) labels[row.recipient.key] = row.recipient.name;
  }
  return { values: Object.keys(labels), valueLabels: labels };
}

const AGENDA_ROW_KINDS = ['ask', 'wait', 'note', 'rule', 'request', 'reminder'] as const;
const AGENDA_ROW_KIND_LABELS = { ask: 'Ask', wait: 'Wait', note: 'Note', rule: 'Rule', request: 'Request', reminder: 'Reminder' } as const;

/** The key of the agenda's session field, which the view's `session` route parameter sets rather than its query. */
export const AGENDA_SESSION_FIELD_KEY = 'session';

/** Agenda items across sessions, with the requests awaiting approval and the armed reminders they derive. */
export const AGENDA_DECLARATION: EntityDeclaration<AgendaRow> = {
  entity: 'agenda-item',
  fields: [
    {
      key: 'position', label: 'Position', type: 'enum', ...vocabulary(AGENDA_POSITIONS, POSITION_TITLES), select: 'many',
      filter: true, group: true, sort: false,
      value: rowPosition,
    },
    {
      key: 'kind', label: 'Kind', type: 'enum', ...vocabulary(AGENDA_ROW_KINDS, AGENDA_ROW_KIND_LABELS), select: 'many',
      filter: true, group: true, sort: false,
      value: (row) => (row.kind === 'item' ? row.item.kind : row.kind === 'approval' ? 'request' : 'reminder'),
    },
    {
      key: AGENDA_SESSION_FIELD_KEY, label: 'Session', type: 'text', select: 'one', filter: true, group: true, sort: false,
      value: (row) => (row.kind === 'item' ? holderRef(row.item) : null),
    },
    { key: 'title', label: 'Title', type: 'text', ...SORT_ONLY, value: (row) => agendaRowTitle(row) },
    { key: 'created', label: 'Created', type: 'timestamp', ...TIMESTAMP_USES, value: rowCreatedAt },
    { key: 'updated', label: 'Updated', type: 'timestamp', ...TIMESTAMP_USES, value: (row) => (row.kind === 'item' ? row.item.updated_at : rowCreatedAt(row)) },
  ],
  search: (row) => (row.kind === 'item'
    ? [row.item.title, row.item.body, row.item.short_id, row.item.agenda.name, row.item.holder?.agent_ref]
    : row.kind === 'approval' ? [row.approval.title, row.approval.short_id] : [row.reminder.revision.payload.message]),
  projects: (row) => (row.kind === 'item' && row.item.project ? [row.item.project.id] : []),
  reference: (row) => (row.kind === 'item' ? `[agenda-item:${row.item.short_id}]`
    : row.kind === 'approval' ? `[request:${row.approval.short_id}]` : null),
  naturalOrder: 'Agenda',
  defaultSort: 'natural',
  defaultGroupBy: 'field:position',
};

/** The title a row is shown and sorted by. */
export function agendaRowTitle(row: AgendaRow): string {
  return row.kind === 'item' ? row.item.title : row.kind === 'approval' ? row.approval.title : row.reminder.revision.payload.message;
}
