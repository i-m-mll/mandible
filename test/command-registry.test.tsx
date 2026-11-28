// @vitest-environment jsdom
// The command registry: one dispatcher runs every registered command's shortcut, a view's commands apply only while
// the view is active, typing in a text field runs nothing, and the palette and menus run what the dispatcher runs.

import { afterEach, describe, expect, it } from 'vitest';
import type { ShortcutOverrides } from '@window-shell/browser/commands';
import { cleanup, fireEvent, render, screen } from './helpers/dom.js';
import { AppShellProvider, useAppShell } from '../ui/src/app-shell';
import { CommandRegistryProvider, useRegisterCommands, type MandibleCommand } from '../ui/src/commands';
import { CommandMenuItems } from '../ui/src/components/shared/CommandMenuItems';

afterEach(cleanup);

function Commands({ commands }: { commands: readonly MandibleCommand[] }): null {
  useRegisterCommands(commands);
  return null;
}

function View({ active, children }: { active: boolean; children: JSX.Element }) {
  const shell = useAppShell();
  return <AppShellProvider value={{ ...shell, active }}>{children}</AppShellProvider>;
}

function command(id: string, runs: string[], extra: Partial<MandibleCommand> = {}): MandibleCommand {
  return { id, title: id, enabled: true, run: () => runs.push(id), ...extra } as MandibleCommand;
}

const press = (target: EventTarget, init: KeyboardEventInit) => {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event.defaultPrevented;
};

function renderRegistry(ui: JSX.Element, overrides: ShortcutOverrides = {}) {
  return render(<CommandRegistryProvider overrides={overrides}>{ui}<input aria-label="Field" /></CommandRegistryProvider>);
}

describe('command shortcuts', () => {
  it('runs only the active view\'s commands, and keeps every key from an inactive view', () => {
    const runs: string[] = [];
    const next = { shortcut: { key: 'ArrowDown' }, context: 'view' } as const;
    renderRegistry(<>
      <View active={false}><Commands commands={[command('hidden', runs, next)]} /></View>
      <View active><Commands commands={[command('shown', runs, next)]} /></View>
    </>);
    press(document.body, { key: 'ArrowDown', code: 'ArrowDown' });
    expect(runs).toEqual(['shown']);
  });

  it('runs nothing from a text field except a window command on a modifier chord', () => {
    const runs: string[] = [];
    renderRegistry(<Commands commands={[
      command('next', runs, { shortcut: { key: 'ArrowDown' }, context: 'view' }),
      command('find', runs, { shortcut: { key: 'F', primary: true }, context: 'view' }),
      command('close', runs, { shortcut: { key: 'Escape' } }),
      command('chat', runs, { shortcut: { key: '1', control: true } }),
    ]} />);
    const field = screen.getByRole('textbox', { name: 'Field' });
    for (const init of [
      { key: 'ArrowDown', code: 'ArrowDown' }, { key: 'f', code: 'KeyF', ctrlKey: true }, { key: 'Escape', code: 'Escape' },
    ]) expect(press(field, init)).toBe(false);
    expect(press(field, { key: '1', code: 'Digit1', ctrlKey: true })).toBe(true);
    expect(runs).toEqual(['chat']);
  });

  it('takes a rebound key and gives up the default one', () => {
    const runs: string[] = [];
    renderRegistry(<Commands commands={[command('back', runs, { shortcut: { key: '[', primary: true } })]} />,
      { back: { key: 'B', primary: true, shift: true } });
    expect(press(document.body, { key: '[', code: 'BracketLeft', ctrlKey: true })).toBe(false);
    press(document.body, { key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true });
    expect(runs).toEqual(['back']);
  });
});

describe('command palette', () => {
  it('lists every command, runs the chosen one, and gives a disabled command its reason', async () => {
    const runs: string[] = [];
    renderRegistry(<>
      <Commands commands={[command('Go to Chat', runs), command('Back', runs, { enabled: false, reason: 'No earlier page' })]} />
      <View active><Commands commands={[command('Next event', runs, { context: 'view' })]} /></View>
    </>);
    press(document.body, { key: 'k', code: 'KeyK', ctrlKey: true });
    const options = await screen.findAllByRole('option');
    expect(options.map(option => option.textContent)).toEqual(expect.arrayContaining(['Go to Chat', 'Back', 'Next event']));
    const back = screen.getByRole('option', { name: 'Back' });
    expect(back.getAttribute('aria-disabled')).toBe('true');
    expect(back.getAttribute('data-app-tip')).toContain('No earlier page');
    fireEvent.click(back);
    fireEvent.click(screen.getByRole('option', { name: 'Next event' }));
    expect(runs).toEqual(['Next event']);
    expect(screen.queryByRole('option')).toBeNull();
  });
});

describe('command menu items', () => {
  it('closes the menu and runs the command, but a disabled one only says why', () => {
    const runs: string[] = [];
    let closed = 0;
    renderRegistry(<div role="menu">
      <CommandMenuItems onClose={() => { closed += 1; }} commands={[
        command('Copy link', runs, { shortcut: { key: 'L', primary: true, shift: true } }),
        command('Archive', runs, { enabled: false, reason: 'Already archived' }),
      ]} />
    </div>, { 'Copy link': { key: 'C', primary: true, alt: true } });
    const archive = screen.getByRole('menuitem', { name: 'Archive' });
    fireEvent.click(archive);
    expect(archive.getAttribute('data-app-tip')).toContain('Already archived');
    const copy = screen.getByRole('menuitem', { name: 'Copy link' });
    expect(copy.getAttribute('aria-keyshortcuts')).toBe('Control+Alt+C');
    fireEvent.click(copy);
    expect([runs, closed]).toEqual([['Copy link'], 1]);
  });
});
