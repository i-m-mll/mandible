import { createContext, type ReactNode, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { requestReviewHref } from './request-review-navigation';
import type { DiffFileIdentity } from '../components/diff-file-identity';

import type { RequestChangeFile, RequestChangeFileRole, RequestChangeReport } from '../../../src/contracts';
import { ChangeStatusLetter } from '../components/ChangeStatusLetter';
import { DisclosureChevronIcon } from '../components/shared/DisclosureChevronIcon';
import { usePersistedScrollPosition } from '../hooks/usePersistedScrollPosition';
import { usePersistedViewState } from '../hooks/usePersistedViewState';
import {
  REQUEST_CHANGE_BREAKDOWN_VIEWS,
  DEFAULT_REQUEST_CHANGE_BREAKDOWN_VIEW_STATE,
  requestChangeBreakdownStorageKey,
  normalizeRequestChangeBreakdownViewState,
  type RequestChangeBreakdownView,
  type RequestChangeBreakdownViewState,
} from './request-change-breakdown-state';
import { DiffStat } from '../components/shared/DiffStat';

type FileNavigation = { requestId: string; activate?: (file: RequestChangeFile) => void };
const FileNavigationContext = createContext<FileNavigation>({ requestId: '' });

type ChangeGroup = {
  id: string;
  label: string;
  files: RequestChangeFile[];
  additions: number;
  deletions: number;
};

const VIEW_LABELS: Record<RequestChangeBreakdownView, string> = {
  language: 'Language',
  directory: 'Directory',
  role: 'File role',
  flags: 'Generated / third-party',
  largest: 'Largest files',
};

const COLUMN_LABELS: Record<RequestChangeBreakdownView, string> = {
  directory: 'Path', language: 'Language', role: 'Role', largest: 'Path', flags: 'Category',
};

const RESIDUAL_GROUP_IDS = new Set(['role:other', 'language:Unknown', 'flag:neither']);

const ROLE_LABELS: Record<RequestChangeFileRole, string> = {
  fixtures_data: 'Fixtures / data',
  tests: 'Tests',
  documentation: 'Documentation',
  configuration: 'Configuration',
  implementation: 'Implementation',
  other: 'Other',
};

function formatCount(value: number): string {
  return value.toLocaleString();
}

function changedLines(file: RequestChangeFile): number | null {
  if (file.additions === null || file.deletions === null) return null;
  return file.additions + file.deletions;
}

function displayPath(file: RequestChangeFile): string {
  return file.new_path ?? file.old_path ?? '(unknown path)';
}

function compareFiles(left: RequestChangeFile, right: RequestChangeFile): number {
  const lineDifference = (changedLines(right) ?? -1) - (changedLines(left) ?? -1);
  return lineDifference || displayPath(left).localeCompare(displayPath(right));
}

function newChangeGroup(id: string, label: string): ChangeGroup {
  return { id, label, files: [], additions: 0, deletions: 0 };
}

function addFileToGroup(group: ChangeGroup, file: RequestChangeFile): void {
  group.files.push(file);
  group.additions += file.additions ?? 0;
  group.deletions += file.deletions ?? 0;
}

function finishGroups(groups: Iterable<ChangeGroup>): ChangeGroup[] {
  return Array.from(groups)
    .map((group) => ({ ...group, files: group.files.sort(compareFiles) }))
    .sort((left, right) => {
      const residualDifference = Number(RESIDUAL_GROUP_IDS.has(left.id)) - Number(RESIDUAL_GROUP_IDS.has(right.id));
      const changedDifference = groupChangedLines(right) - groupChangedLines(left);
      return residualDifference || changedDifference || left.label.localeCompare(right.label);
    });
}

function groupFiles(
  files: RequestChangeFile[],
  groupFor: (file: RequestChangeFile) => { id: string; label: string },
): ChangeGroup[] {
  const groups = new Map<string, ChangeGroup>();
  for (const file of files) {
    const identity = groupFor(file);
    const group = groups.get(identity.id) ?? newChangeGroup(identity.id, identity.label);
    addFileToGroup(group, file);
    groups.set(identity.id, group);
  }
  return finishGroups(groups.values());
}

function groupChangedLines(group: ChangeGroup): number {
  return group.additions + group.deletions;
}

function formatShare(lines: number, totalLines: number): string {
  if (totalLines === 0) return '—';
  if (lines === 0) return '0%';
  const share = lines / totalLines * 100;
  return `${share < 0.1 && share > 0 ? '<0.1' : share.toFixed(share >= 10 ? 0 : 1)}%`;
}

function formatBytes(value: number | null): string {
  if (value === null) return 'unknown';
  if (value < 1024) return `${formatCount(value)} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let amount = value / 1024;
  let unit = units[0]!;
  for (let index = 1; index < units.length && amount >= 1024; index += 1) {
    amount /= 1024;
    unit = units[index]!;
  }
  return `${amount.toFixed(amount >= 10 ? 0 : 1)} ${unit}`;
}

function isGitlinkChange(file: RequestChangeFile): boolean {
  return file.file_type_before === 'gitlink' || file.file_type_after === 'gitlink';
}

function fileKindLabels(file: RequestChangeFile): string[] {
  const labels: string[] = [];
  if ((file.additions === null || file.deletions === null) && !isGitlinkChange(file)) labels.push('binary');
  for (const type of [file.file_type_before, file.file_type_after]) {
    if ((type === 'symlink' || type === 'gitlink') && !labels.includes(type)) labels.push(type);
  }
  return labels;
}

function fullPath(file: RequestChangeFile): string {
  return (file.change_kind === 'renamed' || file.change_kind === 'copied')
    && file.old_path && file.new_path && file.old_path !== file.new_path
    ? `${file.old_path} → ${file.new_path}` : displayPath(file);
}

function specialMetrics(file: RequestChangeFile): string {
  return isGitlinkChange(file) ? 'submodule' : `${formatBytes(file.bytes_before)} → ${formatBytes(file.bytes_after)}`;
}

function FileMetrics({ file, totalLines }: { file: RequestChangeFile; totalLines: number }): JSX.Element {
  const lines = changedLines(file);
  if (lines === null) {
    if (isGitlinkChange(file)) {
      return <span className="request-change-file__special-change" title="Submodule reference changed">submodule</span>;
    }
    return (
      <span className="request-change-file__binary-size">
        {specialMetrics(file)}
      </span>
    );
  }
  return (
    <>
      <DiffStat additions={file.additions ?? 0} deletions={file.deletions ?? 0} />
      <span title="Share of changed text lines">{formatShare(lines, totalLines)}</span>
    </>
  );
}

function ChangeGroupMetrics({
  group,
  totalLines,
}: {
  group: ChangeGroup;
  totalLines: number;
}): JSX.Element {
  return (
    <>
      <span>{formatCount(group.files.length)}</span>
      <DiffStat additions={group.additions} deletions={group.deletions} />
      <span>{formatShare(groupChangedLines(group), totalLines)}</span>
    </>
  );
}

function ChangeFileRow({ file, totalLines }: { file: RequestChangeFile; totalLines: number }): JSX.Element {
  const navigation = useContext(FileNavigationContext);
  const identity: DiffFileIdentity = { oldPath: file.old_path, newPath: file.new_path };
  const metadata = [...fileKindLabels(file), ...(file.generated ? ['generated'] : []), ...(file.vendor ? ['third-party'] : [])];
  const description = [fullPath(file), ...metadata].join(' · ');
  return (
    <li>
      <a className="request-change-file" href={requestReviewHref(navigation.requestId, 'diff', identity)}
        onClick={event => {
          if (!navigation.activate || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          navigation.activate(file);
        }}>
      <div className="request-change-file__identity">
        <ChangeStatusLetter kind={file.change_kind} />
        <code className="request-change-file__path" title={description} aria-label={description}>{fullPath(file)}</code>
      </div>
      <div
        className={`request-change-file__metrics${changedLines(file) === null ? ' request-change-file__metrics--non-text' : ''}`}
        aria-label={changedLines(file) === null ? isGitlinkChange(file) ? 'Submodule reference change' : 'Binary byte sizes' : 'Additions, deletions, and share'}
      >
        <FileMetrics file={file} totalLines={totalLines} />
      </div>
      </a>
    </li>
  );
}

function toggleExpandedGroup(
  state: RequestChangeBreakdownViewState,
  setState: (next: RequestChangeBreakdownViewState) => void,
  id: string,
): void {
  const expanded = new Set(state.expandedGroups);
  if (expanded.has(id)) expanded.delete(id);
  else expanded.add(id);
  setState({ ...state, expandedGroups: Array.from(expanded) });
}

type BreakdownViewModel = {
  kind: 'groups' | 'directory' | 'files';
  groups: ChangeGroup[];
  files: RequestChangeFile[];
};

function breakdownView(report: RequestChangeReport, state: RequestChangeBreakdownViewState): BreakdownViewModel {
  if (state.view === 'largest') return { kind: 'files', groups: [], files: [...report.files].sort(compareFiles) };
  if (state.view === 'directory') {
    const nested = new Map<string, ChangeGroup>();
    const files: RequestChangeFile[] = [];
    for (const file of report.files) {
      const parts = displayPath(file).split('/');
      if (!state.directoryPath.every((part, index) => parts[index] === part)) continue;
      const next = parts[state.directoryPath.length];
      if (!next || parts.length === state.directoryPath.length + 1) files.push(file);
      else {
        const group = nested.get(next) ?? newChangeGroup(`directory:${[...state.directoryPath, next].join('/')}`, next);
        addFileToGroup(group, file);
        nested.set(next, group);
      }
    }
    return { kind: 'directory', groups: finishGroups(nested.values()), files: files.sort(compareFiles) };
  }
  const groups = state.view === 'language'
    ? groupFiles(report.files, file => ({ id: `language:${file.language}`, label: file.language }))
    : state.view === 'role'
      ? groupFiles(report.files, file => ({ id: `role:${file.file_role}`, label: ROLE_LABELS[file.file_role] }))
      : groupFiles(report.files, file => file.generated && file.vendor
        ? { id: 'flag:both', label: 'Generated + third-party' }
        : file.generated ? { id: 'flag:generated-only', label: 'Generated' }
        : file.vendor ? { id: 'flag:third-party-only', label: 'Third-party' }
        : { id: 'flag:neither', label: 'Other files' });
  return { kind: 'groups', groups, files: [] };
}

function DirectoryBreadcrumbs({ state, setState }: {
  state: RequestChangeBreakdownViewState;
  setState: (next: RequestChangeBreakdownViewState) => void;
}): JSX.Element {
  return (
    <nav className="request-change-directory__breadcrumbs" aria-label="Change report directory">
      <button type="button" onClick={() => setState({ ...state, directoryPath: [] })}>root</button>
      {state.directoryPath.map((part, index) => (
        <span key={`${part}:${index}`}>
          <span aria-hidden="true">/</span>
          <button type="button" onClick={() => setState({ ...state, directoryPath: state.directoryPath.slice(0, index + 1) })}>{part}</button>
        </span>
      ))}
    </nav>
  );
}

function ChangeFiles({ files, totalLines }: { files: RequestChangeFile[]; totalLines: number }): JSX.Element {
  return <ul className="request-change-files">
    {files.map((file, index) => <ChangeFileRow key={`${displayPath(file)}:${index}`} file={file} totalLines={totalLines} />)}
  </ul>;
}

function ItemViewport({ storageKey, label, groupId, id, children, initialOffsets }: {
  storageKey: string; label: string; groupId?: string; id?: string; children: ReactNode; initialOffsets?: Map<string, number>;
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const [initialPosition] = useState(() => {
    const position = initialOffsets?.get(storageKey);
    initialOffsets?.delete(storageKey);
    return position;
  });
  usePersistedScrollPosition(ref, storageKey, { initialPosition });
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const updateGutter = () => node.closest<HTMLElement>('.request-change-breakdown__table-content')?.style.setProperty('--request-change-scrollbar-width', `${node.offsetWidth - node.clientWidth}px`);
    updateGutter();
    const observer = new ResizeObserver(updateGutter);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return <div ref={ref} id={id} data-change-group={groupId} data-request-scroll-key={storageKey}
    className={`request-change-breakdown__items${groupId ? ' request-change-breakdown__items--group' : ''}`}
    role="region" aria-label={label} tabIndex={0}>{children}</div>;
}

function BreakdownItems({ requestId, model, state, setState, totalLines, initialOffsets }: {
  requestId: string;
  model: BreakdownViewModel;
  state: RequestChangeBreakdownViewState;
  setState: (next: RequestChangeBreakdownViewState) => void;
  totalLines: number;
  initialOffsets?: Map<string, number>;
}): JSX.Element {
  if (model.kind === 'groups') {
    return <div className="request-change-group-stack">
      {model.groups.map(group => {
        const expanded = state.expandedGroups.includes(group.id);
        const bodyId = `request-change-group-${encodeURIComponent(requestId)}-${encodeURIComponent(group.id)}`;
        return <div className="request-change-group" key={group.id}>
          <button type="button" className="request-change-group__row request-change-group__row--outside"
            aria-expanded={expanded} aria-controls={bodyId}
            onClick={() => toggleExpandedGroup(state, setState, group.id)}>
            <span className="request-change-group__name"><span>{group.label}</span><DisclosureChevronIcon expanded={expanded} size={13} /></span>
            <ChangeGroupMetrics group={group} totalLines={totalLines} />
          </button>
          {expanded && <ItemViewport initialOffsets={initialOffsets} id={bodyId} groupId={group.id} label={`${group.label} files`}
            storageKey={`request-breakdown-scroll:${requestId}:${state.view}:group:${encodeURIComponent(group.id)}`}>
            <ChangeFiles files={group.files} totalLines={totalLines} />
          </ItemViewport>}
        </div>;
      })}
    </div>;
  }
  const directory = state.view === 'directory' ? state.directoryPath.map(encodeURIComponent).join('/') : '';
  return <ItemViewport key={`request-breakdown-scroll:${requestId}:${state.view}:${directory}`} initialOffsets={initialOffsets} label="Change breakdown items" storageKey={`request-breakdown-scroll:${requestId}:${state.view}:${directory}`}>
    {model.groups.map(group => <button type="button" className="request-change-group__row" key={group.id}
      onClick={() => setState({ ...state, directoryPath: [...state.directoryPath, group.label] })}>
      <span className="request-change-group__name"><span>{group.label}/</span></span>
      <ChangeGroupMetrics group={group} totalLines={totalLines} />
    </button>)}
    {model.files.length > 0 && <ChangeFiles files={model.files} totalLines={totalLines} />}
  </ItemViewport>;
}

export function RequestChangeBreakdown({
  requestId,
  report,
  initialState,
  initialOffsets,
  onFileActivate,
}: {
  requestId: string;
  report: RequestChangeReport | null | undefined;
  initialState?: RequestChangeBreakdownViewState;
  initialOffsets?: Record<string, number>;
  onFileActivate?: (file: RequestChangeFile, state: RequestChangeBreakdownViewState) => void;
}): JSX.Element {
  const [state, setState] = usePersistedViewState(
    requestChangeBreakdownStorageKey(requestId),
    normalizeRequestChangeBreakdownViewState,
    DEFAULT_REQUEST_CHANGE_BREAKDOWN_VIEW_STATE,
    initialState,
  );
  const restorationOffsets = useMemo(() => new Map(Object.entries(initialOffsets ?? {})), [initialOffsets]);
  const viewPanelId = `request-change-breakdown-panel-${encodeURIComponent(requestId)}`;
  const model = useMemo(() => report ? breakdownView(report, state) : null, [report, state.view, state.directoryPath]);
  const columnWidths = useMemo(() => {
    if (!report) return {};
    const specialWidth = report.files.reduce((width, file) => changedLines(file) === null ? Math.max(width, specialMetrics(file).length) : width, 0);
    const specialNumberWidth = Math.ceil((specialWidth - 7) / 2);
    return {
      '--request-change-files-width': `${Math.max(5, formatCount(report.totals.files).length)}ch`,
      '--request-change-add-width': `${Math.max(3, specialNumberWidth, formatCount(report.totals.additions).length + 1)}ch`,
      '--request-change-del-width': `${Math.max(3, specialNumberWidth, formatCount(report.totals.deletions).length + 1)}ch`,
    };
  }, [report]);

  return (
    <FileNavigationContext.Provider value={{ requestId, activate: onFileActivate ? file => onFileActivate(file, state) : undefined }}>
    <div className="request-change-breakdown">
      {report === null && <p className="request-change-breakdown__empty">Unavailable</p>}
      {report && (
        <div className="request-change-breakdown__totals" aria-label="Change totals">
          <span><strong>{formatCount(report.totals.files)}</strong> files</span>
          <span><strong><DiffStat additions={report.totals.additions} deletions={null} /></strong> added</span>
          <span><strong><DiffStat additions={null} deletions={report.totals.deletions} /></strong> deleted</span>
          {report.totals.binary_files > 0 && <span><strong>{formatCount(report.totals.binary_files)}</strong> binary</span>}
        </div>
      )}
      {report != null && (
        <>
          <div className="request-change-breakdown__tabs" role="tablist" aria-label="Change breakdown view">
            {REQUEST_CHANGE_BREAKDOWN_VIEWS.map((view) => (
              <button
                type="button"
                role="tab"
                aria-selected={state.view === view}
                aria-controls={viewPanelId}
                id={`${viewPanelId}-tab-${view}`}
                key={view}
                onClick={() => setState({ ...state, view })}
              >
                {VIEW_LABELS[view]}
              </button>
            ))}
          </div>
          <div className="request-change-breakdown__view" role="tabpanel" id={viewPanelId}
            aria-labelledby={`${viewPanelId}-tab-${state.view}`}>
            {state.view === 'flags' && <p className="request-change-breakdown__hint">
              Generated files are produced by tools; third-party files are copied dependencies.
            </p>}
            {state.view === 'directory' && <DirectoryBreadcrumbs state={state} setState={setState} />}
            {model && report.files.length > 0 ? (
              <div className="request-change-breakdown__table" style={columnWidths}>
                <div className="request-change-breakdown__table-content">
                  <div className={`request-change-columns-header${model.kind === 'files' ? ' request-change-columns-header--files' : ''}`} aria-hidden="true">
                    <span>{COLUMN_LABELS[state.view]}</span>
                    {model.kind !== 'files' && <span>Files</span>}
                    <span>+</span><span>−</span><span>Share</span>
                  </div>
                  {model.groups.length + model.files.length > 0
                    ? <BreakdownItems initialOffsets={restorationOffsets} requestId={requestId} model={model} state={state} setState={setState} totalLines={report.totals.additions + report.totals.deletions} />
                    : <p className="request-change-breakdown__empty">This directory is not present in the captured report.</p>}
                </div>
              </div>
            ) : <p className="request-change-breakdown__empty">The reviewed commits contain no file changes.</p>}
          </div>
        </>
      )}
    </div>
    </FileNavigationContext.Provider>
  );
}
