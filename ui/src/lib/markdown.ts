import { Marked, Renderer, type Tokens, type TokenizerAndRendererExtension } from 'marked';
import katex from 'katex';

import { defineOverflowFadeElement, horizontalOverflowFadeHtml } from '../components/shared/OverflowFade';
import { defineAgendaItemReferenceElement } from '../components/shared/AgendaItemReference';
import { sanitizeHtml } from '../sanitize';

import { escaped, mathToken, type MathToken } from './markdownMath';

function mathExtension(block: boolean): TokenizerAndRendererExtension {
  return {
    name: block ? 'blockMath' : 'inlineMath',
    level: block ? 'block' : 'inline',
    start(source) {
      const openings = block ? /^(?:\\\[|\$\$)/gm : /\\(?:\(|\[)|\$/g;
      for (const match of source.matchAll(openings)) {
        if (!escaped(source, match.index) && mathToken(source.slice(match.index), block)) return match.index;
      }
    },
    tokenizer(source) { return mathToken(source, block); },
    renderer(token) {
      const math = token as MathToken;
      return katex.renderToString(math.text, {
        displayMode: math.display,
        output: 'htmlAndMathml',
        throwOnError: false,
        trust: false,
        strict: 'ignore',
        maxExpand: 1000,
        maxSize: 100,
        macros: {},
      }) + (block ? '\n' : '');
    },
  };
}

// Provider directives use Marked's global lexer; UI syntax must stay local.
const marked = new Marked(
  { async: false, gfm: true, breaks: false, extensions: [mathExtension(true), mathExtension(false)] },
  {
    useNewRenderer: true,
    renderer: {
      table(this: Renderer, token: Tokens.Table) {
        return horizontalOverflowFadeHtml(Renderer.prototype.table.call(this, token), 'md-table-scroll');
      },
    },
  },
);
defineOverflowFadeElement();
defineAgendaItemReferenceElement();

function parseMarkdown(source: string): string {
  try {
    const parsed = marked.parse(source, { async: false });
    return typeof parsed === 'string' ? parsed : '';
  } catch {
    return source;
  }
}

// renderMarkdown / renderInlineMarkdown run marked.parse + DOMPurify on every
// call. In the issues list and request cards these are invoked per row on
// every render, and every SSE event re-renders the mounted tabs, so the same
// title/body strings are re-parsed and re-sanitized constantly. A bounded
// insertion-order LRU keyed on the source string collapses those repeats to a
// map lookup. This is the measured, low-risk win; broad view-boundary memo is
// deliberately deferred to profiling (blanket memo churn can cost more than it
// saves).
const MARKDOWN_CACHE_LIMIT = 512;

class MarkdownRenderCache {
  private readonly entries = new Map<string, string>();

  constructor(private readonly limit: number) {}

  get(key: string): string | undefined {
    const cached = this.entries.get(key);
    if (cached === undefined) return undefined;
    // Refresh recency: re-insert so this key becomes most-recently used.
    this.entries.delete(key);
    this.entries.set(key, cached);
    return cached;
  }

  set(key: string, value: string): void {
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.limit) {
      // Map preserves insertion order; the first key is least-recently used.
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

const blockCache = new MarkdownRenderCache(MARKDOWN_CACHE_LIMIT);
const inlineCache = new MarkdownRenderCache(MARKDOWN_CACHE_LIMIT);

/**
 * Render Markdown with the UI's strictest existing sanitizer. DOMPurify is
 * intentionally used instead of the former regex allowlist so dangerous tags,
 * attributes, and URL schemes are handled consistently in every live view.
 */
export function renderMarkdown(source: string): string {
  if (!source) return '';
  const cached = blockCache.get(source);
  if (cached !== undefined) return cached;
  const html = sanitizeHtml(parseMarkdown(source));
  blockCache.set(source, html);
  return html;
}

export function renderInlineMarkdown(source: string): string {
  if (!source) return '';
  const cached = inlineCache.get(source);
  if (cached !== undefined) return cached;
  const inline = parseMarkdown(source).replace(/^<p>([\s\S]*?)<\/p>\n?$/, '$1').trim();
  const html = sanitizeHtml(inline);
  inlineCache.set(source, html);
  return html;
}

/** `src` as plain text: its Markdown syntax and markup removed. */
export function stripMarkdownText(src: string | null | undefined): string {
  if (!src) return '';
  return src
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^[\s>#*-]+/gm, '')
    .replace(/[*_~]{1,3}/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
