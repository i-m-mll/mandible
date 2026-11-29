import { StatusIndicator } from '@window-shell/react/indicators';
import { useLayoutEffect, useMemo, useState, type ReactNode } from 'react';

import {
  getRepoCommit,
  getRepoCompare,
  getRepoDiffFile,
  type RepoCommitDetail,
  type RepoCompareRequest,
  type RepoCompareResult,
} from '../../api';
import { ChangeList } from '../../components/ChangeList';
import { Icon } from '../../components/icons/Icon';
import { CollapsiblePanel } from '../../components/shared/CollapsiblePanel';
import { DetailPaneNotice } from '../../components/shared/DetailPaneNotice';
import { DiffStat } from '../../components/shared/DiffStat';
import { appTip } from '../../components/shared/AppHoverTips';
import { OverflowEdgeFades } from '../../components/shared/OverflowFade';
import { STATES } from '../../components/shared/status';
import { formatRelativeTime } from '../../lib/format';
import { isBranchBase, type CompareBase } from './projects-state';
import { useKeyedRead } from './use-keyed-read';

const EMPTY_TREE = /^0+$/;
const LONG_BODY_LINES = 6;

function shortRev(rev: string): string {
  return EMPTY_TREE.test(rev) ? '∅' : rev.slice(0, 7);
}

function commitTip(commit: RepoCommitDetail): string {
  return `${commit.message} · ${formatRelativeTime(commit.date)}`;
}

/** A commit's short hash, which selects that commit. */
function HashButton({ commit, onSelect }: { commit: RepoCommitDetail; onSelect(rev: string): void }): JSX.Element {
  return (
    <button type="button" className="projects-changes__hash" {...appTip(commitTip(commit))} onClick={() => onSelect(commit.hash)}>
      {commit.short_hash}
    </button>
  );
}

/** Whether `element`'s text is cut off by its line clamp, rechecked as its size changes. */
function useClamped(element: HTMLElement | null): boolean {
  const [clamped, setClamped] = useState(false);
  useLayoutEffect(() => {
    if (!element) return undefined;
    const measure = () => setClamped(element.scrollHeight > element.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return clamped;
}

function CommitMessage({ detail, stat, onSelectCommit }: {
  detail: RepoCommitDetail;
  stat: ReactNode;
  onSelectCommit(rev: string): void;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const [subject, setSubject] = useState<HTMLHeadingElement | null>(null);
  const clamped = useClamped(subject);
  const body = detail.body.trim();
  const long = body.split('\n').length > LONG_BODY_LINES;
  return (
    <div className="projects-changes__commit">
      <h3 ref={setSubject} className="projects-changes__subject">{detail.message || detail.short_hash}</h3>
      <div className="projects-changes__facts">
        <HashButton commit={detail} onSelect={onSelectCommit} />
        <span>{detail.author}</span>
        <span {...appTip(detail.date)}>{formatRelativeTime(detail.date)}</span>
        {stat}
      </div>
      {clamped || long ? (
        <CollapsiblePanel title="Message" expanded={expanded} onExpandedChange={setExpanded} className="projects-changes__message-box">
          {clamped ? <div className="projects-changes__body projects-changes__full-subject">{detail.message}</div> : null}
          {body ? <div className="projects-changes__body">{body}</div> : null}
        </CollapsiblePanel>
      ) : body ? <div className="projects-changes__body">{body}</div> : null}
    </div>
  );
}

/** The first line of the changes, naming both ends of a diff that is not one commit against its first parent. */
function RangeLine({ repoId, generation, result, base, baseCommit, branch, defaultBranch, commit, stat, onSelectBase, onSelectCommit }: {
  repoId: string;
  generation: number;
  result: RepoCompareResult;
  base: CompareBase | null;
  baseCommit: RepoCommitDetail | null;
  branch: string;
  defaultBranch: string;
  commit: RepoCommitDetail | null;
  stat: ReactNode;
  onSelectBase(): void;
  onSelectCommit(rev: string): void;
}): JSX.Element | null {
  const mergeBaseSha = result.mode === 'merge-base' && base === null ? result.comparison.merge_base_sha : null;
  const mergeBase = useKeyedRead<RepoCommitDetail>(
    mergeBaseSha === null ? null : JSON.stringify([repoId, mergeBaseSha]),
    generation,
    (signal) => getRepoCommit(repoId, mergeBaseSha!, signal),
  );
  let ends: ReactNode;
  if (result.mode === 'commit') return null;
  if (result.mode === 'worktree') {
    ends = (
      <span className="projects-changes__ends" {...appTip(`${result.from} → uncommitted changes`)}>
        {shortRev(result.from)} → <StatusIndicator entry={STATES.branch.dirty} display="icon" />
      </span>
    );
  } else if (base === null) {
    const point = mergeBase && 'value' in mergeBase ? mergeBase.value : null;
    ends = (
      <span className="projects-changes__ends">
        <span {...appTip(point ? `Branch point ${point.short_hash} ${point.message}` : `Branch point ${shortRev(result.comparison.merge_base_sha)}`)}>{defaultBranch}</span>
        {' → '}
        <span>{branch}</span>
      </span>
    );
  } else {
    const branchBase = isBranchBase(base);
    const label = branchBase ? base.branch : baseCommit?.message || shortRev(base.rev);
    ends = (
      <span className="projects-changes__ends">
        <button type="button" className="projects-changes__base" {...appTip(baseCommit ? commitTip(baseCommit) : label)} onClick={onSelectBase}>
          <Icon name="pin" size={12} label="Compare base" />
          <span className="projects-changes__base-label">{label}</span>
          {!branchBase && baseCommit ? <span className="projects-changes__base-hash">{baseCommit.short_hash}</span> : null}
        </button>
        {' → '}
        {result.mode === 'merge-base' ? <span>{branch}</span>
          : commit ? <HashButton commit={commit} onSelect={onSelectCommit} /> : <span>{shortRev(result.to)}</span>}
      </span>
    );
  }
  return <div className="projects-changes__range">{ends}{stat}</div>;
}

/** The changes column's scroller, with the shared edge fades. */
export function ChangesColumn({ children }: { children: ReactNode }): JSX.Element {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  return (
    <div className="projects-branch__changes">
      <div ref={setScroller} className="projects-branch__changes-scroll">{children}</div>
      <OverflowEdgeFades scroller={scroller} />
    </div>
  );
}

/** The changes column: the diffed range and its size, the commit when one is shown, then its files. */
export function ChangesPane({ repoId, request, commitRev, generation, branch, defaultBranch, base, baseCommit, onSelectBase, onSelectCommit }: {
  repoId: string;
  request: RepoCompareRequest;
  /** The commit whose message heads the changes; null for a range of commits. */
  commitRev: string | null;
  generation: number;
  branch: string;
  defaultBranch: string;
  base: CompareBase | null;
  baseCommit: RepoCommitDetail | null;
  onSelectBase(): void;
  onSelectCommit(rev: string): void;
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
  const stat = totals ? <DiffStat additions={totals.additions} deletions={totals.deletions} /> : null;
  const commit = detail && 'value' in detail && !detail.stale ? detail.value : null;
  const ranged = result !== null && result.mode !== 'commit';

  const busy = compare === null || compare.stale;
  return (
    <section className={`projects-changes${busy ? ' projects-changes--busy' : ''}`} aria-label="Changes" aria-busy={busy || undefined}>
      {result && (
        <RangeLine
          repoId={repoId}
          generation={generation}
          result={result}
          base={base}
          baseCommit={baseCommit}
          branch={branch}
          defaultBranch={defaultBranch}
          commit={commit}
          stat={stat}
          onSelectBase={onSelectBase}
          onSelectCommit={onSelectCommit}
        />
      )}
      {commit && <CommitMessage key={commit.hash} detail={commit} stat={ranged ? null : stat} onSelectCommit={onSelectCommit} />}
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
