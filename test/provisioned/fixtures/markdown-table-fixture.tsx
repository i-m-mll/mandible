import { renderMarkdown } from '../../../ui/src/lib/markdown';
import '../../../ui/src/styles/tokens.css';
import '../../../ui/src/styles/base.css';
import '../../../ui/src/styles/message-blocks.css';
import '../../../ui/src/styles/markdown-tokens.css';
import '../../../ui/src/styles/rendered-markdown.css';

const columns = ['Lane', 'Branch', 'Owner', 'Status', 'Blockers', 'Next action'];
const cell = 'several words of ordinary prose in each cell';
const image = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="100"><rect width="2000" height="100"/></svg>')}`;
const source = [
  `| ${columns.join(' | ')} |`,
  `| ${columns.map(() => '---').join(' | ')} |`,
  ...[1, 2, 3].map(() => `| ${columns.map(() => cell).join(' | ')} |`),
  '',
  `![wide](${image})`,
].join('\n');

const pane = document.getElementById('root')!;
Object.assign(pane.style, { height: '400px', overflowY: 'auto' });
const root = pane.appendChild(document.createElement('div'));
Object.assign(root.style, { width: '320px', paddingBottom: '2000px' });
root.className = 'rendered-markdown';
root.innerHTML = renderMarkdown(source);
