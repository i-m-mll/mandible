import { describe, expect, it } from 'vitest';
import { rightSidebarEmptiness, type AppRightSidebarDescriptor } from '../ui/src/app-shell';
import type { SessionOverview } from '../ui/src/api';
import { sessionOverviewTabs, type SessionAgenda } from '../ui/src/session/session-overview-tabs';
import type { SidebarFold } from '../ui/src/components/shared/sidebar-fold';
import type { AgendaListedItem, AgendaPosition, SessionOverviewApproval } from '../src/contracts';
import type { SessionOverviewState } from '../ui/src/session/useSessionOverview';

const tabs = (state: SessionOverviewState, agenda?: SessionAgenda) =>
  sessionOverviewTabs({ load: { state, refreshError: null }, presentation: 'sidebar', agenda });
const emptiness = (state: SessionOverviewState, agenda?: SessionAgenda) =>
  rightSidebarEmptiness({ tabs: tabs(state, agenda) } as unknown as AppRightSidebarDescriptor);

function overview({ issues = 0, approvals = 0 }: { issues?: number; approvals?: number }): SessionOverview {
  return {
    url: 'http://mandible.test/agenda?session=abc12345',
    items: [], reminders: [],
    approvals: Array.from({ length: approvals }, (_, index) => ({ request_id: `req-${index}` }) as SessionOverviewApproval),
    issues: { items: Array.from({ length: issues }, () => ({})) },
    children: { items: [] },
    forks: { items: [] },
  } as unknown as SessionOverview;
}

type Item = { position: AgendaPosition };
function agenda({ items = [], settled = true }: { items?: Item[]; settled?: boolean }): SessionAgenda {
  return {
    session: 'abc12345',
    load: {
      items: items.map((item, index) => ({ id: `item-${index}`, position: item.position }) as AgendaListedItem),
      settled, closedCount: 0, closedLoaded: false, error: null,
    },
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
  const sessionTabs = (value: SessionAgenda, approvals = 0) => tabs(resolved(overview({ approvals })), value);
  const agendaTab = (value: SessionAgenda, approvals = 0) => sessionTabs(value, approvals).find(tab => tab.id === 'agenda')!;

  it('counts the items that are the user\'s move, leaving requests awaiting approval to the Approvals tab', () => {
    const items: Item[] = [{ position: 'your_move' }, { position: 'not_received' }, { position: 'orphaned' }, { position: 'closed' }, { position: 'waiting' }, { position: 'notes' }];
    const tab = agendaTab(agenda({ items }), 2);
    expect(tab.empty ? null : tab.summary?.text).toBe('3');
    const approvals = sessionTabs(agenda({ items }), 2).find(tab => tab.id === 'approvals')!;
    expect(approvals.empty ? null : approvals.summary?.text).toBe('2');
    expect(sessionTabs(agenda({ items })).find(tab => tab.id === 'approvals')!.empty).toBe(true);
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
