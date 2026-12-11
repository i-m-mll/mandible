import { Icon } from '../icons/Icon';
import { type ReactNode, useRef, useState, type KeyboardEventHandler } from 'react';
import { FadeText } from '@window-shell/react/indicators';
import { useAnchoredMenu } from '../../hooks/useAnchoredMenu';
import type { CommandMenuEntry } from '../../commands';
import { CommandMenuItems } from './CommandMenuItems';
import { DisclosureChevronIcon } from './DisclosureChevronIcon';
import { appTip } from './AppHoverTips';
import { ContextualAction } from './ContextualAction';
import { OfficialProviderMark, type OfficialProviderMarkKind } from './OfficialProviderMark';
import { SidebarReorderHandle } from './SidebarReorderHandle';
import { SIDEBAR_TREE_PRIMARY, useSidebarTreeRow } from './SidebarTree';
import { sidebarSelectionGesture, useSidebarRowSelection } from './sidebar-selection';
import { badgeToneStyle, vocabularyCue, type BadgeTone, type Vocabulary } from './vocabulary';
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
  /** A fold of the row's children, toggled by its own chevron; selecting the row leaves it as it is. */
  disclosure?: SidebarItemDisclosure;
};

export type SidebarItemDisclosure = {
  /** The id of the chevron, which the folded region names as its controller. */
  id: string;
  /** The id of the folded region. */
  controls: string;
  label: string;
  expanded: boolean;
  onToggle(): void;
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
  disclosure,
}: SidebarItemRowProps): JSX.Element {
  const tree = useSidebarTreeRow();
  const rowSelection = useSidebarRowSelection();
  const marked = rowSelection?.selected ?? selected;

  return (
    <div
      {...reorder ? reorder.root : drag}
      className={`sidebar-item-row contextual-action-owner${marked ? ' sidebar-item-row--selected' : ''}${reorder ? ' sidebar-reorder-item' : ''}${reorder?.dragging ? ' sidebar-reorder-item--dragging' : ''}${reorder?.dropTarget ? ' sidebar-reorder-item--drop-target' : ''}${disclosure ? ` sidebar-item-row--disclosure${disclosure.expanded ? ' sidebar-item-row--expanded' : ''}` : ''}${className ? ` ${className}` : ''}`}
    >
      <button
        ref={selectRef}
        type="button"
        className="sidebar-list-item sidebar-item-row__select list-row"
        data-sidebar-item={itemId}
        aria-label={selectionLabel}
        aria-description={selectionDescription ?? (provider ? `Provider: ${provider.label}` : undefined)}
        aria-current={ariaCurrent}
        aria-pressed={ariaPressed}
        tabIndex={tabIndex ?? tree?.tabIndex}
        {...tree && SIDEBAR_TREE_PRIMARY}
        onClick={(event) => {
          const gesture = sidebarSelectionGesture(event);
          rowSelection?.select(gesture);
          if (gesture === 'over' || !rowSelection) onSelect();
        }}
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
        </span>
        {badges ? <span className="sidebar-item-row__badges">{badges}</span> : null}
        {detail !== undefined ? <span className="sidebar-item-row__detail">{detail}</span> : null}
      </button>
      {provider?.mark || actions || reorder?.handleOnly ? (
        <span className="sidebar-item-row__hover contextual-hover contextual-action-scope">
          {reorder?.handleOnly ? (
            <span className="sidebar-item-row__reorder contextual-action-group">
              <SidebarReorderHandle binding={reorder} />
            </span>
          ) : null}
          {actions ? <span className="sidebar-item-row__actions contextual-action-group">{actions}</span> : null}
          {provider?.mark ? (
            <OfficialProviderMark
              kind={provider.mark}
              className="sidebar-item-row__provider-mark"
              accessibleLabel={`Provider: ${provider.label}`}
            />
          ) : null}
        </span>
      ) : null}
      {disclosure ? (
        <button
          id={disclosure.id}
          type="button"
          className="sidebar-item-row__disclosure"
          aria-label={`${disclosure.expanded ? 'Collapse' : 'Expand'} ${disclosure.label}`}
          aria-expanded={disclosure.expanded}
          aria-controls={disclosure.controls}
          tabIndex={tree ? -1 : undefined}
          onClick={disclosure.onToggle}
        >
          <DisclosureChevronIcon expanded={disclosure.expanded} />
        </button>
      ) : null}
    </div>
  );
}

/**
 * A badge at the row's right edge, for a value of a closed vocabulary or a count. `tone` is the vocabulary entry's;
 * `tip` is for a badge whose text alone does not say what it counts or means.
 */
export function SidebarItemBadge({
  children,
  className,
  tone,
  tip,
  ariaLabel,
}: {
  children: ReactNode;
  className?: string;
  tone?: BadgeTone;
  tip?: string;
  ariaLabel?: string;
}): JSX.Element {
  return (
    <span
      className={`sidebar-item-row__badge${className ? ` ${className}` : ''}`}
      style={tone ? badgeToneStyle(tone) : undefined}
      aria-label={ariaLabel}
      {...(tip ? appTip(tip) : {})}
    >
      {children}
    </span>
  );
}

/** A row's badge for one value of a closed vocabulary; nothing for the vocabulary's assumed value. */
export function VocabularyBadge<Value extends string>({ vocabulary, value }: {
  vocabulary: Vocabulary<Value>;
  value: Value;
}): JSX.Element | null {
  const cue = vocabularyCue(vocabulary, value);
  return cue ? <SidebarItemBadge tone={cue.tone}>{cue.label}</SidebarItemBadge> : null;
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
  commands: readonly CommandMenuEntry[];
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
