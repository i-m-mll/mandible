import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { type AnchoredMenuPlacement, useAnchoredMenu } from '../../hooks/useAnchoredMenu';
import { Icon } from '../icons/Icon';
import { appTip } from './AppHoverTips';
import { CopyRefButton } from './DetailHeaderIdentity';
import { DisclosureChevronIcon } from './DisclosureChevronIcon';
import './ChoiceDropdown.css';

/** One choice. `state` follows its label; `copy` is a reference a hover action copies from its row. */
export type Choice = { value: string; label: string; state?: ReactNode; copy?: { value: string; label: string } };

type Common = {
  label: string; prompt: string; choices: Choice[]; disabled?: boolean;
  placement?: AnchoredMenuPlacement;
  /** Reports the choice the user picked, or, in a filter, the selected value the user removed. */
  onChange: (value: string) => void;
};

/**
 * A button that opens a single-choice listbox. `triggerText` replaces the selected label on the trigger with a
 * compact form, such as a version's position.
 */
type ButtonDropdown = Common & {
  filter?: false; value: string; hint?: string; triggerIcon?: ReactNode; triggerText?: string;
};

/**
 * A combobox: a text input that narrows the listbox, with the selected values as removable chips beside it. An array
 * `value` keeps the listbox open after a pick, for choosing several. `locked` values lead the chips, muted and not
 * removable, each with a tip saying why. With `create`, typed text that names no choice is offered as a new value.
 */
type FilterDropdown = Common & {
  filter: true;
  value: string | readonly string[];
  locked?: readonly { value: string; tip: string }[];
  create?: (text: string) => void;
};

/** A choice popover sharing the app's top-layer positioning and dismissal. */
export function ChoiceDropdown(props: ButtonDropdown | FilterDropdown) {
  return props.filter ? <FilterChoiceDropdown {...props} /> : <ButtonChoiceDropdown {...props} />;
}

function ChoiceOptions({ choices, selected, optionId, active, onSelect }: {
  choices: readonly Choice[];
  selected: (value: string) => boolean;
  optionId?: (index: number) => string;
  active?: number;
  onSelect: (choice: Choice) => void;
}) {
  return <>{choices.map((choice, index) => {
    const option = <button key={choice.value} id={optionId?.(index)} type="button" role="option" aria-selected={selected(choice.value)}
      tabIndex={-1} data-active={index === active || undefined}
      onMouseDown={optionId && (event => event.preventDefault())} onClick={() => onSelect(choice)}>
      <span className="choice-dropdown__option-label">{choice.label}</span>
      {choice.state !== undefined && <span className="choice-dropdown__option-state">{choice.state}</span>}
    </button>;
    return choice.copy
      ? <div key={choice.value} role="none" className="choice-dropdown__row contextual-action-owner">
        {option}
        <span className="choice-dropdown__row-actions contextual-action-group">
          <CopyRefButton value={choice.copy.value} label={choice.copy.label} />
        </span>
      </div>
      : option;
  })}</>;
}

function ButtonChoiceDropdown({ label, prompt, value, choices, disabled = false, hint, triggerIcon, triggerText, placement = 'top-start', onChange }: ButtonDropdown) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const initialIndex = useRef(0);
  const search = useRef({ text: '', at: 0 });
  const menuId = useId();
  const currentLabel = choices.find(choice => choice.value === value)?.label;
  const selectedIndex = Math.max(0, choices.findIndex(choice => choice.value === value));
  const close = () => setOpen(false);
  const menuStyle = useAnchoredMenu({ open, anchorRef: triggerRef, menuRef, onDismiss: close, placement, gap: 6 });
  const focusOption = (index: number) => {
    const options = menuRef.current?.querySelectorAll<HTMLElement>('[role="option"]');
    if (!options?.length) return;
    options[(index + options.length) % options.length]?.focus({ preventScroll: true });
  };
  const show = (index = selectedIndex) => {
    initialIndex.current = index;
    search.current = { text: '', at: 0 };
    setOpen(true);
  };
  useLayoutEffect(() => {
    if (open) focusOption(initialIndex.current);
  }, [open]);
  useLayoutEffect(() => { if (disabled) close(); }, [disabled]);
  const select = (choice: Choice) => {
    onChange(choice.value);
    close();
    triggerRef.current?.focus({ preventScroll: true });
  };
  return <span className="choice-dropdown" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) close();
  }}>
    <button type="button" ref={triggerRef} className={triggerIcon ? 'detail-pane-menu-trigger' : 'choice-dropdown__trigger'} disabled={disabled}
      aria-label={label} {...appTip(hint ? `${label} · ${hint}` : label)} aria-description={hint}
      aria-haspopup="listbox" aria-expanded={open} aria-controls={menuId}
      onClick={() => open ? close() : show()}
      onKeyDown={event => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        show(event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1 : selectedIndex);
      }}>
      {triggerIcon ?? <>{triggerText !== undefined
        ? <span className="choice-dropdown__compact">{triggerText}</span>
        : <span className="choice-dropdown__label" data-current={currentLabel ?? prompt} data-prompt={prompt}>
          <span className={open || !currentLabel ? 'choice-dropdown__prompt' : undefined}>{open ? prompt : currentLabel ?? prompt}</span>
        </span>}
      <DisclosureChevronIcon expanded /></>}
    </button>
    {open && <div ref={menuRef} id={menuId} role="listbox" aria-label={label} popover="manual"
      className="choice-dropdown__menu app-anchored-menu" style={menuStyle}
      onKeyDown={event => {
        const options = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []);
        const index = options.indexOf(document.activeElement as HTMLElement);
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          focusOption(event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : index + (event.key === 'ArrowDown' ? 1 : -1));
        } else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (choices[index]) select(choices[index]);
        } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault();
          const now = Date.now();
          const text = (now - search.current.at < 700 ? search.current.text : '') + event.key.toLocaleLowerCase();
          search.current = { text, at: now };
          const match = choices.findIndex(choice => choice.label.toLocaleLowerCase().startsWith(text));
          if (match >= 0) focusOption(match);
        }
      }}>
      <ChoiceOptions choices={choices} selected={choiceValue => choiceValue === value} onSelect={select} />
    </div>}
  </span>;
}

function FilterChoiceDropdown({ label, prompt, value, locked = [], create, choices, disabled = false, placement = 'bottom-start', onChange }: FilterDropdown) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const fieldRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const many = typeof value !== 'string';
  const selected: readonly string[] = typeof value === 'string' ? (value ? [value] : []) : value;
  const needle = text.trim().toLocaleLowerCase();
  const matches = needle
    ? choices.filter(choice => choice.label.toLocaleLowerCase().includes(needle) || choice.value.toLocaleLowerCase().includes(needle))
    : choices;
  const typed = text.trim();
  const creatable = create && typed && !choices.some(choice => [choice.value, choice.label].some(name => name.toLocaleLowerCase() === typed.toLocaleLowerCase()))
    ? typed : null;
  const offered = matches.length + (creatable === null ? 0 : 1);
  const shown = open && !disabled && offered > 0;
  const activeIndex = Math.min(active, offered - 1);
  const optionId = (index: number) => `${menuId}-${index}`;
  const close = () => setOpen(false);
  const menuStyle = useAnchoredMenu({ open: shown, anchorRef: fieldRef, menuRef, focusRef: inputRef, onDismiss: close, placement, gap: 4, matchAnchorWidth: true, maxHeight: 280 });
  useLayoutEffect(() => {
    if (shown) document.getElementById(optionId(activeIndex))?.scrollIntoView?.({ block: 'nearest' });
  }, [shown, activeIndex]);
  const select = (choice: Choice) => {
    onChange(choice.value);
    setText('');
    if (!many) close();
  };
  const createTyped = () => {
    if (creatable === null) return;
    create!(creatable);
    setText('');
    if (!many) close();
  };
  const move = (step: number) => {
    if (!shown) {
      setOpen(true);
      setActive(Math.max(0, matches.findIndex(choice => selected.includes(choice.value))));
      return;
    }
    setActive((activeIndex + step + offered) % offered);
  };
  const labelOf = (selectedValue: string) => choices.find(choice => choice.value === selectedValue)?.label ?? selectedValue;
  return <span className="choice-dropdown choice-dropdown--filter" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) close();
  }}>
    <div ref={fieldRef} className="choice-dropdown__field" data-disabled={disabled || undefined}
      onMouseDown={event => {
        if (event.target === event.currentTarget) {
          event.preventDefault();
          inputRef.current?.focus();
        }
      }}>
      {locked.map(chip => <span key={chip.value} className="choice-dropdown__chip choice-dropdown__chip--locked" {...appTip(chip.tip)}>
        <span className="choice-dropdown__chip-label">{labelOf(chip.value)}</span>
      </span>)}
      {selected.map(selectedValue => <span key={selectedValue} className="choice-dropdown__chip">
        <span className="choice-dropdown__chip-label">{labelOf(selectedValue)}</span>
        <button type="button" className="choice-dropdown__chip-remove" disabled={disabled}
          aria-label={`Remove ${labelOf(selectedValue)}`} {...appTip(`Remove ${labelOf(selectedValue)}`)}
          onClick={() => {
            onChange(selectedValue);
            inputRef.current?.focus({ preventScroll: true });
          }}>
          <Icon name="close" />
        </button>
      </span>)}
      <input ref={inputRef} className="choice-dropdown__input" type="text" role="combobox" disabled={disabled}
        aria-label={label} placeholder={selected.length + locked.length ? undefined : prompt} autoComplete="off" spellCheck={false}
        aria-autocomplete="list" aria-haspopup="listbox" aria-expanded={shown} aria-controls={menuId}
        aria-activedescendant={shown ? optionId(activeIndex) : undefined}
        value={text}
        onChange={event => {
          setText(event.currentTarget.value);
          setActive(0);
          setOpen(true);
        }}
        onClick={() => setOpen(true)}
        onKeyDown={event => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            move(event.key === 'ArrowDown' ? 1 : -1);
          } else if (event.key === 'Enter' && shown) {
            event.preventDefault();
            const choice = matches[activeIndex];
            if (choice) select(choice);
            else createTyped();
          } else if (event.key === 'Backspace' && text === '' && selected.length > 0) {
            event.preventDefault();
            onChange(selected[selected.length - 1]!);
          }
        }} />
    </div>
    {shown && <div ref={menuRef} id={menuId} role="listbox" aria-label={label} aria-multiselectable={many || undefined} popover="manual"
      className="choice-dropdown__menu choice-dropdown__menu--filter app-anchored-menu" style={menuStyle}>
      <ChoiceOptions choices={matches} selected={choiceValue => selected.includes(choiceValue)} optionId={optionId} active={activeIndex} onSelect={select} />
      {creatable !== null && <button id={optionId(matches.length)} type="button" role="option" aria-selected={false} tabIndex={-1}
        className="choice-dropdown__create" data-active={activeIndex === matches.length || undefined} aria-label={`Add ${creatable}`}
        onMouseDown={event => event.preventDefault()} onClick={createTyped}>
        <Icon name="add" />
        <span className="choice-dropdown__option-label">{creatable}</span>
      </button>}
    </div>}
  </span>;
}
