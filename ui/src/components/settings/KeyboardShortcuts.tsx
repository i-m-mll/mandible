import {
  sameShortcut, shortcutFromEvent, shortcutLabel, type Shortcut, type ShortcutOverrides,
} from '@window-shell/browser/commands';
import { useState, type KeyboardEvent } from 'react';
import { VIEW_TABS } from '../../../../src/app-routes';
import {
  CATALOGUE_IDS, COMMAND_CATALOGUE, type CatalogueId, type CommandDeclaration, type CommandScope,
} from '../../command-catalogue';
import { useOfferedCommands, useShortcutPreferences } from '../../commands';
import { VIEW_TITLES } from '../../view-titles';
import { appTip } from '../shared/AppHoverTips';
import { DetailPaneIconAction } from '../shared/DetailPaneIconAction';
import { DetailPaneNotice } from '../shared/DetailPaneNotice';
import { Icon } from '../icons/Icon';

const SCOPES: readonly CommandScope[] = ['window', 'views', ...VIEW_TABS];

function scopeTitle(scope: CommandScope): string {
  return scope === 'window' ? 'Window' : scope === 'views' ? 'Every view' : VIEW_TITLES[scope];
}

/** Whether commands of these scopes can both apply at once. */
function overlap(a: CommandScope, b: CommandScope): boolean {
  return a === b || a === 'window' || b === 'window' || a === 'views' || b === 'views';
}

function declaration(id: CatalogueId): CommandDeclaration {
  return COMMAND_CATALOGUE[id];
}

export function effectiveShortcut(id: CatalogueId, overrides: ShortcutOverrides): Shortcut | undefined {
  return Object.hasOwn(overrides, id) ? overrides[id] ?? undefined : declaration(id).shortcut;
}

/** The other commands that `shortcut` would take from, were `id` bound to it. */
export function shortcutConflicts(id: CatalogueId, shortcut: Shortcut, overrides: ShortcutOverrides): CatalogueId[] {
  const scope = declaration(id).scope;
  return CATALOGUE_IDS.filter((other) => {
    if (other === id || !overlap(scope, declaration(other).scope)) return false;
    const bound = effectiveShortcut(other, overrides);
    return bound !== undefined && sameShortcut(bound, shortcut);
  });
}

type Pending = { id: CatalogueId; shortcut: Shortcut; conflicts: CatalogueId[] };

/**
 * Every bindable command by where it applies, with its shortcut. Choosing a shortcut records the next chord; Escape
 * cancels and Backspace removes the shortcut. A chord another command holds is offered for reassignment.
 */
export function KeyboardShortcuts(): JSX.Element {
  const { overrides, save } = useShortcutPreferences();
  const offered = useOfferedCommands();
  const [recording, setRecording] = useState<CatalogueId | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [error, setError] = useState<string | null>(null);
  const title = (id: CatalogueId) => offered.find((command) => command.id === id)?.title ?? declaration(id).title;

  const write = (next: ShortcutOverrides) => {
    if (!save) return;
    setError(null);
    save(next).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)));
  };
  const bind = (id: CatalogueId, shortcut: Shortcut | null, released: readonly CatalogueId[] = []) => {
    const next: Record<string, Shortcut | null> = { ...overrides };
    const assign = (target: CatalogueId, value: Shortcut | null) => {
      const fallback = declaration(target).shortcut ?? null;
      if (value === fallback || (value && fallback && sameShortcut(value, fallback))) delete next[target];
      else next[target] = value;
    };
    assign(id, shortcut);
    for (const other of released) assign(other, null);
    setPending(null);
    write(next);
  };
  const choose = (id: CatalogueId, shortcut: Shortcut | null) => {
    const conflicts = shortcut ? shortcutConflicts(id, shortcut, overrides) : [];
    if (shortcut && conflicts.length > 0) setPending({ id, shortcut, conflicts });
    else bind(id, shortcut);
  };
  const record = (id: CatalogueId, event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Tab') return;
    event.preventDefault();
    event.stopPropagation();
    const bare = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    if (bare && event.key === 'Escape') return setRecording(null);
    if (bare && (event.key === 'Backspace' || event.key === 'Delete')) {
      setRecording(null);
      return bind(id, null);
    }
    const shortcut = shortcutFromEvent(event.nativeEvent);
    if (!shortcut) return;
    setRecording(null);
    choose(id, shortcut);
  };

  return (
    <div className="keyboard-shortcuts">
      {error && <DetailPaneNotice placement="inline" severity="error" density="compact" title="Shortcut could not be saved">{error}</DetailPaneNotice>}
      {pending && (
        <DetailPaneNotice placement="inline" severity="warning" density="compact" actions={<>
          <button type="button" className="btn btn--ghost btn--sm"
            onClick={() => bind(pending.id, pending.shortcut, pending.conflicts)}>Reassign</button>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => setPending(null)}>Cancel</button>
        </>}>
          {`${shortcutLabel(pending.shortcut)} runs ${pending.conflicts.map(title).join(', ')}`}
        </DetailPaneNotice>
      )}
      {SCOPES.map((scope) => {
        const ids = CATALOGUE_IDS.filter((id) => declaration(id).scope === scope);
        if (ids.length === 0) return null;
        return (
          <section key={scope} className="keyboard-shortcuts__group" aria-label={scopeTitle(scope)}>
            <h4 className="keyboard-shortcuts__scope">{scopeTitle(scope)}</h4>
            {ids.map((id) => {
              const shortcut = effectiveShortcut(id, overrides);
              const name = title(id);
              const active = recording === id;
              return (
                <div key={id} className="keyboard-shortcuts__row" data-settings-searchable data-command-id={id}>
                  <span className="keyboard-shortcuts__title">{name}</span>
                  <div className="keyboard-shortcuts__controls">
                    {Object.hasOwn(overrides, id) && (
                      <DetailPaneIconAction label={`Reset ${name}`} tip="Reset to default" disabled={!save}
                        onClick={() => choose(id, declaration(id).shortcut ?? null)}>
                        <Icon name="resetDefault" />
                      </DetailPaneIconAction>
                    )}
                    <button type="button" className="keyboard-shortcuts__key" aria-label={`Shortcut for ${name}`}
                      aria-pressed={active} disabled={!save}
                      {...appTip(active ? 'Press a shortcut' : 'Change shortcut')}
                      onClick={() => { setPending(null); setRecording(active ? null : id); }}
                      onBlur={() => { if (active) setRecording(null); }}
                      onKeyDown={active ? (event) => record(id, event) : undefined}>
                      {shortcut && !active && <kbd>{shortcutLabel(shortcut)}</kbd>}
                    </button>
                  </div>
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}
