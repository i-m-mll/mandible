// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from './helpers/dom.js';
import { Composer } from '../ui/src/components/shared/Composer.js';
import type { ChatAttachment } from '../src/conversation-control/attachments.js';

afterEach(cleanup);

const ATTACHMENT = { kind: 'annotation', id: 'annotation-1', ordinal: 1 } as unknown as ChatAttachment;

function Harness({ initialAttachments = [], onSubmit = () => {} }: {
  initialAttachments?: ChatAttachment[];
  onSubmit?: () => void;
}): JSX.Element {
  const [value, setValue] = useState('');
  const [attachments, setAttachments] = useState(initialAttachments);
  return (
    <>
      <button type="button">Elsewhere</button>
      <Composer
        collapsible
        formId="composer-test"
        value={value}
        onChange={setValue}
        onSubmit={(event) => { event.preventDefault(); onSubmit(); }}
        submitKey="mod-enter"
        placeholder="Comment"
        send={{ kind: 'send', label: 'Send', busy: false, disabled: false }}
        attachments={{ items: attachments, removeDisabled: false, onRemove: () => setAttachments([]) }}
      />
    </>
  );
}

const input = () => screen.getByPlaceholderText('Comment');
const sendButton = () => screen.queryByRole('button', { name: 'Send' });
const moveFocusAway = () => fireEvent.blur(input(), { relatedTarget: screen.getByRole('button', { name: 'Elsewhere' }) });

describe('collapsible Composer', () => {
  it('starts collapsed and expands on focus', () => {
    render(<Harness />);
    expect(sendButton()).toBeNull();
    fireEvent.focus(input());
    expect(sendButton()).not.toBeNull();
  });

  it('collapses on blur when empty', () => {
    render(<Harness />);
    fireEvent.focus(input());
    moveFocusAway();
    expect(sendButton()).toBeNull();
  });

  it('stays expanded on blur while it holds text', () => {
    render(<Harness />);
    fireEvent.focus(input());
    fireEvent.change(input(), { target: { value: 'draft' } });
    moveFocusAway();
    expect(sendButton()).not.toBeNull();
  });

  it('stays expanded on blur while it holds an attachment', () => {
    render(<Harness initialAttachments={[ATTACHMENT]} />);
    expect(sendButton()).not.toBeNull();
    fireEvent.focus(input());
    moveFocusAway();
    expect(sendButton()).not.toBeNull();
  });

  it('stays expanded when focus moves to its own send button', () => {
    render(<Harness />);
    fireEvent.focus(input());
    fireEvent.blur(input(), { relatedTarget: sendButton() });
    expect(sendButton()).not.toBeNull();
  });

  it('sends on Cmd+Enter but not on Enter', () => {
    const submit = vi.fn();
    render(<Harness onSubmit={submit} />);
    fireEvent.focus(input());
    fireEvent.change(input(), { target: { value: 'draft' } });
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(submit).not.toHaveBeenCalled();
    fireEvent.keyDown(input(), { key: 'Enter', metaKey: true });
    expect(submit).toHaveBeenCalledOnce();
  });
});
