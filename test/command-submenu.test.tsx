// @vitest-environment jsdom
// A command menu's submenu: it opens beside its item by pointer, click and keyboard, closes back to its item, keeps
// its radio choices, closes the whole menu when a child is chosen, and stays inside the viewport.

import { afterEach, expect, it, vi } from 'vitest';
import type { CommandMenuEntry, MandibleCommand } from '../ui/src/commands';
import { DetailPaneEllipsisMenu } from '../ui/src/components/shared/DetailPaneHeader';
import { SidebarItemOverflowMenu } from '../ui/src/components/shared/SidebarItemRow';
import { cleanup, fireEvent, render, screen, waitFor } from './helpers/dom.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function sortMenu(runs: string[]): CommandMenuEntry[] {
  const choice = (id: string, checked: boolean): MandibleCommand => ({ id, title: id, enabled: true, checked, run: () => runs.push(id) });
  return [
    { id: 'rename', title: 'Rename', enabled: true, run: () => runs.push('rename') },
    {
      id: 'sortBy', title: 'Sort by', submenu: [
        { commands: [choice('default', false), choice('updated', true), choice('title', false)], choices: true },
        { commands: [choice('descending', true)] },
      ],
    },
  ];
}

const openRoot = () => fireEvent.click(screen.getByRole('button', { name: 'More' }));
const item = () => screen.getByRole('menuitem', { name: 'Sort by' });
const submenu = () => screen.queryByRole('menu', { name: 'Sort by' });

it('opens on hover and click, with radio and checkbox children', () => {
  render(<DetailPaneEllipsisMenu groups={[sortMenu([])]} />);
  openRoot();
  expect(item().getAttribute('aria-haspopup')).toBe('menu');
  fireEvent.pointerEnter(item());
  expect(submenu()).not.toBeNull();
  expect(screen.getByRole('menuitemradio', { name: 'updated' }).getAttribute('aria-checked')).toBe('true');
  expect(screen.getByRole('menuitemradio', { name: 'title' }).getAttribute('aria-checked')).toBe('false');
  expect(screen.getByRole('menuitemcheckbox', { name: 'descending' }).getAttribute('aria-checked')).toBe('true');
  fireEvent.keyDown(screen.getByRole('menuitemradio', { name: 'title' }), { key: 'ArrowLeft' });
  expect(submenu()).toBeNull();
  fireEvent.click(item());
  expect(submenu()).not.toBeNull();
});

it('opens by keyboard into its first child and closes back to its item, leaving the menu open', async () => {
  render(<SidebarItemOverflowMenu label="Actions" commands={sortMenu([])} />);
  fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
  fireEvent.keyDown(item(), { key: 'ArrowRight' });
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'default' })));
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' });
  expect(submenu()).toBeNull();
  expect(document.activeElement).toBe(item());

  fireEvent.click(item(), { detail: 0 });
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'default' })));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(submenu()).toBeNull();
  expect(screen.getByRole('menu', { name: 'Actions' })).not.toBeNull();
  expect(document.activeElement).toBe(item());
});

it('runs a chosen child and closes the whole menu', () => {
  const runs: string[] = [];
  render(<DetailPaneEllipsisMenu groups={[sortMenu(runs)]} />);
  openRoot();
  fireEvent.click(item());
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'title' }));
  expect(runs).toEqual(['title']);
  expect(screen.queryAllByRole('menu')).toEqual([]);
});

it('opens to the left of an item near the right edge, inside the viewport', () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const bounds = (left: number, top: number, width: number, height: number) =>
      ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
    if (this.getAttribute('aria-label') === 'Sort by' && this.getAttribute('role') === 'menu') return bounds(0, 0, 200, 300);
    if (this.getAttribute('role') === 'menuitem') return bounds(window.innerWidth - 180, window.innerHeight - 40, 170, 30);
    return bounds(0, 0, 0, 0);
  });
  render(<DetailPaneEllipsisMenu groups={[sortMenu([])]} />);
  openRoot();
  fireEvent.pointerEnter(item());
  const { left, top } = submenu()!.style;
  expect(parseFloat(left) + 200).toBeLessThanOrEqual(window.innerWidth - 180);
  expect(parseFloat(left)).toBeGreaterThanOrEqual(0);
  expect(parseFloat(top) + 300).toBeLessThanOrEqual(window.innerHeight);
});
