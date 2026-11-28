import { shortcutLabel } from '@window-shell/browser/commands';
import { commandControl, useEffectiveCommand, type MandibleCommand } from '../../commands';
import { Icon } from '../icons/Icon';

/**
 * A menu's items, one per command: its icon, title, shortcut, and whether it is the current choice. Choosing one
 * closes the menu, then runs it; a disabled command stays focusable so its tip can say why it does not apply. Checked
 * commands are settings unless `choices`, when they are one choice among the items.
 */
export function CommandMenuItems({ commands, onClose, choices = false }: {
  commands: readonly MandibleCommand[];
  onClose(): void;
  choices?: boolean;
}): JSX.Element {
  return <>{commands.map((command) => (
    <CommandMenuItem key={command.id} command={command} onClose={onClose} choices={choices} />
  ))}</>;
}

function CommandMenuItem({ command: declared, onClose, choices }: {
  command: MandibleCommand;
  onClose(): void;
  choices: boolean;
}): JSX.Element {
  const command = useEffectiveCommand(declared);
  const { disabled, onClick, ...attributes } = commandControl(command, 'right');
  const role = command.checked === undefined ? 'menuitem' : choices ? 'menuitemradio' : 'menuitemcheckbox';
  return (
    <button type="button" role={role} aria-checked={command.checked}
      className="detail-pane-menu__item detail-pane-menu__command"
      {...attributes} aria-disabled={disabled || undefined}
      onClick={() => {
        if (disabled) return;
        onClose();
        onClick();
      }}>
      <span className="detail-pane-menu__label">
        {command.icon && <Icon name={command.icon} />}
        {command.title}
      </span>
      {command.checked && <Icon name="menuSelected" />}
      {command.shortcut && <kbd aria-hidden="true" className="detail-pane-menu__shortcut">{shortcutLabel(command.shortcut)}</kbd>}
    </button>
  );
}
