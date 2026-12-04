import { isEditable, shortcutLabel } from '@window-shell/browser/commands';
import { Fragment, useEffect, useRef, useState } from 'react';
import {
  commandControl, commandTip, useEffectiveCommand, type CommandMenuEntry, type CommandMenuGroup, type MandibleCommand,
  type SubmenuCommand,
} from '../../commands';
import { useAnchoredMenu } from '../../hooks/useAnchoredMenu';
import { Icon } from '../icons/Icon';
import { appTip } from './AppHoverTips';

/**
 * A menu's items, one per entry: its icon, title, shortcut, and whether it is the current choice. Choosing a command
 * closes the menu, then runs it; a disabled command stays focusable so its tip can say why it does not apply. Checked
 * commands are settings unless `choices`, when they are one choice among the items. A submenu entry opens its groups
 * beside it.
 */
export function CommandMenuItems({ commands, onClose, choices = false }: {
  commands: readonly CommandMenuEntry[];
  onClose(): void;
  choices?: boolean;
}): JSX.Element {
  return <>{commands.map((entry) => 'submenu' in entry
    ? <SubmenuItem key={entry.id} submenu={entry} onClose={onClose} />
    : <CommandMenuItem key={entry.id} command={entry} onClose={onClose} choices={choices} />)}</>;
}

/** `groups`' items, each group apart from the next. */
export function CommandMenuGroups({ groups, onClose }: {
  groups: readonly CommandMenuGroup[];
  onClose(): void;
}): JSX.Element {
  return <>{groups.filter((group) => group.commands.length > 0).map((group, index) => (
    <Fragment key={index}>
      {index > 0 && <div className="detail-pane-menu__separator" role="separator" />}
      <CommandMenuItems commands={group.commands} onClose={onClose} choices={group.choices} />
    </Fragment>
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

const HOVER_CLOSE_MS = 150;
const FIRST_CONTROL_SELECTOR = '[role^="menuitem"], input';

type SubmenuState = 'closed' | 'open' | 'focusFirst';

function SubmenuItem({ submenu, onClose }: { submenu: SubmenuCommand; onClose(): void }): JSX.Element {
  const [state, setState] = useState<SubmenuState>('closed');
  const itemRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const open = state !== 'closed';
  const content = submenu.submenu;
  const disabled = submenu.reason !== undefined
    || (!('panel' in content) && content.every((group) => group.commands.length === 0));
  const style = useAnchoredMenu({
    open, anchorRef: itemRef, menuRef, onDismiss: () => setState('closed'), placement: 'right-start', gap: 2,
  });
  const cancelClose = () => clearTimeout(closeTimer.current);
  useEffect(() => cancelClose, []);
  useEffect(() => {
    if (state !== 'focusFirst' || style?.visibility !== 'visible') return;
    menuRef.current?.querySelector<HTMLElement>(FIRST_CONTROL_SELECTOR)?.focus({ preventScroll: true });
    setState('open');
  }, [state, style?.visibility]);
  const closeToItem = () => {
    setState('closed');
    itemRef.current?.focus({ preventScroll: true });
  };
  return (
    <span className="detail-pane-menu__submenu" role="none"
      onPointerEnter={cancelClose}
      onPointerLeave={() => {
        cancelClose();
        // A panel being typed into stays open when the pointer wanders.
        if (menuRef.current?.contains(document.activeElement)) return;
        closeTimer.current = setTimeout(() => setState('closed'), HOVER_CLOSE_MS);
      }}>
      <button ref={itemRef} type="button" role="menuitem" aria-haspopup="menu" aria-expanded={open}
        aria-label={submenu.label ?? submenu.title} aria-disabled={disabled || undefined}
        aria-description={submenu.reason} {...appTip(submenu.reason && commandTip(submenu), 'right')}
        className="detail-pane-menu__item detail-pane-menu__command" data-command-id={submenu.id}
        onPointerEnter={() => { if (!disabled && state === 'closed') setState('open'); }}
        onClick={(event) => {
          if (disabled) return;
          setState(event.detail === 0 || 'panel' in content ? 'focusFirst' : 'open');
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowRight' || disabled) return;
          event.preventDefault();
          setState('focusFirst');
        }}>
        <span className="detail-pane-menu__label">
          {submenu.icon && <Icon name={submenu.icon} />}
          {submenu.title}
        </span>
        <Icon name="menuSubmenu" />
      </button>
      {open && (
        <div ref={menuRef} className={`detail-pane-menu app-anchored-menu${'panel' in content ? ' detail-pane-menu--panel' : ''}`}
          role={'panel' in content ? 'group' : 'menu'} popover="manual"
          aria-label={submenu.label ?? submenu.title} style={style}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowLeft' || isEditable(event.target)) return;
            event.preventDefault();
            event.stopPropagation();
            closeToItem();
          }}>
          {'panel' in content ? content.panel : <CommandMenuGroups groups={content} onClose={onClose} />}
        </div>
      )}
    </span>
  );
}
