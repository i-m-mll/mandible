// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from './helpers/dom';
import { ChangeList, type ChangeListFile } from '../ui/src/components/ChangeList';
import { requestReviewHref } from '../ui/src/views/request-review-navigation';
import { routeFromUrl } from '../ui/src/routing';

const routeOf = (href: string) => routeFromUrl(new URL(href, window.location.origin));
afterEach(() => { cleanup(); window.localStorage.clear(); });

it('round-trips exact identities and routing context for Git file shapes', () => {
  const paths = [
    [null, 'new file'], ['deleted', null], ['old space', 'new space'], ['source', 'copy'],
    ['café\tname', 'café\tname'], ['mode only', 'mode only'], ['dir b/name', 'dir b/name'],
  ];
  window.history.replaceState(null, '', '/requests?sidebar=hidden&agent_session=abc&filter=mine');
  for (const [oldPath, newPath] of paths) {
    const route = routeOf(requestReviewHref('request-1', 'diff', { oldPath: oldPath!, newPath: newPath! }));
    expect(route).toMatchObject({ entity: { kind: 'request', ref: 'request-1' }, params: { view: 'diff', sidebar: 'hidden', agent_session: 'abc', filter: 'mine' } });
    expect([route.params.diff_old ?? null, route.params.diff_new ?? null]).toEqual([oldPath, newPath]);
  }
  window.history.replaceState(null, '', '/request/request-1?diff_old=old&diff_new=new&sidebar=hidden');
  const manual = routeOf(requestReviewHref('request-2', 'console'));
  expect(manual.params.diff_old).toBeUndefined();
  expect(manual.params.diff_new).toBeUndefined();
});

it('opens a collapsed exact pair once, preserves sibling choices, and waits for confirmed content', () => {
  const files: ChangeListFile[] = ['one/file.ts', 'two/file.ts'].map(path => ({
    old_path: path, new_path: path, change_kind: 'modified', additions: null, deletions: null,
  }));
  const ready = vi.fn();
  const props = { scope: 'request:request-1', ariaLabel: 'Changes', onTargetReady: ready };
  const target = { oldPath: 'two/file.ts', newPath: 'two/file.ts', navigationToken: 'visit-1' };
  const view = render(<ChangeList {...props} files={files} />);
  fireEvent.click(screen.getByRole('button', { name: 'Modified one/file.ts' }));
  fireEvent.click(screen.getByRole('button', { name: 'Modified one/file.ts' }));
  view.rerender(<ChangeList {...props} files={files} target={target} />);
  expect(screen.getByRole('button', { name: 'Modified two/file.ts' }).getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('button', { name: 'Modified one/file.ts' }).getAttribute('aria-expanded')).toBe('false');
  expect(ready.mock.calls).toEqual([['visit-1', { kind: 'file', element: screen.getByRole('button', { name: 'Modified two/file.ts' }) }]]);
  fireEvent.click(screen.getByRole('button', { name: 'Modified two/file.ts' }));
  view.rerender(<ChangeList {...props} files={[...files]} target={target} />);
  expect(screen.getByRole('button', { name: 'Modified two/file.ts' }).getAttribute('aria-expanded')).toBe('false');
  expect(ready).toHaveBeenCalledTimes(1);

  const newTarget = { ...target, navigationToken: 'visit-2' };
  view.rerender(<ChangeList {...props} contentReady={false} target={newTarget} />);
  expect(ready).toHaveBeenCalledTimes(1);
  view.rerender(<ChangeList {...props} files={files} target={newTarget} />);
  expect(ready).toHaveBeenCalledTimes(2);

  const mismatched = { oldPath: 'one/file.ts', newPath: 'two/file.ts', navigationToken: 'visit-3' };
  view.rerender(<ChangeList {...props} files={files} target={mismatched} />);
  expect(ready.mock.calls[2]).toEqual(['visit-3', { kind: 'unavailable' }]);
  view.rerender(<ChangeList {...props} files={[...files]} target={mismatched} />);
  expect(ready).toHaveBeenCalledTimes(3);
  const rename = [{ ...files[0]!, new_path: 'two/file.ts', change_kind: 'renamed' as const }];
  view.rerender(<ChangeList {...props} files={rename} target={mismatched} />);
  expect(ready.mock.calls[3]).toEqual(['visit-3', { kind: 'file', element: screen.getByRole('button', { name: 'Renamed one/file.ts → two/file.ts' }) }]);
});

it('opens a Markdown file pair as one read-only document with its captured comparison', async () => {
  const path = 'agents/policy.md';
  render(<ChangeList
    scope="request:markdown"
    ariaLabel="Changes"
    expandFirst
    files={[{ old_path: path, new_path: path, change_kind: 'modified', additions: 1, deletions: 1 }]}
    loadFile={async () => ({
      kind: 'text',
      before: { name: path, contents: '😀 Use the previous wording.' },
      after: { name: path, contents: '😀 Use the proposed wording.' },
    })}
  />);

  const document = await screen.findByRole('textbox', { name: path });
  expect(document.getAttribute('aria-readonly')).toBe('true');
  expect(document.querySelector('.markdown-change--deletion')?.textContent).toBe('previous');
  expect(document.querySelector('.markdown-change--insertion')?.textContent).toBe('proposed');
});

it('first paints a long Markdown change with every unchanged block collapsed', async () => {
  const path = 'docs/long.md';
  const paragraphs = Array.from({ length: 200 }, (_, index) => `Paragraph ${index} of the unchanged body text.`);
  render(<ChangeList
    scope="request:long-markdown"
    ariaLabel="Changes"
    expandFirst
    files={[{ old_path: path, new_path: path, change_kind: 'modified', additions: 1, deletions: 1 }]}
    loadFile={async () => ({
      kind: 'text',
      before: { name: path, contents: ['Opening draft.', ...paragraphs].join('\n\n') },
      after: { name: path, contents: ['Opening revision.', ...paragraphs].join('\n\n') },
    })}
  />);

  const document = await screen.findByRole('textbox', { name: path });
  expect(document.textContent).not.toContain('Paragraph 199');
  expect(screen.getByRole('button', { name: '200 unchanged blocks' })).toBeTruthy();
});

it('folds every file by default and offers each unfolded file only the controls its rendering uses', async () => {
  const files: ChangeListFile[] = ['notes.md', 'main.ts'].map(path => ({
    old_path: path, new_path: path, change_kind: 'modified', additions: 1, deletions: 1,
  }));
  const loadFile = async (file: ChangeListFile) => ({
    kind: 'text' as const,
    before: { name: file.new_path!, contents: 'before\n' },
    after: { name: file.new_path!, contents: 'after\n' },
  });
  render(<ChangeList scope="projects:controls" ariaLabel="Changes" files={files} loadFile={loadFile} />);
  for (const path of ['notes.md', 'main.ts']) {
    expect(screen.getByRole('button', { name: `Modified ${path}` }).getAttribute('aria-expanded')).toBe('false');
  }
  expect(screen.queryByRole('button', { name: 'Whole file' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Modified notes.md' }));
  const markdownFile = screen.getByRole('region', { name: 'Modified notes.md' });
  await screen.findByRole('button', { name: 'Whole file' });
  expect(within(markdownFile).queryByRole('button', { name: 'Split' })).toBeNull();
  expect(within(markdownFile).queryByRole('button', { name: 'Wrap' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Modified main.ts' }));
  const codeFile = screen.getByRole('region', { name: 'Modified main.ts' });
  await within(codeFile).findByRole('button', { name: 'Split' });
  for (const name of ['Unified', 'Wrap', 'Whole file']) expect(within(codeFile).getByRole('button', { name })).toBeTruthy();
});
