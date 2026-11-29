// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from './helpers/dom';
import { TabLine, type TabLineTab } from '../ui/src/components/shared/TabLine';

afterEach(cleanup);

function Line({ initial }: { initial: TabLineTab[] }) {
  const [tabs, setTabs] = useState(initial);
  const [active, setActive] = useState<string | null>(initial[0]!.id);
  return <TabLine ariaLabel="Panes" edge="bottom" active={active} onActivate={setActive}
    tabs={tabs.map(tab => tab.id === 'kept' ? { ...tab, onClose: () => { setTabs(current => current.filter(t => t.id !== 'kept')); setActive('issues'); } } : tab)} />;
}

it('moves between choosable tabs with arrow, Home and End keys, skipping empty ones, and closes a closable tab with Delete', () => {
  render(<Line initial={[
    { id: 'issues', label: 'Issues', icon: 'issues' },
    { id: 'agents', label: 'Agents', icon: 'subagent', empty: true },
    { id: 'kept', label: 'Kept entity', icon: 'info', text: 'abc1234' },
  ]} />);
  const tab = (name: string) => screen.getByRole('tab', { name });
  fireEvent.keyDown(tab('Issues'), { key: 'ArrowRight' });
  expect(tab('Kept entity').getAttribute('aria-selected')).toBe('true');
  expect(document.activeElement).toBe(tab('Kept entity'));
  fireEvent.keyDown(tab('Kept entity'), { key: 'ArrowRight' });
  expect(tab('Issues').getAttribute('aria-selected')).toBe('true');
  fireEvent.keyDown(tab('Issues'), { key: 'End' });
  expect(tab('Kept entity').getAttribute('aria-selected')).toBe('true');
  fireEvent.click(tab('Agents'));
  expect(tab('Kept entity').getAttribute('aria-selected')).toBe('true');
  fireEvent.keyDown(tab('Kept entity'), { key: 'Delete' });
  expect(screen.queryByRole('tab', { name: 'Kept entity' })).toBeNull();
  expect(tab('Issues').getAttribute('aria-selected')).toBe('true');
});
