// @vitest-environment jsdom
import { isValidElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { IssueStateFacts } from '../src/contracts';
import { IssueProgressRing } from '../ui/src/components/icons/IssueProgressRing';
import { issueState } from '../ui/src/components/shared/status';

const WAITING = '--text-secondary';
const SUCCESS = '--status-success-fg';
const MUTED = '--text-muted';

function facts(overrides: Partial<IssueStateFacts>): IssueStateFacts {
  return { status: 'open', resolution: null, claimed: false, children: null, ...overrides };
}

function ringProps(entry: ReturnType<typeof issueState>) {
  expect(isValidElement(entry.icon) && entry.icon.type).toBe(IssueProgressRing);
  return (entry.icon as ReactElement<{ closed: number; total: number; dot: boolean }>).props;
}

describe('issueState', () => {
  it('marks an open leaf as open or claimed', () => {
    expect(issueState(facts({}))).toMatchObject({ label: 'Open', color: WAITING });
    expect(issueState(facts({ claimed: true }))).toMatchObject({ label: 'Claimed', color: WAITING });
  });

  it('marks an open parent with its closed share and where work is in progress', () => {
    const children = { total: 12, closed: 5, claimed: 2 };
    const busy = issueState(facts({ children, claimed: true }));
    expect(busy).toMatchObject({ label: '5/12 closed · 2 claimed', color: WAITING });
    expect(ringProps(busy)).toMatchObject({ closed: 5, total: 12, dot: true });

    const self = issueState(facts({ children: { ...children, claimed: 0 }, claimed: true }));
    expect(self.label).toBe('5/12 closed · claimed');
    expect(ringProps(self).dot).toBe(true);

    const idle = issueState(facts({ children: { ...children, claimed: 0 } }));
    expect(idle.label).toBe('5/12 closed');
    expect(ringProps(idle).dot).toBe(false);
  });

  it('marks an open parent whose children are all closed as complete', () => {
    const entry = issueState(facts({ children: { total: 12, closed: 12, claimed: 0 }, claimed: true }));
    expect(entry).toMatchObject({ label: '12/12 closed · claimed', color: SUCCESS });
    expect(ringProps(entry)).toMatchObject({ closed: 12, total: 12, dot: true });
  });

  it('marks closed issues by resolution, ignoring a stale claim', () => {
    const children = { total: 3, closed: 3, claimed: 0 };
    for (const shape of [{}, { children }]) {
      expect(issueState(facts({ status: 'closed', resolution: 'delivered', claimed: true, ...shape })))
        .toMatchObject({ label: 'Delivered', color: SUCCESS });
      expect(issueState(facts({ status: 'closed', resolution: 'duplicate', ...shape })))
        .toMatchObject({ label: 'Duplicate', color: MUTED });
      expect(issueState(facts({ status: 'closed', resolution: 'wontfix', ...shape })))
        .toMatchObject({ label: "Won't fix", color: MUTED });
    }
    const leaf = renderToStaticMarkup(<>{issueState(facts({ status: 'closed', resolution: 'delivered' })).icon}</>);
    const parent = renderToStaticMarkup(<>{issueState(facts({ status: 'closed', resolution: 'delivered', children })).icon}</>);
    expect(parent).not.toBe(leaf);
  });
});

describe('IssueProgressRing', () => {
  const circumference = 2 * Math.PI * 9;
  function arcShare(closed: number, total: number): number | null {
    const host = document.createElement('div');
    host.innerHTML = renderToStaticMarkup(<IssueProgressRing closed={closed} total={total} dot={false} />);
    const arc = host.querySelector('[data-arc]');
    if (!arc) return null;
    return Number(arc.getAttribute('stroke-dasharray')!.split(' ')[0]) / circumference;
  }

  it('draws no arc with nothing closed, a full arc with everything closed, and a visible gap or sliver between', () => {
    expect(arcShare(0, 50)).toBeNull();
    expect(arcShare(50, 50)).toBeCloseTo(1);
    expect(arcShare(1, 50)).toBeCloseTo(0.08);
    expect(arcShare(49, 50)).toBeCloseTo(0.92);
    expect(arcShare(1, 2)).toBeCloseTo(0.5);
  });
});
