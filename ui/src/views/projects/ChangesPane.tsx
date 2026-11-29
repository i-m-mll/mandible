import { StatusIndicator } from '@window-shell/react/indicators';
import { useMemo, useState } from 'react';

import {
  getRepoCommit,
  getRepoCompare,
  getRepoDiffFile,
  type RepoCommitDetail,
  type RepoCompareRequest,
  type RepoCompareResult,
} from '../../api';
import { ChangeList } from '../../components/ChangeList';
import { CollapsiblePanel } from '../../components/shared/CollapsiblePanel';
import { DetailPaneNotice } from '../../components/shared/DetailPaneNotice';
import { DiffStat } from '../../components/shared/DiffStat';
import { appTip } from '../../components/shared/AppHoverTips';
import { STATES } from '../../components/shared/status';
import { formatRelativeTime } from '../../lib/format';
import { useKeyedRead } from './use-keyed-read';

const EMPTY_TREE = /^0+$/;
const LONG_BODY_LINES = 6;

function shortRev(rev: string): string {
  return EMPTY_TREE.test(rev) ? '∅' : rev.slice(0, 7);
}

function CommitMessage({ detail }: { detail: RepoCommitDetail }): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const body = detail.body.trim();
  const long = body.split('\n').length > LONG_BODY_LINES;
  return (
    <div className="projects-changes__commit">
      <h3 className="projects-changes__subject">{detail.message || detail.short_hash}</h3>
      <div className="projects-changes__facts">
        <span {...appTip(detail.hash)}>{detail.short_hash}</span>
        <span>{detail.author}</span>
        <span {...appTip(detail.date)}>{formatRelativeTime(detail.date)}</span>
      </div>
      {body && (long ? (
        <CollapsiblePanel title="Message" expanded={expanded} onExpandedChange={setExpanded} className="projects-changes__message-box">
          <div className="projects-changes__body">{body}</div>
        </CollapsiblePanel>
      ) : <div className="projects-changes__body">{body}</div>)}
    </div>
  );
}

/** The changes column: the diffed range and its size, the commit when one is shown, then its files. */
export function ChangesPane({ repoId, request, commitRev, generation }: {
  repoId: string;
  request: RepoCompareRequest;
  /** The commit whose message heads the changes; null for a range of commits. */
  commitRev: string | null;
  generation: number;
}): JSX.Element {
  const compareKey = JSON.stringify([repoId, request]);
  const compare = useKeyedRead<RepoCompareResult>(compareKey, generation, (signal) => getRepoCompare(repoId, request, signal));
  const detail = useKeyedRead<RepoCommitDetail>(
    commitRev === null ? null : JSON.stringify([repoId, commitRev]),
    generation,
    (signal) => getRepoCommit(repoId, commitRev!, signal),
  );
  const result = compare && 'value' in compare ? compare.value : null;
  const totals = useMemo(() => result && result.files.reduce(
    (sum, file) => ({ additions: sum.additions + (file.additions ?? 0), deletions: sum.deletions + (file.deletions ?? 0) }),
    { additions: 0, deletions: 0 },
  ), [result]);

  const busy = compare === null || compare.stale;
  return (
    <section className={`projects-changes${busy ? ' projects-changes--busy' : ''}`} aria-label="Changes" aria-busy={busy || undefined}>
      {result && totals && (
        <div className="projects-changes__range">
          <span className="projects-changes__ends" {...appTip(`${result.from} → ${result.mode === 'worktree' ? 'uncommitted changes' : result.to}`)}>
            {shortRev(result.from)} → {result.mode === 'worktree' ? <StatusIndicator entry={STATES.branch.dirty} display="icon" /> : shortRev(result.to)}
          </span>
          <DiffStat additions={totals.additions} deletions={totals.deletions} />
        </div>
      )}
      {detail && 'value' in detail && !detail.stale && <CommitMessage key={detail.value.hash} detail={detail.value} />}
      {detail && 'error' in detail && !detail.stale && (
        <DetailPaneNotice severity="error" placement="inline" density="compact" title="Commit could not be loaded">{detail.error}</DetailPaneNotice>
      )}
      {compare && 'error' in compare && (
        <DetailPaneNotice severity="error" placement="inline" title="Changes could not be loaded">{compare.error}</DetailPaneNotice>
      )}
      {result && (
        <ChangeList
          files={result.files}
          scope={`projects:${repoId}`}
          revision={`${result.from}:${result.to}`}
          ariaLabel="Changes"
          loadFile={(file, _index, signal) => getRepoDiffFile(repoId, result.comparison, file, signal)}
        />
      )}
    </section>
  );
}
