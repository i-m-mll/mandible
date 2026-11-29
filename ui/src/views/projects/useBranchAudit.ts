import { useEffect, useRef, useState } from 'react';

import {
  canPerformOperation,
  createTrashEntry,
  getRepoAudit,
  restoreTrashEntry,
  type InstanceInfo,
  type RepoAudit,
  type RepoAuditEntry,
  type TrashCreateOutcome,
} from '../../api';
import { useViewActive } from '../../app-shell';
import { REPOS_SCAN_SKIP_WINDOW_MS } from '../../../../src/contracts';
import { unavailableReason } from './projects-model';

/** The outcome of the last trash or restore, shown as the overview's notice until dismissed. */
export type BranchAuditNotice =
  | { kind: 'trashed'; label: string; worktreeRemoved: boolean; entryId: string }
  | { kind: 'trashed-all'; count: number }
  | { kind: 'error'; text: string };

/** Whether an entry's trash action can run here, and if not, why. */
export type TrashAvailability = { enabled: true } | { enabled: false; reason: string };

/** When a read was issued, and under which scan generation. */
type Freshness = { requestedAt: number; generation: number };

function isFresh(freshness: Freshness | undefined, generation: number, now: number): boolean {
  return freshness !== undefined
    && freshness.generation === generation
    && now - freshness.requestedAt < REPOS_SCAN_SKIP_WINDOW_MS;
}

export function auditEntryLabel(entry: RepoAuditEntry): string {
  return entry.branch || entry.worktree_path || 'Detached worktree';
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type TrashSettlement =
  | { ok: true; entryId: string; worktreeRemoved: boolean }
  | { ok: false; text: string; settled: boolean };

function failureText(entry: RepoAuditEntry, outcome: TrashCreateOutcome | undefined, error: string | undefined): string {
  const label = auditEntryLabel(entry);
  if (!outcome) return `Trash outcome for ${label} is unknown${error ? `: ${error}` : ''}.`;
  const path = outcome.worktree_path || entry.worktree_path || 'the reported path';
  const facts = [
    outcome.worktree_removed ? `Worktree ${path} was removed; do not continue work there.` : 'No worktree was removed.',
    outcome.branch_removed ? `Branch ${label} was removed.` : `Branch ${label} was not removed.`,
  ];
  return `Trash did not complete${error ? `: ${error}` : ''}. ${facts.join(' ')}`;
}

async function trashOne(entry: RepoAuditEntry): Promise<TrashSettlement> {
  try {
    const result = await createTrashEntry(entry.trash_request!);
    const outcome = result.ok ? result.body.outcome : result.body.detail?.outcome;
    const entryId = result.body.entry?.id;
    if (result.ok && outcome?.branch_removed && entryId) {
      return { ok: true, entryId, worktreeRemoved: outcome.worktree_removed };
    }
    return { ok: false, text: failureText(entry, outcome, result.body.error), settled: outcome !== undefined };
  } catch (error) {
    return { ok: false, text: failureText(entry, undefined, message(error)), settled: false };
  }
}

/**
 * A repository's branch audit: read while the view is active and again after each scan; trash for entries the audit
 * marks safe, one at a time or all together, and restore of the last one trashed. Each settled action rescans, then
 * refreshes the audit.
 */
export function useBranchAudit({ repoId, instance, scanGeneration, rescan }: {
  repoId: string;
  instance: InstanceInfo | null;
  scanGeneration: number;
  rescan(): Promise<void>;
}) {
  const viewActive = useViewActive();
  const [audit, setAudit] = useState<RepoAudit | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [acting, setActing] = useState(false);
  const [notice, setNotice] = useState<BranchAuditNotice | null>(null);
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
      setLoadError(null);
      return;
    }
    freshness.current = { requestedAt: Date.now(), generation: generationRef.current };
    try {
      const next = await getRepoAudit(repoId, options);
      if (sequence.current !== current) return;
      setAudit(next);
      setLoadError(null);
    } catch (error) {
      if (sequence.current !== current) return;
      freshness.current = undefined;
      setLoadError(message(error));
    }
  };

  useEffect(() => {
    if (!viewActive) return;
    if (isFresh(freshness.current, scanGeneration, Date.now())) return;
    void load();
  }, [viewActive, repoId, canAudit, scanGeneration]);

  const reconcile = async () => {
    if (canRunScan) {
      try {
        await rescan();
      } catch (error) {
        setLoadError(`Branch data refresh failed: ${message(error)}`);
        return;
      }
    }
    await load({ refresh: true });
  };

  const availability = (entry: RepoAuditEntry): TrashAvailability => {
    if (entry.classification !== 'safe_candidate' || !entry.trash_request) {
      return { enabled: false, reason: [entry.reason, ...entry.blockers].filter(Boolean).join(' ') || 'Preserved' };
    }
    if (!canPerformOperation(instance, 'POST', '/api/v1/trash', entry.trash_request)) {
      return { enabled: false, reason: unavailableReason(instance, false)! };
    }
    return { enabled: true };
  };

  const run = async (work: () => Promise<{ settled: boolean }>) => {
    if (acting) return;
    setActing(true);
    setNotice(null);
    try {
      const { settled } = await work();
      if (settled) await reconcile();
    } finally {
      setActing(false);
    }
  };

  const trash = (entry: RepoAuditEntry) => run(async () => {
    if (!availability(entry).enabled) return { settled: false };
    const settlement = await trashOne(entry);
    setNotice(settlement.ok
      ? { kind: 'trashed', label: auditEntryLabel(entry), worktreeRemoved: settlement.worktreeRemoved, entryId: settlement.entryId }
      : { kind: 'error', text: settlement.text });
    return { settled: settlement.ok || settlement.settled };
  });

  const trashAll = (entries: readonly RepoAuditEntry[]) => run(async () => {
    const failures: string[] = [];
    let count = 0;
    let settled = false;
    for (const entry of entries.filter((candidate) => availability(candidate).enabled)) {
      const settlement = await trashOne(entry);
      if (settlement.ok) count += 1;
      else failures.push(settlement.text);
      settled ||= settlement.ok || settlement.settled;
    }
    setNotice(failures.length === 0
      ? { kind: 'trashed-all', count }
      : { kind: 'error', text: `Moved ${count} of ${count + failures.length} branches to the trash. ${failures.join(' ')}` });
    return { settled };
  });

  const restore = (entryId: string, label: string) => run(async () => {
    try {
      await restoreTrashEntry(entryId);
      return { settled: true };
    } catch (error) {
      setNotice({ kind: 'error', text: `${label} could not be restored: ${message(error)}` });
      return { settled: false };
    }
  });

  return {
    canAudit,
    audit: canAudit ? audit : null,
    loadError,
    acting,
    notice,
    availability,
    trash: (entry: RepoAuditEntry) => void trash(entry),
    trashAll: (entries: readonly RepoAuditEntry[]) => void trashAll(entries),
    restore: (entryId: string, label: string) => void restore(entryId, label),
    dismiss: () => setNotice(null),
  };
}

export type BranchAuditState = ReturnType<typeof useBranchAudit>;
