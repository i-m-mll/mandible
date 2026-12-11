// @vitest-environment jsdom
// `[agenda-item:<id>]` in Markdown: a live row with the item's state, short id and title, opening the item's page,
// in rendered Markdown HTML and in the Markdown document view alike.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from './helpers/dom.js';
import { MarkdownDocument } from '../ui/src/components/MarkdownDocument';
import { renderMarkdown } from '../ui/src/lib/markdown';
import { linkifyResourceRefs } from '../ui/src/resource-refs';

const ITEM = {
  id: 'a1b2c3d4-5e6f-4a43-9d2e-0d6f1c9a7e21', short_id: 'a1b2c3d4', agenda_id: 'agenda-1', ordinal: 3, kind: 'ask',
  title: 'Stop the idle host?', body: '', state: { status: 'open' }, holder: { provider: 'claude', provider_session_id: 's1' },
};

let resolved: string[];

beforeEach(() => {
  resolved = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const ref = new URL(url, 'http://app.invalid').searchParams.get('ref');
    if (ref === null) return new Response('{}', { status: 404 });
    resolved.push(ref);
    const resolution = ref === 'agenda-item:a1b2c3d4'
      ? { ref, kind: 'agenda-item', status: 'resolved', entity: ITEM }
      : { ref, kind: 'agenda-item', status: 'not_found', entity: null };
    return new Response(JSON.stringify({ resolution }), { headers: { 'Content-Type': 'application/json' } });
  }));
});

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function itemRow(root: ParentNode): HTMLAnchorElement | null {
  return root.querySelector<HTMLAnchorElement>('a.issue-reference-row[href="/agenda-item/a1b2c3d4"]');
}

describe('agenda item references', () => {
  it('render as a live row that opens the item, in Markdown HTML', async () => {
    const container = document.createElement('div');
    container.innerHTML = linkifyResourceRefs(renderMarkdown('Answer [agenda-item:a1b2c3d4] first, not `[agenda-item:a1b2c3d4]`.'));
    document.body.append(container);
    await waitFor(() => expect(itemRow(container)?.textContent).toContain('Stop the idle host?'));
    expect(itemRow(container)!.textContent).toContain('a1b2c3d4');
    expect(container.querySelectorAll('agenda-item-reference')).toHaveLength(1);
    expect(container.querySelector('code')?.textContent).toBe('[agenda-item:a1b2c3d4]');
    expect(resolved).toEqual(['agenda-item:a1b2c3d4']);
  });

  it('render as a live row in a Markdown document, and verbatim when the ref names no item', async () => {
    const view = render(<MarkdownDocument value={'See [agenda-item:a1b2c3d4] and [agenda-item:ffffffff].'} readOnly ariaLabel="Item body" />);
    await waitFor(() => expect(itemRow(view.container)?.textContent).toContain('Stop the idle host?'));
    await waitFor(() => expect(view.container.querySelector('.issue-pill--unresolved')?.textContent).toBe('agenda-item:ffffffff'));
  });
});
