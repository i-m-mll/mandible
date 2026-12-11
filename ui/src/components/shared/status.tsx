import type { ColorToken, StatusEntry, StatusTable } from '@window-shell/react/indicators';
import {
  REQUEST_STATUSES,
  type AgendaItemKind,
  type AgendaItemState,
  type RequestActionState,
  type RequestStatus,
  type RequestType,
  type IssueStateFacts,
  type LivenessState,
  type ManagedReminderLifecycle,
  type TaskActivationState,
  type TaskExecutorFreshness,
  type WorkUnitState,
} from '../../../../src/contracts';
import type { BriefingRoundProjection, RepoCommitClassification } from '../../api';
import { Icon, type IconName } from '../icons/Icon';
import { IssueProgressRing } from '../icons/IssueProgressRing';

export type { StatusEntry } from '@window-shell/react/indicators';

const TONE = {
  success: '--status-success-fg',
  danger: '--status-danger-fg',
  warning: '--status-warning-fg',
  running: '--status-info-fg',
  waiting: '--text-secondary',
  muted: '--text-muted',
} as const satisfies Record<string, ColorToken>;

type Tone = keyof typeof TONE;

function state(label: string, tone: Tone, icon: IconName): StatusEntry {
  return { label, color: TONE[tone], icon: <Icon name={icon} size={14} /> };
}

function running(label: string): StatusEntry {
  return { label, color: TONE.running, running: true };
}

export type StepState = 'done' | 'failed' | 'running' | 'waiting' | 'skipped' | 'warning';
export type IssueState = 'open' | 'closed' | 'delivered' | 'duplicate' | 'wontfix';
export type BranchState = 'clean' | 'dirty';

/** Every state the app displays: an entity's lifecycle, and the steps and rows inside it. */
export const STATES = {
  step: {
    done: state('Done', 'success', 'stateDone'),
    failed: state('Failed', 'danger', 'stateFailed'),
    running: running('Running'),
    waiting: state('Waiting', 'waiting', 'stateWaiting'),
    skipped: state('Skipped', 'muted', 'stateBlocked'),
    warning: state('Warning', 'warning', 'stateWarning'),
  } satisfies StatusTable<StepState>,
  issue: {
    open: state('Open', 'waiting', 'stateWaiting'),
    closed: state('Closed', 'muted', 'stateStopped'),
    delivered: state('Delivered', 'success', 'stateDone'),
    duplicate: state('Duplicate', 'muted', 'stateDuplicate'),
    wontfix: state("Won't fix", 'muted', 'stateBlocked'),
  } satisfies StatusTable<IssueState>,
  request: {
    pending: state('Pending', 'waiting', 'stateWaiting'),
    approved: state('Queued', 'running', 'stateQueued'),
    executing: running('Running'),
    completed: state('Completed', 'success', 'stateDone'),
    needs_rebase: state('Needs rebase', 'warning', 'stateWarning'),
    failed: state('Failed', 'danger', 'stateFailed'),
    expired: state('Expired', 'danger', 'stateQueued'),
    rejected: state('Rejected', 'danger', 'stateBlocked'),
    returned: state('Returned', 'warning', 'stateReturned'),
    withdrawn: state('Withdrawn', 'muted', 'stateWithdrawn'),
    superseded: state('Superseded', 'muted', 'stateSuperseded'),
    dismissed: state('Dismissed', 'muted', 'stateStopped'),
  } satisfies StatusTable<RequestStatus>,
  action: {
    staged: state('Staged', 'waiting', 'stateWaiting'),
    applied: state('Done', 'success', 'stateDone'),
    failed: state('Failed', 'danger', 'stateFailed'),
    skipped_stale: state('Skipped stale', 'muted', 'stateBlocked'),
    skipped_held: state('Still held', 'muted', 'stateBlocked'),
    vetoed: state('Vetoed', 'muted', 'stateBlocked'),
  } satisfies StatusTable<RequestActionState>,
  session: {
    live: state('Live', 'success', 'stateOpen'),
    stopped: state('Stopped', 'muted', 'stateStopped'),
    unknown: state('Liveness unknown', 'muted', 'stateWaiting'),
  } satisfies StatusTable<LivenessState>,
  workUnit: {
    open: running('Open'),
    committed: state('Committed', 'warning', 'stateCommitted'),
    resolved: state('Resolved', 'success', 'stateMerged'),
    abandoned: state('Abandoned', 'muted', 'stateBlocked'),
  } satisfies StatusTable<WorkUnitState>,
  freshness: {
    current: state('Current', 'success', 'stateDone'),
    stale: state('Stale', 'warning', 'stateWarning'),
    unknown: state('Freshness unknown', 'muted', 'stateWaiting'),
  } satisfies StatusTable<TaskExecutorFreshness>,
  taskActivation: {
    never_activated: state('Never activated', 'waiting', 'stateWaiting'),
    activated: state('Activated', 'success', 'stateDone'),
    operator_disabled: state('Disabled by operator', 'muted', 'stateStopped'),
    deployment_invalidated: state('Invalidated by deployment', 'warning', 'stateWarning'),
    unknown: state('Activation unknown', 'muted', 'stateWaiting'),
  } satisfies StatusTable<TaskActivationState | 'unknown'>,
  reminder: {
    armed: state('Armed', 'waiting', 'reminderArmed'),
    completed: state('Completed', 'success', 'reminderCompleted'),
    cancelled: state('Cancelled', 'muted', 'reminderCancelled'),
  } satisfies StatusTable<ManagedReminderLifecycle>,
  branch: {
    clean: state('Clean', 'success', 'stateStopped'),
    dirty: state('Dirty', 'warning', 'stateOpen'),
  } satisfies StatusTable<BranchState>,
  /** Where a commit listed on a branch stands against the default branch. */
  commitClass: {
    unique: state('On this branch', 'running', 'stateCommitted'),
    'pre-branch-point': state('Before the branch point', 'muted', 'stateCommitted'),
    'merged-elsewhere': state('Merged into the default branch', 'success', 'stateDone'),
  } satisfies StatusTable<RepoCommitClassification>,
  /** A notification for the user is unread or read; one for a session is delivered or not. */
  notification: {
    unread: state('Unread', 'running', 'stateOpen'),
    read: state('Read', 'muted', 'stateDone'),
    undelivered: state('Undelivered', 'waiting', 'stateWaiting'),
    delivered: state('Delivered', 'success', 'stateDone'),
  } satisfies StatusTable<'unread' | 'read' | 'undelivered' | 'delivered'>,
  agendaItem: {
    open: state('Open', 'waiting', 'stateWaiting'),
    closed: state('Closed', 'muted', 'stateDone'),
  } satisfies StatusTable<AgendaItemState['status']>,
  briefingRound: {
    open: state('Awaiting review', 'waiting', 'stateWaiting'),
    submitted: state('Submitted', 'success', 'stateDone'),
  } satisfies StatusTable<BriefingRoundProjection['state']>,
  briefingAnnotations: {
    unsent: state('Unsubmitted annotations', 'warning', 'stateUnsent'),
    unsentPrior: state('Unsubmitted annotations on prior versions', 'warning', 'stateUnsent'),
  },
} as const;

/** An agenda item's state, labelled with its kind, as in "Open ask". */
export function agendaItemState(kind: AgendaItemKind, status: AgendaItemState['status']): StatusEntry {
  const entry = STATES.agendaItem[status];
  return relabel(entry, `${entry.label} ${kind}`);
}

/** A table entry under a more specific label, such as the step it describes. */
export function relabel(entry: StatusEntry, label: string): StatusEntry {
  return { ...entry, label };
}

/** A value outside any table, from a newer daemon or a source with free-form states, shown under its own name. */
export function unlisted(value: string): StatusEntry {
  return state(value.charAt(0).toUpperCase() + value.slice(1).replaceAll('_', ' '), 'muted', 'stateWaiting');
}

function listed<State extends string>(table: StatusTable<State>, value: string): StatusEntry {
  return value in table ? table[value as State] : unlisted(value);
}

const EXECUTING_LABEL: Record<RequestType, string> = {
  merge: 'Merging',
  commit: 'Committing',
  'force-push': 'Force-pushing',
  'branch-delete': 'Deleting',
  'config-change': 'Updating',
  'data-delete': 'Deleting',
  'custody-transfer': 'Transferring',
};

const COMPLETED_LABEL: Record<RequestType, string> = {
  merge: 'Merged',
  commit: 'Committed',
  'force-push': 'Force-pushed',
  'branch-delete': 'Deleted',
  'config-change': 'Updated',
  'data-delete': 'Deleted',
  'custody-transfer': 'Transferred',
};

/** An approval request's lifecycle state. Post-merge work is a step of a completed request, not a state of its own. */
export function requestState(status: string, type: RequestType): StatusEntry {
  if (!(REQUEST_STATUSES as readonly string[]).includes(status)) return unlisted(status);
  const known = status as RequestStatus;
  if (known === 'executing') return relabel(STATES.request.executing, EXECUTING_LABEL[type]);
  if (known === 'completed') return relabel(STATES.request.completed, COMPLETED_LABEL[type]);
  return STATES.request[known];
}

/** An issue's lifecycle state alone: open, or closed under its resolution. For historical states, which have no claim or children. */
export function issueLifecycleState(status: string, resolution: string | null | undefined): StatusEntry {
  if (status === 'open') return STATES.issue.open;
  return resolution ? listed(STATES.issue, resolution) : STATES.issue.closed;
}

/** A current issue's state: its lifecycle, whether work on it is in progress, and how far its direct children are closed. */
export function issueState(issue: IssueStateFacts): StatusEntry {
  const { children } = issue;
  if (issue.status === 'closed') {
    const entry = issueLifecycleState(issue.status, issue.resolution);
    return children && issue.resolution === 'delivered' ? state(entry.label, 'success', 'stateDeliveredAll') : entry;
  }
  if (!children) return issue.claimed ? state('Claimed', 'waiting', 'stateClaimed') : STATES.issue.open;
  const working = children.claimed > 0 ? ` · ${children.claimed} claimed` : issue.claimed ? ' · claimed' : '';
  return {
    label: `${children.closed}/${children.total} closed${working}`,
    color: TONE[children.closed === children.total ? 'success' : 'waiting'],
    icon: <IssueProgressRing closed={children.closed} total={children.total} dot={working !== ''} />,
  };
}

/** A session's liveness; a session record's `active` and `ended` are its live and stopped. */
export function sessionState(liveness: string): StatusEntry {
  if (liveness === 'active') return STATES.session.live;
  if (liveness === 'ended') return STATES.session.stopped;
  return listed(STATES.session, liveness);
}

export function workUnitState(value: string): StatusEntry {
  return listed(STATES.workUnit, value);
}

/** A run's state as an agent workflow or acceptance phase reports it. */
export function stepState(status: string): StatusEntry {
  switch (status) {
    case 'running': return STATES.step.running;
    case 'passed':
    case 'completed':
    case 'complete':
    case 'done': return STATES.step.done;
    case 'failed': return STATES.step.failed;
    case 'warning':
    case 'stale': return STATES.step.warning;
    case 'skipped': return STATES.step.skipped;
    case 'pending':
    case 'none': return STATES.step.waiting;
    default: return unlisted(status);
  }
}
