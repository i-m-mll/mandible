import { AUTH_REQUEST_STATUSES, AUTH_REQUEST_TYPES } from '../../../src/contracts';
import { CONVERSATION_SOURCES } from '../../../src/parsers/types';
import type { ArtifactSeriesSummary, BriefingGroup, ConversationSidebarConversation } from '../api';
import type { AuthRequest } from '../views/auth';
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
export type EnumField<Row> = FieldBase & {
  type: 'enum';
  values: readonly string[];
  select: 'one' | 'many';
  any?: string;
  value: (row: Row) => string | null;
};

export type TagsField<Row> = FieldBase & {
  type: 'tags';
  value: (row: Row) => readonly string[];
};

export type TextField<Row> = FieldBase & {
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

export type EntityKind = 'issue' | 'approval' | 'briefing' | 'briefing-group' | 'conversation' | 'artifact';

export type EntityDeclaration<Row> = {
  entity: EntityKind;
  fields: readonly EntityField<Row>[];
  /** The strings free search text is matched against. */
  search: (row: Row) => readonly (string | null | undefined)[];
  /** The ids of the projects the row belongs to: none, one, or several. */
  projects: (row: Row) => readonly string[];
};

function epochMs(value: string | number | null | undefined): number | null {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

const SORT_ONLY: FieldUses = { filter: false, group: false, sort: true };

function pathBasename(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const parts = value.trim().replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? value.trim();
}

export type IssueRow = { issue: IssueSummary; repo: IssueRepoSummary };

export const ISSUE_DECLARATION: EntityDeclaration<IssueRow> = {
  entity: 'issue',
  fields: [
    {
      key: 'status', label: 'Status', type: 'enum', values: LEDGER_ISSUE_STATUSES, select: 'one', any: 'all',
      filter: true, group: true, sort: false,
      value: ({ issue }) => (issue.status === 'open' ? 'open' : 'closed'),
    },
    {
      key: 'resolution', label: 'Resolution', type: 'enum', values: LEDGER_ISSUE_RESOLUTIONS, select: 'one',
      filter: true, group: true, sort: false,
      value: ({ issue }) => issue.resolution ?? null,
    },
    {
      key: 'kind', label: 'Kind', type: 'enum', values: LEDGER_ISSUE_KINDS, select: 'many',
      filter: true, group: true, sort: false,
      value: ({ issue }) => normalizeLedgerIssueKind(issue.kind),
    },
    {
      key: 'priority', label: 'Priority', type: 'enum', values: LEDGER_PRIORITIES, select: 'many',
      filter: true, group: true, sort: true,
      value: ({ issue }) => normalizeLedgerIssuePriority(issue.priority),
    },
    { key: 'label', label: 'Label', type: 'tags', filter: false, group: true, sort: false, value: ({ issue }) => issue.labels },
    { key: 'title', label: 'Title', type: 'text', ...SORT_ONLY, value: ({ issue }) => issue.title },
    { key: 'created', label: 'Created', type: 'timestamp', ...SORT_ONLY, value: ({ issue }) => epochMs(issue.created_at) },
  ],
  search: ({ issue, repo }) => [
    repo.project_key, repo.repo_id, repo.repo_name, repo.repo_root, pathBasename(repo.repo_root),
    issue.title, issue.id,
  ],
  projects: ({ repo }) => (repo.project_id ? [repo.project_id] : []),
};

export const APPROVAL_DECLARATION: EntityDeclaration<AuthRequest> = {
  entity: 'approval',
  fields: [
    {
      key: 'status', label: 'Status', type: 'enum', values: AUTH_REQUEST_STATUSES, select: 'many',
      filter: true, group: true, sort: false,
      value: (request) => request.status ?? request.state ?? null,
    },
    {
      key: 'type', label: 'Type', type: 'enum', values: AUTH_REQUEST_TYPES, select: 'many',
      filter: true, group: true, sort: false,
      value: (request) => request.type ?? 'merge',
    },
    { key: 'branch', label: 'Branch', type: 'text', filter: false, group: true, sort: false, value: (request) => request.head_branch ?? request.head ?? null },
    { key: 'title', label: 'Title', type: 'text', ...SORT_ONLY, value: (request) => request.title ?? null },
    { key: 'created', label: 'Created', type: 'timestamp', ...SORT_ONLY, value: (request) => epochMs(request.created_at) },
    { key: 'updated', label: 'Updated', type: 'timestamp', ...SORT_ONLY, value: (request) => epochMs(request.updated_at) },
    { key: 'resolved', label: 'Resolved', type: 'timestamp', ...SORT_ONLY, value: (request) => epochMs(request.resolved_at) },
  ],
  search: (request) => [
    request.id ?? request.request_id, request.title, request.status ?? request.state, request.type,
    request.repo, request.head_branch ?? request.head, request.base_branch ?? request.base, request.commit_message,
  ],
  projects: (request) => request.project_ids ?? [],
};

const PUBLICATION_MODES = ['reviewed-document', 'published-report'] as const;

export const BRIEFING_DECLARATION: EntityDeclaration<FeedbackCollection> = {
  entity: 'briefing',
  fields: [
    {
      key: 'publication', label: 'Publication', type: 'enum', values: PUBLICATION_MODES, select: 'many',
      filter: true, group: true, sort: false,
      value: (briefing) => briefing.publicationMode,
    },
    { key: 'unanswered', label: 'Unanswered', type: 'number', ...SORT_ONLY, value: (briefing) => briefing.unansweredDirectiveCount },
    { key: 'title', label: 'Title', type: 'text', ...SORT_ONLY, value: (briefing) => briefing.label },
    { key: 'created', label: 'Created', type: 'timestamp', ...SORT_ONLY, value: (briefing) => epochMs(briefing.createdAt) },
    { key: 'updated', label: 'Updated', type: 'timestamp', ...SORT_ONLY, value: (briefing) => epochMs(briefing.updatedAt) },
  ],
  search: (briefing) => [briefing.label, briefing.description, briefing.collectionId],
  projects: (briefing) => briefing.projectIds,
};

/** A group belongs to every project of a member of its current layout, tracked members included. */
function briefingGroupProjects(group: BriefingGroup): string[] {
  const projects = new Set<string>();
  for (const entry of group.current?.layout ?? []) {
    const leaves = entry.kind === 'subgroup'
      ? entry.members ?? entry.briefings.map((briefing) => ({ kind: 'briefing' as const, briefing }))
      : [entry];
    for (const leaf of leaves) {
      if (leaf.kind === 'briefing') leaf.briefing.projectIds.forEach((id) => projects.add(id));
      else projects.add(leaf.tracked.project_id);
    }
  }
  return [...projects].sort();
}

export const BRIEFING_GROUP_DECLARATION: EntityDeclaration<BriefingGroup> = {
  entity: 'briefing-group',
  fields: [
    { key: 'title', label: 'Name', type: 'text', ...SORT_ONLY, value: (group) => group.name },
    { key: 'created', label: 'Created', type: 'timestamp', ...SORT_ONLY, value: (group) => epochMs(group.createdAt) },
    { key: 'updated', label: 'Updated', type: 'timestamp', ...SORT_ONLY, value: (group) => epochMs(group.updatedAt) },
  ],
  search: (group) => [group.name, group.key],
  projects: briefingGroupProjects,
};

export const CONVERSATION_DECLARATION: EntityDeclaration<ConversationSidebarConversation> = {
  entity: 'conversation',
  fields: [
    {
      key: 'source', label: 'Provider', type: 'enum', values: CONVERSATION_SOURCES, select: 'many',
      filter: true, group: true, sort: false,
      value: (conversation) => conversation.source,
    },
    { key: 'title', label: 'Title', type: 'text', ...SORT_ONLY, value: (conversation) => conversation.title },
    { key: 'started', label: 'Started', type: 'timestamp', ...SORT_ONLY, value: (conversation) => epochMs(conversation.started_at) },
    { key: 'blocks', label: 'Blocks', type: 'number', ...SORT_ONLY, value: (conversation) => conversation.block_count },
  ],
  search: (conversation) => [conversation.title, conversation.summary, conversation.id],
  projects: (conversation) => (conversation.canonical_project_id ? [conversation.canonical_project_id] : []),
};

const ARTIFACT_SOURCE_KINDS = ['tracked_repo', 'local_only', 'managed', 'mixed'] as const;

export const ARTIFACT_DECLARATION: EntityDeclaration<ArtifactSeriesSummary> = {
  entity: 'artifact',
  fields: [
    {
      key: 'source', label: 'Source', type: 'enum', values: ARTIFACT_SOURCE_KINDS, select: 'many',
      filter: true, group: true, sort: false,
      value: (artifact) => artifact.source_kind,
    },
    { key: 'title', label: 'Title', type: 'text', ...SORT_ONLY, value: (artifact) => artifact.title ?? artifact.logical_name },
    { key: 'versions', label: 'Versions', type: 'number', ...SORT_ONLY, value: (artifact) => artifact.version_count },
    { key: 'created', label: 'Created', type: 'timestamp', ...SORT_ONLY, value: (artifact) => epochMs(artifact.created_at) },
    { key: 'updated', label: 'Updated', type: 'timestamp', ...SORT_ONLY, value: (artifact) => epochMs(artifact.updated_at) },
  ],
  search: (artifact) => [artifact.title, artifact.logical_name, artifact.ref, artifact.series_key],
  projects: (artifact) => artifact.project_ids,
};
