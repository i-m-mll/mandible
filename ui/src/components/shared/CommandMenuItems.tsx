import { shortcutLabel } from '@window-shell/browser/commands';
import { commandControl, useEffectiveCommand, type MandibleCommand } from '../../commands';

/**
 * A menu's items, one per command: its title and shortcut. Choosing one closes the menu, then runs it; a disabled
 * command stays focusable so its tip can say why it does not apply.
 */
export function CommandMenuItems({ commands, onClose }: {
  commands: readonly MandibleCommand[];
  onClose(): void;
}): JSX.Element {
  return <>{commands.map((command) => <CommandMenuItem key={command.id} command={command} onClose={onClose} />)}</>;
}

function CommandMenuItem({ command: declared, onClose }: { command: MandibleCommand; onClose(): void }): JSX.Element {
  const command = useEffectiveCommand(declared);
  const { disabled, onClick, ...attributes } = commandControl(command, 'right');
  return (
    <button type="button" role="menuitem" className="detail-pane-menu__item detail-pane-menu__command"
      {...attributes} aria-disabled={disabled || undefined}
      onClick={() => {
        if (disabled) return;
        onClose();
        onClick();
      }}>
      <span>{command.title}</span>
      {command.shortcut && <kbd aria-hidden="true" className="detail-pane-menu__shortcut">{shortcutLabel(command.shortcut)}</kbd>}
    </button>
  );
}
