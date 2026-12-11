import { describe, expect, it } from 'vitest';
import { rightSidebarEmptiness, type AppRightSidebarDescriptor } from '../ui/src/app-shell';
import type { SessionOverview } from '../ui/src/api';
import { sessionOverviewTabs, type SessionAgenda } from '../ui/src/session/session-overview-tabs';
import type { AgendaRow } from '../ui/src/agenda/agenda-rows';
import type { AgendaReview } from '../ui/src/agenda/AgendaSequence';
import type { SidebarFold } from '../ui/src/components/shared/sidebar-fold';
import type { AgendaListedItem, AgendaPosition, SessionOverviewApproval } from '../src/contracts';
import type { SessionOverviewState } from '../ui/src/session/useSessionOverview';

const tabs = (state: SessionOverviewState, agenda?: SessionAgenda) =>
  sessionOverviewTabs({ load: { state, refreshError: null }, presentation: 'sidebar', agenda });
const emptiness = (state: SessionOverviewState, agenda?: SessionAgenda) =>
  rightSidebarEmptiness({ tabs: tabs(state, agenda) } as unknown as AppRightSidebarDescriptor);

function overview({ issues = 0 }: { issues?: number }): SessionOverview {
  return {
    url: 'http://mandible.test/agenda?session=abc12345',
    items: [], approvals: [], reminders: [],
    issues: { items: Array.from({ length: issues }, () => ({})) },
    children: { items: [] },
    forks: { items: [] },
  } as unknown as SessionOverview;
}

type Item = { position: AgendaPosition };
function agenda({ items = [], approvals = 0, settled = true }: { items?: Item[]; approvals?: number; settled?: boolean }): SessionAgenda {
  const rows: AgendaRow[] = [
    ...items.map((item, index): AgendaRow => ({ kind: 'item', id: `item-${index}`, item: { id: `item-${index}`, position: item.position } as AgendaListedItem })),
    ...Array.from({ length: approvals }, (_, index): AgendaRow => ({ kind: 'approval', id: `request:${index}`, approval: {} as SessionOverviewApproval })),
  ];
  return {
    session: 'abc12345',
    load: { rows, settled, closedLoaded: false, error: null },
    review: {} as AgendaReview,
    fold: {} as SidebarFold,
  };
}

const resolved = (value: SessionOverview): SessionOverviewState => ({ kind: 'resolved', overview: value });

describe('chat right sidebar emptiness', () => {
  it('is unsettled while the overview loads, so the sidebar keeps its presence', () => {
    expect(emptiness({ kind: 'loading' })).toBeNull();
    expect(emptiness({ kind: 'loading' }, { ...agenda({}), session: null })).toBeNull();
  });

  it('is empty for an overview and agenda with nothing to show, or no overview', () => {
    expect(emptiness(resolved(overview({})), agenda({}))).toBe(true);
    expect(emptiness({ kind: 'idle' }, { ...agenda({}), session: null })).toBe(true);
    expect(emptiness({ kind: 'not-found' }, { ...agenda({}), session: null })).toBe(true);
  });

  it('has content for a non-empty overview or agenda, or a read failure to report', () => {
    expect(emptiness(resolved(overview({ issues: 2 })), agenda({}))).toBe(false);
    expect(emptiness(resolved(overview({})), agenda({ items: [{ position: 'notes' }] }))).toBe(false);
    expect(emptiness({ kind: 'error', message: 'down' })).toBe(false);
  });
});

describe('agenda tab', () => {
  const agendaTab = (value: SessionAgenda) => tabs(resolved(overview({})), value).find(tab => tab.id === 'agenda')!;

  it('counts the rows that are the user\'s move: items in an attention position and requests awaiting approval', () => {
    const tab = agendaTab(agenda({ approvals: 1, items: [{ position: 'your_move' }, { position: 'not_received' }, { position: 'closed' }, { position: 'waiting' }, { position: 'notes' }] }));
    expect(tab.empty ? null : tab.summary?.text).toBe('3');
  });

  it('shows rows without a count when none is the user\'s move, is pending until the agenda loads, and is empty without rows', () => {
    const notes = agendaTab(agenda({ items: [{ position: 'notes' }, { position: 'closed' }] }));
    expect(notes.empty).toBeFalsy();
    expect(notes.empty ? null : notes.summary).toBeUndefined();
    const loading = agendaTab(agenda({ settled: false }));
    expect(loading.empty ? null : loading.pending).toBe(true);
    expect(agendaTab(agenda({})).empty).toBe(true);
  });
});
