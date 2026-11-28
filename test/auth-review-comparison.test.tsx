// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from './helpers/dom';
import { AuthReviewComparison, type AuthRequestReviewState } from '../ui/src/views/AuthRequestReview';

afterEach(cleanup);

const VERSIONS = [
  { id: 'r1', head: 'a', description: 'one' },
  { id: 'r2', head: 'b', description: 'two' },
  { id: 'r3', head: 'c', description: 'three' },
];

function review(against?: string): AuthRequestReviewState {
  const state = {
    data: { versions: VERSIONS },
    target: against ? { kind: 'against', id: against } : undefined,
    selectComparison: (next?: { id: string }) => { state.target = next ? { kind: 'against', id: next.id } : undefined; },
  };
  return state as unknown as AuthRequestReviewState;
}

it.each([
  ['the protected base', undefined, 'base'],
  ['the first revision', 'r1', 'r1'],
  ['the second revision', 'r2', 'r2'],
])('names %s on the comparison trigger in version notation', (_target, against, text) => {
  render(<AuthReviewComparison review={review(against)} id="r3" openDiff={() => undefined} />);
  expect(screen.getByRole('button', { name: 'Compare revisions' }).textContent).toBe(text);
});

it('opens the Diff tab when a comparison target is chosen', () => {
  let opened = false;
  render(<AuthReviewComparison review={review()} id="r3" openDiff={() => { opened = true; }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Compare revisions' }));
  fireEvent.click(screen.getByRole('option', { name: /Revision 2/ }));
  expect(opened).toBe(true);
});
