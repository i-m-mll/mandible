// @vitest-environment jsdom
// A view's arranged sidebar mounts only the rows near its scroll owner's viewport, so listing the whole ledger
// stays responsive, and it keeps the selected row mounted wherever it is.

import { cleanup, render, screen } from './helpers/dom.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as api from '../ui/src/api';
import { __resetBrowserSessionForTests } from '../ui/src/client-auth-token';
import { SidebarArrangedList, useSidebarArrangement } from '../ui/src/components/shared/SidebarArrangement';
import { useSidebarFold } from '../ui/src/components/shared/sidebar-fold';
import { SidebarItemRow } from '../ui/src/components/shared/SidebarItemRow';
import type { EntityDeclaration } from '../ui/src/types/entity-metadata';

type Row = { id: string };

const DECLARATION: EntityDeclaration<Row> = {
  entity: 'task',
  fields: [],
  search: (row) => [row.id],
  naturalOrder: 'Order',
  defaultSort: 'natural',
};

const ROW_COUNT = 7000;
const VIEWPORT_PX = 600;
const ROW_PX = 28;

function Harness({ rows, selectedId }: { rows: Row[]; selectedId: string | null }) {
  const fold = useSidebarFold('tasks', false);
  const arrangement = useSidebarArrangement<Row>({
    view: 'tasks',
    declaration: DECLARATION,
    rows,
    getId: (row) => row.id,
    projectLabel: (id) => id,
    rowLabel: (row) => row.id,
    searching: false,
    filtered: false,
  });
  return (
    <div data-testid="scroller" style={{ overflowY: 'auto' }}>
      <SidebarArrangedList
        arrangement={arrangement}
        fold={fold}
        selectedId={selectedId}
        renderRow={(row, place) => (
          <SidebarItemRow
            key={place.key}
            label={row.id}
            itemId={row.id}
            selectionLabel={`Select ${row.id}`}
            selected={row.id === selectedId}
            onSelect={() => undefined}
          />
        )}
      />
    </div>
  );
}

afterEach(() => {
  cleanup();
  __resetBrowserSessionForTests();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('sidebar row window', () => {
  it('mounts a viewport of a ledger-sized list, plus the selected row far below it', async () => {
    vi.spyOn(api, 'getSidebarOrderPreference').mockResolvedValue({
      version: 1, key: 'sidebar_order', revision: 1,
      value: { pins: {}, briefingTopLevelIds: null, projectOrder: [], categories: {} },
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === 'scroller' ? VIEWPORT_PX : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('sidebar-row-window__row') ? ROW_PX : 0;
    });
    const rows = Array.from({ length: ROW_COUNT }, (_, index) => ({ id: `row-${index}` }));
    const selected = rows[ROW_COUNT - 10]!.id;

    const view = render(<Harness rows={rows} selectedId={selected} />);

    expect(await screen.findByRole('button', { name: 'Select row-0' })).toBeTruthy();
    expect(screen.getByRole('button', { name: `Select ${selected}` })).toBeTruthy();
    const mounted = view.container.querySelectorAll('[data-sidebar-item]').length;
    expect(mounted).toBeLessThan(VIEWPORT_PX / ROW_PX * 3);
  });
});
