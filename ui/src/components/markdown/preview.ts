import type { SyntaxNode } from '@lezer/common';
import { syntaxTree } from '@codemirror/language';
import { Facet, RangeSet, StateEffect, StateField, type EditorState, type Range, type Transaction } from '@codemirror/state';
import { BlockWrapper, Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import katex from 'katex';
import { maskAuthoredReferenceColons } from '../../../../src/ledger/authored-references.js';
import { leadingMarkdownFrontmatter, type MarkdownFrontmatter } from '../../../../src/markdown-frontmatter';
import { mathToken } from '../../lib/markdownMath';
import { markdownParts, type MarkdownNode } from '../../../../src/presentation/remark-directives.js';
import { AGENDA_ITEM_REFERENCE_TAG, isResourceRef, parseResourceRef, resourceRefHref } from '../../resource-refs';
import { defineAgendaItemReferenceElement } from '../shared/AgendaItemReference';
import { externalSourceUpdate, markdownEditorRange, markdownSourceRange, markdownValue, type MarkdownSelection } from './source';
import { markdownTables, tableDecorations } from './tables';
import { markdownCodeHighlighting } from './code-highlighting';
import { footnoteLabel, markdownParser } from './syntax';
import { SPACE_FRAME_NAMES } from '../../../../src/spaces/directives.js';

export type MarkdownDirective = MarkdownSelection & {
  name: string;
  kind: 'container' | 'leaf' | 'inline';
  attributes: Readonly<Record<string, string | null | undefined>>;
  body?: MarkdownSelection;
};

type MarkdownDirectiveMount = HTMLElement | { element: HTMLElement; destroy: () => void };
export type MarkdownDirectiveRenderer = {
  (directive: MarkdownDirective, document: Document): MarkdownDirectiveMount;
  accepts?: (directive: MarkdownDirective) => boolean;
};
export type MarkdownDirectives = ReadonlyMap<string, MarkdownDirectiveRenderer | 'transparent'>;
export const markdownDirectives = Facet.define<MarkdownDirectives, MarkdownDirectives | undefined>({
  combine: ([directives]) => directives,
});

export type MarkdownPreviewPolicy = {
  images?: 'omit';
  softBreaks?: 'preserve';
  directivePreview?: 'on-changed-text';
  protectSpaceFrames?: boolean;
  /** A leading level-1 heading with exactly this text repeats the title shown above the document. */
  documentTitle?: string;
  /** Plain-text section labels: a line holding only `Label:` reads as a heading. */
  sectionLabels?: boolean;
};

const sectionLabel = /^\p{Lu}[\p{L} ]{0,40}:$/u;
export const markdownPreviewPolicy = Facet.define<MarkdownPreviewPolicy, MarkdownPreviewPolicy | undefined>({
  combine: ([policy]) => policy,
});

type Span = { from: number; to: number };

function selected(state: EditorState, focused: boolean, range: Span): boolean {
  return state.selection.ranges.some(({ from, to, empty }) =>
    !state.readOnly && (focused || !empty) && from <= range.to && to >= range.from);
}

function safeUrl(source: string, image: boolean): string | undefined {
  if (!source || /[\u0000-\u0020\u007F]/.test(source)) return;
  if (!image && isResourceRef(source)) return resourceRefHref(source);
  if (/^[\\/]{2}/.test(source) || source.includes('\\')) return;
  const protocol = /^[a-z][a-z\d+.-]*:/i.exec(source)?.[0].toLowerCase();
  if (protocol && protocol !== 'https:' && protocol !== 'http:' && (image || protocol !== 'mailto:')) return;
  return source;
}

type PreviewContent =
  | { kind: 'soft-break' }
  | { kind: 'task'; checked: boolean }
  | { kind: 'image'; url: string; alt: string }
  | { kind: 'math'; formula: string; display: boolean }
  | { kind: 'frontmatter'; entries: MarkdownFrontmatter['entries'] }
  | { kind: 'agenda-item'; ref: string };

defineAgendaItemReferenceElement();

class PreviewWidget extends WidgetType {
  constructor(readonly content: PreviewContent) { super(); }

  eq(other: PreviewWidget) {
    return JSON.stringify(this.content) === JSON.stringify(other.content);
  }

  toDOM(view: EditorView): HTMLElement {
    const document = view.dom.ownerDocument;
    const content = this.content;
    switch (content.kind) {
      case 'soft-break': {
        const space = document.createElement('span');
        space.textContent = ' ';
        return space;
      }
      case 'task': {
        const mark = document.createElement('span');
        mark.setAttribute('role', 'checkbox');
        mark.setAttribute('aria-checked', String(content.checked));
        mark.setAttribute('aria-label', 'Task');
        mark.textContent = content.checked ? '☑' : '☐';
        return mark;
      }
      case 'image': {
        const image = document.createElement('img');
        image.className = 'markdown-document__image';
        image.src = content.url;
        image.alt = content.alt;
        image.loading = 'lazy';
        image.referrerPolicy = 'no-referrer';
        return image;
      }
      case 'math': {
        const math = document.createElement('span');
        katex.render(content.formula, math, {
          displayMode: content.display, throwOnError: false, trust: false, strict: 'ignore',
          maxExpand: 1000, maxSize: 100,
        });
        return math;
      }
      case 'agenda-item': {
        const row = document.createElement(AGENDA_ITEM_REFERENCE_TAG);
        row.dataset.ref = content.ref;
        return row;
      }
      case 'frontmatter': {
        const list = document.createElement('dl');
        list.className = 'markdown-document__frontmatter';
        list.setAttribute('aria-label', 'Document frontmatter');
        for (const { key, value } of content.entries) {
          const term = document.createElement('dt');
          term.textContent = key;
          const description = document.createElement('dd');
          description.textContent = value;
          list.append(term, description);
        }
        return list;
      }
    }
  }

  ignoreEvent() { return false; }
}

const directiveDisposers = new WeakMap<HTMLElement, () => void>();

class DirectiveWidget extends WidgetType {

  constructor(readonly directive: MarkdownDirective, readonly renderer: MarkdownDirectiveRenderer) { super(); }

  eq(other: DirectiveWidget) {
    return this.renderer === other.renderer && this.directive.start === other.directive.start
      && this.directive.quote === other.directive.quote;
  }

  toDOM(view: EditorView) {
    const mount = this.renderer(this.directive, view.dom.ownerDocument);
    if ('element' in mount) {
      directiveDisposers.set(mount.element, mount.destroy);
      return mount.element;
    }
    return mount;
  }

  destroy(dom: HTMLElement) {
    directiveDisposers.get(dom)?.();
    directiveDisposers.delete(dom);
  }
}

type DirectiveSpan = Span & Pick<MarkdownDirective, 'kind' | 'attributes' | 'name' | 'body'>;

type DirectiveNode = MarkdownNode;

function readDirectives(node: DirectiveNode, offset: number, output: DirectiveSpan[]) {
  const from = node.position?.start.offset;
  const to = node.position?.end.offset;
  if ((node.type === 'containerDirective' || node.type === 'leafDirective' || node.type === 'textDirective')
    && from !== undefined && to !== undefined) {
    output.push({
      name: node.name, attributes: node.attributes ?? {}, from: from + offset, to: to + offset,
      kind: node.type === 'containerDirective' ? 'container' : node.type === 'leafDirective' ? 'leaf' : 'inline',
    });
    return;
  }
  if ('children' in node) for (const child of node.children) readDirectives(child, offset, output);
}

function readSpecialSyntax(state: EditorState) {
  const source = markdownValue(state);
  const frontmatter = leadingMarkdownFrontmatter(state.doc.toString());
  const directives: DirectiveSpan[] = [];
  const start = frontmatter ? markdownSourceRange(state, { from: 0, to: frontmatter.end }).end : 0;
  const body = source.slice(start);
  const hasDirective = /:{2,}[a-z][a-z0-9-]*(?=[\s\[{]|$)|:[a-z][a-z0-9-]*(?=[\[{])/im.test(body);
  if (hasDirective) {
    for (const part of markdownParts(maskAuthoredReferenceColons(body), SPACE_FRAME_NAMES)) {
      if (part.kind === 'frame') {
        const bodyStart = part.node.body.from + start, bodyEnd = part.node.body.to + start;
        directives.push({ name: part.node.name, kind: 'container', attributes: part.node.attributes ?? {},
          from: part.from + start, to: part.to + start,
          body: { start: bodyStart, end: bodyEnd, quote: source.slice(bodyStart, bodyEnd) } });
      } else {
        for (const node of part.nodes) readDirectives(node, start + part.offset, directives);
      }
    }
  }
  return { frontmatter, directives: directives.map(({ from, to, ...directive }) => ({
    ...directive, ...markdownEditorRange(state, { start: from, end: to }),
  })) };
}

type SpecialSyntax = ReturnType<typeof readSpecialSyntax>;

function mapProseEdit(previous: SpecialSyntax, { changes, startState, state }: Transaction): SpecialSyntax | null {
  const surroundingProse = /^\p{L}[^:`\[\]<>]*$/u;
  const plainText = /^[\p{L}\p{M}\p{N} ]*$/u;
  let reusable = true;
  changes.iterChangedRanges((from, to, fromB, toB) => {
    const line = startState.doc.lineAt(from);
    const nextLine = state.doc.lineAt(fromB);
    if (from === line.from || to > line.to || toB > nextLine.to || from < (previous.frontmatter?.end ?? 0)
      || !surroundingProse.test(line.text) || !surroundingProse.test(nextLine.text)
      || !plainText.test(startState.sliceDoc(from, to)) || !plainText.test(state.sliceDoc(fromB, toB))
      || previous.directives.some(directive => directive.from <= to && from <= directive.to)) reusable = false;
  });
  if (!reusable) return null;
  const map = ({ from, to }: Span) => ({ from: changes.mapPos(from), to: changes.mapPos(to) });
  return {
    frontmatter: previous.frontmatter,
    directives: previous.directives.map(directive => ({
      ...directive, ...map(directive),
      ...(directive.body && { body: markdownSourceRange(state, map(markdownEditorRange(startState, directive.body))) }),
    })),
  };
}

const specials = StateField.define({
  create: readSpecialSyntax,
  update(previous, transaction) {
    const { docChanged, startState, state } = transaction;
    if (markdownValue(state) === markdownValue(startState)) return previous;
    return (docChanged && !transaction.annotation(externalSourceUpdate) && mapProseEdit(previous, transaction)) || readSpecialSyntax(state);
  },
});

export function spaceFrameRanges(state: EditorState): Array<Span & { body: Span }> {
  return state.field(specials, false)?.directives.flatMap(directive => directive.body
    ? [{ from: directive.from, to: directive.to, body: markdownEditorRange(state, directive.body) }] : []) ?? [];
}

export const spaceFrameNavigation = EditorView.atomicRanges.of(view => {
  const ranges = spaceFrameRanges(view.state).flatMap(({ from, to, body }) => [
    Decoration.mark({}).range(from, body.from),
    Decoration.mark({}).range(body.to, to),
  ]);
  return Decoration.set(ranges, true);
});

// A code block's lines sit in one wrapper whose padding spaces the block from its
// neighbours; CodeMirror records a wrapper's padding, but not a line's margins.
const codeBlock = BlockWrapper.create({ tagName: 'div', attributes: { class: 'markdown-document__code-block' } });

function previewDecorations(state: EditorState, focused: boolean, tree = syntaxTree(state), wrappers: Range<BlockWrapper>[] = []): DecorationSet {
  const marks: Range<Decoration>[] = [];
  const { directives, frontmatter } = state.field(specials);
  let directiveIndex = 0;
  const text = ({ from, to }: Span) => state.sliceDoc(from, to);
  const hidden = (range: Span) => !selected(state, focused, range);
  const replace = (range: Span, content: PreviewContent, block = false) => {
    marks.push(Decoration.replace({ markdownPreviewReplacement: true, widget: new PreviewWidget(content), block }).range(range.from, range.to));
  };
  const hide = ({ from, to }: Span) => {
    if (from < to) marks.push(Decoration.replace({ markdownPreviewReplacement: true,}).range(from, to));
  };
  const joinSoftBreaks = (node: SyntaxNode) => {
    const markup = [...node.getChildren('HardBreak'), ...node.getChildren('Comment')];
    const quoteMarks = node.getChildren('QuoteMark');
    for (let line = state.doc.lineAt(node.from); line.to < node.to;) {
      const next = state.doc.line(line.number + 1);
      const start = line.to;
      if (!markup.some(({ from, to }) => from <= start && start < to)) {
        const quoteEnd = quoteMarks.filter(mark => next.from <= mark.from && mark.from <= next.to).at(-1)?.to ?? next.from;
        const trailingSpace = line.text.match(/[ \t]+$/)?.[0].length ?? 0;
        const leadingSpace = state.sliceDoc(quoteEnd, next.to).match(/^[ \t]+/)?.[0].length ?? 0;
        const range = { from: start - trailingSpace, to: quoteEnd + leadingSpace };
        if (hidden(range)) marks.push(Decoration.replace({
          markdownPreviewReplacement: true, markdownSoftBreak: true, widget: new PreviewWidget({ kind: 'soft-break' }),
        }).range(range.from, range.to));
      }
      line = next;
    }
  };
  const mark = ({ from, to }: Span, className: string) => {
    if (from < to) marks.push(Decoration.mark({ class: className }).range(from, to));
  };
  const lineMark = (position: number, className: string, attributes?: Record<string, string>) => {
    marks.push(Decoration.line({ class: className, attributes }).range(state.doc.lineAt(position).from));
  };
  const link = (range: Span, href: string) => {
    if (range.from < range.to) marks.push(Decoration.mark({
      tagName: 'a', class: 'markdown-document__link',
      attributes: { href, rel: 'noreferrer', 'data-markdown-link': 'true' },
    }).range(range.from, range.to));
  };

  if (frontmatter) {
    const range = { from: 0, to: frontmatter.end - Number(frontmatter.raw.endsWith('\n')) };
    if (hidden(range) && frontmatter.entries.length > 0) replace(range, { kind: 'frontmatter', entries: frontmatter.entries }, true);
  }
  const allowlist = state.facet(markdownDirectives);
  const policy = state.facet(markdownPreviewPolicy);
  for (const directive of directives) {
    const render = allowlist?.get(directive.name);
    if (!render) continue;
    const protectedFrame = Boolean(policy?.protectSpaceFrames && directive.body);
    const showFrameBody = protectedFrame && (render === 'transparent' || selected(state, focused, directive));
    if (!protectedFrame && selected(state, focused, directive)) continue;
    if (render === 'transparent' || showFrameBody) {
      if (!directive.body) continue;
      const body = markdownEditorRange(state, directive.body);
      if (body.from === body.to && !protectedFrame) {
        marks.push(Decoration.replace({ markdownPreviewReplacement: true, block: true }).range(directive.from, directive.to));
      } else {
        marks.push(Decoration.replace({ markdownPreviewReplacement: true, block: true }).range(directive.from, body.from));
        marks.push(Decoration.replace({ markdownPreviewReplacement: true, block: true }).range(body.to, directive.to));
      }
      continue;
    }
    const block = directive.kind !== 'inline';
    const source = { ...markdownSourceRange(state, directive),
      name: directive.name, kind: directive.kind, attributes: directive.attributes, body: directive.body };
    if (render.accepts && !render.accepts(source)) continue;
    const widget = new DirectiveWidget(source, render);
    marks.push(Decoration.replace({ markdownPreviewReplacement: true, widget, block }).range(directive.from, directive.to));
  }

  tree.iterate({
    enter(ref) {
      if (ref.name === 'Document') return;
      if (frontmatter && ref.to <= frontmatter.end) return false;
      while (directives[directiveIndex]?.to <= ref.from) directiveIndex++;
      const candidate = directives[directiveIndex];
      const transparent = candidate && allowlist?.get(candidate.name) === 'transparent';
      const directive = candidate && allowlist?.has(candidate.name) && !transparent ? candidate : undefined;
      if (directive && directive.from <= ref.from && ref.to <= directive.to) return false;
      const node = ref.node;
      const inDirective = (range: Span) => directive && directive.from < range.to && directive.to > range.from;
      const name = node.name;
      const inReadOnlyCell = () => {
        if (!state.readOnly) return false;
        for (let parent = node.parent; parent; parent = parent.parent) {
          if (parent.name === 'TableCell') return true;
        }
        return false;
      };
      const inlineSourceVisible = () => (!inReadOnlyCell() && !hidden(node)) || inDirective(node);
      const heading = /^(ATX|Setext)Heading([1-6])$/.exec(name);
      if (heading) {
        const showSource = !hidden(node);
        const title = policy?.documentTitle?.trim();
        if (!showSource && title && heading[2] === '1'
          && !state.sliceDoc(frontmatter?.end ?? 0, node.from).trim()
          && text(node).replace(/^#+\s*|\s*#*\s*$/g, '').replace(/\n[=-]+$/, '').trim() === title) {
          let end = state.doc.lineAt(node.to);
          while (end.number < state.doc.lines && !state.doc.line(end.number + 1).text.trim()) end = state.doc.line(end.number + 1);
          marks.push(Decoration.replace({ markdownPreviewReplacement: true, block: true }).range(node.from, end.to));
          return false;
        }
        lineMark(node.from, `markdown-document__heading--${heading[2]}`, state.readOnly
          ? { role: 'heading', 'aria-level': heading[2]! } : undefined);
        if (!showSource) {
          for (const marker of node.getChildren('HeaderMark')) {
            const suffix = /^\s*/.exec(state.sliceDoc(marker.to, state.doc.lineAt(marker.to).to))?.[0].length ?? 0;
            hide({ from: marker.from, to: marker.to + suffix });
          }
        }
        return;
      }
      switch (name) {
        case 'HorizontalRule': {
          const line = state.doc.lineAt(node.from);
          if (hidden(node)) {
            lineMark(node.from, 'markdown-document__rule', state.readOnly ? { role: 'separator' } : undefined);
            hide({ from: node.from, to: line.to });
          }
          return false;
        }
        case 'FootnoteDefinition': {
          const label = node.getChild('FootnoteLabel');
          if (label) {
            lineMark(node.from, 'markdown-document__footnote');
            if (hidden(label)) {
              hide({ from: label.from, to: label.from + 2 });
              hide({ from: label.to - 2, to: label.to - 1 });
              mark({ from: label.from + 2, to: label.to }, 'markdown-document__footnote-label');
            }
          }
          return;
        }
        case 'FootnoteReference':
          if (footnoteLabel.test(text(node)) && !inlineSourceVisible()) {
            hide({ from: node.from, to: node.from + 2 });
            hide({ from: node.to - 1, to: node.to });
            mark({ from: node.from + 2, to: node.to - 1 }, 'markdown-document__footnote-reference');
          }
          return false;
        case 'FencedCode':
        case 'CodeBlock': {
          const first = state.doc.lineAt(node.from).number;
          const last = state.doc.lineAt(node.to).number;
          const fences = name === 'FencedCode' && hidden(node) ? node.getChildren('CodeMark') : [];
          const opening = fences[0];
          const closing = fences.length > 1 ? fences[fences.length - 1] : undefined;
          const fenceLines = new Set([opening, closing].flatMap(fence => fence ? [state.doc.lineAt(fence.from).number] : []));
          for (let number = first; number <= last; number++) {
            const edges = `${number === first ? ' markdown-document__code--start' : ''}${number === last ? ' markdown-document__code--end' : ''}`;
            const fence = fenceLines.has(number) ? ' markdown-document__code-fence' : '';
            lineMark(state.doc.line(number).from, `markdown-document__code hljs${edges}${fence}`);
          }
          wrappers.push(codeBlock.range(state.doc.line(first).from, state.doc.line(last).to));
          if (opening) hide({ from: opening.from, to: state.doc.lineAt(opening.to).to });
          if (closing) hide(closing);
          return false;
        }
        case 'Paragraph':
          if (policy?.softBreaks !== 'preserve') joinSoftBreaks(node);
          if (policy?.sectionLabels) {
            for (let line = state.doc.lineAt(node.from); ; line = state.doc.line(line.number + 1)) {
              if (sectionLabel.test(line.text.trim())) {
                lineMark(line.from, 'markdown-document__heading--3', state.readOnly ? { role: 'heading', 'aria-level': '3' } : undefined);
              }
              if (line.to >= node.to) break;
            }
          }
          return;
        case 'HardBreak':
          if (hidden(node)) hide({ from: node.from, to: state.doc.lineAt(node.from).to });
          return false;
        case 'CommentBlock':
          if (hidden(node)) marks.push(Decoration.replace({ markdownPreviewReplacement: true, block: true }).range(node.from, node.to));
          return false;
        case 'Comment':
          if (hidden(node)) hide(node);
          return false;
        case 'HTMLBlock':
        case 'HTMLTag':
          return false;
        case 'Emphasis':
        case 'StrongEmphasis':
        case 'Strikethrough':
        case 'InlineCode': {
          const markers = node.getChildren(name === 'InlineCode' ? 'CodeMark'
            : name === 'Strikethrough' ? 'StrikethroughMark' : 'EmphasisMark');
          const showSource = inlineSourceVisible();
          if (markers.length >= 2 && !showSource) {
            mark({ from: markers[0].to, to: markers[markers.length - 1].from }, `markdown-document__${name}`);
            markers.forEach(hide);
          }
          return;
        }
        case 'QuoteMark':
          lineMark(node.from, 'markdown-document__quote');
          if (hidden(state.doc.lineAt(node.from))) hide(node);
          return;
        case 'ListMark': {
          const line = state.doc.lineAt(node.from);
          const bullet = /^[*+\-]$/.test(text(node));
          let depth = 0;
          for (let parent = node.parent; parent; parent = parent.parent) {
            if (parent.name === 'ListItem') depth++;
          }
          lineMark(node.from, 'markdown-document__list', {
            style: `--markdown-list-indent: ${node.to - line.from + 1}ch`,
          });
          if (hidden(line) && bullet) {
            marks.push(Decoration.replace({ markdownPreviewReplacement: true, widget: new BulletWidget(depth) }).range(node.from, node.to));
          } else if (!bullet) mark(node, 'markdown-document__ordered-marker');
          return;
        }
        case 'TaskMarker':
          if (hidden(node)) replace(node, { kind: 'task', checked: /x/i.test(text(node)) });
          return;
        case 'Link':
        case 'Autolink':
        case 'Image': {
          if (inlineSourceVisible()) return;
          const url = node.getChild('URL');
          const delimiters = node.getChildren('LinkMark');
          const range = delimiters.length >= 2 ? { from: delimiters[0].to, to: delimiters[1].from } : node;
          const target = url ? text(url) : delimiters.length === 2 && isResourceRef(text(range)) ? text(range) : '';
          const agendaItem = !url && name === 'Link' ? parseResourceRef(target) : null;
          if (agendaItem?.kind === 'agenda-item') {
            replace(node, { kind: 'agenda-item', ref: agendaItem.canonical.slice('agenda-item:'.length) });
            return false;
          }
          const href = safeUrl(target, name === 'Image');
          if (!href) return;
          if (name === 'Image' && policy?.images === 'omit') hide(node);
          else if (name === 'Image') replace(node, { kind: 'image', url: href, alt: text(range) });
          else if (range !== node) {
            link(range, href);
            hide({ from: node.from, to: range.from });
            hide({ from: range.to, to: node.to });
          } else link(node, href);
          return name === 'Image' ? false : undefined;
        }
        case 'InlineMath': {
          const math = mathToken(text(node), false);
          if (math && !inlineSourceVisible()) {
            const block = math.display && node.from === state.doc.lineAt(node.from).from
              && node.to === state.doc.lineAt(node.to).to;
            replace(node, { kind: 'math', formula: math.text, display: block }, block);
          }
          return false;
        }
      }
    },
  });

  return Decoration.set(marks, true);
}

class BulletWidget extends WidgetType {
  constructor(readonly depth: number) { super(); }

  eq(other: BulletWidget) { return other.depth === this.depth; }

  toDOM(view: EditorView) {
    const bullet = view.dom.ownerDocument.createElement('span');
    bullet.textContent = ['•', '◦', '▪'][(this.depth - 1) % 3] ?? '•';
    return bullet;
  }

  ignoreEvent() { return false; }
}

const setFocus = StateEffect.define<boolean>();
type LivePreview = { focused: boolean; decorations: DecorationSet; wrappers: RangeSet<BlockWrapper> };

function livePreview(state: EditorState, focused: boolean): LivePreview {
  const wrappers: Range<BlockWrapper>[] = [];
  const decorations = previewDecorations(state, focused, syntaxTree(state), wrappers);
  return { focused, decorations, wrappers: BlockWrapper.set(wrappers, true) };
}

const liveMarkdown = StateField.define<LivePreview>({
  create: (state) => livePreview(state, false),
  update(previous, transaction) {
    const { startState, state } = transaction;
    const focused = transaction.effects.find((effect) => effect.is(setFocus))?.value ?? previous.focused;
    return transaction.docChanged || state.field(specials) !== startState.field(specials, false) || !state.selection.eq(startState.selection)
      || syntaxTree(state) !== syntaxTree(startState) || focused !== previous.focused
      || state.facet(markdownDirectives) !== startState.facet(markdownDirectives)
      || state.facet(markdownPreviewPolicy) !== startState.facet(markdownPreviewPolicy)
      ? livePreview(state, focused) : previous;
  },
  provide: (field) => [
    EditorView.decorations.from(field, (state) => state.decorations),
    EditorView.blockWrappers.from(field, (state) => state.wrappers),
  ],
});

export const markdownPreview = [
  specials, markdownTables, markdownCodeHighlighting, liveMarkdown, EditorView.focusChangeEffect.of((_state, focused) => setFocus.of(focused)),
];

export function markdownPreviewDecorations(state: EditorState): DecorationSet | undefined {
  return state.field(liveMarkdown, false)?.decorations;
}

const originalPreview = new WeakMap<EditorState, readonly (DecorationSet | undefined)[]>();

export function previewRanges(state: EditorState, view: EditorView, from: number, to: number, block: boolean) {
  const owner = view.dom.ownerDocument;
  const fragment = owner.createDocumentFragment();
  let sets = originalPreview.get(state);
  if (!sets) {
    if (state.field(specials, false)) {
      const tree = markdownParser.parse(state.doc.toString());
      sets = [tableDecorations(state, tree), previewDecorations(state, false, tree)];
    } else sets = [];
    originalPreview.set(state, sets);
  }
  const appendAttributes = (element: HTMLElement, decoration: Decoration) => {
    if (decoration.spec.class) element.classList.add(...decoration.spec.class.split(' '));
    for (const [key, value] of Object.entries<string>(decoration.spec.attributes ?? {})) {
      if (key === 'style') element.style.cssText += value + ';';
      else if (key !== 'class') element.setAttribute(key, value);
    }
  };
  let position = from;
  let blockLine: HTMLElement | null = null;
  while (position < to) {
    const line = state.doc.lineAt(position);
    const end = Math.min(line.to, to);
    const parent: HTMLElement | DocumentFragment = block ? blockLine ?? owner.createElement('div') : fragment;
    const ranges: Range<Decoration>[] = [];
    if (parent instanceof HTMLElement && !blockLine) parent.className = 'cm-line';
    let joined: string | null = null;
    for (const set of sets) {
      set?.between(position, end + Number(end < to), (start, finish, decoration) => {
        if (decoration.spec.markdownPreviewReplacement && !decoration.spec.block && start <= end && end < finish && end < to) {
          joined = decoration.spec.markdownSoftBreak ? ' ' : '';
        }
        if (decoration.spec.attributes && start === finish && start <= end && parent instanceof HTMLElement && !blockLine) {
          appendAttributes(parent, decoration);
        } else if (start === finish && parent instanceof HTMLElement && !blockLine && decoration.spec.class) {
          appendAttributes(parent, decoration);
        } else if (start < end && finish > position) {
          ranges.push(decoration.range(start, finish));
        }
      });
    }
    const boundaries = [...new Set([position, end, ...ranges.flatMap(range =>
      [Math.max(position, range.from), Math.min(end, range.to)])])].sort((a, b) => a - b);
    for (let index = 1; index < boundaries.length; index++) {
      const start = boundaries[index - 1];
      const finish = boundaries[index];
      const active = ranges.filter(range => range.from <= start && range.to >= finish);
      const replacement = active.find(range => range.value.spec.markdownPreviewReplacement);
      if (replacement) {
        if (replacement.value.spec.widget && !replacement.value.spec.markdownSoftBreak && start === Math.max(from, replacement.from)) {
          parent.append(replacement.value.spec.widget.toDOM(view));
        }
        continue;
      }
      let node: Node = owner.createTextNode(state.sliceDoc(start, finish));
      for (const { value } of active.reverse()) {
        const element = owner.createElement(value.spec.tagName ?? 'span');
        appendAttributes(element, value);
        element.append(node);
        node = element;
      }
      parent.append(node);
    }
    if (joined !== null) {
      if (joined) parent.append(owner.createTextNode(joined));
      blockLine = parent instanceof HTMLElement ? parent : null;
    } else {
      if (parent !== fragment) fragment.append(parent);
      else if (end < to) fragment.append(owner.createTextNode('\n'));
      blockLine = null;
    }
    position = end + 1;
  }
  return fragment;
}
