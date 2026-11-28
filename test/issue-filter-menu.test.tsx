// @vitest-environment jsdom
import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { render } from './helpers/ui-workspace-fixture';
import { fireEvent, screen, within } from './helpers/dom.js';
import { IssuesView, type IssueRepoSummary, type IssueSummary } from '../ui/src/views/issues';

function issue(id: string, title: string, kind: string, status: IssueSummary['status'] = 'open'): IssueSummary {
  return { id, repo_id: 'mandible', repo_name: 'mandible', title, status, kind, labels: [], author: 'agent',
    created_at: '2026-05-30T12:00:00.000Z', description: '' };
}

const repos: IssueRepoSummary[] = [{
  repo_id: 'mandible', repo_name: 'mandible', repo_root: '/work/mandible', open_count: 2, delivered_count: 0, closed_count: 1,
  issues: [issue('aaa1111', 'Broken sidebar', 'bug'), issue('bbb2222', 'New sidebar', 'feature'), issue('ccc3333', 'Old bug', 'bug', 'closed')],
}];

it('narrows the issue list through the filter menu and writes the selection into the query', async () => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)));
  render(createElement(IssuesView, { repos, onRescan: async () => undefined }));
  const row = (title: string) => screen.queryByRole('button', { name: title });
  expect(await screen.findByRole('button', { name: 'Broken sidebar' })).toBeTruthy();
  expect(row('Old bug')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Advanced issue filters' }));
  const panel = screen.getByLabelText('Issue filter controls');
  fireEvent.click(within(panel).getByRole('button', { name: 'Bug' }));
  expect((screen.getByLabelText('Filter issues') as HTMLInputElement).value).toBe('status:open kind:bug');
  expect(row('Broken sidebar')).toBeTruthy();
  expect(row('New sidebar')).toBeNull();

  fireEvent.click(within(panel).getAllByRole('button', { name: 'All' })[0]);
  expect((screen.getByLabelText('Filter issues') as HTMLInputElement).value).toBe('status:all kind:bug');
  expect(row('Old bug')).toBeTruthy();
});

it('completes a field token in the search input and filters by the accepted value', async () => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)));
  render(createElement(IssuesView, { repos, onRescan: async () => undefined }));
  const row = (title: string) => screen.queryByRole('button', { name: title });
  expect(await screen.findByRole('button', { name: 'Broken sidebar' })).toBeTruthy();
  const input = screen.getByLabelText('Filter issues') as HTMLInputElement;

  fireEvent.change(input, { target: { value: 'status:open kin', selectionStart: 15 } });
  fireEvent.keyDown(input, { key: 'Tab' });
  expect(input.value).toBe('status:open kind:');
  fireEvent.change(input, { target: { value: 'status:open kind:fe', selectionStart: 19 } });
  expect(within(screen.getByRole('listbox')).getAllByRole('option').map((option) => option.textContent)).toEqual(['feature']);
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(input.value).toBe('status:open kind:feature ');
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(row('New sidebar')).toBeTruthy();
  expect(row('Broken sidebar')).toBeNull();
});
