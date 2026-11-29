import { useEffect, useRef, useState } from 'react';

import {
  canPerformOperation,
  createTrashEntry,
  getRepoAudit,
  type InstanceInfo,
  type RepoAudit,
  type RepoAuditEntry,
  type TrashCreateOutcome,
} from '../../api';
import { useViewActive } from '../../app-shell';
import { DetailPaneNotice } from '../../components/shared/DetailPaneNotice';
import { REPOS_SCAN_SKIP_WINDOW_MS } from '../../../../src/contracts';

type AuditLoadState = {
  loading: boolean;
  error: string | null;
};

type AuditNotice = {
  kind: 'success' | 'error';
  text: string;
};

/** When a read was issued, and under which scan generation. */
type Freshness = { requestedAt: number; generation: number };

function isFresh(freshness: Freshness | undefined, generation: number, now: number): boolean {
  return freshness !== undefined
    && freshness.generation === generation
    && now - freshness.requestedAt < REPOS_SCAN_SKIP_WINDOW_MS;
}

const AUDIT_GROUPS: Array<{
  title: string;
  classifications: RepoAuditEntry['classification'][];
}> = [
  { title: 'Safe candidates', classifications: ['safe_candidate'] },
  { title: 'Unique commits', classifications: ['unique_commits'] },
  { title: 'Dirty worktrees', classifications: ['dirty_worktree'] },
  { title: 'Protected, default, or current', classifications: ['protected', 'current'] },
  { title: 'Unknown or ambiguous', classifications: ['unknown'] },
  { title: 'App-managed or detached', classifications: ['app_managed'] },
];

function auditEntryKey(entry: RepoAuditEntry): string {
  return `${entry.kind}:${entry.branch ?? ''}:${entry.worktree_path ?? ''}`;
}

function auditEntryLabel(entry: RepoAuditEntry): string {
  return entry.branch || entry.worktree_path || 'Detached worktree';
}

function auditClassificationLabel(classification: RepoAuditEntry['classification']): string {
  return classification.replaceAll('_', ' ');
}

function trashOutcomeText(
  entry: RepoAuditEntry,
  outcome: TrashCreateOutcome | undefined,
  ok: boolean,
  error: string | undefined,
): AuditNotice {
  const branch = entry.branch || 'the branch';
  const path = outcome?.worktree_path || entry.worktree_path;
  if (!outcome) {
    return {
      kind: 'error',
      text: `Cleanup outcome is unknown${error ? `: ${error}.` : '.'} Refresh the audit before continuing.`,
    };
  }
  if (ok && outcome?.worktree_removed) {
    const branchText = outcome.branch_removed
      ? `Branch ref ${branch} and worktree ${path || 'at the reported path'} were removed`
      : `Worktree ${path || 'at the reported path'} was removed, but branch ref ${branch} remains`;
    return {
      kind: outcome.branch_removed ? 'success' : 'error',
      text: `${branchText} in reversible Mandible custody. Do not continue work in ${path || 'that worktree path'}.`,
    };
  }
  if (ok && outcome?.branch_removed) {
    return {
      kind: 'success',
      text: `Branch ref ${branch} was removed into reversible Mandible custody. No worktree was removed.`,
    };
  }
  const facts: string[] = [];
  if (outcome?.worktree_removed) {
    facts.push(`Worktree ${path || 'at the reported path'} was already removed; do not continue work there.`);
  } else {
    facts.push('No worktree was removed.');
  }
  if (outcome?.branch_removed) facts.push(`Branch ref ${branch} was already removed.`);
  else facts.push(`Branch ref ${branch} was not removed.`);
  return {
    kind: 'error',
    text: `Cleanup did not complete${error ? `: ${error}.` : '.'} ${facts.join(' ')}`,
  };
}

export function BranchAuditPanel({
  repoTitle,
  audit,
  loadState,
  unavailableReason,
  capabilityReason,
  instance,
  confirmingKey,
  actingKey,
  notice,
  onRefresh,
  onConfirm,
  onCancel,
  onTrash,
}: {
  repoTitle: string;
  audit: RepoAudit | null;
  loadState: AuditLoadState;
  unavailableReason: string | null;
  capabilityReason: string;
  instance?: InstanceInfo | null;
  confirmingKey: string | null;
  actingKey: string | null;
  notice: AuditNotice | null;
  onRefresh: () => void;
  onConfirm: (key: string) => void;
  onCancel: () => void;
  onTrash: (entry: RepoAuditEntry) => void;
}): JSX.Element {
  const entries = Array.isArray(audit?.entries) ? audit.entries : [];
  const activeNotice = unavailableReason
    ? { kind: 'info' as const, text: unavailableReason }
    : loadState.error
      ? { kind: 'error' as const, text: `Branch audit could not be refreshed: ${loadState.error}` }
      : notice;
  return (
    <div className="projects-audit__content">
      <div className="projects-audit__actions">
        {activeNotice ? (
          <DetailPaneNotice severity={activeNotice.kind === 'error' ? 'error' : 'info'} density="compact">
            {activeNotice.text}
          </DetailPaneNotice>
        ) : null}
        <button
          type="button"
          className="btn btn--xs btn--ghost"
          disabled={loadState.loading || unavailableReason !== null}
          onClick={onRefresh}
          title={unavailableReason ?? 'Run a live Git branch audit'}
        >
          {loadState.loading ? 'Auditing\u2026' : 'Run audit'}
        </button>
      </div>
          <p className="projects-audit__intro">
            Review one local branch at a time. Eligible branches move into reversible Mandible custody;
            remote branches are never deleted here.
          </p>
          {audit?.maintenance_issue_note ? (
            <p className="projects-audit__maintenance-note">
              {audit.maintenance_issue_note}
              {audit.maintenance_issue_ref ? ` (${audit.maintenance_issue_ref})` : ''}
            </p>
          ) : null}
          {audit && !audit.worktree_inventory_known ? (
            <p className="projects-audit-entry__disabled" role="status">
              Worktree inventory is unknown. Preserve all entries until a refresh succeeds.
            </p>
          ) : null}
          {unavailableReason ? null : loadState.loading && !audit ? (
            <div className="empty-state">Auditing {repoTitle}\u2026</div>
          ) : entries.length === 0 ? (
            <div className="empty-state">No local branch or worktree audit entries.</div>
          ) : (
            AUDIT_GROUPS.map((group) => {
              const groupEntries = entries.filter((entry) =>
                group.classifications.includes(entry.classification));
              if (groupEntries.length === 0) return null;
              return (
                <section className="projects-audit-group" key={group.title}>
                  <h5>{group.title} <span>{groupEntries.length}</span></h5>
                  <div className="projects-audit-group__entries">
                    {groupEntries.map((entry) => {
                      const key = auditEntryKey(entry);
                      const domId = `projects-audit-${encodeURIComponent(key)}`;
                      const label = auditEntryLabel(entry);
                      const confirming = confirmingKey === key;
                      const entryEligible = Boolean(
                        entry.kind === 'branch' &&
                        entry.classification === 'safe_candidate' &&
                        entry.trash_request &&
                        entry.trash_command,
                      );
                      const actionEnabled = entryEligible && canPerformOperation(
                        instance,
                        'POST',
                        '/api/v1/trash',
                        entry.trash_request,
                      );
                      const disabledReason = !entryEligible
                        ? entry.reason || 'This entry must be preserved.'
                        : actionEnabled
                          ? null
                          : `Trash actions are ${capabilityReason.toLowerCase()}`;
                      return (
                        <article className="projects-audit-entry" key={key}>
                          <div className="projects-audit-entry__heading">
                            <div>
                              <h6>{label}</h6>
                              <span className="projects-audit-entry__classification">
                                {entry.preserve_by_default ? 'Preserved' : 'Eligible'} ·{' '}
                                {auditClassificationLabel(entry.classification)}
                              </span>
                            </div>
                            <button
                              type="button"
                              className="btn btn--xs btn--danger-outline"
                              disabled={!actionEnabled || actingKey !== null}
                              aria-describedby={!actionEnabled ? `${domId}-disabled-reason` : undefined}
                              onClick={() => onConfirm(key)}
                            >
                              Review trash action
                            </button>
                          </div>
                          <p className="projects-audit-entry__reason">{entry.reason}</p>
                          <dl className="projects-audit-entry__facts">
                            <div><dt>Proof</dt><dd>{entry.proof.kind}</dd></div>
                            <div><dt>Detail</dt><dd>{entry.proof.merged === null ? 'Merge status unknown' : entry.proof.merged ? `Merged into ${entry.proof.default_branch || 'default'}` : `Not merged into ${entry.proof.default_branch || 'default'}`}</dd></div>
                            <div><dt>Default</dt><dd>{entry.default_branch || 'unknown'}</dd></div>
                            <div><dt>Ahead / behind</dt><dd>{entry.ahead_default ?? 'unknown'} / {entry.behind_default ?? 'unknown'}</dd></div>
                            <div><dt>Dirty</dt><dd>{entry.status_known ? (entry.dirty ? 'yes' : 'no') : 'unknown'}</dd></div>
                            <div><dt>Project</dt><dd>{entry.ambiguous_project ? 'ambiguous' : entry.canonical_project ? entry.canonical_project_id || 'canonical' : 'unknown'}</dd></div>
                            <div><dt>Path</dt><dd><code>{entry.worktree_path || 'No worktree'}</code></dd></div>
                          </dl>
                          {entry.blockers.length > 0 ? (
                            <div className="projects-audit-entry__blockers">
                              <strong>Blockers:</strong> {entry.blockers.join(', ')}
                            </div>
                          ) : null}
                          <div className="projects-audit-entry__command">
                            <strong>Command:</strong> <code>{entry.trash_command || 'No cleanup command authorized'}</code>
                          </div>
                          {!actionEnabled ? (
                            <p id={`${domId}-disabled-reason`} className="projects-audit-entry__disabled">
                              Action disabled: {disabledReason}
                            </p>
                          ) : null}
                          {confirming ? (
                            <div
                              className="projects-audit-confirm"
                              role="dialog"
                              aria-modal="true"
                              aria-labelledby={`${domId}-confirm-title`}
                            >
                              <strong id={`${domId}-confirm-title`}>Move {entry.branch} into reversible custody?</strong>
                              <p>
                                Branch <code>{entry.branch}</code>
                                {entry.worktree_path ? <> and worktree <code>{entry.worktree_path}</code></> : ' has no worktree'}.
                                {' '}Mandible will preserve a recoverable snapshot before removing anything.
                              </p>
                              <div className="projects-audit-confirm__actions">
                                <button
                                  type="button"
                                  className="btn btn--xs btn--danger"
                                  autoFocus
                                  disabled={actingKey !== null}
                                  onClick={() => onTrash(entry)}
                                >
                                  {actingKey === key ? 'Moving to trash\u2026' : `Confirm trash ${entry.branch}`}
                                </button>
                                <button
                                  type="button"
                                  className="btn btn--xs btn--ghost"
                                  disabled={actingKey !== null}
                                  onClick={onCancel}
                                >
                                  Cancel
                                </button>
                              </div>
                            </div>
                          ) : null}
                        </article>
                      );
                    })}
                  </div>
                </section>
              );
            })
          )}
    </div>
  );
}

/**
 * A repository's branch audit: read while the view is active, again after each scan, and on Run audit; and the trash
 * action on an eligible entry, which rescans and refreshes the audit after it settles.
 */
export function useBranchAudit({ repoId, instance, scanGeneration, rescan }: {
  repoId: string;
  instance: InstanceInfo | null;
  scanGeneration: number;
  rescan(): Promise<void>;
}) {
  const viewActive = useViewActive();
  const [audit, setAudit] = useState<RepoAudit | null>(null);
  const [loadState, setLoadState] = useState<AuditLoadState>({ loading: false, error: null });
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null);
  const [actingKey, setActingKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<AuditNotice | null>(null);
  const sequence = useRef(0);
  const freshness = useRef<Freshness | undefined>(undefined);
  const generationRef = useRef(scanGeneration);
  generationRef.current = scanGeneration;
  const auditPath = `/api/repos/${encodeURIComponent(repoId)}/audit`;
  const canAudit = canPerformOperation(instance, 'GET', auditPath);
  const canRunScan = canPerformOperation(instance, 'POST', '/api/repos/scan');

  const load = async (options: { refresh?: boolean } = {}) => {
    const current = ++sequence.current;
    if (!canAudit) {
      setLoadState({ loading: false, error: null });
      return;
    }
    freshness.current = { requestedAt: Date.now(), generation: generationRef.current };
    setLoadState({ loading: true, error: null });
    try {
      const next = await getRepoAudit(repoId, options);
      if (sequence.current !== current) return;
      setAudit(next);
      setLoadState({ loading: false, error: null });
    } catch (error) {
      if (sequence.current !== current) return;
      freshness.current = undefined;
      setLoadState({ loading: false, error: error instanceof Error ? error.message : String(error) });
    }
  };

  useEffect(() => {
    if (!viewActive) return;
    if (isFresh(freshness.current, scanGeneration, Date.now())) return;
    void load();
  }, [viewActive, repoId, canAudit, scanGeneration]);

  const trash = async (entry: RepoAuditEntry) => {
    if (!entry.trash_request || !canPerformOperation(instance, 'POST', '/api/v1/trash', entry.trash_request)) return;
    setActingKey(auditEntryKey(entry));
    setNotice(null);
    try {
      const result = await createTrashEntry(entry.trash_request);
      const outcome = result.ok ? result.body.outcome : result.body.detail?.outcome;
      setNotice(trashOutcomeText(entry, outcome, result.ok, result.body.error));
      if (outcome) {
        if (result.ok) setConfirmingKey(null);
        if (canRunScan) {
          try {
            await rescan();
          } catch (error) {
            setLoadState({ loading: false, error: `Branch data refresh failed: ${error instanceof Error ? error.message : String(error)}` });
            return;
          }
        }
        await load({ refresh: true });
      }
    } catch (error) {
      setNotice(trashOutcomeText(entry, undefined, false, error instanceof Error ? error.message : String(error)));
    } finally {
      setActingKey(null);
    }
  };

  return {
    canAudit,
    audit: canAudit ? audit : null,
    loadState,
    confirmingKey,
    actingKey,
    notice,
    refresh: () => void load({ refresh: true }),
    confirm: setConfirmingKey,
    cancel: () => setConfirmingKey(null),
    trash: (entry: RepoAuditEntry) => void trash(entry),
  };
}

export type BranchAuditState = ReturnType<typeof useBranchAudit>;
