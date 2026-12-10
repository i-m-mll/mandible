import { createContext, lazy, Suspense, type ReactNode, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { DiffFilePair, GitChangeFile } from '../../../src/contracts';
import { quoteReviewLines } from '../../../src/feedback/review-ranges';
import { isMarkdownFile } from '../../../src/presentation/markdown-file';
import { diffFileKey, type DiffFileIdentity } from './diff-file-identity';
import { appTip } from './shared/AppHoverTips';
import { DetailPaneNotice } from './shared/DetailPaneNotice';
import { CollapsiblePanel, type CollapsiblePanelProps } from './shared/CollapsiblePanel';
import { Icon, type IconName } from './icons/Icon';
import { ChangeStatusLetter } from './ChangeStatusLetter';
import { DetailPaneMenuTrigger } from './shared/DetailPaneMenuTrigger';
import { CommandMenuItems } from './shared/CommandMenuItems';
import { useAnchoredMenu } from '../hooks/useAnchoredMenu';
import { usePersistedViewState } from '../hooks/usePersistedViewState';
import type { DiffLineRange, DiffMode, PierreDiffInput } from './PierreFileDiff';
import './ChangeList.css';
import { DiffStat } from './shared/DiffStat';

const PierreDiff = lazy(() => import('./PierreFileDiff').then(({ PierreFileDiff }) => ({ default: PierreFileDiff })));
const ParsedList = lazy(() => import('./ParsedChangeList').then(({ ParsedChangeList }) => ({ default: ParsedChangeList })));
const MarkdownDiff = lazy(() => import('./MarkdownDocument').then(({ MarkdownDocument }) => ({ default: MarkdownDocument })));

export type DiffTargetReady = { kind: 'file'; element: HTMLElement } | { kind: 'unavailable' };
export type ChangeListFile = Omit<GitChangeFile, 'additions' | 'deletions'> & {
  additions?: number | null;
  deletions?: number | null;
  patch?: Extract<PierreDiffInput, { kind: 'patch' }>['file'];
};
export type ChangeListTarget = DiffFileIdentity & { navigationToken: string };

const FileHeaderSlot = createContext<HTMLElement | null | undefined>(undefined);

/**
 * Controls a file body places in its file header, beside the viewed checkmark; inline where no file header holds the
 * body. `lead` controls come before the other body-owned controls, whatever order the body mounts them in.
 */
export function ChangeFileHeaderActions({ children, lead = false }: { children: ReactNode; lead?: boolean }) {
  const slot = useContext(FileHeaderSlot);
  const content = lead ? <span className="change-list__header-lead">{children}</span> : children;
  if (slot === undefined) return <>{content}</>;
  return slot ? createPortal(content, slot) : null;
}

/** A disclosure whose body places controls in its header through `ChangeFileHeaderActions`, between `actions` and `trailingActions`. */
export function HeaderActionsPanel({ actions, trailingActions, children, ...panel }: Omit<CollapsiblePanelProps, 'actions'> & {
  actions?: ReactNode;
  trailingActions?: ReactNode;
}) {
  const [slot, setSlot] = useState<HTMLSpanElement | null>(null);
  return <CollapsiblePanel {...panel} actions={<>{actions}<span className="change-list__header-controls" ref={setSlot} />{trailingActions}</>}>
    <FileHeaderSlot.Provider value={slot}>{children}</FileHeaderSlot.Provider>
  </CollapsiblePanel>;
}

function ChangeFileMenu({ name, onOpenInEditor }: { name: string; onOpenInEditor(): void }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const style = useAnchoredMenu({ open, anchorRef: trigger, menuRef: menu, onDismiss: () => setOpen(false) });
  return <>
    <DetailPaneMenuTrigger buttonRef={trigger} label={`File actions for ${name}`} title="File actions" expanded={open}
      onClick={() => setOpen(current => !current)} />
    {open && <div ref={menu} className="detail-pane-menu app-anchored-menu" role="menu" popover="manual" style={style}>
      <CommandMenuItems onClose={() => setOpen(false)} commands={[{
        id: `change.openInEditor:${name}`, title: 'Open in external editor', enabled: true, run: onOpenInEditor,
      }]} />
    </div>}
  </>;
}

/** A changed file's `HeaderActionsPanel`. */
export function ChangeFilePanel({ file, titleRef, ...panel }: Pick<CollapsiblePanelProps, 'children' | 'expanded' | 'onExpandedChange' | 'className'> & {
  file: Pick<ChangeListFile, 'old_path' | 'new_path' | 'change_kind'>;
  titleRef?: (node: HTMLSpanElement | null) => void;
  actions?: ReactNode;
  trailingActions?: ReactNode;
}) {
  const name = file.new_path ?? file.old_path ?? 'Changes';
  return <HeaderActionsPanel {...panel} className={`change-list__file${panel.className ? ` ${panel.className}` : ''}`}
    toggleClassName="change-list__file-toggle"
    title={<span className="change-list__title">
      <ChangeStatusLetter kind={file.change_kind} />
      <span className="change-list__path" {...appTip(name)} ref={titleRef}>
        {file.old_path && file.new_path && file.old_path !== file.new_path ? `${file.old_path} → ${file.new_path}` : name}
      </span>
    </span>} />;
}

export type ChangeTextFileView = {
  wholeFile: boolean;
  mode: DiffMode;
  wrap: boolean;
  defaultContent: ReactNode;
};

export type ChangeListProps = {
  files?: readonly ChangeListFile[];
  patch?: string;
  contents?: Extract<DiffFilePair, { kind: 'text' }>;
  scope: string;
  revision?: string;
  ariaLabel: string;
  emptyLabel?: string;
  expandFirst?: boolean;
  loadFile?: (file: ChangeListFile, index: number, signal: AbortSignal) => Promise<DiffFilePair>;
  target?: ChangeListTarget;
  contentReady?: boolean;
  onTargetReady?: (token: string, result: DiffTargetReady) => void;
  onLineSelection?: (file: ChangeListFile, index: number, range: DiffLineRange | null, quote?: string) => void;
  lineTarget?: DiffLineRange & { token: string };
  renderFileStatus?: (file: ChangeListFile) => ReactNode;
  /** Controls placed before the file header's viewed checkmark. */
  renderFileActions?: (file: ChangeListFile, index: number) => ReactNode;
  renderTextFile?: (file: ChangeListFile, pair: Extract<DiffFilePair, { kind: 'text' }>, index: number, view: ChangeTextFileView) => ReactNode;
  openInEditor?: (path: string) => Promise<void>;
};

type ViewState = {
  mode: DiffMode;
  wrap: boolean;
  wholeFile: boolean;
  expanded: Record<string, boolean>;
  viewed: Record<string, string>;
};

const defaultView: ViewState = { mode: 'split', wrap: true, wholeFile: false, expanded: {}, viewed: {} };
const emptyFiles: readonly ChangeListFile[] = [];

function viewState(value: unknown): ViewState {
  const state = value && typeof value === 'object' ? value as Partial<ViewState> : {};
  const entries = (field: unknown, type: string) => field && typeof field === 'object'
    ? Object.fromEntries(Object.entries(field).filter(([, value]) => typeof value === type))
    : {};
  return {
    mode: state.mode === 'unified' ? 'unified' : 'split',
    wrap: state.wrap !== false,
    wholeFile: state.wholeFile === true,
    expanded: entries(state.expanded, 'boolean'),
    viewed: entries(state.viewed, 'string'),
  };
}

function viewKey(file: ChangeListFile, index: number): string {
  const path = file.new_path ?? file.old_path;
  return JSON.stringify(file.patch ? [path, index] : [path]);
}

function versionKey(file: ChangeListFile, revision?: string): string {
  return JSON.stringify(file.old_object === undefined || file.new_object === undefined
    ? [revision, file.patch?.prevObjectId, file.patch?.newObjectId, file.patch?.cacheKey]
    : [file.old_path, file.new_path, file.old_object, file.new_object]);
}

type FileView = Pick<ViewState, 'mode' | 'wrap' | 'wholeFile'>;

function ToggleControl({ label, icon, pressed, onClick }: { label: string; icon: IconName; pressed: boolean; onClick(): void }) {
  return <button type="button" className="change-list__control" aria-pressed={pressed} aria-label={label} {...appTip(label)} onClick={onClick}>
    <Icon name={icon} />
  </button>;
}

function FileViewControls({ rendering, view, onViewChange }: {
  rendering: 'code' | 'partial-code' | 'markdown';
  view: FileView;
  onViewChange(change: (current: FileView) => Partial<FileView>): void;
}) {
  return <ChangeFileHeaderActions>
    {rendering !== 'markdown' && <div className="change-list__controls" role="group" aria-label="Diff layout">
      {(['unified', 'split'] as const).map(mode => <ToggleControl key={mode} label={mode === 'unified' ? 'Unified' : 'Split'}
        icon={mode === 'unified' ? 'diffUnified' : 'diffSplit'} pressed={view.mode === mode} onClick={() => onViewChange(() => ({ mode }))} />)}
    </div>}
    {rendering !== 'markdown' && <ToggleControl label="Wrap" icon="wrapLines" pressed={view.wrap}
      onClick={() => onViewChange(current => ({ wrap: !current.wrap }))} />}
    {rendering !== 'partial-code' && <ToggleControl label="Whole file" icon="openMarkdown" pressed={view.wholeFile}
      onClick={() => onViewChange(current => ({ wholeFile: !current.wholeFile }))} />}
  </ChangeFileHeaderActions>;
}

function ChangeBody({ name, markdown, inputKey, load, mode, wrap, wholeFile, onViewChange, onLineSelection, lineTarget, renderTextFile, knownWhitespace }: {
  name: string;
  onViewChange(change: (current: FileView) => Partial<FileView>): void;
  markdown: boolean;
  inputKey: string;
  load: (signal: AbortSignal) => Promise<DiffFilePair | PierreDiffInput>;
  mode: DiffMode;
  wrap: boolean;
  wholeFile: boolean;
  onLineSelection?: (range: DiffLineRange | null, quote?: string) => void;
  lineTarget?: DiffLineRange & { token: string };
  renderTextFile?: (pair: Extract<DiffFilePair, { kind: 'text' }>, view: ChangeTextFileView) => ReactNode;
  knownWhitespace?: boolean;
}) {
  const [result, setResult] = useState<DiffFilePair | PierreDiffInput | null>(null);
  const [failed, setFailed] = useState(false);
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    const controller = new AbortController();
    loadRef.current(controller.signal).then(value => {
      if (!controller.signal.aborted) setResult(value);
    }, () => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [inputKey]);

  const input = useMemo(() => result?.kind === 'text' ? { ...result, kind: 'contents' as const } : result, [result]);
  if (failed) return <DetailPaneNotice severity="error" density="compact">File changes unavailable</DetailPaneNotice>;
  if (!input) return null;
  if (input.kind === 'binary') return <span className="change-list__badge">Binary</span>;
  const whitespaceOnly = knownWhitespace === undefined && input.kind === 'contents' && input.before.contents !== input.after.contents
    && input.before.contents.replace(/\s/g, '') === input.after.contents.replace(/\s/g, '');
  const renderedMarkdown = input.kind === 'contents' && markdown;
  const rendering = renderedMarkdown ? 'markdown' : input.kind === 'patch' && input.file.isPartial ? 'partial-code' : 'code';
  const controls = <FileViewControls rendering={rendering} view={{ mode, wrap, wholeFile }} onViewChange={onViewChange} />;
  const defaultContent = <>
    {whitespaceOnly && <span className="change-list__badge">Whitespace only</span>}
    <Suspense fallback={null}>
      {renderedMarkdown ? (
        <MarkdownDiff value={input.after.contents} comparison={input.before.contents}
          comparisonLayout={wholeFile ? 'full-document' : undefined} readOnly ariaLabel={name} />
      ) : (
        <PierreDiff input={input} mode={mode} wrap={wrap} wholeFile={wholeFile}
          ariaLabel={name} lineTarget={lineTarget} onLineSelection={onLineSelection ? range => {
            const text = input.kind === 'contents' && range
              ? (range.side === 'before' ? input.before.contents : input.after.contents) : undefined;
            onLineSelection(range, text !== undefined && range ? quoteReviewLines(text, range.startLine - 1, range.endLine) : undefined);
          } : undefined} />
      )}
    </Suspense>
  </>;
  return <>{controls}{result?.kind === 'text' ? renderTextFile?.(result, { wholeFile, mode, wrap, defaultContent }) ?? defaultContent : defaultContent}</>;
}

export function ChangeList(props: ChangeListProps) {
  if (props.patch || props.contents) return <Suspense fallback={null}><ParsedList {...props} /></Suspense>;
  return <ChangeInventoryList {...props} />;
}

export function ChangeInventoryList({
  files = emptyFiles, scope, revision, ariaLabel, emptyLabel = 'No changes', loadFile, target, contentReady = true, onTargetReady, onLineSelection, lineTarget, renderTextFile, renderFileStatus, renderFileActions, expandFirst, openInEditor,
}: ChangeListProps) {
  const [editorError, setEditorError] = useState<{ key: string; message: string }>();
  const [view, setView] = usePersistedViewState(`mandible:changes:${scope}`, viewState, defaultView);
  const headings = useRef(new Map<string, HTMLElement>());
  const handled = useRef<{ token: string; kind: DiffTargetReady['kind'] }>(undefined);
  const targetKey = target ? diffFileKey(target) : undefined;
  const targetIndex = targetKey ? files.findIndex(file => diffFileKey({ oldPath: file.old_path, newPath: file.new_path }) === targetKey) : -1;

  useLayoutEffect(() => {
    if (!target || !contentReady) return;
    const kind = targetIndex < 0 ? 'unavailable' : 'file';
    if (handled.current?.token === target.navigationToken && handled.current.kind === kind) return;
    if (targetIndex < 0) {
      handled.current = { token: target.navigationToken, kind };
      onTargetReady?.(target.navigationToken, { kind: 'unavailable' });
      return;
    }
    const key = viewKey(files[targetIndex]!, targetIndex);
    const element = headings.current.get(key);
    if (!element) return;
    setView(current => ({ ...current, expanded: { ...current.expanded, [key]: true } }));
    handled.current = { token: target.navigationToken, kind };
    onTargetReady?.(target.navigationToken, { kind: 'file', element: element.closest('button') ?? element });
  }, [files, target, targetIndex, contentReady, onTargetReady]);

  const toggleViewed = (key: string, fileRevision: string) => setView(current => {
    const viewed = { ...current.viewed };
    if (viewed[key] === fileRevision) delete viewed[key];
    else viewed[key] = fileRevision;
    return { ...current, viewed };
  });
  const counts = (file: ChangeListFile) => file.additions == null || file.deletions == null ? null
    : <span className="change-list__counts"><DiffStat additions={file.additions} deletions={file.deletions} /></span>;
  return (
    <section className="change-list" aria-label={ariaLabel}>
      {files.map((file, index) => {
        const name = file.new_path ?? file.old_path ?? 'Changes';
        const key = viewKey(file, index);
        const fileRevision = versionKey(file, revision);
        const viewed = view.viewed[key];
        const binary = file.additions === null || file.deletions === null;
        const gitlink = file.old_object?.mode === '160000' || file.new_object?.mode === '160000';
        const modeChanged = Boolean(file.old_object && file.new_object && file.old_object.mode !== file.new_object.mode);
        const modeOnly = modeChanged && file.old_object?.oid === file.new_object?.oid;
        const targeted = index === targetIndex && (target?.navigationToken !== handled.current?.token || handled.current?.kind !== 'file');
        const expanded = targeted || (view.expanded[key] ?? (index === 0 && Boolean(expandFirst)));
        return <ChangeFilePanel key={key} file={file}
          expanded={expanded}
          onExpandedChange={next => setView(current => ({
            ...current, expanded: { ...current.expanded, [key]: next },
          }))}
          titleRef={node => { if (node) headings.current.set(key, node); else headings.current.delete(key); }}
          actions={<>
            {renderFileStatus?.(file)}
            {file.whitespace_only && <span className="change-list__badge">Whitespace only</span>}
            {modeChanged && <span className="change-list__badge">Mode {file.old_object!.mode} → {file.new_object!.mode}</span>}
            {gitlink ? <span className="change-list__badge">Gitlink</span>
              : binary ? <span className="change-list__badge">Binary</span>
              : !modeOnly && counts(file)}
            {viewed !== undefined && viewed !== fileRevision && <span className="change-list__badge">Changed since viewed</span>}
          </>}
          trailingActions={<>
            {renderFileActions?.(file, index)}
            <button type="button" className="change-list__control" {...appTip("Mark viewed")}
              aria-label={`Viewed ${name}`} aria-pressed={viewed === fileRevision}
              onClick={() => toggleViewed(key, fileRevision)}>
              <Icon name="menuSelected" size={14} />
            </button>
            {openInEditor && file.new_path !== null && <ChangeFileMenu name={name} onOpenInEditor={() => {
              setEditorError(undefined);
              openInEditor(name).catch((error: unknown) => setEditorError({ key, message: error instanceof Error ? error.message : String(error) }));
            }} />}
          </>}
        >
          {editorError?.key === key && <DetailPaneNotice severity="error" density="compact">{editorError.message}</DetailPaneNotice>}
          {gitlink && <p aria-label="Gitlink revisions">
            {file.old_object?.mode === '160000' && <code>{file.old_object.oid}</code>}
            {file.old_object?.mode === '160000' && file.new_object?.mode === '160000' && ' → '}
            {file.new_object?.mode === '160000' && <code>{file.new_object.oid}</code>}
          </p>}
          {!gitlink && !modeOnly && !binary && <ChangeBody key={fileRevision} inputKey={fileRevision} name={name} mode={view.mode}
            onViewChange={change => setView(current => ({ ...current, ...change(current) }))}
            markdown={file.review_format ? file.review_format === 'markdown' : isMarkdownFile(name)}
            wrap={view.wrap} wholeFile={view.wholeFile}
            knownWhitespace={file.whitespace_only}
            renderTextFile={renderTextFile ? (pair, presentation) => renderTextFile(file, pair, index, presentation) : undefined}
            load={signal => file.patch
              ? Promise.resolve({ kind: 'patch', file: file.patch })
              : loadFile!(file, index, signal)}
            lineTarget={index === targetIndex ? lineTarget : undefined}
            onLineSelection={onLineSelection ? (range, quote) => onLineSelection(file, index, range, quote) : undefined} />}
        </ChangeFilePanel>;
      })}
      {!files.length && contentReady && <div className="change-list__empty">{emptyLabel}</div>}
    </section>
  );
}
