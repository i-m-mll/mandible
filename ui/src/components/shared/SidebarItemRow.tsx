import { Icon } from '../icons/Icon';
import { type ReactNode, useCallback, useLayoutEffect, useRef, useState, type KeyboardEventHandler } from 'react';
import { FadeText } from '@window-shell/react/indicators';
import { useAnchoredMenu } from '../../hooks/useAnchoredMenu';
import type { MandibleCommand } from '../../commands';
import { CommandMenuItems } from './CommandMenuItems';
import { appTip } from './AppHoverTips';
import { ContextualAction } from './ContextualAction';
import { OfficialProviderMark, type OfficialProviderMarkKind } from './OfficialProviderMark';
import { SidebarReorderHandle } from './SidebarReorderHandle';
import type { SidebarDragSource, SidebarReorderBinding } from './sidebar-order';

type SidebarItemRowProps = {
  /** The row's title as plain text. */
  label: string;
  /** The title as rendered, when it is richer than `label`. */
  content?: ReactNode;
  /** The id of the entity the row stands for, so the view can find its row. */
  itemId?: string;
  selectionLabel: string;
  selectionDescription?: string;
  selected?: boolean;
  className?: string;
  provider?: SidebarItemProvider;
  reserveProviderSlot?: boolean;
  trailingReveal?: 'interaction' | 'persistent-pin';
  leading?: ReactNode;
  badges?: ReactNode;
  detail?: ReactNode;
  actions?: ReactNode;
  selectRef?: (element: HTMLButtonElement | null) => void;
  tabIndex?: number;
  ariaCurrent?: 'true';
  /** Whether the row's toggle is on, for a row that selects by toggling. */
  ariaPressed?: boolean;
  onSelect(): void;
  onKeyDown?: KeyboardEventHandler<HTMLButtonElement>;
  reorder?: SidebarReorderBinding;
  /** Dragging the row onto a category places it there. */
  drag?: SidebarDragSource;
};

type SidebarLeadingActionRowProps = {
  label: string;
  icon: ReactNode;
  onPress(): void;
  testId?: string;
};

export function SidebarLeadingActionRow({
  label,
  icon,
  onPress,
  testId,
}: SidebarLeadingActionRowProps): JSX.Element {
  return (
    <button
      type="button"
      className="sidebar-leading-action-row"
      data-testid={testId}
      onClick={onPress}
    >
      <span className="sidebar-leading-action-row__icon" aria-hidden="true">{icon}</span>
      <span>{label}</span>
    </button>
  );
}

export function SidebarItemRow({
  label,
  content,
  itemId,
  selectionLabel,
  selectionDescription,
  selected = false,
  className,
  provider,
  reserveProviderSlot = false,
  trailingReveal = 'interaction',
  leading,
  badges,
  detail,
  actions,
  selectRef,
  tabIndex,
  ariaCurrent,
  ariaPressed,
  onSelect,
  onKeyDown,
  reorder,
  drag,
}: SidebarItemRowProps): JSX.Element {
  const rowRef = useRef<HTMLDivElement>(null);
  const trailingRef = useRef<HTMLSpanElement>(null);
  const hasProviderSlot = reserveProviderSlot || Boolean(provider?.mark);
  const syncTrailingWidth = useCallback((element: HTMLSpanElement | null) => {
    if (!element) {
      rowRef.current?.style.setProperty('--sidebar-item-row-trailing-width', '0px');
      rowRef.current?.style.setProperty('--sidebar-item-row-persistent-width', '0px');
      return;
    }
    const row = rowRef.current ?? element.closest<HTMLElement>('.sidebar-item-row');
    const persistent = row?.classList.contains('sidebar-item-row--persistent-pin') === true;
    const restingWidth = Math.ceil(element.getBoundingClientRect().width);
    const overflowWidth = persistent
      ? Math.ceil(element.querySelector<HTMLElement>('.sidebar-item-row__overflow')?.getBoundingClientRect().width ?? 0)
      : 0;
    row?.style.setProperty(
      '--sidebar-item-row-trailing-width',
      `${restingWidth + (overflowWidth > 0 ? overflowWidth + 2 : 0)}px`,
    );
    row?.style.setProperty('--sidebar-item-row-persistent-width', `${restingWidth}px`);
  }, []);

  useLayoutEffect(() => {
    syncTrailingWidth(trailingRef.current);
  }, [actions, hasProviderSlot, provider, syncTrailingWidth, trailingReveal]);

  return (
    <div
      ref={rowRef}
      {...reorder ? reorder.root : drag}
      className={`sidebar-item-row contextual-action-owner${selected ? ' sidebar-item-row--selected' : ''}${hasProviderSlot ? ' sidebar-item-row--has-provider-slot' : ''}${trailingReveal === 'persistent-pin' ? ' sidebar-item-row--persistent-pin' : ''}${reorder ? ' sidebar-reorder-item' : ''}${reorder?.dragging ? ' sidebar-reorder-item--dragging' : ''}${reorder?.dropTarget ? ' sidebar-reorder-item--drop-target' : ''}${className ? ` ${className}` : ''}`}
      data-provider={provider?.mark ?? undefined}
    >
      <button
        ref={selectRef}
        type="button"
        className="sidebar-list-item sidebar-item-row__select"
        data-sidebar-item={itemId}
        aria-label={selectionLabel}
        aria-description={selectionDescription ?? (provider ? `Provider: ${provider.label}` : undefined)}
        aria-current={ariaCurrent}
        aria-pressed={ariaPressed}
        tabIndex={tabIndex}
        onClick={onSelect}
        aria-describedby={reorder?.control['aria-describedby']}
        aria-keyshortcuts={reorder?.control['aria-keyshortcuts']}
        onKeyDown={(event) => {
          reorder?.control.onKeyDown(event);
          if (!event.defaultPrevented) onKeyDown?.(event);
        }}
      >
        <span className="sidebar-item-row__content">
          {leading ? <span className="sidebar-item-row__leading">{leading}</span> : null}
          <FadeText className="sidebar-item-row__label">{content ?? label}</FadeText>
          {badges ? <span className="sidebar-item-row__badges">{badges}</span> : null}
        </span>
        {detail !== undefined ? <span className="sidebar-item-row__detail">{detail}</span> : null}
      </button>
      {hasProviderSlot || actions || reorder?.handleOnly ? (
        <span
          ref={(element) => {
            trailingRef.current = element;
            syncTrailingWidth(element);
          }}
          className="sidebar-item-row__trailing contextual-action-scope"
        >
          {reorder?.handleOnly ? (
            <span className="sidebar-item-row__reorder contextual-action-group">
              <SidebarReorderHandle binding={reorder} />
            </span>
          ) : null}
          {actions ? <span className={`sidebar-item-row__actions contextual-action-group${trailingReveal === 'persistent-pin' ? ' contextual-action-group--persistent' : ''}`}>{actions}</span> : null}
          {hasProviderSlot ? (
            <span className="sidebar-item-row__provider">
              {provider?.mark ? (
                <OfficialProviderMark
                  kind={provider.mark}
                  className="sidebar-item-row__provider-mark"
                  accessibleLabel={`Provider: ${provider.label}`}
                />
              ) : null}
            </span>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

/** A trailing badge. `tip` is for a badge whose text alone does not say what it counts or means. */
export function SidebarItemBadge({
  children,
  className,
  tip,
  ariaLabel,
}: {
  children: ReactNode;
  className?: string;
  tip?: string;
  ariaLabel?: string;
}): JSX.Element {
  return (
    <span className={`sidebar-item-row__badge${className ? ` ${className}` : ''}`} aria-label={ariaLabel} {...(tip ? appTip(tip) : {})}>
      <FadeText>{children}</FadeText>
    </span>
  );
}

type SidebarItemProvider = {
  label: string;
  mark: OfficialProviderMarkKind | null;
};

export function SidebarItemPinAction({
  label,
  pressed,
  disabled = false,
  actionRef,
  onPress,
}: {
  label: string;
  pressed: boolean;
  disabled?: boolean;
  actionRef?: (element: HTMLButtonElement | null) => void;
  onPress(): void;
}): JSX.Element {
  const actionLabel = `${pressed ? 'Unpin' : 'Pin'} ${label}`;
  return (
    <ContextualAction
      ref={actionRef}
      className={`sidebar-item-row__action sidebar-item-row__pin${pressed ? ' sidebar-item-row__pin--active' : ''}`}
      aria-label={actionLabel}
      aria-pressed={pressed}
      title={actionLabel}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onPress();
      }}
    >
      <Icon name={pressed ? 'unpin' : 'pin'} size={14} />
    </ContextualAction>
  );
}

/** A row's overflow menu, whose items are commands. */
export function SidebarItemOverflowMenu({
  label,
  commands,
}: {
  label: string;
  commands: readonly MandibleCommand[];
}): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLSpanElement>(null);
  const menuStyle = useAnchoredMenu({
    open,
    anchorRef: triggerRef,
    menuRef,
    onDismiss: () => setOpen(false),
  });
  if (commands.length === 0) return null;

  return (
    <span
      className={`sidebar-item-row__overflow${open ? ' sidebar-item-row__overflow--open' : ''}`}
      onPointerDown={(event) => {
        event.stopPropagation();
      }}
      onClick={(event) => {
        event.stopPropagation();
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setOpen(false);
        }
      }}
    >
      <ContextualAction
        ref={triggerRef}
        className="sidebar-item-row__action sidebar-item-row__overflow-trigger"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        title={label}
        onClick={() => {
          setOpen((current) => !current);
        }}
      >
        <Icon name="sidebarMore" size={15} />
      </ContextualAction>
      {open ? (
        <span
          ref={menuRef}
          className="sidebar-item-row__menu app-anchored-menu"
          role="menu"
          popover="manual"
          aria-label={label}
          style={menuStyle}
        >
          <CommandMenuItems commands={commands} onClose={() => setOpen(false)} />
        </span>
      ) : null}
    </span>
  );
}
