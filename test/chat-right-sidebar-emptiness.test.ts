import { describe, expect, it } from 'vitest';
import { rightSidebarEmptiness, type AppRightSidebarDescriptor } from '../ui/src/app-shell';
import type { SessionOverview } from '../ui/src/api';
import { sessionOverviewTabs } from '../ui/src/session/session-overview-tabs';
import type { SessionOverviewState } from '../ui/src/session/useSessionOverview';

const tabs = (state: SessionOverviewState) => sessionOverviewTabs({ load: { state, refreshError: null }, presentation: 'sidebar' });
const emptiness = (state: SessionOverviewState) => rightSidebarEmptiness({ tabs: tabs(state) } as unknown as AppRightSidebarDescriptor);

type Item = { kind: 'ask' | 'wait' | 'note'; closed?: boolean };
function overview({ issues = 0, items = [], approvals = 0 }: { issues?: number; items?: Item[]; approvals?: number }): SessionOverview {
  return {
    items: items.map((item, index) => ({
      id: `item-${index}`, ordinal: index + 1, kind: item.kind, title: `Item ${index + 1}`, body: '', directives: [],
      state: item.closed ? { status: 'closed', outcome: 'done', closed_at: 1, closed_by: { kind: 'user' } } : { status: 'open' },
    })),
    approvals: Array.from({ length: approvals }, (_, index) => ({ request_id: `request-${index}` })),
    reminders: [],
    issues: { items: Array.from({ length: issues }, () => ({})) },
    children: { items: [] },
    forks: { items: [] },
  } as unknown as SessionOverview;
}

const resolved = (value: SessionOverview): SessionOverviewState => ({ kind: 'resolved', overview: value });

describe('chat right sidebar emptiness', () => {
  it('is unsettled while the overview loads, so the sidebar keeps its presence', () => {
    expect(emptiness({ kind: 'loading' })).toBeNull();
  });

  it('is empty for an overview with nothing to show, or no overview', () => {
    expect(emptiness(resolved(overview({})))).toBe(true);
    expect(emptiness({ kind: 'idle' })).toBe(true);
    expect(emptiness({ kind: 'not-found' })).toBe(true);
  });

  it('has content for a non-empty overview, or a read failure to report', () => {
    expect(emptiness(resolved(overview({ issues: 2 })))).toBe(false);
    expect(emptiness(resolved(overview({ items: [{ kind: 'note' }] })))).toBe(false);
    expect(emptiness({ kind: 'error', message: 'down' })).toBe(false);
  });
});

describe('overview tab', () => {
  const overviewTab = (value: SessionOverview) => tabs(resolved(value))[0]!;

  it('counts the rows that are the user\'s move: open asks and requests awaiting approval', () => {
    const tab = overviewTab(overview({ approvals: 1, items: [{ kind: 'ask' }, { kind: 'ask', closed: true }, { kind: 'wait' }, { kind: 'note' }] }));
    expect(tab.empty ? null : tab.summary?.text).toBe('2');
  });

  it('shows rows without a count when none is the user\'s move, and is empty without rows', () => {
    const notes = overviewTab(overview({ items: [{ kind: 'note' }, { kind: 'ask', closed: true }] }));
    expect(notes.empty).toBeFalsy();
    expect(notes.empty ? null : notes.summary).toBeUndefined();
    expect(overviewTab(overview({ issues: 3 })).empty).toBe(true);
  });
});
