import {
  commandAttributes, installShortcuts, isEditable, withOverrides, type Command, type ShortcutOverrides,
} from '@window-shell/browser/commands';
import { CommandPalette } from '@window-shell/react/palette';
import '@window-shell/react/palette.css';
import {
  createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ReactNode,
} from 'react';
import { parseShortcutOverrides } from '../../src/contracts';
import { getUserSetting, updateUserSetting } from './api';
import { COMMAND_CATALOGUE, isCatalogueId, type CatalogueId, type CommandDeclaration, type DisplayArg } from './command-catalogue';
import { useAppShell } from './app-shell';
import { recordUiNotice } from './ui-notice-log';
import type { IconName } from './components/icons/Icon';

/** A view's commands apply only while that view is active; a command without a context applies throughout the window. */
export type CommandContext = 'view';

type Offered = {
  /** Whether the command is offered at all now, read each time a key or the palette asks; true by default. */
  available?(): boolean;
  /** For a menu item that is a choice or a setting: whether it is the current one. */
  checked?: boolean;
  /** A menu item's icon. */
  icon?: IconName;
};

declare const catalogued: unique symbol;

/** A bindable command, made only by `command`, so its title, scope and default shortcut come from the catalogue. */
export type CatalogueCommand = Command<CatalogueId, CommandContext> & Offered & { readonly [catalogued]: true };

/** A command of one entity among many, such as one draft's discard; its id names the entity after a colon. */
export type EntityCommand = Command<`${string}:${string}`, CommandContext> & Offered & { readonly shortcut?: never };

/** What the palette and the shortcut dispatcher are offered. */
export type RegistryCommand = CatalogueCommand | EntityCommand;

/** What a menu shows: a registry command, or an item of one row's menu, which has no shortcut. */
export type MandibleCommand = RegistryCommand | (Command<string, CommandContext> & Offered & { readonly shortcut?: never });

/** A run of a menu's items, set apart from the next; `choices` when its checked items are one choice among them. */
export type CommandMenuGroup = { readonly commands: readonly CommandMenuEntry[]; readonly choices?: boolean };

/** A menu item that opens, beside it and in place of running, a submenu of command groups or a panel of controls; with `reason`, disabled for that reason. */
export type SubmenuCommand = Pick<Command<string, CommandContext>, 'id' | 'title' | 'label' | 'reason'> & Pick<Offered, 'icon'> & {
  readonly submenu: readonly CommandMenuGroup[] | { readonly panel: ReactNode };
};

/** What one menu item shows: a command, or a submenu of commands. */
export type CommandMenuEntry = MandibleCommand | SubmenuCommand;

type CommandState = { readonly enabled: boolean; readonly reason?: string };

export type CommandRuntime<Id extends CatalogueId> = CommandState & Pick<Offered, 'available' | 'checked' | 'icon'> & {
  /** The accessible name, with the command's subject. */
  readonly label?: string;
  run(): void;
} & ([DisplayArg<Id>] extends [never] ? { readonly display?: never } : { readonly display: DisplayArg<Id> });

/** The catalogue's command `id`, as it runs now. */
export function command<Id extends CatalogueId>(id: Id, runtime: CommandRuntime<Id>): CatalogueCommand {
  const declaration: CommandDeclaration = COMMAND_CATALOGUE[id];
  const { enabled, reason, display, ...rest } = runtime;
  const title = declaration.display && display !== undefined
    ? (declaration.display as (arg: unknown) => string)(display)
    : declaration.title;
  return {
    ...rest,
    id,
    title,
    ...declaration.scope !== 'window' && { context: 'view' as const },
    ...declaration.shortcut && { shortcut: declaration.shortcut },
    ...declaration.repeats && { repeats: true as const },
    ...enabled ? { enabled: true as const } : { enabled: false as const, reason },
  } as unknown as CatalogueCommand;
}

/** `{ enabled: false, reason }` when `reason` is given, enabled otherwise. */
export function unless(reason: string | null | undefined | false): CommandState {
  return reason ? { enabled: false, reason } : { enabled: true };
}

export const COMMAND_PALETTE_ID = 'commandPalette' satisfies CatalogueId;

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
  set(owner: string, commands: readonly RegistryCommand[]): void;
  delete(owner: string): void;
  /** The commands offered now, a view's before the window's, so a view's binding takes a shared key. */
  commands(): RegistryCommand[];
  subscribe(listener: () => void): () => void;
  version(): number;
};

function createCommandRegistry(): CommandRegistry {
  const owners = new Map<string, readonly RegistryCommand[]>();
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

/** The user's shortcuts, and how to replace them; `save` is absent without preference access. */
export type ShortcutPreferences = {
  overrides: ShortcutOverrides;
  save?(next: ShortcutOverrides): Promise<void>;
};

const CommandRegistryContext = createContext<CommandRegistry | null>(null);
const NO_COMMANDS: readonly RegistryCommand[] = [];
const NO_OVERRIDES: ShortcutOverrides = {};
const ShortcutPreferencesContext = createContext<ShortcutPreferences>({ overrides: NO_OVERRIDES });

export function useShortcutPreferences(): ShortcutPreferences {
  return useContext(ShortcutPreferencesContext);
}

/** The commands offered now, as the registry holds them, before the user's overrides. */
export function useOfferedCommands(): readonly RegistryCommand[] {
  const registry = useContext(CommandRegistryContext);
  useSyncExternalStore(registry?.subscribe ?? noSubscription, registry?.version ?? noVersion);
  return registry?.commands() ?? NO_COMMANDS;
}

const noSubscription = () => () => undefined;
const noVersion = () => 0;

/** `command` with the user's shortcut for it. */
export function useEffectiveCommand<C extends MandibleCommand>(command: C): C {
  return withOverrides([command], useContext(ShortcutPreferencesContext).overrides)[0];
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
export function useRegisterCommands(commands: readonly RegistryCommand[]): void {
  const registry = useContext(CommandRegistryContext);
  const { active } = useAppShell();
  const owner = useId();
  useLayoutEffect(() => { registry?.set(owner, active ? commands : NO_COMMANDS); });
  useLayoutEffect(() => () => registry?.delete(owner), [registry, owner]);
}

/** Offers `commands` while mounted, for a component that cannot call the hook where it decides them. */
export function RegisteredCommands({ commands }: { commands: readonly RegistryCommand[] }): null {
  useRegisterCommands(commands);
  return null;
}

/**
 * The window's one shortcut dispatcher and command palette. While `suspended`, no shortcut runs; while the palette is
 * open, only the palette's own shortcut does.
 */
export function CommandRegistryProvider({ shortcuts, suspended = false, children }: {
  shortcuts: ShortcutPreferences;
  suspended?: boolean;
  children: ReactNode;
}): JSX.Element {
  const [registry] = useState(createCommandRegistry);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const { overrides } = shortcuts;
  const state = useRef({ overrides, suspended, paletteOpen });
  state.current = { overrides, suspended, paletteOpen };
  useEffect(() => installShortcuts<RegistryCommand>(window, {
    commands: () => registry.commands(),
    overrides: () => state.current.overrides,
    applies: (command, event) => !state.current.suspended && (state.current.paletteOpen
      ? command.id === COMMAND_PALETTE_ID
      : appliesFrom(command, event.target)),
  }), [registry]);
  useLayoutEffect(() => {
    registry.set(COMMAND_PALETTE_ID, [command(COMMAND_PALETTE_ID, {
      enabled: true, run: () => setPaletteOpen((open) => !open),
    })]);
    return () => registry.delete(COMMAND_PALETTE_ID);
  }, [registry]);
  const close = useCallback(() => setPaletteOpen(false), []);
  return (
    <CommandRegistryContext.Provider value={registry}>
      <ShortcutPreferencesContext.Provider value={shortcuts}>
        {children}
        {paletteOpen && <Palette registry={registry} overrides={overrides} close={close} />}
      </ShortcutPreferencesContext.Provider>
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

/** Overrides of commands the catalogue no longer declares bind nothing, so they are dropped and not saved again. */
function declaredOnly(overrides: ShortcutOverrides): ShortcutOverrides {
  return Object.fromEntries(Object.entries(overrides).filter(([id]) => isCatalogueId(id)));
}

/** The app goes on with the default shortcuts; the failure is kept in the daemon's notice log. */
function reportLoadFailure(text: string): void {
  recordUiNotice({
    id: crypto.randomUUID(), severity: 'error', title: 'Shortcuts could not be loaded', text,
    source: 'shortcut_overrides', page_url: window.location.href, shown_at: Date.now(),
  });
}

/**
 * The user's shortcut overrides from their preferences, a refresh to call when the preference changes elsewhere, and a
 * save. Without preference access, none apply and none can be saved.
 */
export function useShortcutOverrides(readable: boolean): ShortcutPreferences & { refresh(revision?: number): void } {
  const [overrides, setOverrides] = useState<ShortcutOverrides>(NO_OVERRIDES);
  const revision = useRef(-1);
  const accept = useCallback((setting: { value: string | null; revision: number }) => {
    if (setting.revision <= revision.current) return;
    revision.current = setting.revision;
    if (setting.value === null) return setOverrides(NO_OVERRIDES);
    const parsed = parseShortcutOverrides(setting.value);
    if (!parsed) reportLoadFailure('The saved shortcuts are malformed');
    setOverrides(parsed ? declaredOnly(parsed) : NO_OVERRIDES);
  }, []);
  const refresh = useCallback((announced?: number) => {
    if (!readable || (announced !== undefined && announced <= revision.current)) return;
    void getUserSetting('shortcut_overrides').then(accept,
      (error: unknown) => reportLoadFailure(error instanceof Error ? error.message : String(error)));
  }, [readable, accept]);
  const save = useCallback(async (next: ShortcutOverrides) => {
    accept(await updateUserSetting('shortcut_overrides', JSON.stringify(next)));
  }, [accept]);
  useEffect(() => {
    if (readable) refresh();
    else {
      revision.current = -1;
      setOverrides(NO_OVERRIDES);
    }
  }, [readable, refresh]);
  return useMemo(() => ({ overrides, refresh, ...readable && { save } }), [overrides, refresh, readable, save]);
}
