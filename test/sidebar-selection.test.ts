import { expect, it } from 'vitest';
import {
  NO_SIDEBAR_SELECTION,
  selectSidebarRow,
  selectedSidebarIds,
  type SidebarSelection,
} from '../ui/src/components/shared/sidebar-selection';

const ORDER = ['a', 'b', 'c', 'd', 'e'];

function gestures(primary: string | null, ...steps: Array<['toggle' | 'range' | 'over', string]>): string[] {
  let selection: SidebarSelection = NO_SIDEBAR_SELECTION;
  for (const [gesture, id] of steps) selection = selectSidebarRow(selection, gesture, id, ORDER, primary);
  return selectedSidebarIds(selection, ORDER, primary);
}

it('selects the list\'s selected row alone until a modifier adds another', () => {
  expect(gestures('b')).toEqual(['b']);
  expect(gestures('b', ['toggle', 'd'])).toEqual(['b', 'd']);
  expect(gestures('b', ['toggle', 'd'], ['toggle', 'b'])).toEqual(['d']);
  expect(gestures('b', ['toggle', 'd'], ['over', 'e'])).toEqual(['b']);
});

it('extends a range from the last toggled row, or from the selected row, in list order', () => {
  expect(gestures('b', ['range', 'd'])).toEqual(['b', 'c', 'd']);
  expect(gestures('d', ['range', 'a'])).toEqual(['a', 'b', 'c', 'd']);
  expect(gestures('a', ['toggle', 'c'], ['range', 'e'])).toEqual(['c', 'd', 'e']);
  expect(gestures('b', ['range', 'd'], ['range', 'c'])).toEqual(['b', 'c']);
});

it('keeps selected rows that are no longer listed out of the selected ids', () => {
  const selection = selectSidebarRow(selectSidebarRow(NO_SIDEBAR_SELECTION, 'toggle', 'b', ORDER, 'a'), 'toggle', 'x', ORDER, 'a');
  expect(selectedSidebarIds(selection, ORDER, 'a')).toEqual(['a', 'b']);
});
