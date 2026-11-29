import {
  type FocusEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  useRef,
  useState,
} from 'react';
import type { ChatAttachment } from '../../../../src/conversation-control/attachments';
import { Icon } from '../icons/Icon';
import { AttachmentPill, AttachmentPillRow, AttachmentPreviewModal, attachmentKey, type AttachmentContentUrl } from './AttachmentPill';
import './Composer.css';

const ATTACHMENT_ACCEPT = 'text/*,image/png,image/jpeg,image/webp,image/gif,.js,.jsx,.ts,.tsx,.json,.yaml,.yml,.toml,.py,.rs,.go,.sh,.sql,.md,.txt';

/** `enter`: Enter sends and Shift+Enter breaks the line. `mod-enter`: Cmd/Ctrl+Enter sends. */
export type ComposerSubmitKey = 'enter' | 'mod-enter';

export type ComposerSend =
  | { kind: 'send'; label: string; busy: boolean; disabled: boolean }
  | { kind: 'replaced'; control: ReactNode };

export interface ComposerAttachments {
  items: readonly ChatAttachment[];
  highlighted?(attachment: ChatAttachment): boolean;
  removeDisabled: boolean;
  onRemove(index: number): void;
  /** Absent: the composer offers no add-attachment button. */
  onImport?(files: FileList | File[]): void;
  importDisabled?: boolean;
  contentUrl?: AttachmentContentUrl;
}

export interface ComposerProps {
  formId: string;
  value: string;
  onChange(value: string): void;
  onSubmit(event: FormEvent<HTMLFormElement>): void;
  submitKey: ComposerSubmitKey;
  send: ComposerSend;
  placeholder: string;
  disabled?: boolean;
  attachments?: ComposerAttachments;
  /** Content above the attachments and editor. */
  header?: ReactNode;
  /** Controls placed between the add-attachment button and the send button. */
  controls?: ReactNode;
  /** Content after the control row, such as a popover the controls open. */
  footer?: ReactNode;
  /**
   * Collapsed to a one-line field while it neither holds focus nor has text or
   * attachments; focus expands it.
   */
  collapsible?: boolean;
  inputRef?: Ref<HTMLTextAreaElement>;
  className?: string;
}

function isSubmitKey(event: KeyboardEvent<HTMLTextAreaElement>, submitKey: ComposerSubmitKey): boolean {
  if (event.key !== 'Enter') return false;
  if (submitKey === 'mod-enter') return event.metaKey || event.ctrlKey;
  return !(event.shiftKey && !event.metaKey && !event.ctrlKey);
}

export function Composer({
  formId, value, onChange, onSubmit, submitKey, send, placeholder, disabled = false,
  attachments, header, controls, footer, collapsible = false, inputRef, className = '',
}: ComposerProps): JSX.Element {
  const pickerRef = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<ChatAttachment | null>(null);
  const [focusWithin, setFocusWithin] = useState(false);
  const items = attachments?.items ?? [];
  const collapsed = collapsible && !focusWithin && !value && items.length === 0;

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (collapsible && event.key === 'Escape') {
      event.currentTarget.blur();
      return;
    }
    if (!isSubmitKey(event, submitKey)) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  };

  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusWithin(false);
  };

  return (
    <div
      className={`composer${collapsed ? ' composer--collapsed' : ''}${className ? ` ${className}` : ''}`}
      data-detail-pane-overlay-visual
      data-composer-state={collapsible ? (collapsed ? 'collapsed' : 'expanded') : undefined}
      onFocus={() => setFocusWithin(true)}
      onBlur={handleBlur}
    >
      {!collapsed && header}
      {!collapsed && items.length > 0 && attachments && (
        <AttachmentPillRow label="Draft attachments">
          {items.map((attachment, index) => (
            <AttachmentPill key={`${attachmentKey(attachment)}:${index}`} attachment={attachment}
              highlighted={attachments.highlighted?.(attachment) ?? false}
              onOpen={() => setPreview(attachment)}
              removeDisabled={attachments.removeDisabled}
              onRemove={() => attachments.onRemove(index)} />
          ))}
        </AttachmentPillRow>
      )}
      <form id={formId} className="composer__form" onSubmit={onSubmit}>
        <textarea
          ref={inputRef}
          className="composer__input"
          value={value}
          onChange={(event) => onChange(event.currentTarget.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          disabled={disabled}
          rows={collapsed ? 1 : 3}
        />
      </form>
      {!collapsed && (
        <div className="composer__controls">
          {attachments?.onImport && (
            <>
              <input ref={pickerRef} type="file" multiple hidden accept={ATTACHMENT_ACCEPT}
                onChange={(event) => { attachments.onImport?.(event.currentTarget.files ?? []); event.currentTarget.value = ''; }} />
              <button type="button" className="composer__add-attachment" aria-label="Add attachments" title="Add attachments"
                disabled={attachments.importDisabled} onClick={() => pickerRef.current?.click()}>
                <Icon name="addAttachment" />
              </button>
            </>
          )}
          <div className="composer__slot">{controls}</div>
          {send.kind === 'send' ? (
            <button
              type="submit"
              form={formId}
              className="chat-circle-action composer__send"
              disabled={send.disabled}
              title={send.label}
              aria-label={send.label}
            >
              {send.busy ? <Icon name="pending" /> : <Icon name="chatSubmit" />}
            </button>
          ) : send.control}
        </div>
      )}
      {!collapsed && footer}
      {attachments && <AttachmentPreviewModal attachment={preview} contentUrl={attachments.contentUrl} onClose={() => setPreview(null)} />}
    </div>
  );
}
