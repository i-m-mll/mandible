import { createPortal } from 'react-dom';
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { RequestChangeReport, DiffFilePair } from '../../../src/contracts';
import {
  narrativeHunks, requestNarrativeChanges, resolveNarrativeChange,
  type NarrativeHunk, type NarrativeReference,
} from '../../../src/feedback/request-narrative';
import { getRequestDiffFile, type RequestReviewProjection } from '../api';
import { ChangeFilePanel, ChangeList } from '../components/ChangeList';
import { Icon } from '../components/icons/Icon';
import type { RequestBriefingGroup } from '../../../src/contracts';
import { appTip } from '../components/shared/AppHoverTips';
import { usePersistedViewState } from '../hooks/usePersistedViewState';
import { DocumentCommentSurface, type DocumentCommentSelection } from '../components/shared/DocumentComments';
import type { MarkdownDirective, MarkdownDirectiveRenderer, MarkdownDocumentHandle, MarkdownSelection } from '../components/MarkdownDocument';
import { RequestFileBriefingLinks, RequestReviewMarkdown, RequestReviewSectionDraftControls, RequestReviewTextFile, requestReviewDocumentThreads, requestReviewMarkdownMarks, type RequestReviewBinding, type RequestReviewState } from './RequestReview';
import { BRIEFING_MARKDOWN_PREVIEW, BriefingDirectiveControls } from './feedback/BriefingDirectiveControls';
import { requestReviewHref } from './request-review-navigation';

type TextPair = Extract<DiffFilePair, { kind: 'text' }>;
type Question = RequestReviewProjection['narrative_questions'][number];
type Embed = { kind: 'change'; reference: NarrativeReference } | { kind: 'question'; question: Question };
type FileReview = { pair: TextPair; hunks: NarrativeHunk[] };
const sectionView = { wholeFile: true, mode: 'unified', wrap: true } as const;
const noFiles: RequestChangeReport['files'] = [];
const foldState = (value: unknown): Record<string, boolean> => value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).filter(([, expanded]) => typeof expanded === 'boolean')) : {};

export function RequestReviewNarrative({ id, review, briefingGroups, onFile }: {
  id: string;
  review: RequestReviewState;
  briefingGroups: readonly RequestBriefingGroup[];
  onFile: (index: number) => void;
}) {
  const data = review.data!;
  const source = data.narrative!;
  const binding = data.round.bindings.find(item => item.source.kind === 'request_narrative')!;
  const report = useMemo(() => data.narrative_report, [data.round.id]);
  const files = report?.files ?? noFiles;
  const references = useMemo(() => requestNarrativeChanges(source, files), [source, files]);
  const byOffset = useMemo(() => new Map<number, Embed>([
    ...references.map(reference => [reference.start, { kind: 'change', reference }] as const),
    ...data.narrative_questions.map(question => [question.directive.start_offset, { kind: 'question', question }] as const),
  ]), [references, data.narrative_questions]);
  const active = useRef(byOffset);
  active.current = byOffset;
  const hosts = useRef(new Map<HTMLElement, number>());
  const [, redrawHosts] = useState(0);
  const lookUp = (node: MarkdownDirective): Embed | undefined => {
    const embed = active.current.get(node.start);
    if (node.kind !== 'container') return;
    if (embed?.kind === 'change' && node.name === 'change' && node.end === embed.reference.end) return embed;
    if (embed?.kind === 'question' && node.name === 'spec-item' && node.end === embed.question.directive.end_offset) return embed;
  };
  const allowlist = useMemo(() => {
    const redraw = () => queueMicrotask(() => redrawHosts(value => value + 1));
    const render: MarkdownDirectiveRenderer = Object.assign((node: MarkdownDirective, owner: Document) => {
      const element = owner.createElement('div');
      hosts.current.set(element, node.start);
      redraw();
      return { element, destroy: () => { hosts.current.delete(element); redraw(); } };
    }, { accepts: (node: MarkdownDirective) => !!lookUp(node) });
    return new Map([['change', render], ['spec-item', render]]);
  }, [binding.id, references, data.narrative_questions.length]);
  const indices = useMemo(() => [...new Set(references.map(({ index }) => index))], [references]);
  const [loaded, setLoaded] = useState<ReadonlyMap<number, FileReview | null>>(() => new Map());
  useEffect(() => {
    const controller = new AbortController();
    setLoaded(new Map());
    for (const index of indices) {
      const receive = (entry: FileReview | null) => {
        if (!controller.signal.aborted) setLoaded(previous => new Map(previous).set(index, entry));
      };
      void getRequestDiffFile(id, index, controller.signal, undefined, data.round.id).then(pair => {
        const hunks = pair.kind === 'text' ? narrativeHunks(pair.before.contents, pair.after.contents) : null;
        receive(pair.kind === 'text' && hunks?.length ? { pair, hunks } : null);
      }, () => receive(null));
    }
    return () => controller.abort();
  }, [id, binding.id, indices]);

  const matched = new Map<NarrativeReference, NarrativeHunk>();
  const covered = new Set<NarrativeHunk>();
  for (const reference of references) {
    const entry = loaded.get(reference.index);
    const resolution = entry && resolveNarrativeChange(entry.pair.after.contents, reference.quote, entry.hunks);
    if (resolution?.kind === 'hunks') {
      matched.set(reference, resolution.section);
      for (const hunk of resolution.hunks) covered.add(hunk);
    }
  }
  const [folds, setFolds] = usePersistedViewState(`mandible:narrative-folds:${id}`, foldState, {});
  const panel = (key: string, index: number, children: ReactNode) => <ChangeFilePanel file={files[index]}
    className="request-review__narrative-change" expanded={folds[key] ?? true}
    onExpandedChange={expanded => setFolds(current => ({ ...current, [key]: expanded }))}
    trailingActions={<><RequestFileBriefingLinks groups={briefingGroups} index={index} />{openInFileOrder(index)}</>}>{children}</ChangeFilePanel>;
  const remainingFiles = files.flatMap((file, index) => loaded.get(index) || indices.includes(index) && !loaded.has(index)
    ? [] : [{ file, index }]);
  function openInFileOrder(index: number) {
    const file = files[index];
    return <a className="change-list__control" href={requestReviewHref(id, 'diff', { oldPath: file.old_path, newPath: file.new_path })}
      aria-label="Open in file order" {...appTip('Open in file order')} onClick={event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onFile(index);
      }}><Icon name="openLink" /></a>;
  }
  const change = (entry: FileReview, index: number, hunk: NarrativeHunk) =>
    <RequestReviewTextFile review={review} pair={entry.pair} index={index} view={sectionView} section={hunk} />;
  const draftControls = (entry: FileReview, index: number, sections: readonly NarrativeHunk[]) =>
    <RequestReviewSectionDraftControls review={review} pair={entry.pair} index={index} sections={sections} />;

  return <div className="request-review__narrative">
    <RequestReviewMarkdown review={review} binding={binding} value={source} label="Review narrative"
      directives={allowlist} previewPolicy={BRIEFING_MARKDOWN_PREVIEW} readingMeasure="document"
      embedded={data.narrative_questions.map(({ directive }) => ({ start: directive.body_start_offset, end: directive.body_end_offset }))} />
    {[...hosts.current].map(([element, offset]) => {
      const embed = byOffset.get(offset);
      if (embed?.kind === 'change') {
        const { reference } = embed;
        const entry = loaded.get(reference.index);
        const hunk = matched.get(reference);
        return createPortal(panel(`change:${reference.start}`, reference.index,
          entry && hunk ? <>{draftControls(entry, reference.index, [hunk])}{change(entry, reference.index, hunk)}</>
            : loaded.has(reference.index) && <UnresolvedQuote quote={reference.quote} />), element);
      }
      if (embed?.kind === 'question') {
        return createPortal(<NarrativeQuestion question={embed.question} review={review} source={source} binding={binding} />, element);
      }
      return null;
    })}
    {[...loaded].sort(([a], [b]) => a - b).map(([index, entry]) => {
      const remaining = entry?.hunks.filter(hunk => !covered.has(hunk));
      return entry && remaining?.length ? <Fragment key={index}>
        {panel(`remaining:${index}`, index, <>
          {draftControls(entry, index, remaining)}
          {remaining.map(hunk => <div key={hunk.before.start + ':' + hunk.after.start}>{change(entry, index, hunk)}</div>)}
        </>)}
      </Fragment> : null;
    })}
    {remainingFiles.length > 0 && <ChangeList
      files={remainingFiles.map(({ file }) => file)} scope={`request:${id}:narrative`} revision={report?.comparison.head_sha}
      loadFile={(_file, index, signal) => getRequestDiffFile(id, remainingFiles[index].index, signal, undefined, data.round.id)}
      renderTextFile={(_file, pair, index, view) => <RequestReviewTextFile review={review} pair={pair} index={remainingFiles[index].index} view={view} />}
      ariaLabel="Other request changes" />}
  </div>;
}

function UnresolvedQuote({ quote }: { quote: string }) {
  return <pre className="request-review__unresolved-quote">{quote}</pre>;
}

function NarrativeQuestion({ question, review, source, binding }: {
  question: Question; review: RequestReviewState; source: string; binding: RequestReviewBinding;
}) {
  const { directive } = question;
  const document = useRef<MarkdownDocumentHandle>(null);
  const [selected, setSelected] = useState<MarkdownSelection | null>(null);
  const span = { start: directive.body_start_offset, end: directive.body_end_offset };
  const selection: DocumentCommentSelection | null = selected?.quote ? {
    range: { start: selected.start - span.start, end: selected.end - span.start },
    onComment: review.available ? async body => {
      await review.commentOn({ bindingId: binding.id, start_offset: selected.start, end_offset: selected.end, quote: selected.quote }, body);
      setSelected(null);
    } : undefined,
  } : null;
  const threads = requestReviewDocumentThreads(review, binding, span);
  const target = review.navigation;
  useEffect(() => {
    const thread = threads.find(entry => entry.id === target?.comment.annotation_event_id);
    if (thread?.range) document.current?.reveal(thread.range);
  }, [target?.token]);
  return <DocumentCommentSurface controller={review.comments} threads={threads} selection={selection} drawer={false}
    documentRef={document} navigationKey={`request.${binding.id}.${span.start}`}>
    <BriefingDirectiveControls item={{ id: question.id, directive, revision: {
      response_type: directive.type, required: directive.required, options: directive.options, variants: directive.variants,
    } }} source={source} current={question.effective_response?.value ?? null} canInteract={Boolean(review.available)}
      decorations={requestReviewMarkdownMarks(review, binding)} onDirectiveValue={(_id, value) => review.answerQuestion(directive.key, value)}
      onSelect={setSelected} onDecorationClick={review.comments.select} documentRef={document} />
  </DocumentCommentSurface>;
}
