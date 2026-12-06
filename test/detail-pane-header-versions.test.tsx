// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from './helpers/dom';
import { DetailPaneHeader, type DetailPaneHeaderVersion } from '../ui/src/components/shared/DetailPaneHeader';
import { DetailPaneShell } from '../ui/src/components/shared/DetailPaneShell';

afterEach(cleanup);

const VERSIONS: DetailPaneHeaderVersion[] = [
  { id: 'a', number: 1, ref: { kind: 'artifact-version', id: 'aaaaaaa' } },
  { id: 'b', number: 2, ref: { kind: 'artifact-version', id: 'bbbbbbb' } },
  { id: 'c', number: 3, ref: { kind: 'artifact-version', id: 'ccccccc' } },
];

it.each([
  ['oldest first', VERSIONS],
  ['newest first', [...VERSIONS].reverse()],
  ['shuffled', [VERSIONS[1]!, VERSIONS[2]!, VERSIONS[0]!]],
])('reads the second of three versions as v2/3 when the view supplies them %s', (_order, items) => {
  render(
    <DetailPaneShell header={(
      <DetailPaneHeader variant="entity" identity={{ kind: 'artifact', id: '1234567' }} title="Report"
        versions={{ label: 'Artifact version', items, selected: 'b', onSelect: () => undefined }} />
    )}>Body</DetailPaneShell>,
  );
  const trigger = screen.getByRole('button', { name: 'Artifact version' });
  expect(trigger.textContent).toContain('v2/3');
  fireEvent.click(trigger);
  expect(within(screen.getByRole('listbox')).getAllByRole('option').map(option => option.textContent)).toEqual(['v3', 'v2', 'v1']);
});

it.each([
  ['following', true, 'Pin artifact version v3'],
  ['pinned', false, 'Follow the latest artifact version'],
])('offers to leave the %s state from the ellipsis', (_state, following, command) => {
  const selections: string[] = [];
  let followed = 0;
  render(
    <DetailPaneShell header={(
      <DetailPaneHeader variant="entity" identity={{ kind: 'artifact', id: '1234567' }} title="Report"
        versions={{
          label: 'Artifact version', items: VERSIONS, selected: 'c', onSelect: id => selections.push(id),
          follow: { following, onFollow: () => { followed += 1; } },
        }} />
    )}>Body</DetailPaneShell>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'More' }));
  expect(screen.queryByRole('menuitem', { name: following ? 'Follow the latest artifact version' : 'Pin artifact version v3' })).toBeNull();
  fireEvent.click(screen.getByRole('menuitem', { name: command }));
  expect(following ? selections : followed).toEqual(following ? ['c'] : 1);
});

it.each([
  ['unrecorded', { id: 'now' }, 4],
  ['held by a version', { item: 'b' }, 3],
])('lists the current text once when it is %s', (_state, current, options) => {
  const selections: string[] = [];
  render(
    <DetailPaneShell header={(
      <DetailPaneHeader variant="entity" identity={{ kind: 'artifact', id: '1234567' }} title="Report"
        versions={{ label: 'Artifact version', items: VERSIONS, current, selected: 'id' in current ? current.id : current.item,
          onSelect: id => selections.push(id) }} />
    )}>Body</DetailPaneShell>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Artifact version' }));
  const listed = within(screen.getByRole('listbox')).getAllByRole('option');
  expect(listed).toHaveLength(options);
  fireEvent.click(listed[0]!);
  expect(selections).toEqual(['id' in current ? 'now' : 'c']);
});
