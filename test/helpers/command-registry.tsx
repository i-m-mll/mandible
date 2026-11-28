import type { ReactNode } from 'react';
import { CommandRegistryProvider, type ShortcutPreferences } from '../../ui/src/commands';

const DEFAULT_SHORTCUTS: ShortcutPreferences = { overrides: {} };

/** The command registry a view harness mounts in place of the app's, with default shortcuts. */
export function TestCommandRegistry({ shortcuts = DEFAULT_SHORTCUTS, children }: {
  shortcuts?: ShortcutPreferences;
  children: ReactNode;
}): JSX.Element {
  return <CommandRegistryProvider shortcuts={shortcuts}>{children}</CommandRegistryProvider>;
}
