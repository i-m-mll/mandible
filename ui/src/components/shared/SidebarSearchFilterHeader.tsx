import { Icon, type IconName } from '../icons/Icon';
import { type ReactNode, useId, useLayoutEffect, useRef, useState, type FocusEventHandler, type KeyboardEvent } from 'react';
import type { QueryCompletion } from '../../query/entity-filter';
import { command, useRegisterCommands } from '../../commands';
import { appTip } from './AppHoverTips';
import { useAnchoredMenu } from '../../hooks/useAnchoredMenu';

type SidebarSearchFilterHeaderPanel = {
  id?: string;
  variant?: 'popover' | 'inline';
  ariaLabel?: string;
  onDismiss?: () => void;
  children: ReactNode;
};

type SidebarSearchFilterHeaderFilterTrigger = {
  ariaLabel: string;
  title?: string;
  open: boolean;
  active?: boolean;
  count?: number;
  onToggle: () => void;
};

type SidebarSearchFilterHeaderAction = {
  icon: IconName;
  label: string;
  tip: string;
  disabled: boolean;
  busy: boolean;
  pressed?: boolean;
  onClick: () => void;
};

type SidebarSearchFilterHeaderProps = {
  value: string;
  onValueChange: (value: string) => void;
  placeholder: string;
  searchAriaLabel: string;
  clearAriaLabel: string;
  inputType?: 'text' | 'search';
  searchSlot?: ReactNode;
  leadingAction?: ReactNode;
  actions?: readonly SidebarSearchFilterHeaderAction[];
  filterTrigger?: SidebarSearchFilterHeaderFilterTrigger;
  summarySlot?: ReactNode;
  panel?: SidebarSearchFilterHeaderPanel;
  onBlurWithin?: FocusEventHandler<HTMLDivElement>;
  className?: string;
  testId?: string;
  inputTestId?: string;
  captureFindShortcut?: boolean;
  /** Completions for the search token at the caret. */
  complete?: (value: string, caret: number) => QueryCompletion | null;
};

export function SidebarSearchFilterHeader(props: SidebarSearchFilterHeaderProps): JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const filterTriggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const dismissRef = useRef(props.panel?.onDismiss);
  dismissRef.current = props.panel?.onDismiss;
  const rootClass = props.className
    ? `sidebar-search-filter ${props.className}`
    : 'sidebar-search-filter';
  const completionId = useId();
  const [completing, setCompleting] = useState<{ caret: number; active: number } | null>(null);
  const completion = completing && props.complete ? props.complete(props.value, completing.caret) : null;
  const completionRef = useRef<HTMLUListElement>(null);
  const completionShown = Boolean(completion && completing);
  // The list joins the top layer, above an open filter panel, and sits under the input.
  useLayoutEffect(() => {
    const list = completionRef.current;
    const input = inputRef.current;
    if (!completionShown || !list || !input) return;
    const rect = input.getBoundingClientRect();
    list.style.top = `${rect.bottom + 4}px`;
    list.style.left = `${rect.left}px`;
    list.style.width = `${rect.width}px`;
    if (typeof list.showPopover === 'function' && !list.matches(':popover-open')) list.showPopover();
  });
  const acceptCompletion = (index: number) => {
    if (!completion) return;
    const option = completion.options[index];
    const next = props.value.slice(0, completion.from) + option.insert + props.value.slice(completion.to);
    const caret = completion.from + option.insert.length;
    props.onValueChange(next);
    setCompleting(option.insert.endsWith(' ') ? null : { caret, active: 0 });
    requestAnimationFrame(() => inputRef.current?.setSelectionRange(caret, caret));
  };
  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!completion || !completing) return;
    const count = completion.options.length;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : count - 1;
      setCompleting({ ...completing, active: (completing.active + step) % count });
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      acceptCompletion(Math.min(completing.active, count - 1));
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setCompleting(null);
    }
  };
  const panelVariant = props.panel?.variant ?? 'popover';
  const popoverOpen = props.panel !== undefined && panelVariant === 'popover';
  const panelStyle = useAnchoredMenu({
    open: popoverOpen,
    anchorRef: rootRef,
    menuRef: panelRef,
    focusRef: filterTriggerRef,
    onDismiss: () => dismissRef.current?.(),
    placement: 'bottom-start',
    gap: -2,
    anchorInset: 12,
    matchAnchorWidth: true,
  });

  const findInput = () => {
    const input = inputRef.current ?? rootRef.current?.querySelector<HTMLInputElement>('input') ?? null;
    return input && !input.disabled && !isInsideInactivePanel(input) ? input : null;
  };
  useRegisterCommands(props.captureFindShortcut === false ? [] : [command('view.find', {
    display: props.searchAriaLabel, enabled: true,
    available: () => findInput() !== null,
    run: () => {
      const input = findInput();
      input?.focus();
      input?.select();
    },
  })]);

  return (
    <div ref={rootRef} className={rootClass} onBlur={props.onBlurWithin} data-testid={props.testId}>
      <div className="sidebar-search-filter__row">
        {props.leadingAction !== undefined ? (
          <div className="sidebar-search-filter__leading">{props.leadingAction}</div>
        ) : null}
        <div className="sidebar-search-filter__search">
          {props.searchSlot !== undefined ? props.searchSlot : <input
            ref={inputRef}
            type={props.inputType ?? 'search'}
            className="sidebar-search-filter__input"
            placeholder={props.placeholder}
            aria-label={props.searchAriaLabel}
            value={props.value}
            data-testid={props.inputTestId}
            role={props.complete ? 'combobox' : undefined}
            aria-autocomplete={props.complete ? 'list' : undefined}
            aria-expanded={props.complete ? Boolean(completion) : undefined}
            aria-controls={completion ? completionId : undefined}
            aria-activedescendant={completion && completing ? `${completionId}-${Math.min(completing.active, completion.options.length - 1)}` : undefined}
            onChange={(event) => {
              props.onValueChange(event.currentTarget.value);
              if (props.complete) setCompleting({ caret: event.currentTarget.selectionStart ?? event.currentTarget.value.length, active: 0 });
            }}
            onKeyDown={props.complete ? onSearchKeyDown : undefined}
            onBlur={() => setCompleting(null)}
          />}
          {completion && completing ? (
            <ul ref={completionRef} id={completionId} role="listbox" popover="manual" className="sidebar-search-filter__completions" aria-label={props.searchAriaLabel}>
              {completion.options.map((option, index) => (
                <li
                  key={option.label}
                  id={`${completionId}-${index}`}
                  role="option"
                  aria-selected={index === Math.min(completing.active, completion.options.length - 1)}
                  className="sidebar-search-filter__completion"
                  onMouseDown={(event) => {
                    event.preventDefault();
                    acceptCompletion(index);
                  }}
                >
                  {option.label}
                </li>
              ))}
            </ul>
          ) : null}
          {props.searchSlot === undefined && props.value ? (
            <button
              type="button"
              className="sidebar-search-filter__clear"
              aria-label={props.clearAriaLabel}
              {...appTip(props.clearAriaLabel)}
              onClick={() => props.onValueChange('')}
            >
              <Icon name="clearSearch" />
            </button>
          ) : null}
        </div>
        {props.filterTrigger !== undefined ? (
          <button
            ref={filterTriggerRef}
            type="button"
            className={`sidebar-search-filter__trigger${
              props.filterTrigger.open || props.filterTrigger.active || (props.filterTrigger.count ?? 0) > 0 ? ' sidebar-search-filter__trigger--active' : ''
            }`}
            aria-label={props.filterTrigger.ariaLabel}
            title={props.filterTrigger.title ?? props.filterTrigger.ariaLabel}
            aria-expanded={props.filterTrigger.open}
            aria-controls={props.panel?.id}
            onClick={props.filterTrigger.onToggle}
          >
            <Icon name="filter" />
            <SidebarCountBadge count={props.filterTrigger.count} />
          </button>
        ) : null}
        {props.actions?.map(({ icon, label, tip, disabled, busy, pressed, onClick }) => (
          <button
            key={label}
            type="button"
            className={`sidebar-search-filter__trigger${pressed ? ' sidebar-search-filter__trigger--active' : ''}`}
            aria-label={label}
            aria-disabled={disabled || undefined}
            aria-busy={busy || undefined}
            aria-pressed={pressed}
            {...appTip(tip)}
            onClick={disabled ? undefined : onClick}
          >
            <Icon name={icon} />
          </button>
        ))}
      </div>
      {props.summarySlot !== undefined ? (
        <div className="sidebar-search-filter__summary">{props.summarySlot}</div>
      ) : null}
      {props.panel !== undefined ? (
        <div
          ref={panelRef}
          id={props.panel.id}
          role="dialog"
          popover="manual"
          aria-label={props.panel.ariaLabel ?? props.filterTrigger?.ariaLabel}
          className={`sidebar-search-filter__panel sidebar-search-filter__panel--${panelVariant}${panelVariant === 'popover' ? ' app-anchored-menu' : ''}`}
          style={panelVariant === 'popover' ? panelStyle : undefined}
        >
          {props.panel.children}
        </div>
      ) : null}
    </div>
  );
}

export function SidebarCountBadge({ count = 0 }: { count?: number }) {
  return count > 0 ? <span aria-hidden="true" className="sidebar-search-filter__badge">{count}</span> : null;
}

function isInsideInactivePanel(input: HTMLInputElement): boolean {
  return input.closest('[hidden], [aria-hidden="true"]') !== null;
}
