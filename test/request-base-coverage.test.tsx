// @vitest-environment jsdom
// Issue 60e5e03 — a pending merge into a branch whose protection is not confirmed marks the base branch "Not in effect"
// and links it to that branch in the projects view; a merge into a protected branch shows the name alone.
import { cleanup, render } from './helpers/dom.js';
import { afterEach, describe, expect, it } from 'vitest';
import { BaseBranchName, type MandibleRequest } from '../ui/src/views/request';

const request = (base_coverage: MandibleRequest['base_coverage']): MandibleRequest => ({
  id: 'req-1', type: 'merge', title: 'Merge feature/x', repo: 'mandible', head_branch: 'feature/x', base_branch: 'main',
  status: 'pending', commit_message: 'Merge feature/x', created_at: 1, updated_at: 1, base_coverage,
} as MandibleRequest);

afterEach(cleanup);

describe('request base branch', () => {
  it('links a not-confirmed branch of a registered checkout to the projects view', () => {
    const { container } = render(<BaseBranchName request={request({ kind: 'not_confirmed', repo: 'mandible' })} branch="main" />);
    const link = container.querySelector('a')!;
    const url = new URL(link.getAttribute('href')!, 'http://x');
    expect(url.pathname).toBe('/projects');
    expect(Object.fromEntries(url.searchParams)).toEqual({ repo: 'mandible', branch: 'main' });
    expect(link.querySelector('[aria-label="Not in effect"]')).not.toBeNull();
  });

  it('shows the warning without a link when the target is not a registered checkout', () => {
    const { container } = render(<BaseBranchName request={request({ kind: 'not_confirmed', repo: null })} branch="main" />);
    expect(container.querySelector('a')).toBeNull();
    expect(container.querySelector('[aria-label="Not in effect"]')).not.toBeNull();
  });

  it('shows neither warning nor link for a protected branch', () => {
    const { container } = render(<BaseBranchName request={request({ kind: 'protected', repo: 'mandible' })} branch="main" />);
    expect(container.querySelector('a')).toBeNull();
    expect(container.querySelector('[aria-label="Not in effect"]')).toBeNull();
    expect(container.textContent).toBe('main');
  });
});
