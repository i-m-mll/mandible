import { StatusIndicator } from '@window-shell/react/indicators';
import { useCallback, useEffect, useRef, useState, type ReactNode, type Ref } from 'react';

import { getRepoBranchCommits, type RepoCommit, type RepoCommitDetail } from '../../api';
import { Icon } from '../../components/icons/Icon';
import { appTip } from '../../components/shared/AppHoverTips';
import { ContextualAction } from '../../components/shared/ContextualAction';
import { SidebarGroupNode } from '../../components/shared/SidebarGroupNode';
import { SidebarItemBadge, SidebarItemRow } from '../../components/shared/SidebarItemRow';
import { SidebarSearchFilterHeader } from '../../components/shared/SidebarSearchFilterHeader';
import { DetailPaneNotice } from '../../components/shared/DetailPaneNotice';
import { STATES } from '../../components/shared/status';
import { formatRelativeTime } from '../../lib/format';
import { isBranchBase, type BranchFocus, type CompareBase } from './projects-state';

const PAGE_SIZE = 50;
const MAX_PAGE = 200;
const QUERY_DEBOUNCE_MS = 250;

type CommitPages = {
  /** The query the commits answer; '' for the branch's history. */
  query: string;
  commits: readonly RepoCommit[];
  total: number;
  error: string | null;
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

/**
 * A branch's commits, or those a search matches, newest first, a page at a time. A new query or a scan rereads the
 * pages already shown and keeps them shown until the read settles.
 */
function useCommitPages(repoId: string, branch: string, query: string, generation: number, enabled: boolean) {
  const [pages, setPages] = useState<CommitPages | null>(null);
  const shown = useRef(pages);
  shown.current = pages;
  const loadingMore = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!enabled) return undefined;
    loadingMore.current?.abort();
    const controller = new AbortController();
    const current = shown.current;
    const limit = current?.query === query ? Math.min(Math.max(current.commits.length, PAGE_SIZE), MAX_PAGE) : PAGE_SIZE;
    getRepoBranchCommits(repoId, branch, { limit, offset: 0, ...query && { q: query } }, controller.signal).then(
      (page) => setPages({ query, commits: page.commits, total: page.total, error: null }),
      (error: unknown) => {
        if (!isAbort(error)) setPages((previous) => ({ query, commits: previous?.query === query ? previous.commits : [], total: 0, error: errorText(error) }));
      },
    );
    return () => controller.abort();
  }, [repoId, branch, query, generation, enabled]);

  const loadMore = useCallback(() => {
    const current = shown.current;
    if (!current || current.query !== query || current.commits.length >= current.total || loadingMore.current) return;
    const controller = new AbortController();
    loadingMore.current = controller;
    const offset = current.commits.length;
    getRepoBranchCommits(repoId, branch, { limit: PAGE_SIZE, offset, ...query && { q: query } }, controller.signal).then(
      (page) => setPages((previous) => (previous && previous.query === query && previous.commits.length === offset
        ? { ...previous, commits: [...previous.commits, ...page.commits], total: page.total }
        : previous)),
      (error: unknown) => {
        if (!isAbort(error)) setPages((previous) => previous && { ...previous, error: errorText(error) });
      },
    ).finally(() => {
      if (loadingMore.current === controller) loadingMore.current = null;
    });
  }, [repoId, branch, query]);

  return { pages, loadMore };
}

function useDebounced(value: string, delayMs: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const handle = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(handle);
  }, [value, delayMs]);
  return debounced;
}

/** Calls `onVisible` whenever the returned element scrolls into view. */
function useVisibleSentinel(onVisible: () => void) {
  const callback = useRef(onVisible);
  callback.current = onVisible;
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!element) return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) callback.current();
    }, { rootMargin: '200px 0px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return setElement;
}

export type CommitListProps = {
  repoId: string;
  branch: string;
  isDefault: boolean;
  /** Commits on the branch that the default branch lacks. */
  uniqueCount: number;
  base: CompareBase | null;
  /** The base's commit, once read. */
  baseCommit: RepoCommitDetail | null;
  /** Whether the branch's worktree has uncommitted changes to show. */
  uncommitted: boolean;
  /** The selected commit or the uncommitted changes, or null for the default selection. */
  focus: BranchFocus | null;
  query: string;
  onQueryChange(query: string): void;
  onSelect(focus: BranchFocus | null): void;
  onSetBase(base: CompareBase | null): void;
  onSelectBase(): void;
  onCopy(text: string): void;
  generation: number;
  /** Whether this instance may read commits; the pane says why not. */
  readable: boolean;
  columnRef?: Ref<HTMLElement>;
};

/** The commit column: commit search, the compare base, uncommitted changes, All changes, and the branch's commits. */
export function CommitList(props: CommitListProps): JSX.Element {
  const { repoId, branch, isDefault, base, baseCommit, focus, query, onSelect, onSetBase } = props;
  const [searchOpen, setSearchOpen] = useState(query !== '');
  const searchQuery = useDebounced(query.trim(), QUERY_DEBOUNCE_MS);
  const searching = searchQuery !== '';
  const [historyOpen, setHistoryOpen] = useState(isDefault);
  const { pages, loadMore } = useCommitPages(repoId, branch, searchQuery, props.generation, props.readable);
  const sentinel = useVisibleSentinel(loadMore);

  const commits = pages?.commits ?? [];
  const newest = commits[0]?.hash ?? null;
  const selectedHash = focus?.kind === 'commit' ? focus.rev : focus === null && isDefault && !searching ? newest : null;
  const baseHash = base === null ? null : isBranchBase(base) ? null : base.rev;
  const searchRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (searchOpen) searchRef.current?.querySelector('input')?.focus();
  }, [searchOpen]);
  const closeSearch = () => {
    props.onQueryChange('');
    setSearchOpen(false);
  };

  const commitRow = (commit: RepoCommit): JSX.Element => {
    const pinned = baseHash !== null && commit.hash.startsWith(baseHash);
    const baseLabel = pinned ? 'Clear compare base' : 'Set as compare base';
    return (
      <SidebarItemRow
        key={commit.hash}
        itemId={commit.hash}
        label={commit.message || commit.short_hash}
        selectionLabel={`Select commit ${commit.short_hash} ${commit.message}`}
        selected={commit.hash === selectedHash}
        ariaCurrent={commit.hash === selectedHash ? 'true' : undefined}
        onSelect={() => onSelect({ kind: 'commit', rev: commit.hash })}
        leading={<StatusIndicator entry={STATES.commitClass[commit.classification]} display="icon" />}
        detail={<CommitFacts hash={commit.short_hash} date={commit.date} author={commit.author} />}
        badges={pinned ? <SidebarItemBadge tip="Compare base" ariaLabel="Compare base"><Icon name="pin" size={12} /></SidebarItemBadge> : undefined}
        actions={(
          <>
            <ContextualAction
              className={`sidebar-item-row__action${pinned ? ' sidebar-item-row__pin--active' : ''}`}
              aria-label={`${baseLabel} ${commit.short_hash}`}
              aria-pressed={pinned}
              {...appTip(baseLabel)}
              onClick={(event) => {
                event.stopPropagation();
                onSetBase(pinned ? null : { rev: commit.hash, branch });
              }}
            >
              <Icon name={pinned ? 'unpin' : 'pin'} size={14} />
            </ContextualAction>
            <ContextualAction
              className="sidebar-item-row__action"
              aria-label={`Copy hash ${commit.short_hash}`}
              {...appTip('Copy hash')}
              onClick={(event) => {
                event.stopPropagation();
                props.onCopy(commit.hash);
              }}
            >
              <Icon name="copy" size={14} />
            </ContextualAction>
          </>
        )}
      />
    );
  };

  // The history the branch shares with the default branch folds under its first commit.
  const branchPoint = searching || isDefault ? -1 : commits.findIndex((commit) => commit.classification === 'pre-branch-point');
  const own = branchPoint < 0 ? commits : commits.slice(0, branchPoint);
  const shared = branchPoint < 0 ? [] : commits.slice(branchPoint);
  const more = pages !== null && pages.query === searchQuery && commits.length < pages.total;
  const sentinelShown = more && (branchPoint < 0 || historyOpen);

  const list: ReactNode = props.readable ? (
    <>
      {pages?.error ? (
        <DetailPaneNotice severity="error" placement="inline" density="compact" title="Commits could not be loaded">{pages.error}</DetailPaneNotice>
      ) : null}
      {own.map(commitRow)}
      {shared.length > 0 ? (
        <SidebarGroupNode
          id={`projects-history-${repoId}-${branch}`}
          presentation="nested"
          label="Before branch point"
          expanded={historyOpen}
          onToggle={() => setHistoryOpen((open) => !open)}
        >
          {shared.map(commitRow)}
        </SidebarGroupNode>
      ) : null}
      {sentinelShown ? <div ref={sentinel} className="projects-commits__sentinel" aria-hidden="true" /> : null}
    </>
  ) : null;

  return (
    <section className="projects-commits" aria-label="Commits" ref={props.columnRef}>
      <div className="projects-commits__fixed">
        {searchOpen ? (
          <div
            ref={searchRef}
            className="projects-commits__search"
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return;
              event.preventDefault();
              closeSearch();
            }}
            onBlur={(event) => {
              if (query === '' && !event.currentTarget.contains(event.relatedTarget as Node | null)) setSearchOpen(false);
            }}
          >
            <SidebarSearchFilterHeader
              value={query}
              onValueChange={(value) => (value === '' ? closeSearch() : props.onQueryChange(value))}
              placeholder="Search commits..."
              searchAriaLabel="Search commits"
              clearAriaLabel="Clear commit search"
              captureFindShortcut={false}
            />
          </div>
        ) : (
          <div className="projects-commits__toolbar">
            <ContextualAction
              presentation="compact"
              className="projects-commits__search-toggle"
              aria-label="Search commits"
              {...appTip('Search commits')}
              disabled={!props.readable}
              onClick={() => setSearchOpen(true)}
            >
              <Icon name="toolSearch" size={14} />
            </ContextualAction>
          </div>
        )}
        {base !== null ? (
          <BaseRow base={base} commit={baseCommit} branch={branch} onSelect={props.onSelectBase} onClear={() => onSetBase(null)} />
        ) : null}
        {props.uncommitted ? (
          <SidebarItemRow
            itemId="uncommitted"
            label="Uncommitted changes"
            selectionLabel="Select uncommitted changes"
            selected={focus?.kind === 'uncommitted'}
            ariaCurrent={focus?.kind === 'uncommitted' ? 'true' : undefined}
            onSelect={() => onSelect({ kind: 'uncommitted' })}
            leading={<StatusIndicator entry={STATES.branch.dirty} display="icon" />}
          />
        ) : null}
        {!isDefault ? (
          <SidebarItemRow
            itemId="all"
            label="All changes"
            selectionLabel="Select all changes"
            selected={focus === null}
            ariaCurrent={focus === null ? 'true' : undefined}
            onSelect={() => onSelect(null)}
            leading={<Icon name="diff" size={14} />}
            badges={<SidebarItemBadge tip={`${props.uniqueCount} commits on this branch`}>{props.uniqueCount}</SidebarItemBadge>}
          />
        ) : null}
      </div>
      <div className="projects-commits__list" aria-label={`${branch} commits`}>
        {list}
      </div>
    </section>
  );
}

function CommitFacts({ hash, date, author }: { hash: string; date: string; author?: string }): JSX.Element {
  return (
    <span className="projects-commits__facts" {...appTip(author ? `${author} · ${date}` : date)}>
      {hash} · {formatRelativeTime(date)}
    </span>
  );
}

function BaseRow({ base, commit, branch, onSelect, onClear }: {
  base: CompareBase;
  commit: RepoCommitDetail | null;
  branch: string;
  onSelect(): void;
  onClear(): void;
}): JSX.Element {
  const branchBase = isBranchBase(base);
  const label = branchBase ? base.branch : commit?.message || base.rev.slice(0, 7);
  return (
    <SidebarItemRow
      itemId="base"
      className="projects-commits__base"
      label={label}
      selectionLabel={`Select compare base ${label}`}
      onSelect={onSelect}
      leading={<span {...appTip('Compare base')}><Icon name="pin" size={14} label="Compare base" /></span>}
      detail={commit ? <CommitFacts hash={commit.short_hash} date={commit.date} author={commit.author} /> : undefined}
      badges={!branchBase && base.branch !== branch ? <SidebarItemBadge tip={`Pinned from ${base.branch}`}>{base.branch}</SidebarItemBadge> : undefined}
      actions={(
        <ContextualAction
          className="sidebar-item-row__action sidebar-item-row__pin--active"
          aria-label="Clear compare base"
          {...appTip('Clear compare base')}
          onClick={(event) => {
            event.stopPropagation();
            onClear();
          }}
        >
          <Icon name="unpin" size={14} />
        </ContextualAction>
      )}
    />
  );
}
