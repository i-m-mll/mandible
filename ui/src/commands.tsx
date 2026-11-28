import {
  commandAttributes, installShortcuts, isEditable, withOverrides, type Command, type ShortcutOverrides,
} from '@window-shell/browser/commands';
import { CommandPalette } from '@window-shell/react/palette';
import '@window-shell/react/palette.css';
import {
  createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore,
  type ReactNode,
} from 'react';
import { parseShortcutOverrides } from '../../src/contracts';
import { getUserSetting } from './api';
import { useAppShell } from './app-shell';

/** A view's commands apply only while that view is active; a command without a context applies throughout the window. */
export type CommandContext = 'view';

export type MandibleCommand = Command<string, CommandContext> & {
  /** Whether the command is offered at all now, read each time a key or the palette asks; true by default. */
  available?(): boolean;
};

export const COMMAND_PALETTE_ID = 'commandPalette';

/** A command's tip: its title, with its reason when it does not apply. */
export function commandTip(command: Pick<Command, 'title' | 'reason'>): string {
  return command.reason === undefined ? command.title : `${command.title} — ${command.reason}`;
}

/**
 * From a text field only window commands on a Command or Control chord fire, so typing never runs a command; a view's
 * commands and bare keys stay with the field.
 */
export function appliesFrom(command: MandibleCommand, target: EventTarget | null): boolean {
  if (!isEditable(target)) return true;
  return command.context !== 'view' && Boolean(command.shortcut?.primary || command.shortcut?.control);
}

type CommandRegistry = {
  set(owner: string, commands: readonly MandibleCommand[]): void;
  delete(owner: string): void;
  /** The commands offered now, a view's before the window's, so a view's binding takes a shared key. */
  commands(): MandibleCommand[];
  subscribe(listener: () => void): () => void;
  version(): number;
};

function createCommandRegistry(): CommandRegistry {
  const owners = new Map<string, readonly MandibleCommand[]>();
  const listeners = new Set<() => void>();
  let version = 0;
  const changed = () => {
    version += 1;
    for (const listener of listeners) listener();
  };
  return {
    set(owner, commands) {
      if (owners.get(owner) === commands) return;
      owners.set(owner, commands);
      changed();
    },
    delete(owner) {
      if (owners.delete(owner)) changed();
    },
    commands() {
      const offered = [...owners.values()].flat().filter((command) => command.available?.() ?? true);
      return [...offered.filter(({ context }) => context === 'view'), ...offered.filter(({ context }) => context !== 'view')];
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    version: () => version,
  };
}

const CommandRegistryContext = createContext<CommandRegistry | null>(null);
const NO_COMMANDS: readonly MandibleCommand[] = [];
const NO_OVERRIDES: ShortcutOverrides = {};
const ShortcutOverridesContext = createContext<ShortcutOverrides>(NO_OVERRIDES);

/** `command` with the user's shortcut for it. */
export function useEffectiveCommand<C extends MandibleCommand>(command: C): C {
  return withOverrides([command], useContext(ShortcutOverridesContext))[0];
}

/** The attributes of a control that runs `command`: its name, shortcut and tip, with the reason when it is disabled. */
export function commandControl(command: MandibleCommand, placement?: 'bottom' | 'right') {
  return {
    ...commandAttributes(command, { placement, tip: commandTip(command) }),
    disabled: !command.enabled,
    onClick: () => command.run(),
  };
}

/**
 * Offer `commands` to the palette and the shortcut dispatcher while this component is mounted. Inside an inactive
 * keep-alive view it offers none.
 */
export function useRegisterCommands(commands: readonly MandibleCommand[]): void {
  const registry = useContext(CommandRegistryContext);
  const { active } = useAppShell();
  const owner = useId();
  useLayoutEffect(() => { registry?.set(owner, active ? commands : NO_COMMANDS); });
  useLayoutEffect(() => () => registry?.delete(owner), [registry, owner]);
}

/** Offers `commands` while mounted, for a component that cannot call the hook where it decides them. */
export function RegisteredCommands({ commands }: { commands: readonly MandibleCommand[] }): null {
  useRegisterCommands(commands);
  return null;
}

/**
 * The window's one shortcut dispatcher and command palette. While `suspended`, no shortcut runs; while the palette is
 * open, only the palette's own shortcut does.
 */
export function CommandRegistryProvider({ overrides, suspended = false, children }: {
  overrides: ShortcutOverrides;
  suspended?: boolean;
  children: ReactNode;
}): JSX.Element {
  const [registry] = useState(createCommandRegistry);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const state = useRef({ overrides, suspended, paletteOpen });
  state.current = { overrides, suspended, paletteOpen };
  useEffect(() => installShortcuts<MandibleCommand>(window, {
    commands: () => registry.commands(),
    overrides: () => state.current.overrides,
    applies: (command, event) => !state.current.suspended && (state.current.paletteOpen
      ? command.id === COMMAND_PALETTE_ID
      : appliesFrom(command, event.target)),
  }), [registry]);
  useLayoutEffect(() => {
    registry.set(COMMAND_PALETTE_ID, [{
      id: COMMAND_PALETTE_ID, title: 'Command palette', shortcut: { key: 'K', primary: true }, enabled: true,
      run: () => setPaletteOpen((open) => !open),
    }]);
    return () => registry.delete(COMMAND_PALETTE_ID);
  }, [registry]);
  const close = useCallback(() => setPaletteOpen(false), []);
  return (
    <CommandRegistryContext.Provider value={registry}>
      <ShortcutOverridesContext.Provider value={overrides}>
        {children}
        {paletteOpen && <Palette registry={registry} overrides={overrides} close={close} />}
      </ShortcutOverridesContext.Provider>
    </CommandRegistryContext.Provider>
  );
}

function Palette({ registry, overrides, close }: {
  registry: CommandRegistry;
  overrides: ShortcutOverrides;
  close(): void;
}): JSX.Element {
  useSyncExternalStore(registry.subscribe, registry.version);
  const commands = withOverrides(registry.commands().filter(({ id }) => id !== COMMAND_PALETTE_ID), overrides);
  return <CommandPalette commands={commands} close={close} label="Commands" placeholder="Search commands"
    empty="No matching commands" tip={commandTip} />;
}

/**
 * The user's shortcut overrides from their preferences, and a refresh to call when the preference changes elsewhere.
 * Without preference access, none apply.
 */
export function useShortcutOverrides(readable: boolean): { overrides: ShortcutOverrides; refresh(revision?: number): void } {
  const [overrides, setOverrides] = useState<ShortcutOverrides>(NO_OVERRIDES);
  const revision = useRef(-1);
  const refresh = useCallback((announced?: number) => {
    if (!readable || (announced !== undefined && announced <= revision.current)) return;
    void getUserSetting('shortcut_overrides').then((setting) => {
      if (setting.revision <= revision.current) return;
      revision.current = setting.revision;
      setOverrides(setting.value === null ? NO_OVERRIDES : parseShortcutOverrides(setting.value) ?? NO_OVERRIDES);
    }, (error: unknown) => console.error('Failed to load shortcut overrides:', error));
  }, [readable]);
  useEffect(() => {
    if (readable) refresh();
    else {
      revision.current = -1;
      setOverrides(NO_OVERRIDES);
    }
  }, [readable, refresh]);
  return { overrides, refresh };
}
