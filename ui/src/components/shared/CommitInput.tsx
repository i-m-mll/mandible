import { useEffect, useRef, type InputHTMLAttributes } from 'react';
import { useTextDraft } from '../../hooks/useTextDraft';

type CommitInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'defaultValue' | 'onChange'> & {
  value: string;
  onCommit: (value: string) => void;
};

/**
 * An input that commits on the native `change` event (blur, Enter, or a
 * picker selection) rather than on every keystroke, which React's `onChange`
 * reports. Typed text stays visible until the committed value arrives.
 */
export function CommitInput({ value, onCommit, ...props }: CommitInputProps) {
  const [text, hold] = useTextDraft(value);
  const ref = useRef<HTMLInputElement>(null);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;
  useEffect(() => {
    const input = ref.current!;
    const commit = () => commitRef.current(input.value);
    input.addEventListener('change', commit);
    return () => input.removeEventListener('change', commit);
  }, []);
  return <input {...props} ref={ref} value={text} onChange={(event) => hold(event.currentTarget.value, value)} />;
}
