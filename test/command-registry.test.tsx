// @vitest-environment jsdom
// The command registry: one dispatcher runs every registered command's shortcut, a view's commands apply only while
// the view is active, typing in a text field runs nothing, and the palette and menus run what the dispatcher runs.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShortcutOverrides } from '@window-shell/browser/commands';
import { cleanup, fireEvent, render, screen, waitFor } from './helpers/dom.js';

const stored = { value: null as string | null, revision: 0 };
const updateUserSetting = vi.fn(async (key: string, value: string) => {
  stored.value = value;
  stored.revision += 1;
  return { version: 1, key, ...stored };
});
vi.mock('../ui/src/api', async (importActual) => ({
  ...await importActual<typeof import('../ui/src/api')>(),
  getUserSetting: async (key: string) => ({ version: 1, key, ...stored }),
  updateUserSetting: (key: string, value: string) => updateUserSetting(key, value),
}));

import { AppShellProvider, useAppShell } from '../ui/src/app-shell';
import {
  command as catalogueCommand, CommandRegistryProvider, useRegisterCommands, useShortcutOverrides,
  type MandibleCommand, type RegistryCommand,
} from '../ui/src/commands';
import { CommandMenuItems } from '../ui/src/components/shared/CommandMenuItems';
import { KeyboardShortcuts } from '../ui/src/components/settings/KeyboardShortcuts';

beforeEach(() => {
  stored.value = null;
  stored.revision = 0;
  updateUserSetting.mockClear();
});
afterEach(cleanup);

function Commands({ commands }: { commands: readonly RegistryCommand[] }): null {
  useRegisterCommands(commands);
  return null;
}

function View({ active, children }: { active: boolean; children: JSX.Element }) {
  const shell = useAppShell();
  return <AppShellProvider value={{ ...shell, active }}>{children}</AppShellProvider>;
}

function command(id: string, runs: string[], extra: Partial<MandibleCommand> = {}): RegistryCommand {
  return { id, title: id, enabled: true, run: () => runs.push(id), ...extra } as RegistryCommand;
}

const press = (target: EventTarget, init: KeyboardEventInit) => {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event.defaultPrevented;
};

function renderRegistry(ui: JSX.Element, overrides: ShortcutOverrides = {}) {
  return render(<CommandRegistryProvider shortcuts={{ overrides }}>{ui}<input aria-label="Field" /></CommandRegistryProvider>);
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

describe('keyboard shortcut editor', () => {
  function Window({ runs }: { runs: string[] }) {
    const shortcuts = useShortcutOverrides(true);
    const back = catalogueCommand('history.back', { enabled: true, run: () => runs.push('back') });
    const forward = catalogueCommand('history.forward', { enabled: true, run: () => runs.push('forward') });
    return <CommandRegistryProvider shortcuts={shortcuts}>
      <Commands commands={[back, forward]} />
      <div role="menu"><CommandMenuItems commands={[back]} onClose={() => undefined} /></div>
      <KeyboardShortcuts />
    </CommandRegistryProvider>;
  }
  const rebind = (name: string, init: KeyboardEventInit) => {
    const key = screen.getByRole('button', { name: `Shortcut for ${name}` });
    fireEvent.click(key);
    fireEvent.keyDown(key, init);
  };
  const saved = () => JSON.parse(stored.value ?? '{}') as ShortcutOverrides;

  it('rebinds a command at once, saves it, and shows it in menus', async () => {
    const runs: string[] = [];
    render(<Window runs={runs} />);
    rebind('Back', { key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(saved()).toEqual({ 'history.back': { key: 'B', primary: true, shift: true } }));
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Back' }).getAttribute('aria-keyshortcuts'))
      .toBe('Control+Shift+B'));
    expect(press(document.body, { key: '[', code: 'BracketLeft', ctrlKey: true })).toBe(false);
    press(document.body, { key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true });
    expect(runs).toEqual(['back']);
  });

  it('offers a taken shortcut for reassignment, and resets to the default', async () => {
    render(<Window runs={[]} />);
    rebind('Back', { key: ']', code: 'BracketRight', ctrlKey: true });
    expect(updateUserSetting).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Reassign' }));
    await waitFor(() => expect(saved()).toEqual({ 'history.back': { key: ']', primary: true }, 'history.forward': null }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reset Forward' }));
    expect(await screen.findByRole('button', { name: 'Reassign' })).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Reset Back' }));
    await waitFor(() => expect(saved()).toEqual({ 'history.forward': null }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reset Forward' }));
    await waitFor(() => expect(saved()).toEqual({}));
  });
});
