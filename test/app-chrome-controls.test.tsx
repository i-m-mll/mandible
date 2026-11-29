// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from './helpers/dom';
import { AppHoverTips, appTip } from '../ui/src/components/shared/AppHoverTips';
import { AppRightSidebarSurface } from '../ui/src/app-shell';
import { SINGLE_PANE, type PaneLayout } from '../ui/src/pane-layout';

afterEach(() => { cleanup(); vi.useRealTimers(); });

it('uses shared quick tips on the right sidebar pane tabs while retaining tab semantics and navigation', async () => {
  function Header() {
    const [layout, onLayoutChange] = useState<PaneLayout>(SINGLE_PANE);
    return <><AppHoverTips /><AppRightSidebarSurface headerHost={null} onOpenChange={() => undefined} onPreviewWidth={() => undefined}
      layout={{ open: true, size: 360, min: 300, max: 720, presentation: 'dock' }}
      descriptor={{ id: 'review', ariaLabel: 'Review details',
        open: true, width: 360, onOpenChange: () => undefined, onWidthChange: () => undefined,
        layout, onLayoutChange, tabs: [
          { id: 'info', label: 'Info', icon: 'info', content: null },
          { id: 'diff', label: 'Diff', icon: 'diff', content: null },
        ] }} /></>;
  }
  render(<Header />);
  const info = screen.getByRole('tab', { name: 'Info' });
  const diff = screen.getByRole('tab', { name: 'Diff' });
  expect(screen.getByRole('tablist', { name: 'Review details' })).toBeTruthy();
  expect(info.getAttribute('aria-controls')).toBe('app-right-sidebar-panel-info');
  expect(info.getAttribute('aria-selected')).toBe('true');
  expect(info.tabIndex).toBe(0); expect(diff.tabIndex).toBe(-1);
  expect(info.hasAttribute('title')).toBe(false); expect(diff.hasAttribute('title')).toBe(false);
  act(() => info.focus());
  await screen.findByText('Info', { selector: '[role=tooltip]' });
  fireEvent.keyDown(info, { key: 'ArrowRight' });
  await screen.findByText('Diff', { selector: '[role=tooltip]' });
  expect(document.activeElement).toBe(diff);
  expect(diff.getAttribute('aria-selected')).toBe('true');
  expect(diff.tabIndex).toBe(0); expect(info.tabIndex).toBe(-1);
  fireEvent.click(info);
  expect(info.getAttribute('aria-selected')).toBe('true');
});

it('shows one shared fast tip for disabled controls and keyboard focus, preserving existing descriptions', async () => {
  render(<><AppHoverTips /><button disabled {...appTip('Back')}>Back</button><button aria-describedby="existing" {...appTip('Open menu')}>Menu</button></>);
  const back = screen.getByRole('button', { name: 'Back' });
  act(() => back.dispatchEvent(new Event('pointerover', { bubbles: true })));
  await screen.findByRole('tooltip');
  expect(screen.getByRole('tooltip').textContent).toBe('Back');
  expect(back.hasAttribute('disabled')).toBe(true);
  expect(back.hasAttribute('title')).toBe(false);
  act(() => back.setAttribute('data-app-tip', 'Go back'));
  await screen.findByText('Go back', { selector: '[role=tooltip]' });
  const menu = screen.getByRole('button', { name: 'Menu' });
  act(() => menu.focus());
  await screen.findByText('Open menu', { selector: '[role=tooltip]' });
  expect(screen.getAllByRole('tooltip')).toHaveLength(1);
  expect(screen.getByRole('tooltip').textContent).toBe('Open menu');
  expect(menu.getAttribute('aria-describedby')).toBe('existing app-hover-tip');
  fireEvent.keyDown(menu, { key: 'Escape' });
  expect(screen.queryByRole('tooltip')).toBeNull();
  expect(menu.getAttribute('aria-describedby')).toBe('existing');
});
