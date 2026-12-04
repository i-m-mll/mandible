import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { BlockType, EditorView } from '@codemirror/view';
import { MarkdownDocument, type MarkdownDirectiveRenderer } from '../../../ui/src/components/MarkdownDocument';
import { writeSpaceBlock } from '../../../src/spaces/document-source';
import type { SpaceBlockRecord } from '../../../src/spaces/document-source';

// One document holding every block widget the preview draws: frontmatter,
// response directives, space frames (transparent and rendered), a table, a code
// block, display math, a rule, deletions and unchanged-block folds.
declare global { interface Window { blockGeometry?: unknown } }

const frame = (id: string, block_type: SpaceBlockRecord['block_type'], markdown: string) => writeSpaceBlock({
  id, space_id: 'fixture', parent_id: null, block_type, item_id: null, item_snapshot: null,
  sort_key: id, markdown, metadata: {}, created_at: 1, updated_at: 1,
});
const directive = (key: string) => `::spec-item{key=${key}}`;
const unchanged = (n: number) => `Unchanged paragraph ${n} stays as it was.`;
const tail = (changed: boolean) => [
  unchanged(1), unchanged(2), unchanged(3),
  changed ? 'A paragraph the round rewrote.' : 'A paragraph the round removed entirely.',
  unchanged(4), unchanged(5),
];
const body = (changed: boolean) => [
  '---', 'title: Geometry', '---', '',
  '# Block widgets', '',
  'An opening paragraph.', '',
  directive('a'), '', directive('b'), '', directive('c'), '',
  '- first bullet', '- second bullet', '- third bullet', '',
  frame('aaaaaaa', 'paragraph', 'A transparent frame body.'), '',
  frame('bbbbbbb', 'issue_embed', 'An embedded frame.'), '',
  '| Column | Other |', '| --- | --- |', '| one | two |', '| three | four |', '',
  '```ts', 'const first = 1;', 'const second = 2;', '```', '',
  '$$', 'x^2 + y^2 = z^2', '$$', '',
  '---', '',
  ...tail(changed).flatMap(line => [line, '']),
  directive('d'), '',
  '- closing bullet one', '- closing bullet two',
].join('\n');

const briefingDirective: MarkdownDirectiveRenderer = (node, owner) => {
  const element = owner.createElement('div');
  const section = element.appendChild(owner.createElement('section'));
  section.className = 'briefing-directive';
  section.textContent = `Directive ${node.attributes.key}`;
  section.appendChild(owner.createElement('div')).className = 'briefing-directive__controls';
  return element;
};
const spaceDirective: MarkdownDirectiveRenderer = (_node, owner) => {
  const element = owner.createElement('div');
  element.className = 'space-document__directive';
  const embed = element.appendChild(owner.createElement('figure'));
  embed.className = 'space-document__embed';
  embed.textContent = 'Embedded issue';
  return element;
};
const directives = new Map<string, MarkdownDirectiveRenderer | 'transparent'>([
  ['spec-item', briefingDirective], ['space-paragraph', 'transparent'], ['issue', spaceDirective],
]);

const root = document.getElementById('root')!;
root.style.width = '640px';
// The first document draws every block; the second folds and deletes them.
flushSync(() => createRoot(root).render(<>
  <MarkdownDocument value={body(true)} readOnly ariaLabel="Blocks" directives={directives} previewPolicy={{ protectSpaceFrames: true }} />
  <MarkdownDocument value={body(true)} comparison={body(false)} readOnly ariaLabel="Changes" directives={directives} previewPolicy={{ protectSpaceFrames: true }} />
</>));

const frameDone = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
void (async () => {
  await document.fonts.ready;
  const views = [...root.querySelectorAll<HTMLElement>('.cm-editor')].map(editor => EditorView.findFromDOM(editor)!);
  // Let CodeMirror measure the drawn blocks and settle its height map.
  for (let i = 0; i < 4; i++) { for (const view of views) view.requestMeasure(); await frameDone(); }
  // The editor draws its blocks, lines and block widgets, in document order,
  // as the content's children or inside block wrappers among them.
  const drawnBlocks = (parent: Element): HTMLElement[] => [...parent.children].flatMap(element => !(element instanceof HTMLElement)
    || element.classList.contains('cm-widgetBuffer') ? []
    : element.classList.contains('cm-line') || element.contentEditable === 'false' ? [element] : drawnBlocks(element));
  const rows = views.flatMap(view => {
    // A block wrapper's padding is recorded as an empty, widgetless block of its own.
    const blocks = view.viewportLineBlocks.flatMap(block => Array.isArray(block.type) ? block.type : [block])
      .filter(block => block.type === BlockType.Text || block.widget || block.length > 0);
    const drawn = drawnBlocks(view.contentDOM);
    if (drawn.length !== blocks.length) throw new Error(`${drawn.length} drawn blocks for ${blocks.length} recorded`);
    return drawn.map((element, index) => ({
      kind: element.classList.contains('cm-line') ? 'line' : element.className || element.tagName.toLowerCase(),
      text: element.textContent!.slice(0, 40),
      drawn: element.getBoundingClientRect().top - view.documentTop,
      recorded: blocks[index]!.top,
    }));
  });
  const view = views[0]!;
  const bullets = [...view.contentDOM.querySelectorAll<HTMLElement>('.cm-line')].filter(line => /bullet/.test(line.textContent!)).map(line => {
    const rect = line.getBoundingClientRect();
    const position = view.posAtCoords({ x: rect.left + 4, y: rect.top + rect.height / 2 });
    return { text: line.textContent, hit: position === null ? null : view.state.doc.lineAt(position).text };
  });
  const kinds = {
    directive: root.querySelectorAll('.briefing-directive').length,
    spaceFrame: root.querySelectorAll('.space-document__embed').length,
    table: root.querySelectorAll('.markdown-document__table-row').length,
    code: root.querySelectorAll('.markdown-document__code').length,
    math: root.querySelectorAll('.katex-display').length,
    rule: root.querySelectorAll('.markdown-document__rule').length,
    frontmatter: root.querySelectorAll('.markdown-document__frontmatter').length,
    deletion: root.querySelectorAll('.markdown-change--deletion').length,
    unchanged: root.querySelectorAll('.markdown-change__unchanged').length,
  };
  window.blockGeometry = { rows, bullets, kinds };
})().catch(error => { window.blockGeometry = { error: String(error?.stack ?? error) }; });
