// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
const fetcher = vi.hoisted(() => vi.fn());
vi.mock('../ui/src/client-auth-token', () => ({ browserSessionFetch: fetcher }));
import { cleanup, fireEvent, screen, waitFor } from './helpers/dom.js';
import { render } from './helpers/notice-test-render';
import { invalidateDashboardApiCacheForEvent } from '../ui/src/api';
import { EntityTagsEditor } from '../ui/src/components/shared/EntityTagsEditor';
import { queryClient } from '../ui/src/query/client';

afterEach(() => { cleanup(); fetcher.mockReset(); queryClient.clear(); });

const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

/** A server holding one request's tags: `own`, and `review` inherited from its issue. */
function serve(own: string[]) {
  const posts: unknown[] = [];
  fetcher.mockImplementation(async (path: string, init?: RequestInit) => {
    const state = () => ({
      entity: { kind: 'request', id: 'r1' }, own: [...own], tags: [...own, 'review'].sort(),
      inherited: [{ tag: 'review', from: [{ kind: 'issue', id: 'abc1234' }] }],
    });
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { tags: string[]; present: boolean };
      posts.push(body);
      for (const tag of body.tags) {
        if (body.present) own.push(tag.toLowerCase());
        else own.splice(own.indexOf(tag), 1);
      }
      return json({ ...state(), writes: [] });
    }
    if (path.startsWith('/api/tags?')) return json(state());
    return json({ tags: [{ tag: 'timeline', count: 3 }], aliases: [] });
  });
  return posts;
}

it('edits own tags, keeps inherited ones fixed, and follows tag events from elsewhere', async () => {
  const own = ['timeline'];
  const posts = serve(own);
  render(<EntityTagsEditor entity="request:r1" />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Remove timeline' })).toBeTruthy());
  expect(screen.getByText('review').closest('.choice-dropdown__chip')?.querySelector('button')).toBeNull();

  const input = screen.getByRole('combobox', { name: 'Tags' });
  fireEvent.change(input, { target: { value: 'Search' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Remove search' })).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: 'Remove timeline' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove timeline' })).toBeNull());
  expect(posts).toEqual([{ ref: 'request:r1', tags: ['Search'], present: true }, { ref: 'request:r1', tags: ['timeline'], present: false }]);

  own.push('perf');
  invalidateDashboardApiCacheForEvent('ledger:tag:updated', { entity_kind: 'request', entity_id: 'r1', tag: 'perf', present: true });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Remove perf' })).toBeTruthy());
});
