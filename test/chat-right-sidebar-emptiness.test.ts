import { describe, expect, it } from 'vitest';
import { rightSidebarEmptiness, type AppRightSidebarDescriptor } from '../ui/src/app-shell';
import { overviewTab } from '../ui/src/chat/ChatRightSidebar';
import type { SessionOverview } from '../ui/src/api';
import type { SessionOverviewState } from '../ui/src/session/useSessionOverview';

const issuesTab = (state: SessionOverviewState) => overviewTab(
  { state, refreshError: null },
  (overview) => overview.issues.items.length ? { text: String(overview.issues.items.length) } : null,
  { id: 'issues', label: 'Issues', icon: 'issues', content: null },
);
const emptiness = (state: SessionOverviewState) => rightSidebarEmptiness({ tabs: [issuesTab(state)] } as unknown as AppRightSidebarDescriptor);
const overview = (issues: number) => ({ issues: { items: Array.from({ length: issues }, () => ({})) } }) as unknown as SessionOverview;

describe('chat right sidebar emptiness', () => {
  it('is unsettled while the overview loads, so the sidebar keeps its presence', () => {
    expect(emptiness({ kind: 'loading' })).toBeNull();
  });

  it('is empty for an overview with nothing to show, or no overview', () => {
    expect(emptiness({ kind: 'resolved', overview: overview(0) })).toBe(true);
    expect(emptiness({ kind: 'idle' })).toBe(true);
    expect(emptiness({ kind: 'not-found' })).toBe(true);
  });

  it('has content for a non-empty overview, or a read failure to report', () => {
    expect(emptiness({ kind: 'resolved', overview: overview(2) })).toBe(false);
    expect(emptiness({ kind: 'error', message: 'down' })).toBe(false);
  });
});
